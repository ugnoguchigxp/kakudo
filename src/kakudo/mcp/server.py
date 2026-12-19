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
    CONSTRAINT_CHECK, DESCRIBE_SCHEMA, EFFORT, FERMI, INFORMATION_VALUE, SLO, SLO_SCENARIOS,
    SYSTEM_EFFORT, TEST_PLAN, WORKLOAD,
    ConstraintCheckInput, ConstraintCheckResult, DescribeSchemaInput, DescribeSchemaResult,
    EffortInput, EffortResult, FermiInput, FermiResult, InformationValueInput, InformationValueResult,
    MissingInput, SloInput, SloResult, SloScenariosInput, SloScenariosResult,
    SystemEffortInput, SystemEffortResult, SystemEstimateDraft, TestPlanInput, TestPlanResult,
    ToolFailure, WorkloadEstimateInput, WorkloadEstimateResult,
)
from .problem_tools import PROBLEM_ANNOTATIONS, PROBLEM_TOOLS, PROBLEM_UPDATE_SCHEMA_URI
from .poc_tools import POC_ANNOTATIONS, POC_TOOLS
from .rfp_tools import RFP_ANNOTATIONS, RFP_TOOLS, UPDATE_SCHEMA_URI, engine_revision

INPUT_LIMIT = 64 * 1024
SLO_PROFILE_INPUT_LIMIT = 2 * 1024 * 1024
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
                    "Calculate a v2 development cost in JPY, person-hours and calendar days from a typed draft, bundle, or snapshot."),
    SLO: (SloInput, SloResult,
          "Evaluate p95 response time and load capacity from peak RPS, workers, and mean service time."),
    FERMI: (FermiInput, FermiResult,
            "Run a unit-checked Fermi estimation with triangular Monte Carlo (P10/P50/P90), sensitivity analysis, "
            "optional 2-method cross-check, and scenario overrides."),
    INFORMATION_VALUE: (InformationValueInput, InformationValueResult,
                        "Evaluate EVPI, study EVSI/net benefit, and the optimal sequential investigation policy "
                        "under optional deadline and budget constraints."),
    CONSTRAINT_CHECK: (ConstraintCheckInput, ConstraintCheckResult,
                       "Verify whether integer constraints are jointly satisfiable with CP-SAT and Z3, "
                       "find minimal conflicts, and compute cheapest repairs and single-change alternatives."),
    SLO_SCENARIOS: (SloScenariosInput, SloScenariosResult,
                    "Compare multiple SLO scenarios against a baseline, solve for minimum workers needed, "
                    "evaluate service-time sensitivity, or assess a kakudo.workload-profile.v1 JSON."),
    WORKLOAD: (WorkloadEstimateInput, WorkloadEstimateResult,
               "Estimate peak RPS, CPU, memory, DB QPS, storage and network demand from a registered project scan "
               "or synthetic operation specs, optionally returning a kakudo.workload-profile.v1 payload."),
    DESCRIBE_SCHEMA: (DescribeSchemaInput, DescribeSchemaResult,
                      "Return JSON Schema definitions for complex tool inputs and update patches without requiring MCP Resources."),
}
LEGACY_PLAIN_ERROR_TOOLS = frozenset({TEST_PLAN, EFFORT, SLO})
# The test plan is saved to the local project records; the calculations touch nothing.
ANNOTATIONS = {
    TEST_PLAN: types.ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False),
    EFFORT: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SYSTEM_EFFORT: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SLO: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    FERMI: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    INFORMATION_VALUE: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    CONSTRAINT_CHECK: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SLO_SCENARIOS: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    WORKLOAD: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    DESCRIBE_SCHEMA: types.ToolAnnotations(readOnlyHint=True, idempotentHint=True, openWorldHint=False),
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
        raise ToolFailure("invalid_input", {
            "reason": "invalid_input",
            "message": f"payload exceeds input limit ({input_limit} bytes)",
            "fields": [],
        })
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
                    raise ToolFailure("result_too_large", {
                        "reason": "result_too_large",
                        "message": f"worker output exceeds limit ({RESULT_LIMIT} bytes)",
                        "fields": [],
                    })
            exit_code = await process.wait()
            completed = True
            if exit_code != 0:
                raise ToolFailure("execution_failed")
        result = json.loads(output)
        if not isinstance(result, dict):
            raise ToolFailure("execution_failed")
        if "error" in result:
            code = "invalid_input" if result["error"] == "invalid_input" else "execution_failed"
            detail = None
            if "message" in result or "fields" in result:
                detail = {
                    "reason": code,
                    "message": result.get("message") or code,
                    "fields": result.get("fields") if isinstance(result.get("fields"), list) else [],
                }
            raise ToolFailure(code, detail)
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

    def _project_by_id(self, requested_id: str | None):
        projects = self.config.projects
        project_id = requested_id
        if project_id is None and len(projects) == 1:
            project_id = next(iter(projects))
        return project_id, projects.get(project_id) if project_id is not None else None

    def _project(self, inputs: TestPlanInput):
        return self._project_by_id(inputs.projectId)

    def test_plan_basis(self, inputs: TestPlanInput) -> dict | None:
        project_id, project = self._project(inputs)
        if project is None:
            return None
        try:
            return {"project_id": project_id, **planning_basis(project.root, project.identity, inputs.baseline)}
        except (OSError, ValueError, ScanDeadline):
            return None

    def _missing_project_response(self) -> dict:
        projects = self.config.projects
        return {"status": "needs_input", "data": None, "missingInputs": [MissingInput(
            field="projectId", reason="select_project" if projects else "project_not_configured",
            choices=[{"id": key, "name": item.name} for key, item in projects.items()],
        ).model_dump()]}

    async def test_plan(self, inputs: TestPlanInput, *, record=True) -> dict:
        project_id, project = self._project(inputs)
        if project is None:
            return self._missing_project_response()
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

    async def compute(
        self,
        operation: str,
        inputs: EffortInput | SystemEffortInput | SloInput | SloScenariosInput | FermiInput | InformationValueInput,
    ) -> dict:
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
        limit = (
            SYSTEM_INPUT_LIMIT if operation == "system"
            else SLO_PROFILE_INPUT_LIMIT if operation == "slo_scenarios"
            else INPUT_LIMIT
        )
        async with self.instant_slots:
            result = await run_worker(self.config, [str(self.config.node), str(NODE_WORKER), operation,
                                                   str(self.config.checkout)], inputs.model_dump(), 10,
                                      input_limit=limit)
        return {"status": "conditional", **result}

    async def check_constraints(self, inputs: ConstraintCheckInput) -> dict:
        async with self.instant_slots:
            return await run_worker(
                self.config,
                [sys.executable, "-m", "kakudo.mcp.worker"],
                {
                    "operation": "constraint_check",
                    "problem": inputs.problem.model_dump(mode="json", by_alias=True),
                    "timeLimitMs": inputs.timeLimitMs,
                    "maxConflicts": inputs.maxConflicts,
                    "alternatives": inputs.alternatives,
                    "hardOverrides": inputs.hardOverrides,
                },
                min(inputs.timeLimitMs / 1000 + 5, 35),
                input_limit=SLO_PROFILE_INPUT_LIMIT,
            )

    async def estimate_workload(self, inputs: WorkloadEstimateInput) -> dict:
        scan = None
        if inputs.synthetic is None:
            project_id, project = self._project_by_id(inputs.projectId)
            if project is None:
                return self._missing_project_response()
            async with self.scan_slot:
                scanned = await run_worker(
                    self.config,
                    [sys.executable, "-m", "kakudo.mcp.worker"],
                    {
                        "operation": "workload_scan",
                        "project": {
                            "id": project_id,
                            "name": project.name,
                            "root": str(project.root),
                            "identity": project.identity,
                        },
                        "source": inputs.source,
                        "extraSources": inputs.extraSources,
                        "scanSeconds": inputs.scanSeconds,
                    },
                    min(inputs.scanSeconds + 12, 132),
                )
            scan = scanned["scan"]
        payload = {
            "scan": scan,
            "synthetic": inputs.synthetic.model_dump(mode="json") if inputs.synthetic is not None else None,
            "preset": inputs.preset,
            "limits": {key: val.model_dump(mode="json") for key, val in inputs.limits.items()},
            "database": inputs.database.model_dump(mode="json") if inputs.database is not None else None,
            "trials": inputs.trials,
            "seed": inputs.seed,
            "referenceItems": inputs.referenceItems,
            "includeProfile": inputs.includeProfile,
        }
        async with self.instant_slots:
            return await run_worker(
                self.config,
                [str(self.config.node), str(NODE_WORKER), "workload", str(self.config.checkout)],
                payload,
                15,
                input_limit=RESULT_LIMIT,
            )


def error_result(code: str) -> types.CallToolResult:
    return types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=code)])


def is_structured_error_tool(name: str, case_service: object | None) -> bool:
    return name not in LEGACY_PLAIN_ERROR_TOOLS and case_service is None


def structured_error(code: str, message: str | None = None, fields: list[dict] | None = None) -> types.CallToolResult:
    payload = {"reason": code, "message": message or code, "fields": fields if fields is not None else []}
    return error_result(encode(payload).decode())


def bounded_result(
    output: dict,
    *,
    case_tool: bool,
    case_result=CaseResult,
    structured_errors: bool = False,
) -> types.CallToolResult:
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
    if structured_errors:
        return structured_error("result_too_large")
    return error_result("result_too_large")


def invalid_case_input(error: ValidationError) -> types.CallToolResult:
    issues = error.errors(include_url=False, include_context=False, include_input=False)
    fields = [{"path": ".".join(map(str, issue["loc"])), "type": issue["type"], "message": issue["msg"]}
              for issue in issues[:12]]
    payload = {"reason": "invalid_input", "fields": fields}
    return error_result(encode(payload).decode())


def structured_validation_error(error: ValidationError) -> types.CallToolResult:
    issues = error.errors(include_url=False, include_context=False, include_input=False)
    fields = [{"path": ".".join(map(str, issue["loc"])), "type": issue["type"], "message": issue["msg"]}
              for issue in issues[:12]]
    message = fields[0]["message"] if fields else "invalid_input"
    payload = {"reason": "invalid_input", "message": message, "fields": fields}
    return error_result(encode(payload).decode())


def structured_failure_result(error: ToolFailure, *, plain: bool) -> types.CallToolResult:
    if plain or error.detail is None:
        return error_result(error.code)
    return error_result(encode(error.detail).decode())


SCHEMA_TARGETS = {
    "rfp_update": ("Typed fields inside kakudo_rfp_update.changes_json.", UpdateCase, UpdateEnvelope),
    "problem_update": ("Typed fields inside kakudo_problem_update.changes_json.", UpdateProblem, UpdateProblemEnvelope),
    "system_v2_draft": ("Typed draft input schema for kakudo_estimate_system_v2.draft.", SystemEstimateDraft, None),
    "constraint_check": ("Input schema for kakudo_check_constraints.", ConstraintCheckInput, None),
    "fermi": ("Input schema for kakudo_fermi_estimate.", FermiInput, None),
    "information_value": ("Input schema for kakudo_evaluate_information_value.", InformationValueInput, None),
    "slo_scenarios": ("Input schema for kakudo_evaluate_slo_scenarios.", SloScenariosInput, None),
    "workload": ("Input schema for kakudo_estimate_workload.", WorkloadEstimateInput, None),
}


def _schema_for_model(model, envelope) -> dict:
    schema = model.model_json_schema()
    if envelope is not None:
        identity = envelope.model_fields.keys() - {"changes_json"}
        schema["properties"] = {key: value for key, value in schema["properties"].items() if key not in identity}
        schema.pop("required", None)
    return schema


def describe_schema(inputs: DescribeSchemaInput) -> dict:
    description, model, envelope = SCHEMA_TARGETS[inputs.target]
    schema = _schema_for_model(model, envelope)
    defs = schema.get("$defs", {})
    available = sorted(defs)
    if inputs.definition is None:
        selected = {
            "properties": schema.get("properties", {}),
            "required": schema.get("required", []),
        }
    elif inputs.definition in ("*", "full"):
        selected = schema
    elif inputs.definition in defs:
        selected = defs[inputs.definition]
    else:
        message = f"定義「{inputs.definition}」は {inputs.target} スキーマにありません。"
        raise ToolFailure("invalid_input", {
            "reason": "invalid_input",
            "message": message,
            "fields": [{
                "path": "definition",
                "code": "unknown_definition",
                "message": message,
                "expected": ", ".join(available) if available else "full",
                "actual": inputs.definition,
            }],
        })
    return {
        "status": "complete",
        "data": {
            "target": inputs.target,
            "definition": inputs.definition,
            "description": description,
            "availableDefinitions": available,
            "jsonSchema": selected,
        },
        "assumptions": [],
    }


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
        schema = _schema_for_model(update_types[envelope], envelope)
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
        use_structured = is_structured_error_tool(name, case_service)
        try:
            encoded = encode(arguments)
            limit = (
                SYSTEM_INPUT_LIMIT if name == SYSTEM_EFFORT
                else SLO_PROFILE_INPUT_LIMIT if name == SLO_SCENARIOS
                else INPUT_LIMIT
            )
            if len(encoded) > limit:
                if use_structured:
                    return structured_error("invalid_input", f"input exceeds limit ({limit} bytes)")
                return error_result("invalid_input")
            inputs = input_type.model_validate_json(encoded) if case_service else input_type.model_validate(arguments)
            if input_type in update_types:
                inputs = case_update(inputs, update_types[input_type])
        except ValidationError as error:
            if case_service:
                return invalid_case_input(error)
            if not use_structured:
                return error_result("invalid_input")
            return structured_validation_error(error)
        except ValueError as error:
            if not use_structured:
                return error_result("invalid_input")
            return structured_error("invalid_input", str(error) or "invalid_input")
        try:
            if case_service:
                output = (await case_service.call(name, inputs)).model_dump(mode="json")
            else:
                if isinstance(inputs, TestPlanInput):
                    raw = await calculations.test_plan(inputs)
                elif isinstance(inputs, ConstraintCheckInput):
                    raw = await calculations.check_constraints(inputs)
                elif isinstance(inputs, WorkloadEstimateInput):
                    raw = await calculations.estimate_workload(inputs)
                elif isinstance(inputs, DescribeSchemaInput):
                    raw = describe_schema(inputs)
                else:
                    operation = {
                        EFFORT: "effort",
                        SYSTEM_EFFORT: "system",
                        SLO: "slo",
                        SLO_SCENARIOS: "slo_scenarios",
                        FERMI: "fermi",
                        INFORMATION_VALUE: "information_value",
                    }[name]
                    raw = await calculations.compute(operation, inputs)
                provenance = {"kakudoVersion": KAKUDO_VERSION, "inputs": inputs.model_dump(mode="json")}
                if isinstance(inputs, SystemEffortInput):
                    mode = "draft" if inputs.draft is not None else ("bundle" if inputs.bundle is not None else "snapshot")
                    provenance["inputs"] = {"schemaVersion": 2, "mode": mode, "detailRef": raw["data"]["detailRef"]}
                elif isinstance(inputs, FermiInput):
                    provenance["engine"] = "fermi.v1"
                elif isinstance(inputs, InformationValueInput):
                    provenance["engine"] = "information-value.v1"
                elif isinstance(inputs, ConstraintCheckInput):
                    provenance["engine"] = "constraint-repair.v1"
                    provenance["inputs"] = {
                        "timeLimitMs": inputs.timeLimitMs,
                        "maxConflicts": inputs.maxConflicts,
                        "alternatives": inputs.alternatives,
                        "hardOverrides": inputs.hardOverrides,
                    }
                elif isinstance(inputs, SloScenariosInput):
                    provenance["engine"] = "slo.v2"
                    if inputs.workloadProfile is not None:
                        provenance["inputs"] = {
                            **{k: v for k, v in provenance["inputs"].items() if k != "workloadProfile"},
                            "workloadProfile": {
                                "schema_version": inputs.workloadProfile.get("schema_version"),
                                "name": inputs.workloadProfile.get("name"),
                            },
                        }
                elif isinstance(inputs, WorkloadEstimateInput):
                    provenance["engine"] = "workload.v1"
                elif isinstance(inputs, DescribeSchemaInput):
                    provenance["engine"] = "schema-registry.v1"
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
            return bounded_result(
                output,
                case_tool=issubclass(output_type, CaseResult),
                case_result=output_type,
                structured_errors=use_structured,
            )
        except ToolFailure as error:
            return structured_failure_result(error, plain=not use_structured)
        except (KeyError, OSError, sqlite3.Error, TypeError, ValueError):
            return structured_error("execution_failed") if use_structured else error_result("execution_failed")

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
