"""Exercise the published problem tools through the MCP handlers in process."""

import asyncio
from datetime import UTC, datetime
import json
from pathlib import Path
import shutil
from uuid import uuid4

import pytest

pytest.importorskip("mcp")

from mcp import types

from kakudo.mcp.server import create_server
from kakudo.mcp.config import load_config
from kakudo.problem.service import ProblemStore

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples/workflow-delay"
CONCERN = "受注処理が遅い。連携を速くするとよいか。"
CONFIRMATION = '17時までに出荷指示を出す。承認を維持する。\n{"value":true,"unit":"boolean"}'


def id_():
    return str(uuid4())


def doc(label, text):
    return {"kind": "text", "label": label, "text": text}


def cite(source, line=1):
    return {"document_version_id": source["document_version_id"], "start_line": line, "end_line": line}


class Tools:
    def __init__(self, path):
        self.config_path = path
        self.config = load_config(path)
        self.handlers = create_server(self.config, clock=lambda: datetime(2026, 12, 11, tzinfo=UTC)).request_handlers

    async def raw(self, name, arguments):
        request = types.CallToolRequest(params=types.CallToolRequestParams(name=name, arguments=arguments))
        return (await self.handlers[types.CallToolRequest](request)).root

    async def call(self, operation, **arguments):
        result = await self.raw(f"kakudo_problem_{operation}", arguments)
        assert not result.isError, result.content
        assert json.loads(result.content[0].text) == result.structuredContent
        assert result.structuredContent["schemaVersion"] == "kakudo.mcp.problem.v1"
        return result.structuredContent

    async def create(self, request_id=None):
        response = await self.call("create", name="受注から出荷指示", concern=doc("相談", CONCERN),
                                   request_id=request_id or id_())
        assert response["status"] == "complete"
        return response["data"]

    async def update(self, case, request_id=None, **changes):
        return await self.call("update", case_id=case["case_id"], base_case_version_id=case["case_version_id"],
                               request_id=request_id or id_(), changes_json=json.dumps(changes, ensure_ascii=False))

    async def advance(self, case, **changes):
        response = await self.update(case, **changes)
        assert response["status"] == "complete", response
        return response["data"]

    async def check(self, case, check_id):
        return await self.call("check", case_id=case["case_id"], case_version_id=case["case_version_id"],
                               check_id=check_id, request_id=id_())

    async def compare(self, case, workflow_check_id="timeline", **selection):
        return await self.call("compare", case_id=case["case_id"], case_version_id=case["case_version_id"],
                               workflow_check_id=workflow_check_id, request_id=id_(), **selection)


@pytest.fixture
def tools(tmp_path, monkeypatch):
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "records"))
    path = tmp_path / "host.json"
    path.write_text(json.dumps({"kakudoRoot": str(ROOT), "nodePath": shutil.which("node")}))
    return Tools(path)


def option(name, stage, interval, low=1200):
    return {"id": name, "statement": f"{stage}の短縮を試す", "hypothesis_ids": [name],
            "trial_acceptance": "承認を保ち、締切超過と差し戻し件数を記録する。",
            "reduction": {"stage": stage, "interval": interval, "low_seconds": low, "high_seconds": 1500,
                          "basis": "試作できる幅として置いた仮定", "question_id": "trial-capacity"}}


async def setup_case(tools, log, *, low=1200, confirmation=CONFIRMATION):
    case = await tools.advance(await tools.create(), documents=[
        {"document": doc("現場ログ", log)},
        {"document": doc("責任者の回答", confirmation)},
    ])
    workflow, answer = case["documents"]
    case = await tools.advance(case, goal_id="deadline", goals=[{
        "id": "deadline", "question": "締切超過を減らすため、どこを先に試すか",
        "metric": "late_cases", "required_checks": ["approval_file"], "confirmation": cite(answer),
    }], hypotheses=[
        {"id": "approval", "statement": "承認待ちが締切に影響する", "refuted_if": "短縮しても超過が残る"},
        {"id": "integration", "statement": "連携の処理時間が締切に影響する", "refuted_if": "短縮しても超過が残る"},
        {"id": "other", "statement": "その他の区間も候補に残す", "unknown_other": True},
    ], questions=[{"id": "trial-capacity", "question": "業務を保ったまま短縮できる時間は何分か", "confirm_with": "業務責任者"}],
        options=[option("approval", "approval", "waiting", low), option("integration", "integration", "processing")],
        checks=[{"id": "timeline", "operation": "workflow", "document_id": workflow["document_id"],
                 "stages": ["approval", "integration"]},
                {"id": "approval_file", "operation": "observation", "source": cite(answer, 2),
                 "method": "業務責任者が記録した承認維持条件を読み取る。", "unit": "boolean", "target": True,
                 "relation": "eq"}])
    return case, workflow, answer


@pytest.mark.parametrize("file, preferred", [("approval.csv", "approval"), ("integration.csv", "integration"),
                                             ("missing-start.csv", None)])
def test_same_consultation_leads_to_evidence_dependent_trials(tools, file, preferred):
    async def exercise():
        log = (EXAMPLES / file).read_text()
        case, workflow, _ = await setup_case(tools, log)
        check = await tools.check(case, "timeline")
        assert check["provenance"]["document_version_ids"] == [workflow["document_version_id"]]
        observed = await tools.check(case, "approval_file")
        assert observed["data"]["verdict"] == "verified"
        report = await tools.compare(case)
        assert report["data"]["preferred_trial_id"] == preferred
        traces = await tools.call("read", case_id=case["case_id"], execution_id=check["data"]["execution_id"])
        assert traces["data"]["result"]["data"]["summary"]["observed_late_cases"] == 1
        if preferred is None:
            assert report["status"] == "conditional"
            assert report["data"]["compared_cases"] == 1 and report["data"]["excluded_cases"] == 1
            assert report["missingInputs"][0]["diagnostic_counts"] == {"timestamp_missing": 1}
        else:
            assert report["status"] == "complete" and report["data"]["baseline"] == 1
            assert {item["option_id"]: item["projection"]["metric_range"]["worst"]
                    for item in report["data"]["options"]}[preferred] == 0

    asyncio.run(exercise())


def test_additional_observation_updates_only_dependent_checks_and_decision(tools):
    async def exercise():
        first, workflow, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        measured = await tools.check(first, "timeline")
        approval = await tools.check(first, "approval_file")
        old = (await tools.compare(first))["data"]
        assert old["preferred_trial_id"] == "approval"
        recorded = await tools.advance(first, decisions=[{
            "id": "first-trial", "statement": "承認待ち短縮を試す", "comparison_id": old["comparison_id"],
            "option_id": "approval", "citation": cite(answer),
        }])
        assert recorded["reassessments"] == []
        revised = await tools.advance(recorded, documents=[{
            "document_id": workflow["document_id"], "document": doc("時刻補正後のログ", (EXAMPLES / "integration.csv").read_text()),
        }])
        assert revised["recheck_ids"] == ["timeline"]
        assert revised["reused_executions"] == {"approval_file": approval["data"]["execution_id"]}
        review, = revised["reassessments"]
        assert review["decision_id"] == "first-trial" and review["changed_check_ids"] == ["timeline"]

        resumed = Tools(tools.config_path)
        current = await resumed.call("read", case_id=first["case_id"])
        assert current["data"]["case_version_id"] == revised["case_version_id"]
        assert current["data"]["last_comparison_id"] == old["comparison_id"]
        check = await resumed.check(revised, "timeline")
        assert check["data"]["execution_id"] != measured["data"]["execution_id"]
        new = (await resumed.compare(revised))["data"]
        assert new["preferred_trial_id"] == "integration" and new["promotion"] == "current"
        historic = await resumed.call("read", case_id=first["case_id"], comparison_id=old["comparison_id"])
        assert historic["data"]["result"]["data"]["preferred_trial_id"] == "approval"
        source = await resumed.call("read_source", case_id=first["case_id"],
                                    document_version_id=workflow["document_version_id"], start_line=2, end_line=2)
        assert source["data"]["text"] == (EXAMPLES / "approval.csv").read_text().splitlines(keepends=True)[1]
        observed = await resumed.call("read", case_id=first["case_id"], execution_id=measured["data"]["execution_id"],
                                      cursor=0, max_bytes=80)
        assert observed["data"]["next_cursor"] is not None
        assert (await resumed.call("read", case_id=first["case_id"]))["data"]["current_comparison_id"] == new["comparison_id"]
        replacement = await resumed.advance(revised, decisions=[{
            "id": "later-trial", "supersedes": "first-trial", "comparison_id": new["comparison_id"],
            "option_id": "integration", "citation": cite(answer), "statement": "連携処理を先に試す",
        }])
        assert replacement["reassessments"] == []

    asyncio.run(exercise())


def test_a_new_trial_cannot_use_a_comparison_whose_evidence_changed(tools):
    async def exercise():
        first, workflow, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        comparison = (await tools.compare(first))["data"]
        trial = {"id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": comparison["comparison_id"],
                 "option_id": "approval", "citation": cite(answer)}
        documents = [{"document_id": workflow["document_id"],
                      "document": doc("訂正したログ", (EXAMPLES / "integration.csv").read_text())}]
        blocked = await tools.update(first, documents=documents, decisions=[trial])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "comparison_requires_refresh"
        assert blocked["data"]["comparison_id"] == comparison["comparison_id"]
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["case_version_id"] == first["case_version_id"]
        assert current["state"]["documents"][workflow["document_id"]] == workflow
        assert not current["state"]["decisions"]

        revised = await tools.advance(first, documents=documents)
        await tools.check(revised, "timeline")
        blocked = await tools.update(revised, decisions=[trial])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "comparison_requires_refresh"

    asyncio.run(exercise())


def test_comparison_survives_unrelated_updates_and_tracks_the_decision_source(tools):
    async def exercise():
        first, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        comparison = (await tools.compare(first))["data"]
        noted = await tools.advance(first, documents=[{"document": doc("試行の承認", "承認待ちの短縮を試してよい。")}])
        source, = noted["documents"]
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["comparison_status"] == "current"
        assert current["current_comparison_id"] == comparison["comparison_id"]
        trial = {"id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": comparison["comparison_id"],
                 "option_id": "approval", "citation": cite(source)}
        recorded = await tools.advance(noted, decisions=[trial])
        assert recorded["reassessments"] == []
        revised = await tools.advance(recorded, documents=[{"document_id": source["document_id"],
                                              "document": doc("試行の承認の訂正", "試行の承認を取り消す。")}])
        issue, = revised["reassessments"]
        assert issue["decision_id"] == "trial" and issue["reason"] == "decision_source_replaced"
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["current_comparison_id"] == comparison["comparison_id"]
        assert current["reassessments"] == [issue]
        blocked = await tools.update(revised, decisions=[{**trial, "id": "again"}])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "decision_source_replaced"

    asyncio.run(exercise())


def test_range_and_observation_guard(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text(), low=0)
        await tools.check(first, "timeline")
        pending = await tools.compare(first)
        assert pending["status"] == "conditional"
        assert pending["missingInputs"][0]["reason"] == "required_check_missing"
        await tools.check(first, "approval_file")
        compared = await tools.compare(first)
        assert compared["data"]["preferred_trial_id"] is None
        boundary, = compared["data"]["important_inputs"]
        assert boundary["option_id"] == "approval" and boundary["minimum_reduction_seconds"] == 1080
        assert (boundary["other_reduction_low_seconds"], boundary["other_reduction_high_seconds"]) == (1200, 1500)
        single = await tools.compare(first, option_ids=["approval"])
        first_improvement, = single["data"]["important_inputs"]
        assert first_improvement["other_option_id"] is None
        assert first_improvement["minimum_reduction_seconds"] == 1080
        revised = await tools.advance(first, documents=[{"document_id": answer["document_id"],
            "document": doc("責任者の訂正", CONFIRMATION.replace('true', 'false'))}])
        assert revised["recheck_ids"] == ["approval_file"]
        assert (await tools.check(revised, "approval_file"))["data"]["verdict"] == "needs_input"
        result = await tools.compare(revised)
        assert result["data"]["preferred_trial_id"] is None
        fresh, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text(),
                                       confirmation=CONFIRMATION.replace('true', 'false'))
        await tools.check(fresh, "timeline")
        assert (await tools.check(fresh, "approval_file"))["data"]["verdict"] == "failed"
        result = await tools.compare(fresh)
        assert {item["status"] for item in result["data"]["options"]} == {"excluded"}

    asyncio.run(exercise())


def test_questions_omit_crossings_between_options_that_cannot_be_best(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        small_wait = option("approval", "approval", "waiting", low=1)
        small_wait["reduction"]["high_seconds"] = 4
        small_processing = option("integration", "integration", "processing", low=1)
        small_processing["reduction"]["high_seconds"] = 3
        fixed_wait = {**small_wait, "id": "known", "reduction": {
            **small_wait["reduction"], "low_seconds": 20, "high_seconds": 20,
        }}
        case = await tools.advance(first, goal_id="elapsed", goals=[{
            "id": "elapsed", "question": "経過時間をどこから短くするか", "metric": "elapsed_seconds",
            "required_checks": ["approval_file"], "confirmation": cite(answer),
        }], options=[small_wait, small_processing, fixed_wait])
        await tools.check(case, "timeline")
        await tools.check(case, "approval_file")
        compared = (await tools.compare(case))["data"]
        assert compared["preferred_trial_id"] == "known"
        assert compared["boundaries"]
        assert compared["important_inputs"] == []

    asyncio.run(exercise())


def test_case_reads_summaries_and_comparison_loads_only_the_selected_workflow(tools, monkeypatch):
    loaded = []
    record_text = ProblemStore.record_text
    executions = ProblemStore.executions

    def read_record(store, case_id, record_id, kind):
        if kind == store.kind("execution"):
            loaded.append(record_id)
        return record_text(store, case_id, record_id, kind)

    def read_summaries(store, *args, **kwargs):
        records = executions(store, *args, **kwargs)
        assert all("traces" not in (record["result"]["data"] or {}) for _, record in records)
        return records

    monkeypatch.setattr(ProblemStore, "record_text", read_record)
    monkeypatch.setattr(ProblemStore, "executions", read_summaries)

    async def exercise():
        first, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        added = await tools.advance(first, documents=[{"document": doc("別期間のログ", (EXAMPLES / "integration.csv").read_text())}])
        alternate, = added["documents"]
        case = await tools.advance(added, checks=[{
            "id": "alternate", "operation": "workflow", "document_id": alternate["document_id"],
            "stages": ["approval", "integration"],
        }])
        original = await tools.check(case, "timeline")
        other = await tools.check(case, "alternate")
        await tools.check(case, "approval_file")
        summary = await tools.check(case, "timeline")
        assert summary["data"]["reused"] and summary["data"]["result"] == original["data"]["result"]
        await tools.call("read", case_id=case["case_id"])
        assert loaded == []
        compared = await tools.compare(case, workflow_check_id="alternate")
        assert compared["data"]["preferred_trial_id"] == "integration"
        assert loaded == [other["data"]["execution_id"]]

    asyncio.run(exercise())


def test_request_replay_conflicting_updates_and_case_isolation(tools):
    async def exercise():
        request_id = id_()
        first, replay = await tools.create(request_id), await tools.create(request_id)
        assert first == replay
        conflict = await tools.call("create", name="別の相談", concern=doc("別の相談", CONCERN), request_id=request_id)
        assert conflict["status"] == "conflict"
        args = {"id": "other", "statement": "未知の原因も候補に残す", "unknown_other": True}
        advanced = await tools.advance(first, hypotheses=[args])
        refused = await tools.update(first, hypotheses=[args])
        assert refused["status"] == "conflict" and refused["data"]["case_version_id"] == advanced["case_version_id"]
        second = await tools.create()
        crossing = await tools.call("read_source", case_id=second["case_id"],
                                    document_version_id=first["concern"]["document_version_id"])
        assert crossing["status"] == "failed" and crossing["data"]["reason"] == "record_not_found"
        rfp = await tools.raw("kakudo_rfp_read", {"case_id": first["case_id"]})
        assert rfp.structuredContent["data"]["reason"] == "case_not_found"

    asyncio.run(exercise())


def test_changing_the_goal_revisits_the_decision_and_reuses_observations(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        compared = (await tools.compare(first))["data"]
        recorded = await tools.advance(first, decisions=[{
            "id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": compared["comparison_id"],
            "option_id": "approval", "citation": cite(answer),
        }], documents=[{"document": doc("目的の再確認", "対象全体の経過時間の合計を減らすことを優先する。")}])
        new_goal = {"id": "elapsed", "question": "全件の経過時間を短くするには何を試すか",
                    "metric": "elapsed_seconds", "required_checks": ["approval_file"],
                    "confirmation": cite(recorded["documents"][0])}
        request = id_()
        revised = await tools.advance(recorded, request_id=request, goals=[new_goal], goal_id="elapsed")
        assert revised["recheck_ids"] == []
        issue, = revised["reassessments"]
        assert (issue["decision_id"], issue["previous_goal_id"], issue["current_goal_id"]) == ("trial", "deadline", "elapsed")
        assert issue["changed_check_ids"] == []
        comparison = await tools.compare(revised)
        assert comparison["data"]["metric"] == "elapsed_seconds" and comparison["data"]["baseline"] == 3780
        cleared = await tools.advance(revised, goal_id=None)
        assert (await tools.compare(cleared))["missingInputs"][0]["reason"] == "choose_a_goal"

    asyncio.run(exercise())
