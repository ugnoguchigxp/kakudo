"""The local stdio MCP endpoint for development calculations and case workflows."""

import asyncio
import json
import os
import signal
import sqlite3
import sys
from functools import partial
from importlib.metadata import version
from pathlib import Path
from typing import get_args

from anyio import CancelScope, move_on_after
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.lowlevel.helper_types import ReadResourceContents
from mcp.server.stdio import stdio_server
from pydantic import AnyUrl, ValidationError

from kakudo.mapping.jsonio import decode_json
from kakudo.poc.service import PocService
from kakudo.problem.contracts import UpdateProblem, UpdateProblemEnvelope
from kakudo.problem.service import ProblemService
from kakudo.project_files import ScanDeadline
from kakudo.project_store import open_store
from kakudo.rfp.contracts import CaseResult, UpdateCase, UpdateEnvelope
from kakudo.rfp.service import RfpService
from kakudo.test_optimization.project import planning_basis

from .config import HostConfiguration, RegisteredProject, load_config
from .contracts import (
    EFFORT, SLO, TEST_PLAN, EffortInput, EffortResult, MissingInput, SloInput, SloResult,
    SYSTEM_EFFORT, SystemEffortInput, SystemEffortResult, TestPlanInput, TestPlanResult, ToolFailure,
)
from .problem_tools import PROBLEM_ANNOTATIONS, PROBLEM_TOOLS, PROBLEM_UPDATE_SCHEMA_URI
from .poc_tools import POC_ANNOTATIONS, POC_TOOLS
from .rfp_tools import RFP_ANNOTATIONS, RFP_TOOLS, UPDATE_SCHEMA_URI, engine_revision

INPUT_LIMIT = 64 * 1024
SYSTEM_INPUT_LIMIT = 8 * 1024 * 1024
RESULT_LIMIT = 8 * 1024 * 1024
KAKUDO_VERSION = version("kakudo")
NODE_WORKER = Path(__file__).with_name("calculations.cjs")
TOOLS = {
    TEST_PLAN: (TestPlanInput, TestPlanResult,
                "Plan tests for a registered working tree's Git changes and report unchecked coverage. "
                "The plan is also saved to Kakudo's local project records."),
    EFFORT: (EffortInput, EffortResult,
             "Estimate person-days and calendar days for a feature with explicit scope and assumptions."),
    SYSTEM_EFFORT: (SystemEffortInput, SystemEffortResult,
                    "Calculate a v2 development cost in JPY, person-hours and calendar days from a bundle or snapshot."),
    SLO: (SloInput, SloResult,
          "Evaluate p95 response time and load capacity from peak RPS, workers, and mean service time."),
}
# The test plan is saved to the local project records; the calculations touch nothing.
ANNOTATIONS = {
    TEST_PLAN: types.ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False),
    EFFORT: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SYSTEM_EFFORT: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SLO: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
}


def encode(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def kill_group(process: asyncio.subprocess.Process, sig: signal.Signals) -> None:
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass


async def run_worker(config: HostConfiguration, command: list[str], request: dict, deadline: float,
                     *, input_limit: int = INPUT_LIMIT) -> dict:
    payload = encode(request)
    if len(payload) > input_limit:
        raise ToolFailure("invalid_input")
    # Shield the launch so every spawned process is either adopted here or stopped here.
    process: asyncio.subprocess.Process | None = None
    with CancelScope(shield=True):
        process = await asyncio.create_subprocess_exec(
            *command, cwd=config.checkout, env=config.worker_environment(), start_new_session=True,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
    assert process is not None  # the shielded scope cannot swallow the launch
    assert process.stdin is not None and process.stdout is not None  # both streams were requested as PIPE
    completed = False
    try:
        async with asyncio.timeout(deadline):
            process.stdin.write(payload)
            await process.stdin.drain()
            process.stdin.close()
            output = bytearray()
            while chunk := await process.stdout.read(65536):
                output.extend(chunk)
                if len(output) > RESULT_LIMIT:
                    raise ToolFailure("result_too_large")
            exit_code = await process.wait()
            completed = True
            if exit_code != 0:
                raise ToolFailure("execution_failed")
        result = json.loads(output)
        if not isinstance(result, dict):
            raise ToolFailure("execution_failed")
        if "error" in result:
            raise ToolFailure("invalid_input" if result["error"] == "invalid_input" else "execution_failed")
        return result
    finally:
        if not completed:
            process.stdin.close()
            kill_group(process, signal.SIGTERM)
            with move_on_after(0.5, shield=True):
                while await process.stdout.read(65536):
                    pass
            kill_group(process, signal.SIGKILL)
            with move_on_after(1, shield=True):
                while await process.stdout.read(65536):
                    pass
                await process.wait()


def record_test_plan(project: RegisteredProject, plan: dict) -> str | None:
    """Keep the plan in the local project records. The plan is still returned when recording fails."""
    try:
        with open_store() as store:
            record = store.resolve_source({"kind": "directory", "path": str(project.root),
                                           "identity": list(project.identity), "name": project.name})
            return store.save_artifact(record["id"], "test_plan", plan, producer="mcp")["id"]
    except (OSError, sqlite3.Error, ValueError):
        return None


class Calculations:
    def __init__(self, config: HostConfiguration):
        self.config = config
        self.scan_slot = asyncio.Semaphore(1)
        self.instant_slots = asyncio.Semaphore(2)

    def _project(self, inputs: TestPlanInput):
        projects = self.config.projects
        project_id = inputs.projectId
        if project_id is None and len(projects) == 1:
            project_id = next(iter(projects))
        return project_id, projects.get(project_id) if project_id is not None else None

    def test_plan_basis(self, inputs: TestPlanInput) -> dict | None:
        project_id, project = self._project(inputs)
        if project is None:
            return None
        try:
            return {"project_id": project_id, **planning_basis(project.root, project.identity, inputs.baseline)}
        except (OSError, ValueError, ScanDeadline):
            return None

    async def test_plan(self, inputs: TestPlanInput, *, record=True) -> dict:
        project_id, project = self._project(inputs)
        if project is None:
            projects = self.config.projects
            return {"status": "needs_input", "data": None, "missingInputs": [MissingInput(
                field="projectId", reason="select_project" if projects else "project_not_configured",
                choices=[{"id": key, "name": project.name} for key, project in projects.items()],
            ).model_dump()]}
        async with self.scan_slot:
            result = await run_worker(self.config, [sys.executable, "-m", "kakudo.mcp.worker"], {
                "input": inputs.model_dump(), "project": {
                    "id": project_id, "name": project.name, "root": str(project.root), "identity": project.identity,
                },
                "track_target": not record,
            }, min(inputs.scanSeconds + 12, 597))
        if result.get("target_basis") is not None:
            result["target_basis"]["project_id"] = project_id
        if record and result.get("data") is not None:
            result["data"]["artifactId"] = await asyncio.to_thread(record_test_plan, project, result["data"]["plan"])
        return result

    async def compute(self, operation: str, inputs: EffortInput | SystemEffortInput | SloInput) -> dict:
        if isinstance(inputs, EffortInput):
            missing = []
            for index, item in enumerate(inputs.items):
                if item.count is None and not inputs.allowAssumptions:
                    missing.append(MissingInput(field=f"items.{index}.count", reason="count_or_assumption"))
                if item.complexity == "complex" and not item.complexityDetail:
                    missing.append(MissingInput(field=f"items.{index}.complexityDetail", reason="complexity_detail"))
            if inputs.dependency == "required" and not inputs.dependencyDetail:
                missing.append(MissingInput(field="dependencyDetail", reason="dependency_detail"))
            if missing:
                return {"status": "needs_input", "data": None, "missingInputs": [item.model_dump() for item in missing]}
        async with self.instant_slots:
            result = await run_worker(self.config, [str(self.config.node), str(NODE_WORKER), operation,
                                                   str(self.config.checkout)], inputs.model_dump(), 10,
                                      input_limit=SYSTEM_INPUT_LIMIT if operation == "system" else INPUT_LIMIT)
        return {"status": "conditional", **result}


def error_result(code: str) -> types.CallToolResult:
    return types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=code)])


def bounded_result(output: dict, *, case_tool: bool, case_result=CaseResult) -> types.CallToolResult:
    def response(data: dict) -> types.CallToolResult:
        return types.CallToolResult(structuredContent=data, content=[types.TextContent(type="text", text=encode(data).decode())])

    result = response(output)
    if len(result.model_dump_json(exclude_none=True).encode()) <= RESULT_LIMIT:
        return result
    if case_tool and (data := output.get("data")) and "case_id" in data:
        keys = ("case_id", "case_version_id", "execution_id", "proposal_id", "document_version_id",
                "current_proposal_id", "proposal_status", "promotion", "comparison_id", "current_comparison_id",
                "last_comparison_id")
        receipt = {key: data[key] for key in keys if key in data}
        result = response(case_result(status="partial", data={**receipt, "reason": "result_too_large"}).model_dump(mode="json"))
        if len(result.model_dump_json(exclude_none=True).encode()) <= RESULT_LIMIT:
            return result
    return error_result("result_too_large")


def invalid_case_input(error: ValidationError) -> types.CallToolResult:
    issues = error.errors(include_url=False, include_context=False, include_input=False)
    fields = [{"path": ".".join(map(str, issue["loc"])), "type": issue["type"], "message": issue["msg"]}
              for issue in issues[:12]]
    payload = {"reason": "invalid_input", "fields": fields}
    return error_result(encode(payload).decode())


def case_update(envelope, model):
    changes = decode_json(envelope.changes_json, "changes_json")
    identity = envelope.model_dump(exclude={"changes_json"})
    if not isinstance(changes, dict) or changes.keys() & identity.keys():
        raise ValueError("changes_json must be an object of changes without the case or request IDs")
    return model.model_validate_json(encode({**identity, **changes}))


def create_server(config: HostConfiguration, *, clock=None) -> Server:
    server = Server("kakudo", version=KAKUDO_VERSION)
    calculations = Calculations(config)
    revision = engine_revision(config.checkout, KAKUDO_VERSION)
    rfp = RfpService(config, calculations, revision, clock)
    problem = ProblemService(config, revision, clock, run_worker=partial(run_worker, config))
    poc = PocService(clock)
    cases = {**dict.fromkeys(RFP_TOOLS, rfp), **dict.fromkeys(PROBLEM_TOOLS, problem),
             **dict.fromkeys(POC_TOOLS, poc)}
    tools = {**TOOLS, **RFP_TOOLS, **PROBLEM_TOOLS, **POC_TOOLS}
    annotations = {**ANNOTATIONS, **RFP_ANNOTATIONS, **PROBLEM_ANNOTATIONS, **POC_ANNOTATIONS}
    update_types = {UpdateEnvelope: UpdateCase, UpdateProblemEnvelope: UpdateProblem}
    update_schemas = {
        UPDATE_SCHEMA_URI: ("RFP", "kakudo_rfp_update", UpdateEnvelope),
        PROBLEM_UPDATE_SCHEMA_URI: ("problem", "kakudo_problem_update", UpdateProblemEnvelope),
    }

    @server.list_resources()
    async def list_resources() -> list[types.Resource]:
        return [types.Resource(uri=AnyUrl(uri), name=f"Kakudo {label} update schema",
                               description=f"The typed fields inside {tool}.changes_json.",
                               mimeType="application/schema+json")
                for uri, (label, tool, _) in update_schemas.items()]

    @server.list_resource_templates()
    async def list_resource_templates() -> list[types.ResourceTemplate]:
        return [types.ResourceTemplate(uriTemplate=uri + "/{definition}",
                                       name=f"Kakudo {label} update schema fragment",
                                       description="Read a named definition such as ObservationCheck, or fields for the patch keys.",
                                       mimeType="application/schema+json")
                for uri, (label, _, _) in update_schemas.items()]

    @server.read_resource()
    async def read_resource(uri: AnyUrl) -> list[ReadResourceContents]:
        address = str(uri)
        base = next((base for base in update_schemas if address == base or address.startswith(base + "/")), None)
        if base is None:
            raise ValueError("unknown resource")
        envelope = update_schemas[base][2]
        schema = update_types[envelope].model_json_schema()
        identity = envelope.model_fields.keys() - {"changes_json"}
        schema["properties"] = {key: value for key, value in schema["properties"].items() if key not in identity}
        schema.pop("required", None)
        if address != base:
            definition = address.removeprefix(base + "/")
            if definition == "fields":
                schema = {"properties": schema["properties"], "definitions": sorted(schema["$defs"])}
            elif definition in schema["$defs"]:
                schema = schema["$defs"][definition]
            else:
                raise ValueError("unknown resource")
        return [ReadResourceContents(encode(schema).decode(), mime_type="application/schema+json")]

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [types.Tool(name=name, description=description, inputSchema=input_type.model_json_schema(),
                           outputSchema=output_type.model_json_schema(),
                           annotations=annotations[name])
                for name, (input_type, output_type, description) in tools.items()]

    @server.call_tool(validate_input=False)
    async def call_tool(name: str, arguments: dict) -> types.CallToolResult:
        entry = tools.get(name)
        if entry is None:
            return error_result("invalid_input")
        input_type, output_type, _ = entry
        case_service = cases.get(name)
        try:
            encoded = encode(arguments)
            limit = SYSTEM_INPUT_LIMIT if name == SYSTEM_EFFORT else INPUT_LIMIT
            if len(encoded) > limit:
                return error_result("invalid_input")
            inputs = input_type.model_validate_json(encoded) if case_service else input_type.model_validate(arguments)
            if input_type in update_types:
                inputs = case_update(inputs, update_types[input_type])
        except ValidationError as error:
            return invalid_case_input(error) if case_service else error_result("invalid_input")
        except ValueError:
            return error_result("invalid_input")
        try:
            if case_service:
                output = (await case_service.call(name, inputs)).model_dump(mode="json")
            else:
                if isinstance(inputs, TestPlanInput):
                    raw = await calculations.test_plan(inputs)
                else:
                    operation = {EFFORT: "effort", SYSTEM_EFFORT: "system", SLO: "slo"}[name]
                    raw = await calculations.compute(operation, inputs)
                provenance = {"kakudoVersion": KAKUDO_VERSION, "inputs": inputs.model_dump(mode="json")}
                if isinstance(inputs, SystemEffortInput):
                    provenance["inputs"] = {"schemaVersion": 2, "detailRef": raw["data"]["detailRef"]}
                for key in ("observedAt", "seed", "trials"):
                    if key in raw:
                        provenance[key] = raw[key]
                if raw["data"] is not None and isinstance(inputs, TestPlanInput):
                    provenance["inputs"]["projectId"] = raw["data"]["projectId"]
                output = output_type(
                    schemaVersion=get_args(output_type.model_fields["schemaVersion"].annotation)[0],
                    status=raw["status"], data=raw["data"], assumptions=raw.get("assumptions", []),
                    missingInputs=raw.get("missingInputs", []), provenance=provenance,
                ).model_dump(mode="json")
            return bounded_result(output, case_tool=issubclass(output_type, CaseResult), case_result=output_type)
        except ToolFailure as error:
            return error_result(str(error))
        except (KeyError, OSError, sqlite3.Error, TypeError, ValueError):
            return error_result("execution_failed")

    return server


async def serve(config: HostConfiguration) -> None:
    server = create_server(config)
    task = asyncio.current_task()
    assert task is not None  # serve() always runs inside an asyncio task
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def run_stdio(path: Path) -> int:
    try:
        config = load_config(path)
    except (OSError, ValueError):
        print("kakudo_mcp_config_invalid", file=sys.stderr)
        return 1
    try:
        asyncio.run(serve(config))
    except (asyncio.CancelledError, KeyboardInterrupt):
        pass
    return 0
