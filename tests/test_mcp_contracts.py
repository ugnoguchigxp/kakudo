"""Contract compatibility tests for frozen v1 tools, new calculation tools, and system v2 draft mode."""

import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest
from pydantic import AnyUrl

pytest.importorskip("mcp")

from mcp.shared.memory import create_connected_server_and_client_session

from kakudo.constraint_repair import diagnose
from kakudo.constraint_repair.models import ConstraintProblem
from kakudo.mcp import server as mcp_server
from kakudo.mcp.config import load_config
from kakudo.mcp.contracts import (
    CONSTRAINT_CHECK, DESCRIBE_SCHEMA, EFFORT, FERMI, INFORMATION_VALUE,
    SLO, SLO_SCENARIOS, SYSTEM_EFFORT, TEST_PLAN, WORKLOAD,
)


ROOT = Path(__file__).resolve().parents[1]
FROZEN = json.loads(Path(__file__).with_name("fixtures").joinpath("mcp-contracts", "v1-frozen.json").read_text())
V1_FIXTURE = json.loads(Path(__file__).with_name("fixtures").joinpath("kakudo-mcp-v1.json").read_text())


def configuration(tmp_path, monkeypatch, projects=()):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is needed by the calculation workers")
    path = tmp_path / "host.json"
    path.write_text(json.dumps({
        "kakudoRoot": str(ROOT),
        "nodePath": node,
        "projects": [{"id": root.name, "name": root.name, "root": str(root)} for root in projects],
    }))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "records"))
    return load_config(path)


def call_ok(response):
    assert not response.isError, response.content
    assert response.structuredContent == json.loads(response.content[0].text)
    return response.structuredContent


def call_err_json(response):
    assert response.isError, response
    payload = json.loads(response.content[0].text)
    assert payload["reason"] == "invalid_input"
    assert isinstance(payload["fields"], list)
    return payload


def test_frozen_v1_contracts_and_server_invariants(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            tools = {tool.name: tool for tool in (await client.list_tools()).tools}
            # Every published tool exposes schemaVersion.const and valid annotations
            for name, tool in tools.items():
                assert tool.outputSchema["properties"]["schemaVersion"]["const"], f"{name} missing schemaVersion const"
                assert tool.annotations is not None
                assert isinstance(tool.inputSchema, dict) and tool.inputSchema.get("type") == "object"

            # Frozen v1 tools
            for tool_name, spec in FROZEN["frozenV1Tools"].items():
                assert tool_name in tools
                tool = tools[tool_name]
                assert tool.outputSchema["properties"]["schemaVersion"]["const"] == spec["schemaVersion"]
                assert tool.annotations.readOnlyHint is spec["readOnlyHint"]

            # Plain "invalid_input" preserved on v1 tools
            for key, tool_name in (("slo", SLO), ("effort", EFFORT), ("testPlan", TEST_PLAN)):
                err = await client.call_tool(tool_name, V1_FIXTURE["invalid"][key])
                assert err.isError and err.content[0].text == "invalid_input"

            # Verify required data keys on v1 SLO and effort outputs
            slo_out = call_ok(await client.call_tool(SLO, V1_FIXTURE["slo"]["input"]))
            assert set(FROZEN["frozenV1Tools"][SLO]["requiredDataKeys"]) <= set(slo_out["data"])
            effort_out = call_ok(await client.call_tool(EFFORT, V1_FIXTURE["effort"]["input"]))
            assert set(FROZEN["frozenV1Tools"][EFFORT]["requiredDataKeys"]) <= set(effort_out["data"])

            # Verify new tools metadata
            for name, expected_ver in (
                (FERMI, "kakudo.mcp.fermi-estimate.v1"),
                (INFORMATION_VALUE, "kakudo.mcp.information-value.v1"),
                (CONSTRAINT_CHECK, "kakudo.mcp.constraint-check.v1"),
                (SLO_SCENARIOS, "kakudo.mcp.slo-scenarios.v1"),
                (WORKLOAD, "kakudo.mcp.workload-estimate.v1"),
                (DESCRIBE_SCHEMA, "kakudo.mcp.schema-describe.v1"),
            ):
                assert tools[name].annotations.readOnlyHint is True
                assert tools[name].annotations.openWorldHint is False
                assert tools[name].outputSchema["properties"]["schemaVersion"]["const"] == expected_ver

    asyncio.run(exercise())


def test_fermi_estimate_parity_scenarios_and_structured_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    single = FROZEN["fermi"]["validSingle"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            res = call_ok(await client.call_tool(FERMI, single))
            assert res["schemaVersion"] == "kakudo.mcp.fermi-estimate.v1"
            assert res["status"] == "conditional"
            assert res["provenance"]["engine"] == "fermi.v1"
            assert res["provenance"]["trials"] == 5000
            assert res["provenance"]["seed"] == 48151623
            m = res["data"]["methods"][0]
            assert m["central"] == 1_000_000
            assert m["distribution"]["bins"] is None
            assert len(m["sensitivity"]) == 2
            assert res["data"]["methodComparison"] is None
            assert len(res["data"]["scenarios"]) == 1
            sc = res["data"]["scenarios"][0]
            assert sc["id"] == "high_users"
            assert sc["central"] == 2_000_000
            assert sc["ratio"] == pytest.approx(2.0)

            # includeBins + 2-method cross-check
            two_methods = {
                **single,
                "includeBins": True,
                "scenarios": [],
                "methods": [
                    single["methods"][0],
                    {
                        "name": "トップダウン",
                        "assumptions": [
                            {"id": "market", "label": "市場規模", "unit": "円/月", "low": 900_000, "base": 1_200_000, "high": 1_500_000, "kind": "given", "note": "統計"},
                            {"id": "share", "label": "シェア", "unit": "1", "low": 0.8, "base": 0.9, "high": 1.0, "kind": "given", "note": "想定"},
                        ],
                        "steps": [
                            {"id": "rev", "label": "月間売上", "unit": "円/月", "op": "multiply", "inputs": ["market", "share"]},
                        ],
                    },
                ],
            }
            res2 = call_ok(await client.call_tool(FERMI, two_methods))
            assert res2["data"]["methods"][0]["distribution"]["bins"]
            comp = res2["data"]["methodComparison"]
            assert comp is not None
            assert comp["ratio"] == pytest.approx(1.08)
            assert comp["rangesOverlap"] is True

            # Structured error: unit mismatch
            unit_err = call_err_json(await client.call_tool(FERMI, FROZEN["fermi"]["invalidUnit"]))
            assert unit_err["fields"]
            assert unit_err["fields"][0]["code"] == "unit_mismatch"
            assert unit_err["fields"][0]["path"] == "methods.0.steps.0.unit"
            assert unit_err["fields"][0]["expected"] == "円/(月)"
            assert unit_err["fields"][0]["actual"] == "円/年"

            # Structured error: division by zero in range
            div_zero = {
                "scope": "比率",
                "unit": "1",
                "methods": [{
                    "name": "除算テスト",
                    "assumptions": [
                        {"id": "num", "label": "分子", "unit": "件", "low": 10, "base": 20, "high": 30},
                        {"id": "den", "label": "分母", "unit": "件", "low": -1, "base": 2, "high": 5},
                    ],
                    "steps": [
                        {"id": "ratio", "label": "割合", "unit": "1", "op": "divide", "inputs": ["num", "den"]},
                    ],
                }],
            }
            div_err = call_err_json(await client.call_tool(FERMI, div_zero))
            assert div_err["fields"][0]["code"] == "division_by_zero_range"

            # Structured error: unknown scenario override assumption ID
            bad_override = {
                **single,
                "scenarios": [{"id": "bad", "label": "不正", "overrides": {"missing_id": {"low": 1, "base": 2, "high": 3}}}],
            }
            ov_err = call_err_json(await client.call_tool(FERMI, bad_override))
            assert ov_err["fields"][0]["code"] == "unknown_assumption"
            assert ov_err["fields"][0]["path"] == "scenarios.0.overrides.missing_id"

            return res["data"]["methods"][0]

    actual = asyncio.run(exercise())

    # Direct engine parity check
    ref_raw = subprocess.run(
        [
            config.node, "-e",
            """
            const fermi = require('./src/kakudo/js/estimation/fermi.js');
            const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
            const out = fermi.evaluate({ scope: input.scope, unit: input.unit, methods: input.methods, checks: [] });
            const { p10, p50, p90 } = out.methods[0].distribution;
            process.stdout.write(JSON.stringify({ central: out.methods[0].value, p10, p50, p90 }));
            """,
        ],
        cwd=ROOT, text=True, input=json.dumps(single), capture_output=True, check=True,
    )
    ref = json.loads(ref_raw.stdout)
    assert actual["central"] == ref["central"]
    assert actual["distribution"]["p10"] == pytest.approx(ref["p10"])
    assert actual["distribution"]["p50"] == pytest.approx(ref["p50"])
    assert actual["distribution"]["p90"] == pytest.approx(ref["p90"])


def test_information_value_parity_and_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    valid = FROZEN["informationValue"]["valid"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            res = call_ok(await client.call_tool(INFORMATION_VALUE, valid))
            assert res["schemaVersion"] == "kakudo.mcp.information-value.v1"
            assert res["status"] == "conditional"
            assert res["provenance"]["engine"] == "information-value.v1"
            data = res["data"]
            assert data["baseline"]["recommendedActionId"] in ("build", "buy")
            assert data["baseline"]["evpi"] == pytest.approx(48.0)
            by_id = {s["id"]: s for s in data["studies"]}
            assert by_id["poc"]["status"] == "ready"
            assert by_id["slow_audit"]["status"] == "late"
            assert by_id["poc"]["evsi"] > 0
            assert len(by_id["poc"]["branches"]) == 2
            assert data["recommendation"]["kind"] == "study"
            assert data["recommendation"]["studyId"] == "poc"

            # Structured error: prior probability sum != 1
            bad_prior = {
                **valid,
                "states": [
                    {**valid["states"][0], "probability": 0.5},
                    {**valid["states"][1], "probability": 0.2},
                ],
            }
            p_err = call_err_json(await client.call_tool(INFORMATION_VALUE, bad_prior))
            assert "sum to 1" in p_err["message"]

            # Structured error: likelihood row sum != 1
            bad_like = {
                **valid,
                "studies": [{
                    **valid["studies"][0],
                    "likelihoods": [[0.5, 0.2], [0.2, 0.8]],
                }],
            }
            l_err = call_err_json(await client.call_tool(INFORMATION_VALUE, bad_like))
            assert "sum to 1" in l_err["message"]

            return data

    actual = asyncio.run(exercise())

    # Direct engine parity check
    ref_raw = subprocess.run(
        [
            config.node, "-e",
            """
            const planner = require('./src/kakudo/js/information-value/plan.js');
            const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
            const plan = {
              schema_version: planner.VERSION, title: input.title, unit: input.unit, scope: '',
              priorBasis: input.priorBasis, deadlineDays: input.deadlineDays, budget: input.budget,
              source: null, actions: input.actions, states: input.states,
              studies: input.studies.map(s => ({ ...s, group: s.group || s.id })),
              excluded: [], checks: [], observations: [],
            };
            const a = planner.analyze(plan);
            const poc = a.studies.find(s => s.study.id === 'poc');
            process.stdout.write(JSON.stringify({
              evpi: a.current.evpi, currentCost: a.current.currentCost,
              pocEvsi: poc.evsi, pocNet: poc.net, policyTotal: a.policy.total,
            }));
            """,
        ],
        cwd=ROOT, text=True, input=json.dumps(valid), capture_output=True, check=True,
    )
    ref = json.loads(ref_raw.stdout)
    assert actual["baseline"]["evpi"] == pytest.approx(ref["evpi"])
    assert actual["baseline"]["expectedCost"] == pytest.approx(ref["currentCost"])
    poc_actual = next(s for s in actual["studies"] if s["id"] == "poc")
    assert poc_actual["evsi"] == pytest.approx(ref["pocEvsi"])
    assert poc_actual["netBenefit"] == pytest.approx(ref["pocNet"])
    assert actual["recommendation"]["expectedTotalCost"] == pytest.approx(ref["policyTotal"])


def test_system_estimate_v2_draft_mode_and_structured_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    minimal = FROZEN["systemDraft"]["minimal"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            # Minimal draft (no tests)
            res1 = call_ok(await client.call_tool(SYSTEM_EFFORT, minimal))
            res2 = call_ok(await client.call_tool(SYSTEM_EFFORT, minimal))
            assert res1["schemaVersion"] == "kakudo.mcp.system-estimate.v2"
            assert res1["data"]["versionId"] == res2["data"]["versionId"]
            assert res1["data"]["detailRef"] == res2["data"]["detailRef"]
            assert res1["data"]["feasible"] is False
            assert res1["data"]["hours"] == 6
            assert res1["data"]["cost"] > 36000
            assert res1["provenance"]["inputs"]["mode"] == "draft"
            assert "draft" not in res1["provenance"]["inputs"]
            assert "snapshot" not in res1["provenance"]["inputs"]

            # Full draft with tests, pricing override, and question/answer
            full = {
                "schemaVersion": 2,
                "draft": {
                    **minimal["draft"],
                    "sourceText": "在庫一覧をCSV出力する。",
                    "pricing": {
                        "roles": {"engineer": {"rate": 8000, "dailyHours": 8, "slots": 1}},
                        "tokenMultiplier": {"low": 2, "base": 2, "high": 2},
                    },
                    "requirements": [
                        {"label": "CSV出力", "acceptance": "在庫一覧とCSV明細が一致する", "quote": "在庫一覧をCSV出力する"},
                    ],
                    "tests": [
                        {
                            "label": "CSV出力試験",
                            "method": "件数照合",
                            "cases": {"low": 2, "base": 2, "high": 2},
                            "preparationHours": {"low": 1, "base": 1, "high": 1},
                            "executionHoursPerCase": {"low": 0.5, "base": 0.5, "high": 0.5},
                            "mandatory": [{"label": "件数一致", "expected": "件数が一致"}],
                            "requirementNumbers": [1],
                        }
                    ],
                    "questions": [
                        {
                            "label": "文字コード指定",
                            "impact": "SJIS変換の追加工数",
                            "baseline": "UTF-8のみ",
                            "alternative": "SJISも対応",
                            "stage": "build",
                            "extraHours": 4,
                        }
                    ],
                    "answers": {"question_1": "alternative"},
                },
            }
            res_full = call_ok(await client.call_tool(SYSTEM_EFFORT, full))
            assert res_full["data"]["feasible"] is True
            assert res_full["data"]["days"] is not None
            assert res_full["data"]["finish"] is not None
            # 6 (build) + 4 (question extra) + 1 (prep) + 2*0.5 (run) = 12 hours
            assert res_full["data"]["hours"] == 12

            # Structured error: quote not in sourceText
            bad_quote = {
                "schemaVersion": 2,
                "draft": {
                    **minimal["draft"],
                    "requirements": [
                        {"label": "CSV出力", "acceptance": "一致する", "quote": "存在しない引用文"},
                    ],
                },
            }
            q_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, bad_quote))
            assert q_err["fields"][0]["code"] == "quote_not_found"
            assert q_err["fields"][0]["path"] == "draft.requirements.0.quote"

            # Structured error: invalid requirementNumbers
            bad_ref = {
                "schemaVersion": 2,
                "draft": {
                    **minimal["draft"],
                    "work": [{**minimal["draft"]["work"][0], "requirementNumbers": [9]}],
                },
            }
            r_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, bad_ref))
            assert r_err["fields"][0]["code"] == "invalid_reference"
            assert r_err["fields"][0]["path"] == "draft.work.0.requirementNumbers"

            # Structured error: Pydantic validation (two sources)
            two_sources = {
                "schemaVersion": 2,
                "bundle": {"schemaVersion": 2},
                "draft": minimal["draft"],
            }
            s_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, two_sources))
            assert "exactly one" in s_err["message"]

            # Structured error: invalid bundle detail preserved
            bad_bundle = {"schemaVersion": 2, "bundle": {"schemaVersion": 2}}
            b_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, bad_bundle))
            assert b_err["message"] and b_err["message"] != "invalid_input"

    asyncio.run(exercise())


def test_constraint_check_parity_overrides_and_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    conflict_input = FROZEN["phase2"]["constraintConflict"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            # Conflict with optimal repair
            res = call_ok(await client.call_tool(CONSTRAINT_CHECK, conflict_input))
            assert res["schemaVersion"] == "kakudo.mcp.constraint-check.v1"
            assert res["status"] == "complete"
            assert res["provenance"]["engine"] == "constraint-repair.v1"
            data = res["data"]
            assert data["diagnosisStatus"] == "conflict"
            assert data["proof"] == "UNSAT"
            assert data["repair"]["status"] == "optimal"
            assert data["repair"]["cost"] == 50000
            assert data["repair"]["changes"][0]["to"] == 150000

            # Hard override forces escalation
            esc = call_ok(await client.call_tool(CONSTRAINT_CHECK, {**conflict_input, "hardOverrides": ["R01"]}))
            assert esc["data"]["diagnosisStatus"] == "escalation_required"
            assert esc["data"]["repair"] is None

            # Consistent problem
            consistent = {
                "problem": {
                    "version": 1,
                    "cost_unit": "円",
                    "variables": [{"id": "x", "unit": "件", "min": 0, "max": 100}],
                    "requirements": [
                        {"id": "A", "statement": "x <= 10", "class": "hard",
                         "bound": {"variable": "x", "operator": "<=", "value": 10}},
                        {"id": "B", "statement": "x >= 5", "class": "hard",
                         "bound": {"variable": "x", "operator": ">=", "value": 5}},
                    ],
                }
            }
            ok_res = call_ok(await client.call_tool(CONSTRAINT_CHECK, consistent))
            assert ok_res["data"]["diagnosisStatus"] == "consistent"
            assert ok_res["data"]["proof"] == "SAT"

            # Structured error: unknown hardOverrides ID
            bad = call_err_json(await client.call_tool(CONSTRAINT_CHECK, {**conflict_input, "hardOverrides": ["MISSING"]}))
            assert "MISSING" in bad["message"]

            return data

    actual = asyncio.run(exercise())
    ref = diagnose(ConstraintProblem.model_validate(conflict_input["problem"]))
    assert actual["diagnosisStatus"] == ref["status"]
    assert actual["repair"]["cost"] == ref["repair"]["cost"]
    assert actual["conflicts"] == ref["conflicts"]


def test_slo_scenarios_workload_interop_and_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    slo_input = FROZEN["phase2"]["sloScenarios"]
    workload_input = FROZEN["phase2"]["workloadSynthetic"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            # Analytical scenarios + minWorkers + serviceMsRange
            res = call_ok(await client.call_tool(SLO_SCENARIOS, slo_input))
            assert res["schemaVersion"] == "kakudo.mcp.slo-scenarios.v1"
            assert res["provenance"]["engine"] == "slo.v2"
            data = res["data"]
            assert data["mode"] == "analytical"
            assert data["baseline"]["status"] == "within"
            assert data["baseline"]["minWorkersForSlo"] == 2
            assert len(data["serviceRange"]) == 3
            by_id = {sc["id"]: sc for sc in data["scenarios"]}
            assert by_id["w3"]["p95DeltaMs"] < 0
            assert by_id["w3"]["sloLimitDeltaRps"] > 0
            assert by_id["unattainable"]["metrics"]["status"] == "unattainable"
            assert by_id["unattainable"]["metrics"]["minWorkersForSlo"] is None

            # Workload synthetic mode with includeProfile=True -> pipe into slo_scenarios
            wl = call_ok(await client.call_tool(WORKLOAD, workload_input))
            assert wl["schemaVersion"] == "kakudo.mcp.workload-estimate.v1"
            assert wl["provenance"]["engine"] == "workload.v1"
            assert wl["data"]["source"] == "synthetic"
            assert wl["data"]["estimates"]["peak_rps"]["p50"] > 0
            profile = wl["data"]["workloadProfile"]
            assert profile is not None and profile["schema_version"] == "kakudo.workload-profile.v1"
            assert profile["trials"] == []

            piped = call_ok(await client.call_tool(SLO_SCENARIOS, {
                "workloadProfile": profile,
                "baseline": {"workers": 2, "targetMs": 300},
                "scenarios": [{"id": "w3", "label": "3台", "workers": 3}],
            }))
            assert piped["data"]["mode"] == "workload_profile"
            assert piped["data"]["baseline"] is not None
            assert piped["provenance"]["inputs"]["workloadProfile"]["schema_version"] == "kakudo.workload-profile.v1"
            assert "estimates" not in piped["provenance"]["inputs"]["workloadProfile"]

            # Structured errors
            bad_limit = call_err_json(await client.call_tool(WORKLOAD, {
                **workload_input,
                "limits": {"nonexistent_key": {"low": 1, "base": 2, "high": 3}},
            }))
            assert bad_limit["fields"][0]["code"] == "unknown_limit"
            assert bad_limit["fields"][0]["path"] == "limits.nonexistent_key"

            bad_profile = call_err_json(await client.call_tool(SLO_SCENARIOS, {
                "workloadProfile": {"schema_version": "wrong.v0"},
                "baseline": {"workers": 2, "targetMs": 300},
            }))
            assert "kakudo.workload-profile.v1" in bad_profile["message"]

            both_sources = call_err_json(await client.call_tool(WORKLOAD, {
                **workload_input,
                "projectId": "sample",
            }))
            assert "not both" in both_sources["message"]

    asyncio.run(exercise())


@pytest.mark.skipif(os.name != "posix", reason="Project scanner uses POSIX directory handles")
def test_workload_project_scan_and_needs_input(tmp_path, monkeypatch):
    project_dir = tmp_path / "svc"
    project_dir.mkdir()
    (project_dir / "api.py").write_text(
        "from fastapi import FastAPI\n"
        "app = FastAPI()\n"
        "@app.get('/items')\n"
        "def list_items():\n"
        "    return []\n",
        encoding="utf-8",
    )
    config_empty = configuration(tmp_path, monkeypatch)
    config_with_proj = configuration(tmp_path, monkeypatch, (project_dir,))

    async def exercise_empty():
        async with create_connected_server_and_client_session(mcp_server.create_server(config_empty)) as client:
            res = call_ok(await client.call_tool(WORKLOAD, {}))
            assert res["status"] == "needs_input" and res["data"] is None
            assert res["missingInputs"][0]["field"] == "projectId"

    async def exercise_scan():
        async with create_connected_server_and_client_session(mcp_server.create_server(config_with_proj)) as client:
            res = call_ok(await client.call_tool(WORKLOAD, {"projectId": "svc", "trials": 200}))
            assert res["data"]["source"] == "project_scan"
            assert res["data"]["apiCount"] == 1
            assert res["data"]["estimates"]["peak_rps"]["p50"] > 0

            bad_src = call_err_json(await client.call_tool(WORKLOAD, {"projectId": "svc", "source": "no_such_dir"}))
            assert bad_src["fields"][0]["code"] == "invalid_source"

    asyncio.run(exercise_empty())
    asyncio.run(exercise_scan())


def test_describe_schema_matches_resources_and_errors(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            resource = json.loads((await client.read_resource(AnyUrl("kakudo://rfp/update-schema"))).contents[0].text)
            tool_res = call_ok(await client.call_tool(DESCRIBE_SCHEMA, {"target": "rfp_update"}))
            assert tool_res["schemaVersion"] == "kakudo.mcp.schema-describe.v1"
            assert tool_res["status"] == "complete"
            assert tool_res["provenance"]["engine"] == "schema-registry.v1"
            assert set(tool_res["data"]["jsonSchema"]["properties"]) == set(resource["properties"])
            assert "ObservationCheck" in tool_res["data"]["availableDefinitions"]

            obs = call_ok(await client.call_tool(DESCRIBE_SCHEMA, {
                "target": "rfp_update",
                "definition": "ObservationCheck",
            }))
            assert obs["data"]["jsonSchema"] == resource["$defs"]["ObservationCheck"]

            draft = call_ok(await client.call_tool(DESCRIBE_SCHEMA, {"target": "system_v2_draft"}))
            assert {"title", "scope", "startDate", "requirements", "work"} <= set(draft["data"]["jsonSchema"]["properties"])

            prob = call_ok(await client.call_tool(DESCRIBE_SCHEMA, {"target": "problem_update"}))
            assert {"goals", "hypotheses", "checks"} <= set(prob["data"]["jsonSchema"]["properties"])

            bad_def = call_err_json(await client.call_tool(DESCRIBE_SCHEMA, {
                "target": "rfp_update",
                "definition": "NoSuchDefinition",
            }))
            assert bad_def["fields"][0]["code"] == "unknown_definition"
            assert bad_def["fields"][0]["path"] == "definition"

    asyncio.run(exercise())


def test_review_regressions_status_limits_empirical_and_draft_checks(tmp_path, monkeypatch):
    config = configuration(tmp_path, monkeypatch)
    minimal = FROZEN["systemDraft"]["minimal"]

    async def exercise():
        async with create_connected_server_and_client_session(mcp_server.create_server(config)) as client:
            # 1. Fermi status: all-given fixed -> complete; all-given ranged -> conditional
            base_fermi = {
                "scope": "売上",
                "unit": "円/月",
                "methods": [{
                    "name": "確定",
                    "assumptions": [
                        {"id": "a", "label": "件数", "unit": "件/月", "low": 100, "base": 100, "high": 100, "kind": "given", "note": "確定"},
                        {"id": "b", "label": "単価", "unit": "円/件", "low": 500, "base": 500, "high": 500, "kind": "given", "note": "確定"},
                    ],
                    "steps": [{"id": "s", "label": "売上", "unit": "円/月", "op": "multiply", "inputs": ["a", "b"]}],
                }],
            }
            fixed_res = call_ok(await client.call_tool(FERMI, base_fermi))
            assert fixed_res["status"] == "complete"
            ranged_fermi = {
                **base_fermi,
                "methods": [{
                    **base_fermi["methods"][0],
                    "assumptions": [
                        {"id": "a", "label": "件数", "unit": "件/月", "low": 80, "base": 100, "high": 120, "kind": "given", "note": "実績レンジ"},
                        base_fermi["methods"][0]["assumptions"][1],
                    ],
                }],
            }
            ranged_res = call_ok(await client.call_tool(FERMI, ranged_fermi))
            assert ranged_res["status"] == "conditional"

            # 2. SLO analytical without baseline + empirical workloadProfile multi-scenario
            no_base = call_ok(await client.call_tool(SLO_SCENARIOS, {
                "scenarios": [
                    {"id": "s1", "label": "軽負荷", "arrivalRps": 0, "workers": 1, "serviceMs": 40, "targetMs": 300},
                    {"id": "s2", "label": "過負荷", "arrivalRps": 1000, "workers": 2, "serviceMs": 1000, "targetMs": 300},
                ],
            }))
            assert no_base["data"]["baseline"] is None
            assert no_base["data"]["scenarios"][0]["metrics"]["minWorkersForSlo"] == 1
            assert no_base["data"]["scenarios"][1]["metrics"]["minWorkersForSlo"] is None

            empirical_profile = {
                "schema_version": "kakudo.workload-profile.v1",
                "name": "emp-api",
                "peakRps": 20,
                "elapsedSecondsPerRequest": {"low": 0.02, "base": 0.04, "high": 0.08},
                "simulation": {
                    "seed": 42,
                    "api_mix": [{"id": "p1:1", "label": "GET /x", "share": 1}],
                    "api_latency": [{
                        "route": "p1:1",
                        "distributions": [{"input_items": None, "bins": [{"ms": 20, "count": 50}, {"ms": 60, "count": 50}]}],
                    }],
                },
            }
            emp_res = call_ok(await client.call_tool(SLO_SCENARIOS, {
                "workloadProfile": empirical_profile,
                "baseline": {"workers": 2, "targetMs": 300},
                "scenarios": [
                    {"id": "w3", "label": "3台", "workers": 3},
                    {"id": "w4", "label": "4台", "workers": 4},
                ],
            }))
            assert emp_res["data"]["mode"] == "workload_profile"
            assert emp_res["data"]["baseline"]["minWorkersForSlo"] is not None
            assert len(emp_res["data"]["scenarios"]) == 2

            # Missing peakRps/serviceMs in profile keeps baseline=None and rejects incomplete scenario cleanly
            incomplete_profile = {"schema_version": "kakudo.workload-profile.v1", "name": "empty"}
            inc_res = call_ok(await client.call_tool(SLO_SCENARIOS, {
                "workloadProfile": incomplete_profile,
                "baseline": {"workers": 2, "targetMs": 300},
            }))
            assert inc_res["status"] == "partial" and inc_res["data"]["baseline"] is None
            inc_sc_err = call_err_json(await client.call_tool(SLO_SCENARIOS, {
                "workloadProfile": incomplete_profile,
                "baseline": {"workers": 2, "targetMs": 300},
                "scenarios": [{"id": "s1", "label": "不足", "workers": 3}],
            }))
            assert inc_sc_err["fields"][0]["code"] == "missing_required"

            # 3. Draft checks: cyclic dependency, duplicate mandatory, invalid asOf, cap field
            cyclic = {
                "schemaVersion": 2,
                "draft": {
                    **minimal["draft"],
                    "work": [
                        {**minimal["draft"]["work"][0], "label": "A", "dependsOn": [2]},
                        {**minimal["draft"]["work"][0], "label": "B", "dependsOn": [1]},
                    ],
                },
            }
            cyc_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, cyclic))
            assert cyc_err["fields"][0]["code"] == "cyclic_dependency"

            dup_mand = {
                "schemaVersion": 2,
                "draft": {
                    **minimal["draft"],
                    "tests": [{
                        "label": "試験",
                        "method": "照合",
                        "cases": {"low": 2, "base": 2, "high": 2},
                        "preparationHours": {"low": 1, "base": 1, "high": 1},
                        "executionHoursPerCase": {"low": 0.5, "base": 0.5, "high": 0.5},
                        "mandatory": [
                            {"label": "同じラベル", "expected": "OK"},
                            {"label": "同じラベル", "expected": "OK"},
                        ],
                    }],
                },
            }
            dup_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, dup_mand))
            assert dup_err["fields"][0]["code"] == "duplicate_mandatory"

            bad_as_of = {
                "schemaVersion": 2,
                "draft": {**minimal["draft"], "asOf": "2026-12-21T00:00:00+09:00"},
            }
            asof_err = call_err_json(await client.call_tool(SYSTEM_EFFORT, bad_as_of))
            assert asof_err["fields"][0]["path"] == "draft.asOf"

            with_cap = {
                "schemaVersion": 2,
                "draft": {**minimal["draft"], "cap": 100000},
            }
            cap_res = call_ok(await client.call_tool(SYSTEM_EFFORT, with_cap))
            assert "提示価格未設定" in cap_res["data"]["reasons"]

            # 4. Structured input size limit & result_too_large on new tools (v1 stays plain)
            oversized_in = {**base_fermi, "scope": "x" * 70000}
            in_err = call_err_json(await client.call_tool(FERMI, oversized_in))
            assert "exceeds limit" in in_err["message"]

            plain_in_err = await client.call_tool(SLO, {"arrivalRps": 1, "workers": 1, "serviceMs": 1, "targetMs": 1, "pad": "x" * 70000})
            assert plain_in_err.isError and plain_in_err.content[0].text == "invalid_input"

            monkeypatch.setattr(mcp_server, "RESULT_LIMIT", 50)
            out_err = await client.call_tool(FERMI, base_fermi)
            assert out_err.isError
            parsed_out_err = json.loads(out_err.content[0].text)
            assert parsed_out_err["reason"] == "result_too_large"

            plain_out_err = await client.call_tool(SLO, V1_FIXTURE["slo"]["input"])
            assert plain_out_err.isError and plain_out_err.content[0].text == "result_too_large"

    asyncio.run(exercise())
