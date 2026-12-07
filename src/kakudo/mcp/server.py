"""The local stdio MCP endpoint for the three development operations."""

import asyncio
import json
import os
import signal
import sqlite3
import sys
from importlib.metadata import version
from pathlib import Path
from typing import get_args

from anyio import CancelScope, move_on_after
from mcp import types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from pydantic import ValidationError

from kakudo.project_store import open_store

from .config import HostConfiguration, RegisteredProject, load_config
from .contracts import (
    EFFORT, SLO, TEST_PLAN, EffortInput, EffortResult, MissingInput, SloInput, SloResult,
    TestPlanInput, TestPlanResult,
)

INPUT_LIMIT = 64 * 1024
RESULT_LIMIT = 8 * 1024 * 1024
KAKUDO_VERSION = version("kakudo")
NODE_WORKER = Path(__file__).with_name("calculations.cjs")
TOOLS = {
    TEST_PLAN: (TestPlanInput, TestPlanResult,
                "Plan tests for a registered working tree's Git changes and report unchecked coverage. "
                "The plan is also saved to Kakudo's local project records."),
    EFFORT: (EffortInput, EffortResult,
             "Estimate person-days and calendar days for a feature with explicit scope and assumptions."),
    SLO: (SloInput, SloResult,
          "Evaluate p95 response time and load capacity from peak RPS, workers, and mean service time."),
}
# The test plan is saved to the local project records; the calculations touch nothing.
ANNOTATIONS = {
    TEST_PLAN: types.ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False),
    EFFORT: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
    SLO: types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
}


class ToolFailure(Exception):
    """An error code safe for the caller."""


def encode(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def kill_group(process: asyncio.subprocess.Process, sig: signal.Signals) -> None:
    try:
        os.killpg(process.pid, sig)
    except ProcessLookupError:
        pass


async def run_worker(config: HostConfiguration, command: list[str], request: dict, deadline: float) -> dict:
    payload = encode(request)
    if len(payload) > INPUT_LIMIT:
        raise ToolFailure("invalid_input")
    # Shield the launch so every spawned process is either adopted here or stopped here.
    with CancelScope(shield=True):
        process = await asyncio.create_subprocess_exec(
            *command, cwd=config.checkout, env=config.worker_environment(), start_new_session=True,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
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

    async def test_plan(self, inputs: TestPlanInput) -> dict:
        projects = self.config.projects
        project_id = inputs.projectId
        if project_id is None and len(projects) == 1:
            project_id = next(iter(projects))
        if project_id not in projects:
            return {"status": "needs_input", "data": None, "missingInputs": [MissingInput(
                field="projectId", reason="select_project" if projects else "project_not_configured",
                choices=[{"id": key, "name": project.name} for key, project in projects.items()],
            ).model_dump()]}
        project = projects[project_id]
        async with self.scan_slot:
            result = await run_worker(self.config, [sys.executable, "-m", "kakudo.mcp.worker"], {
                "input": inputs.model_dump(), "project": {
                    "id": project_id, "name": project.name, "root": str(project.root), "identity": project.identity,
                },
            }, min(inputs.scanSeconds + 12, 597))
        if result.get("data") is not None:
            result["data"]["artifactId"] = await asyncio.to_thread(record_test_plan, project, result["data"]["plan"])
        return result

    async def compute(self, operation: str, inputs: EffortInput | SloInput) -> dict:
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
                                                   str(self.config.checkout)], inputs.model_dump(), 10)
        return {"status": "conditional", **result}


def error_result(code: str) -> types.CallToolResult:
    return types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=code)])


def create_server(config: HostConfiguration) -> Server:
    server = Server("kakudo", version=KAKUDO_VERSION)
    calculations = Calculations(config)

    @server.list_tools()
    async def list_tools() -> list[types.Tool]:
        return [types.Tool(name=name, description=description, inputSchema=input_type.model_json_schema(),
                           outputSchema=output_type.model_json_schema(),
                           annotations=ANNOTATIONS[name])
                for name, (input_type, output_type, description) in TOOLS.items()]

    @server.call_tool(validate_input=False)
    async def call_tool(name: str, arguments: dict) -> types.CallToolResult:
        entry = TOOLS.get(name)
        if entry is None:
            return error_result("invalid_input")
        input_type, output_type, _ = entry
        try:
            if len(encode(arguments)) > INPUT_LIMIT:
                return error_result("invalid_input")
            inputs = input_type.model_validate(arguments)
        except (ValidationError, ValueError):
            return error_result("invalid_input")
        try:
            if isinstance(inputs, TestPlanInput):
                raw = await calculations.test_plan(inputs)
            else:
                raw = await calculations.compute("effort" if name == EFFORT else "slo", inputs)
            provenance = {"kakudoVersion": KAKUDO_VERSION, "inputs": inputs.model_dump(mode="json")}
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
            result = types.CallToolResult(structuredContent=output,
                                          content=[types.TextContent(type="text", text=encode(output).decode())])
            if len(result.model_dump_json(exclude_none=True).encode()) > RESULT_LIMIT:
                return error_result("result_too_large")
            return result
        except ToolFailure as error:
            return error_result(str(error))
        except (KeyError, OSError, TypeError, ValueError):
            return error_result("execution_failed")

    return server


async def serve(config: HostConfiguration) -> None:
    server = create_server(config)
    task = asyncio.current_task()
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
