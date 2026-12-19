"""The three MCP operations use the same engines and commands as the local entry points."""

import asyncio
import json
from math import log
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from pydantic import AnyUrl

pytest.importorskip("mcp")

from mcp.shared.memory import create_connected_server_and_client_session

from kakudo.mcp import server as mcp_server
from kakudo.mcp.config import load_config
from kakudo.mcp.contracts import EFFORT, SLO, TEST_PLAN, EffortInput
from kakudo.project_store import open_store
from kakudo.test_optimization.planning import plan_project


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads(Path(__file__).with_name("fixtures").joinpath("kakudo-mcp-v1.json").read_text())


def configuration(tmp_path, monkeypatch, projects=()):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is needed by the calculation workers")
    path = tmp_path / "host.json"
    path.write_text(json.dumps({
        "kakudoRoot": str(ROOT), "nodePath": node,
        "projects": [{"id": root.name, "name": root.name, "root": str(root)} for root in projects],
    }))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "records"))
    return load_config(path)


def repo(tmp_path, name, files):
    root = tmp_path / name
    root.mkdir()
    for file, contents in files.items():
        path = root / file
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(contents)
    for args in (("init", "-q"), ("add", "."), (
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "-qm", "initial",
    )):
        subprocess.run(["git", "-C", root, *args], check=True, capture_output=True)
    return root


def store_project_name(project_id):
    with open_store() as store:
        return store.project(project_id)["name"]


def result(response):
    assert not response.isError, response.content
    assert response.structuredContent == json.loads(response.content[0].text)
    return response.structuredContent


def test_contracts_and_slo_boundaries(tmp_path, monkeypatch):
    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            tools = {tool.name: tool for tool in (await client.list_tools()).tools}
            assert set(tools) == {
                TEST_PLAN, EFFORT, SLO, "kakudo_estimate_system_v2",
                "kakudo_fermi_estimate", "kakudo_evaluate_information_value",
                "kakudo_check_constraints", "kakudo_evaluate_slo_scenarios",
                "kakudo_estimate_workload", "kakudo_describe_schema",
                "kakudo_rfp_create", "kakudo_rfp_read", "kakudo_rfp_read_document",
                "kakudo_rfp_update", "kakudo_rfp_check", "kakudo_rfp_propose",
                "kakudo_problem_create", "kakudo_problem_read", "kakudo_problem_read_source",
                "kakudo_problem_update", "kakudo_problem_check", "kakudo_problem_compare",
                "kakudo_poc_search", "kakudo_poc_stats",
            }
            assert tools["kakudo_problem_read"].annotations.readOnlyHint is True
            assert tools["kakudo_problem_compare"].annotations.readOnlyHint is False
            assert tools["kakudo_problem_compare"].outputSchema["properties"]["schemaVersion"]["const"] == (
                "kakudo.mcp.problem.v1"
            )
            update_schema = await client.read_resource(AnyUrl("kakudo://problem/update-schema"))
            fields = json.loads(update_schema.contents[0].text)["properties"]
            assert {"goals", "hypotheses", "checks", "options", "decisions"} <= fields.keys()
            assert {"case_id", "base_case_version_id", "request_id"}.isdisjoint(fields)
            plan = tools[TEST_PLAN].annotations
            assert (plan.readOnlyHint, plan.destructiveHint, plan.idempotentHint, plan.openWorldHint) == (
                False, False, True, False)
            assert "project records" in tools[TEST_PLAN].description
            for name in (EFFORT, SLO):
                assert tools[name].annotations.readOnlyHint is True and tools[name].annotations.openWorldHint is False
            assert tools[SLO].outputSchema["properties"]["schemaVersion"]["const"] == "kakudo.mcp.slo-evaluate.v1"
            for name in ("kakudo_poc_search", "kakudo_poc_stats"):
                assert tools[name].annotations.readOnlyHint is True
                assert tools[name].outputSchema["properties"]["schemaVersion"]["const"] == "kakudo.mcp.poc.v1"
            empty_poc = result(await client.call_tool("kakudo_poc_search", {"query": "受注連携の再送"}))
            assert empty_poc["data"]["evidence_status"] == "no_matching_records"
            empty_stats = result(await client.call_tool("kakudo_poc_stats", {"metric": "production_pass"}))
            assert empty_stats["data"]["groups"] == []
            for (fixture_key, tool) in (("slo", SLO), ("effort", EFFORT), ("testPlan", TEST_PLAN)):
                invalid = await client.call_tool(tool, FIXTURE["invalid"][fixture_key])
                assert invalid.isError and invalid.content[0].text == "invalid_input"
            no_project = result(await client.call_tool(TEST_PLAN, {}))
            assert no_project["status"] == "needs_input" and no_project["data"] is None
            assert no_project["missingInputs"][0]["choices"] == []
            standard = FIXTURE["slo"]["input"]
            data = result(await client.call_tool(SLO, standard))["data"]
            assert data["status"] == FIXTURE["slo"]["expected"]["status"]
            assert data["p95Ms"] == pytest.approx(FIXTURE["slo"]["expected"]["p95Ms"])
            assert data["sloLimitRps"] == pytest.approx(FIXTURE["slo"]["expected"]["sloLimitRps"])
            for changes, expected in (
                ({"arrivalRps": 0, "targetMs": -log(0.05) * 40}, {"status": "within", "sloLimitRps": 0}),
                ({"arrivalRps": 50}, {"status": "saturated", "p95Ms": None}),
                ({"targetMs": 110}, {"status": "unattainable", "sloLimitRps": None}),
            ):
                data = result(await client.call_tool(SLO, {**standard, **changes}))["data"]
                assert {key: data[key] for key in expected} == expected

    config = configuration(tmp_path, monkeypatch)
    asyncio.run(exercise())


def test_effort_assumptions_and_public_quantiles(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    inputs = FIXTURE["effort"]["input"]
    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            missing = result(await client.call_tool(EFFORT, {**inputs, "allowAssumptions": False}))
            assert missing["missingInputs"][0]["field"] == "items.0.count"
            estimate = result(await client.call_tool(EFFORT, inputs))
            assert estimate["status"] == "conditional"
            assert any("1・3・8件" in line for line in estimate["assumptions"])
            assert estimate["provenance"]["trials"] == 10000 and estimate["provenance"]["seed"] == 481516
            return estimate["data"]

    actual = asyncio.run(exercise())
    reference = subprocess.run([config.node, "-e", """
      const { toBundle } = require('./src/kakudo/js/effort/intake.js');
      const { estimate } = require('./examples/effort-estimation/workspace.js');
      const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const bundle = { ...toBundle(input), history: [], observations: [] };
      const settings = { start: input.startDate, deadline: '2027-01-29', effortBudget: 120,
        holidays: [], trials: 10000, seed: 481516, useCalibration: false };
      const { summary } = estimate({ bundle, team: 'traditional', headcount: input.teamSize, settings });
      const q = ({ p50, p80 }) => ({ p50, p80 });
      process.stdout.write(JSON.stringify({ acceptedPersonDays: q(summary.acceptedEffort),
        completionCalendarDays: q(summary.completion), acceptanceRate: summary.accepted }));
    """], cwd=ROOT, text=True, input=EffortInput.model_validate(inputs).model_dump_json(),
        capture_output=True, check=True)
    assert {key: val for key, val in actual.items() if key != "wbs"} == json.loads(reference.stdout)


def test_plans_keep_engine_commands_when_collection_is_uncertain(tmp_path, monkeypatch):
    collection = repo(tmp_path, "collection", {
        "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths=['tests']\n",
        "tests/conftest.py": "def pytest_generate_tests(metafunc): pass\n",
    })
    code = repo(tmp_path, "code", {
        "src.py": "def run(): return 1\n",
        "test_src.py": "from src import run\ndef test_run(): assert run() > 0\n",
    })
    config = configuration(tmp_path, monkeypatch, (collection, code))
    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            need_project = result(await client.call_tool(TEST_PLAN, {}))
            assert [p["id"] for p in need_project["missingInputs"][0]["choices"]] == ["collection", "code"]
            no_change = result(await client.call_tool(TEST_PLAN, {"projectId": "code"}))
            assert no_change["status"] == "complete" and not no_change["data"]["plan"]["execution"]["commands"]
            (code / "src.py").write_text("def run(): return 2\n")
            changed = result(await client.call_tool(TEST_PLAN, {"projectId": "code", "budgetSeconds": 10}))
            plan = plan_project(code, budget_seconds=10, use_cache=False)
            assert changed["data"]["plan"]["execution"]["commands"] == plan["execution"]["commands"]
            assert changed["data"]["plan"]["selection"]["ordered_tests"] == ["test_src.py::test_run"]
            assert changed["data"]["plannedTime"]["testsWithAssumedDuration"] == 1
            with open_store() as store:
                recorded = store.get_artifact(changed["data"]["artifactId"])
            assert recorded["kind"] == "test_plan" and recorded["producer"] == "mcp"
            assert recorded["payload"]["selection"]["ordered_tests"] == ["test_src.py::test_run"]
            assert store_project_name(recorded["project_id"]) == "code"
            unresolved = result(await client.call_tool(TEST_PLAN, {"projectId": "code", "baseline": "absent"}))
            assert unresolved["missingInputs"][0]["field"] == "baseline"
            full = result(await client.call_tool(TEST_PLAN, {"projectId": "collection", "budgetSeconds": 600}))
            assert full["status"] == "partial" and full["data"]["plannedTime"] is None
            assert full["data"]["plan"]["selection"]["ordered_tests"] == []
            assert full["data"]["plan"]["execution"]["commands"][0]["argv"] == ["python", "-m", "pytest"]

    asyncio.run(exercise())


def test_plans_are_returned_when_records_cannot_be_written(tmp_path, monkeypatch):
    code = repo(tmp_path, "code", {"src.py": "def run(): return 1\n",
                                   "test_src.py": "from src import run\ndef test_run(): assert run() > 0\n"})
    config = configuration(tmp_path, monkeypatch, (code,))
    blocked = tmp_path / "blocked"
    blocked.write_text("not a directory")
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(blocked))
    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            return result(await client.call_tool(TEST_PLAN, {"projectId": "code"}))

    planned = asyncio.run(exercise())
    assert planned["status"] == "complete" and planned["data"]["artifactId"] is None


def test_result_limit_includes_compatibility_copy(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    async def oversized(_self, _operation, _inputs):
        return {"status": "conditional", "data": {"p95Ms": 1, "sloLimitRps": 2, "serviceLimitMs": 3,
                "status": "within"}, "assumptions": ["a" * 4000]}

    monkeypatch.setattr(mcp_server.Calculations, "compute", oversized)
    monkeypatch.setattr(mcp_server, "RESULT_LIMIT", 7000)
    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            returned = await client.call_tool(SLO, FIXTURE["slo"]["input"])
            assert returned.isError and returned.content[0].text == "result_too_large"
            assert returned.structuredContent is None

    asyncio.run(exercise())


def test_cancel_reaps_even_when_a_child_ignores_termination(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    pid_file = tmp_path / "pid"
    async def exercise():
        task = asyncio.create_task(mcp_server.run_worker(config, [sys.executable, "-c", """
import os, pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path(sys.argv[1]).write_text(str(os.getpid()))
time.sleep(30)
""", str(pid_file)], {}, 10))
        async with asyncio.timeout(4):
            while not pid_file.exists():
                await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        with pytest.raises(ProcessLookupError):
            mcp_server.os.kill(int(pid_file.read_text()), 0)

    asyncio.run(exercise())
