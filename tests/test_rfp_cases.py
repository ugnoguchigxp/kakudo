"""Exercise the RFP tool contracts and real Kakudo engines without starting a server process."""

import asyncio
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
from uuid import uuid4

import pytest
import yaml

pytest.importorskip("mcp")

from mcp import types

from kakudo.mcp import server
from kakudo.mcp.config import load_config
from kakudo.project_store import SCHEMA, StoreError, canonical, open_store
from kakudo.rfp import documents as rfp_documents
from kakudo.rfp.contracts import CaseResult, CreateCase
from kakudo.rfp.store import CaseError, CaseStore, Claim

ROOT = Path(__file__).resolve().parents[1]
START = datetime(2026, 12, 10, 0, tzinfo=UTC)
CHECKOUT = ROOT / "examples"


def id_():
    return str(uuid4())


def pasted(text, label="原文"):
    return {"kind": "text", "label": label, "text": text}


class Tools:
    def __init__(self, config):
        self.config = config
        self.time = START
        self.reconnect()

    def reconnect(self):
        self.handlers = server.create_server(self.config, clock=lambda: self.time).request_handlers

    async def raw(self, name, arguments):
        if name == "kakudo_rfp_update" and "changes_json" not in arguments:
            identity = {key: arguments[key] for key in ("case_id", "base_case_version_id", "request_id")}
            changes = {key: value for key, value in arguments.items() if key not in identity}
            arguments = {**identity, "changes_json": json.dumps(changes, ensure_ascii=False, separators=(",", ":"))}
        request = types.CallToolRequest(params=types.CallToolRequestParams(name=name, arguments=arguments))
        return (await self.handlers[types.CallToolRequest](request)).root

    async def call(self, name, args):
        result = await self.raw(f"kakudo_rfp_{name}", args)
        assert not result.isError, result.content
        assert json.loads(result.content[0].text) == result.structuredContent
        return result.structuredContent

    async def create(self, text="受注連携の必須条件。\n先行作業と予約の前提。\n"):
        return (await self.call("create", {"request_id": id_(), "name": "受注連携", "rfp": pasted(text)}))["data"]

    async def create_with_observation(self):
        opened = await self.create('{"total":5000}\n')
        case = await self.update(opened, documents=[{"document": pasted('{"total":5000}', "照合結果")}])
        return {**case, "rfp": opened["rfp"]}, {
            "document_version_id": case["documents"][0]["document_version_id"], "start_line": 1, "end_line": 1,
        }

    async def update(self, case, **changes):
        return (await self.call("update", {"request_id": id_(), "case_id": case["case_id"],
                                           "base_case_version_id": case["case_version_id"], **changes}))["data"]

    async def check(self, case, check_id, **extra):
        return await self.call("check", {"request_id": id_(), "case_id": case["case_id"],
                                         "case_version_id": case["case_version_id"], "check_id": check_id, **extra})

    async def propose(self, case, **extra):
        return (await self.call("propose", {"request_id": id_(), "case_id": case["case_id"],
                                            "case_version_id": case["case_version_id"], **extra}))["data"]


@pytest.fixture
def tools(tmp_path, monkeypatch):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is needed by the Kakudo calculation workers")
    config = tmp_path / "host.json"
    config.write_text(json.dumps({"kakudoRoot": str(ROOT), "nodePath": node,
                                  "importRoots": [{"id": "fixtures", "root": str(tmp_path)}]}))
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "records"))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    return Tools(load_config(config))


def cite(case, line=1):
    return {"document_version_id": case["rfp"]["document_version_id"], "start_line": line, "end_line": line}


def requirement(id_, evidence, source, **extra):
    return {"id": id_, "statement": id_, "evidence": evidence, "citations": [source], **extra}


def check(id_, option_id, engine, **extra):
    return {"id": id_, "hypothesis_id": "H-001", "option_id": option_id, "engine": engine, **extra}


def hypothesis():
    return {"id": "H-001", "kind": "hypothesis", "statement": "提示条件で連携できるか。"}


def observed(source, expected_source=None):
    return {"operation": "observation", "citation": source, "observed_at": START.isoformat(),
            "expected": {"total": 5000}, "observed": {"total": 5000}, "expected_source": expected_source}


def test_observation_cannot_contradict_its_source_or_hide_a_missing_requirement(tools):
    async def exercise():
        case = await tools.create("試験の失敗は0件とする。\n履歴を30日間保管する。")
        rfp = cite(case)
        case = await tools.update(case, documents=[{"document": pasted('{"failed": 2}', "試験結果")}])
        source = {**rfp, "document_version_id": case["documents"][0]["document_version_id"]}
        case = await tools.update(
            case, requirements=[requirement("R-IF", "observation", rfp)], ledger=[hypothesis()],
            options=[{"id": "one", "label": "One"}], checks=[check("test", "one", {
                **observed(source), "expected": {"failed": 0}, "observed": {"failed": 0},
            }, requirement_ids=["R-IF"])],
        )
        run = await tools.check(case, "test")
        proposal = await tools.propose(case)
        assert run["data"]["verdict"] != "verified"
        assert proposal["options"][0]["status"] != "available"

    asyncio.run(exercise())


def test_verified_observation_does_not_cover_unregistered_mandatory_lines(tools):
    async def exercise():
        opened = await tools.create('{"failed":0}\n{"value":30,"unit":"days"}\n')
        case = await tools.update(opened, documents=[
            {"document": pasted('{"failed":0}', "受入試験")},
            {"document": pasted('{"value":30,"unit":"hours"}', "保管設定")},
        ])
        tests, retention = ({"document_version_id": doc["document_version_id"], "start_line": 1, "end_line": 1}
                            for doc in case["documents"])
        test_basis, retention_basis = cite(opened), cite(opened, line=2)
        case = await tools.update(case, ledger=[hypothesis()], options=[{"id": "one", "label": "One"}],
                                  requirements=[requirement("tests", "observation", test_basis)],
                                  checks=[check("tests", "one", {
                                      **observed(tests, test_basis), "observed": {"failed": 0}, "expected": {"failed": 0},
                                  }, requirement_ids=["tests"])])
        assert (await tools.check(case, "tests"))["data"]["verdict"] == "verified"
        missing = await tools.propose(case)
        assert missing["requirements_scope"]["gaps"] == [retention_basis]
        assert missing["options"][0]["status"] == "conditional"
        case = await tools.update(case, requirements=[requirement("retention", "observation", retention_basis)],
                                  checks=[check("retention", "one", {
                                      **observed(retention, retention_basis), "observed": {"value": 30, "unit": "hours"},
                                      "expected": {"value": 30, "unit": "days"},
                                  }, requirement_ids=["retention"])])
        assert (await tools.check(case, "retention"))["data"]["verdict"] == "failed"
        blocked = await tools.propose(case)
        assert blocked["requirements_scope"]["status"] == "covered"
        assert blocked["options"][0]["status"] == "blocked"

    asyncio.run(exercise())


def test_one_citation_cannot_cover_two_conditions_on_the_same_line(tools):
    async def exercise():
        opened = await tools.create('試験の失敗は0件、履歴は30日保管する。\n{"failed":0,"retention_days":30}')
        case = await tools.update(opened, documents=[{"document": pasted('{"failed":0}', "受入試験")}])
        report = {**cite(opened), "document_version_id": case["documents"][0]["document_version_id"]}
        requirement_source = {**cite(opened), "end_line": 2}
        criterion = cite(opened, line=2)
        case = await tools.update(
            case, ledger=[hypothesis()], options=[{"id": "one", "label": "One"}],
            requirements=[requirement("tests", "observation", requirement_source)],
            checks=[check("tests", "one", {**observed(report, criterion), "observed": 0, "expected": 0,
                                           "observed_pointer": "/failed", "expected_pointer": "/failed"},
                          requirement_ids=["tests"])],
        )
        assert (await tools.check(case, "tests"))["data"]["verdict"] == "verified"
        proposal = await tools.propose(case)
        assert proposal["options"][0]["status"] == "conditional"
        assert proposal["requirements_scope"]["status"] == "pending"
        scope = proposal["requirements_scope"]
        assert [item["text"] for item in scope["unresolved_clauses"]] == ["試験の失敗は0件", "履歴は30日保管する"]
        first, second = ({key: item[key] for key in ("document_version_id", "line", "part")}
                         for item in scope["unresolved_clauses"])
        rejected = await tools.update(case, requirements=[
            requirement("tests", "observation", requirement_source, source_clauses=[first, second]),
        ])
        assert rejected["reason"] == "same_line_clauses_require_separate_requirements"
        case = await tools.update(case, requirements=[
            requirement("tests", "observation", requirement_source, source_clauses=[first]),
        ])
        assert case["requirements_scope"]["missing_clause_count"] == 1
        assert case["requirements_scope"]["unresolved_clauses"][0]["part"] == 2
        repeated = await tools.update(case, requirements=[
            requirement("retention", "observation", requirement_source, source_clauses=[second]),
        ], checks=[check("repeated", "one", {**observed(report, criterion), "observed": 0, "expected": 0,
                                              "observed_pointer": "/failed", "expected_pointer": "/failed"},
                          requirement_ids=["retention"])])
        assert repeated["reason"] == "observation_reused_for_distinct_clauses"
        case = await tools.update(case, documents=[{"document": pasted('{"retention_days":30}', "保管の確認")}])
        retention = {**report, "document_version_id": case["documents"][0]["document_version_id"]}
        case = await tools.update(case, requirements=[
            requirement("retention", "observation", requirement_source, source_clauses=[second]),
        ], checks=[check("retention", "one", {
            **observed(retention, criterion), "observed": 30, "expected": 30,
            "observed_pointer": "/retention_days", "expected_pointer": "/retention_days",
        }, requirement_ids=["retention"])])
        assert case["requirements_scope"]["status"] == "covered"
        assert (await tools.propose(case))["options"][0]["status"] == "conditional"
        for check_id in ("tests", "retention"):
            assert (await tools.check(case, check_id))["data"]["verdict"] == "verified"
        assert (await tools.propose(case))["options"][0]["status"] == "available"

    asyncio.run(exercise())


def test_one_observed_field_cannot_verify_two_clause_criteria_with_the_same_value(tools):
    async def exercise():
        opened = await tools.create('取込失敗は0件、再送の重複も0件。\n{"failed":0,"duplicate":0}')
        case = await tools.update(opened, documents=[{"document": pasted('{"failed":0}', "受入試験")}])
        report = {**cite(opened), "document_version_id": case["documents"][0]["document_version_id"]}
        source = {**cite(opened), "end_line": 2}
        criterion = cite(opened, line=2)
        result = await tools.update(
            case, ledger=[hypothesis()], options=[{"id": "one", "label": "One"}],
            requirements=[requirement(field, "observation", source, source_clauses=[{
                "document_version_id": source["document_version_id"], "line": 1, "part": part,
            }]) for part, field in enumerate(("failed", "duplicate"), 1)],
            checks=[check(field, "one", {**observed(report, criterion), "observed": 0, "expected": 0,
                                        "observed_pointer": "/failed", "expected_pointer": f"/{field}"},
                          requirement_ids=[field]) for field in ("failed", "duplicate")],
        )
        assert result["reason"] == "observation_reused_for_distinct_clauses"

    asyncio.run(exercise())


def test_clause_candidates_preserve_numeric_and_structured_literals():
    from kakudo.rfp.evidence import clause_spans

    text = '「処理件数は1,200件以上かつ履歴は30日保管する（証跡は `{"period":30,"unit":"日"}`）。」'
    assert [text[start:end] for start, end in clause_spans(text)] == [
        "処理件数は1,200件以上", '履歴は30日保管する（証跡は `{"period":30,"unit":"日"}`）',
    ]
    text = '{"statement":"Keep for 30 days and verify.","failed":0}'
    assert clause_spans(text) == [(0, len(text))]


def test_decision_preview_batch_and_answer_recheck_keep_the_case_and_evidence(tools):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        deadline = {"at": (START + timedelta(hours=1)).isoformat(), "inclusive": False, "citation": source}
        case = await tools.update(
            opened, decision_preview=True, requirements=[requirement("R-IF", "observation", source)],
            ledger=[hypothesis(), {"id": "Q", "kind": "question", "statement": "先方の照合確認"}],
            options=[{"id": "one", "label": "One", "decide_by": deadline, "steps": ["prep"]}],
            steps=[{"id": "prep", "label": "準備", "duration_seconds": 30}],
            checks=[check("fixed", "one", observed(observation, source), requirement_ids=["R-IF"]),
                    check("reply", "one", observed(observation, source), requirement_ids=["R-IF"], depends_on=["Q"])],
        )
        preview = case["decision_preview"]
        assert preview["provisional"] and preview["options"][0]["status"] == "conditional"
        assert preview["next_action"]["reason"] == "decision_closed"
        assert preview["ready_work"] == [{"id": "prep", "label": "準備", "option_ids": ["one"]}]
        assert next(row for row in preview["important_inputs"] if row["id"] == "Q")["statement"] == "先方の照合確認"
        head = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert head["current_proposal_id"] is None

        args = {"request_id": id_(), "case_id": case["case_id"], "case_version_id": case["case_version_id"],
                "check_ids": ["fixed", "reply"]}
        batch = await tools.call("check", args)
        outcomes = {result["check_id"]: result for result in batch["data"]["checks"]}
        assert outcomes["fixed"]["verdict"] == "verified" and outcomes["reply"]["verdict"] == "conditional"
        assert await tools.call("check", args) == batch
        reuse = await tools.call("check", {**args, "request_id": id_()})
        assert all(result["reused"] for result in reuse["data"]["checks"])
        assert reuse["data"]["checks"][0]["execution_id"] == outcomes["fixed"]["execution_id"]
        first = await tools.propose(case, summary=True)
        assert first["promotion"] == "current" and first["options"][0]["status"] == "conditional"
        assert first["next_action"]["reason"] == "decision_closed"
        full = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": first["proposal_id"]}))["data"]
        assert "steps" in full["options"][0] and full["promotion"] == "current"

        tools.time += timedelta(minutes=5)
        revised = await tools.update(case, decision_preview=True, answer={
            "document": pasted("先方照合完了"), "observed_at": tools.time.isoformat(), "resolves": ["Q"],
            "fact": {"id": "F-Q", "value": True}, "citation": {"start_line": 1, "end_line": 1},
        })
        assert revised["recheck_ids"] == ["reply"]
        refreshed = await tools.call("check", {**args, "case_version_id": revised["case_version_id"], "request_id": id_()})
        fixed, reply = refreshed["data"]["checks"]
        assert fixed["execution_id"] == outcomes["fixed"]["execution_id"] and fixed["reused"]
        assert reply["execution_id"] != outcomes["reply"]["execution_id"] and reply["verdict"] == "verified"
        final = await tools.propose(revised, summary=True)
        assert final["case_id"] == first["case_id"] and final["options"][0]["status"] == "available"

    asyncio.run(exercise())


@pytest.mark.parametrize("batch, expected_check_calls", [(False, 5), (True, 2)])
def test_synthetic_certificate_migration_from_rfp_to_revised_proposal(tools, batch, expected_check_calls):
    check_calls = 0

    def clock(at):
        return datetime.fromisoformat(f"2027-03-08T{at}:00+09:00")

    async def run_checks(case):
        nonlocal check_calls
        ids = case["recheck_ids"]
        if batch:
            check_calls += 1
            result = await tools.call("check", {"case_id": case["case_id"], "case_version_id": case["case_version_id"],
                                                "request_id": id_(), "check_ids": ids})
            return {row["check_id"]: row for row in result["data"]["checks"]}
        check_calls += len(ids)
        return {check_id: (await tools.check(case, check_id))["data"] for check_id in ids}

    async def exercise():
        tools.time = clock("11:00")
        opened = await tools.create('修了証の受入試験は失敗0件、移行後の証跡は14日保管。\n{"failed":0,"retention_days":14}')
        case = await tools.update(opened, documents=[
            {"document": pasted('{"failed":1,"retention_days":14}', "一括案の結果")},
            {"document": pasted('{"failed":0,"retention_days":14}', "再走案の確認待ち結果")},
            {"document": pasted("11:40より前に予約。期限12:55より前に切替確認完了。", "移行枠の取り決め")},
        ])
        direct, replay, agreement = ({**cite(opened), "document_version_id": doc["document_version_id"]}
                                     for doc in case["documents"])
        acceptance = cite(opened, line=2)
        scope = {**cite(opened), "end_line": 2}
        requirements, checks = [], []
        for part, (field, value) in enumerate((("failed", 0), ("retention_days", 14)), 1):
            requirements.append(requirement(field, "observation", scope, source_clauses=[{
                "document_version_id": scope["document_version_id"], "line": 1, "part": part,
            }]))
            for option, report in (("direct", direct), ("replay", replay)):
                count = 1 if option == "direct" and field == "failed" else value
                checks.append(check(f"{option}-{field}", option, {
                    **observed(report, acceptance), "expected": value, "observed": count, "observed_at": tools.time.isoformat(),
                    "expected_pointer": f"/{field}", "observed_pointer": f"/{field}",
                }, requirement_ids=[field], depends_on=["Q-RESULT"] if option == "replay" and field == "failed" else []))
        book_by = {"at": clock("11:40").isoformat(), "inclusive": False, "citation": agreement}
        use_by = {**book_by, "at": clock("12:55").isoformat()}
        case = await tools.update(
            case, decision_preview=True, requirements=requirements, checks=checks,
            ledger=[hypothesis(), {"id": "Q-RESULT", "kind": "question", "statement": "顧客の再走試験確認"}],
            options=[{"id": "direct", "label": "現行一括案"}, {"id": "replay", "label": "修正再走案", "steps": ["prep", "verify"]}],
            steps=[{"id": "prep", "label": "共通の切替前準備", "duration_seconds": 900},
                   {"id": "verify", "label": "切替確認", "duration_seconds": 2700, "window_id": "slot", "after": ["prep"]}],
            windows=[{"id": "slot", "label": "切替枠", "book_by": book_by, "use_by": use_by, "booking_seconds": 300}],
            study={"loss_unit": "点", "outcomes": [{"id": "reply", "available_at": clock("11:55").isoformat(),
                                                    "resolves": ["Q-RESULT"], "passed_requirements": {"replay": ["failed"]},
                                                    "losses": {"direct": 12, "replay": 40}, "fallback_loss": 200,
                                                    "probability": 1, "probability_basis": agreement,
                                                    "reservations": {"slot": {"status": "secured"}}}],
                   "paths": [{"id": "wait"}, {"id": "hold", "reserve_windows": ["slot"], "start_steps": ["prep"], "cost": 5}]},
        )
        assert case["requirements_scope"]["status"] == "covered"
        preview = case["decision_preview"]
        assert datetime.fromisoformat(preview["next_action"]["at"]) == clock("11:35")
        assert [row["id"] for row in preview["ready_work"]] == ["prep"]
        runs = await run_checks(case)
        first = await tools.propose(case, summary=True)
        assert first["study"]["recommended_path_id"] == "hold"
        assert {row["id"]: row["expected_loss"] for row in first["study"]["paths"]} == {"wait": 200, "hold": 45}
        assert {row["id"]: row["status"] for row in first["options"]} == {"direct": "blocked", "replay": "conditional"}

        tools.time = clock("11:55")
        receipt = await tools.update(case, documents=[{"document": pasted(
            "11:30予約済み。切替前準備は11:45に完了。", "予約票と準備完了記録",
        )}])
        receipt_source = {**agreement, "document_version_id": receipt["documents"][0]["document_version_id"]}
        answered = await tools.update(receipt, decision_preview=True, answer={
            "document": pasted("再走試験の失敗0件を確認しました。"), "observed_at": tools.time.isoformat(),
            "resolves": ["Q-RESULT"], "fact": {"id": "F-RESULT", "value": True},
            "citation": {"start_line": 1, "end_line": 1},
        }, receipts=[{"window_id": "slot", "secured_at": clock("11:30").isoformat(), "use_by": use_by, "citation": receipt_source}],
           progress=[{"step_id": "prep", "started_at": clock("11:30").isoformat(), "completed_at": clock("11:45").isoformat(),
                      "observed_at": tools.time.isoformat(), "citation": receipt_source}])
        assert answered["recheck_ids"] == ["replay-failed"]
        assert answered["reused_executions"] == {key: row["execution_id"] for key, row in runs.items() if key != "replay-failed"}
        await run_checks(answered)
        final = await tools.propose(answered)
        assert final["case_id"] == first["case_id"] and final["promotion"] == "current"
        assert {row["id"]: row["status"] for row in final["options"]} == {"direct": "blocked", "replay": "available"}
        assert datetime.fromisoformat(final["options"][1]["latest_decision"]["at"]) == clock("12:10")
        archived = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": first["proposal_id"]}))["data"]
        assert archived["options"][1]["status"] == "conditional"
        assert check_calls == expected_check_calls

    asyncio.run(exercise())


@pytest.mark.parametrize("error", ["execution_failed", "check_result_invalid_or_too_large", "check_execution_failed"])
def test_batch_records_a_successful_check_when_another_engine_fails(tools, monkeypatch, error):
    from kakudo import project_store
    from kakudo.rfp import service as rfp_service

    actual_check = rfp_service.RfpService._check
    local_check = rfp_service.local_check

    async def mixed(service, case_id, definition, prepared):
        if definition.id == "broken" and error == "execution_failed":
            raise server.ToolFailure("execution_failed")
        result = await actual_check(service, case_id, definition, prepared)
        if definition.id == "broken" and error == "check_result_invalid_or_too_large":
            result["data"]["large_result"] = "x" * 32_768
        return result

    def check_with_io_error(prepared, definition, fetch_document):
        if definition.id == "broken" and error == "check_execution_failed":
            raise OSError("temporary read failure")
        return local_check(prepared, definition, fetch_document)

    monkeypatch.setattr(rfp_service.RfpService, "_check", mixed)
    monkeypatch.setattr(rfp_service, "local_check", check_with_io_error)

    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            options=[{"id": "one", "label": "One"}],
            checks=[check(name, "one", observed(observation, source), requirement_ids=["R-IF"])
                    for name in ("works", "broken")],
        )
        if error == "check_result_invalid_or_too_large":
            monkeypatch.setattr(project_store, "MAX_PAYLOAD_BYTES", 16_384)
        args = {"request_id": id_(), "case_id": case["case_id"],
                "case_version_id": case["case_version_id"], "check_ids": ["works", "broken"]}
        result = await tools.call("check", args)
        assert await tools.call("check", args) == result
        works, broken = result["data"]["checks"]
        assert result["status"] == "partial" and works["verdict"] == "verified" and works["execution_id"]
        assert broken["reason"] == error and "execution_id" not in broken
        active = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert active["recheck_ids"] == ["broken"] and active["executions"] == {"works": works["execution_id"]}

    asyncio.run(exercise())


def test_batch_isolates_invalid_bindings_and_unreadable_worker_results(tools, monkeypatch):
    from kakudo.rfp.service import RfpService

    actual_check = RfpService._check

    async def check_with_unreadable_result(service, case_id, definition, prepared):
        if definition.id == "worker":
            return json.loads("")
        return await actual_check(service, case_id, definition, prepared)

    monkeypatch.setattr(RfpService, "_check", check_with_unreadable_result)

    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], options=[{"id": "one", "label": "One"}],
            ledger=[hypothesis(), {"id": "F", "kind": "fact", "statement": "1件", "value": 1, "unit": "件", "citation": source}],
            checks=[check("proof", "one", observed(observation, source), requirement_ids=["R-IF"]),
                    check("worker", "one", observed(observation, source), requirement_ids=["R-IF"]),
                    check("binding", "one", effort_check(), bindings=[
                        {"field": "input.items.999.count", "ledger_id": "F", "unit": "件"},
                    ])],
        )
        result = await tools.call("check", {"request_id": id_(), "case_id": case["case_id"],
                                            "case_version_id": case["case_version_id"],
                                            "check_ids": ["binding", "worker", "proof"]})
        assert result["status"] == "partial"
        binding, worker, proof = result["data"]["checks"]
        assert binding["reason"] == "invalid_input_binding" and binding["field"] == "input.items.999.count"
        assert worker["reason"] == "check_execution_failed"
        assert proof["verdict"] == "verified" and proof["execution_id"]

    asyncio.run(exercise())


@pytest.mark.parametrize("field", ["calibration", "scope_review"])
@pytest.mark.parametrize("clears_first", [False, True])
def test_request_id_distinguishes_an_omitted_patch_field_from_a_clear(tools, field, clears_first):
    async def exercise():
        case = await tools.create()
        args = {"request_id": id_(), "case_id": case["case_id"], "base_case_version_id": case["case_version_id"]}
        clear = {**args, field: None}
        first, different = (clear, args) if clears_first else (args, clear)
        result = await tools.call("update", first)
        assert result["status"] == "complete" and await tools.call("update", first) == result
        conflict = await tools.call("update", different)
        assert conflict["status"] == "conflict" and conflict["data"]["reason"] == "request_id_conflict"

    asyncio.run(exercise())


def test_an_update_recorded_with_the_legacy_request_fingerprint_can_be_replayed(tools, monkeypatch):
    async def exercise():
        case = await tools.create()
        request = {"request_id": id_(), "case_id": case["case_id"], "base_case_version_id": case["case_version_id"],
                   "scope_review": None}
        with monkeypatch.context() as legacy:
            legacy.setattr(CaseStore, "explicit_clear_fields", ())
            result = await tools.call("update", request)
        assert result["status"] == "complete" and await tools.call("update", request) == result

    asyncio.run(exercise())


def test_scope_exclusions_follow_the_confirmed_document_version(tools):
    async def exercise():
        opened = await tools.create('{"failed":0}\n改訂日 2026年12月10日')
        case = await tools.update(opened, documents=[{"document": pasted("改訂日は要件の対象外と確認した。", "確認記録")}])
        source = cite(opened)
        case = await tools.update(
            case, requirements=[requirement("tests", "observation", source)],
            scope_review={
                "citation": {**source, "document_version_id": case["documents"][0]["document_version_id"]},
                "exclusions": [{"source": cite(opened, line=2), "reason": "提出資料の改訂日"}],
            },
        )
        assert case["requirements_scope"]["status"] == "covered"
        case = await tools.update(case, documents=[{
            "document_id": opened["rfp"]["document_id"], "document": pasted('{"failed":0}\n履歴を30日保管する。'),
        }])
        coverage = case["requirements_scope"]
        assert coverage["review"] is None
        assert coverage["missing_line_count"] == 2
        assert coverage["gaps"][0]["document_version_id"] == case["documents"][0]["document_version_id"]

    asyncio.run(exercise())


def test_resource_order_does_not_create_a_false_expiry(tools):
    async def exercise():
        case = await tools.create()
        deadline = {"at": (START + timedelta(minutes=20)).isoformat(), "inclusive": False, "citation": cite(case)}
        case = await tools.update(
            case, options=[{"id": "first", "label": "First", "steps": ["long", "urgent"]},
                           {"id": "second", "label": "Second", "steps": ["urgent", "long"]},
                           {"id": "fixed", "label": "Fixed order", "steps": ["fixed-urgent", "long"]}],
            steps=[{"id": "long", "label": "Long", "duration_seconds": 1800, "resource": "lab"},
                   {"id": "urgent", "label": "Urgent", "duration_seconds": 600, "resource": "lab",
                    "complete_by": deadline},
                   {"id": "fixed-urgent", "label": "Fixed urgent", "duration_seconds": 600, "resource": "lab", "after": ["long"],
                    "complete_by": deadline}],
        )
        options = {row["id"]: row for row in (await tools.propose(case))["options"]}
        first, second, fixed = (options[id_] for id_ in ("first", "second", "fixed"))
        assert first["status"] == second["status"] == "conditional"
        assert first["ready_steps"] == second["ready_steps"] == ["urgent"]
        assert first["latest_decision"] == second["latest_decision"]
        assert first["latest_decision"]["at"] == (START + timedelta(minutes=10)).isoformat(timespec="microseconds")
        assert fixed["status"] == "expired"

    asyncio.run(exercise())


def test_resource_search_timeout_does_not_turn_a_working_cutoff_into_a_proof(tools, monkeypatch):
    from kakudo.rfp import resource_schedule

    solve = resource_schedule._solve

    def no_latest(*args, latest, **kwargs):
        return ("unknown", {}, None) if latest else solve(*args, latest=latest, **kwargs)

    monkeypatch.setattr(resource_schedule, "_solve", no_latest)

    async def exercise():
        opened = await tools.create()
        def limit(minutes):
            return {"at": (START + timedelta(minutes=minutes)).isoformat(), "inclusive": False,
                    "citation": cite(opened)}

        case = await tools.update(opened, decision_preview=True,
                                  options=[{"id": "one", "label": "Shared lab", "steps": ["a", "b"],
                                            "decide_by": limit(30)}],
                                  steps=[{"id": id_, "label": id_, "duration_seconds": 300,
                                          "resource": "lab", "complete_by": limit(20)} for id_ in ("a", "b")])
        preview = case["decision_preview"]
        assert preview["next_action"]["certainty"] == "working_schedule"
        assert preview["next_confirmed_action"]["reason"] == "decision_closed"
        row = (await tools.propose(case))["options"][0]
        assert row["schedule_search"] == "unknown_cutoff" and row["latest_decision"] is None
        assert row["working_schedule_cutoff"]["at"] == (START + timedelta(minutes=10)).isoformat(timespec="microseconds")
        assert row["confirmed_action_cutoff"]["at"] == (START + timedelta(minutes=30)).isoformat(timespec="microseconds")

    asyncio.run(exercise())


def test_resource_duration_range_keeps_the_independent_booking_limit(tools):
    async def exercise():
        opened = await tools.create()

        def limit(seconds):
            return {"at": (START + timedelta(seconds=seconds)).isoformat(), "inclusive": False, "citation": cite(opened)}

        case = await tools.update(
            opened, decision_preview=True, options=[{"id": "one", "label": "One", "steps": ["prep", "run"]}],
            steps=[{"id": "prep", "label": "準備", "duration_seconds": 15, "resource": "lab"},
                   {"id": "run", "label": "試験", "duration_seconds": 60, "resource": "lab", "after": ["prep"],
                    "window_id": "slot", "duration_range": {"low": 30, "high": 90}}],
            windows=[{"id": "slot", "label": "検証枠", "book_by": limit(110), "use_by": limit(120), "booking_seconds": 5}],
        )
        preview = case["decision_preview"]
        assert preview["next_action"]["reason"] == "window_use_closed"
        assert preview["next_action"]["certainty"] == "working_schedule"
        assert preview["next_confirmed_action"]["reason"] == "reservation_closed"
        assert datetime.fromisoformat(preview["next_confirmed_action"]["at"]) == START + timedelta(seconds=105)

    asyncio.run(exercise())


@pytest.mark.parametrize("nominal", [20, 40])
def test_a_timed_out_duration_range_does_not_prove_nominal_feasibility(tools, monkeypatch, nominal):
    from kakudo.rfp import resource_schedule

    plan = resource_schedule.plan

    def only_nominal(jobs, when, ready, solve_until):
        duration = next(job.duration for job in jobs if job.id == "a")
        if duration != nominal * 1_000_000:
            return "unknown", {}, None
        return plan(jobs, when, ready, solve_until)

    monkeypatch.setattr(resource_schedule, "plan", only_nominal)

    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        limit = {"at": (START + timedelta(seconds=70)).isoformat(), "inclusive": False, "citation": source}
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            options=[{"id": "one", "label": "One", "steps": ["a", "b"]}],
            steps=[{"id": "a", "label": "A", "duration_seconds": nominal, "duration_range": {"low": 10, "high": 80},
                    "resource": "lab", "complete_by": limit},
                   {"id": "b", "label": "B", "duration_seconds": 40, "resource": "lab", "complete_by": limit}],
            checks=[check("proof", "one", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "proof")
        row = (await tools.propose(case))["options"][0]
        assert row["status"] == "conditional" and row["latest_decision"] is None
        assert any(item["reason"] == "longer_schedule_unconfirmed" for item in row["blockers"])
        assert all(result["status"] == "conditional" for result in row["duration_comparison"].values())

    asyncio.run(exercise())


def test_measured_remaining_time_supersedes_the_original_duration_range(tools, monkeypatch):
    from kakudo.rfp import resource_schedule

    plan = resource_schedule.plan
    calls = 0

    def one_solve(jobs, when, ready, solve_until):
        nonlocal calls
        calls += 1
        return plan(jobs, when, ready, solve_until) if calls == 1 else ("unknown", {}, None)

    monkeypatch.setattr(resource_schedule, "plan", one_solve)

    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            options=[{"id": "one", "label": "One", "steps": ["prep", "run"]}],
            steps=[{"id": "prep", "label": "Prep", "duration_seconds": 50, "duration_range": {"low": 10, "high": 80},
                    "resource": "lab"},
                   {"id": "run", "label": "Run", "duration_seconds": 10, "resource": "lab", "after": ["prep"]}],
            progress=[{"step_id": "prep", "started_at": START.isoformat(), "observed_at": START.isoformat(),
                       "remaining_seconds": 20, "citation": source}],
            checks=[check("proof", "one", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "proof")
        row = (await tools.propose(case))["options"][0]
        assert row["status"] == "available" and "duration_comparison" not in row
        assert calls == 1

    asyncio.run(exercise())


def test_duration_range_changes_feasibility_at_both_bounds(tools):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        limit = {"at": (START + timedelta(seconds=100)).isoformat(), "inclusive": False, "citation": source}
        case = await tools.update(opened, requirements=[requirement("R-IF", "observation", source)],
                                  ledger=[hypothesis()], options=[{"id": "one", "label": "One", "steps": ["run"]}],
                                  steps=[{"id": "run", "label": "切替", "duration_seconds": 60,
                                          "duration_range": {"low": 30, "high": 90}, "complete_by": limit}],
                                  checks=[check("check", "one", observed(observation, source), requirement_ids=["R-IF"])])
        await tools.check(case, "check")
        proposal = await tools.propose(case)
        option = proposal["options"][0]
        assert option["status"] == "available" and option["latest_decision"] is None
        assert option["working_schedule_cutoff"]["certainty"] == "working_schedule"
        for bound, seconds in (("longer", 10), ("shorter", 70)):
            at = (START + timedelta(seconds=seconds)).isoformat(timespec="microseconds")
            assert option["duration_comparison"][bound]["cutoff"]["at"] == at
        tools.time += timedelta(seconds=10)
        status = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert status["proposal_status"] == "reevaluate"
        for seconds, expected in ((10, "conditional"), (40, "conditional"), (70, "expired")):
            at = (START + timedelta(seconds=seconds)).isoformat()
            option = (await tools.propose(case, as_of=at))["options"][0]
            assert option["status"] == expected
            assert (option["duration_comparison"]["shorter"]["status"] == "expired") == (seconds >= 70)
            assert option["duration_comparison"]["longer"]["status"] == "expired"

    asyncio.run(exercise())


def test_active_preparation_keeps_running_while_the_decision_is_pending(tools):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        tools.time += timedelta(minutes=10)
        limit = {"at": (START + timedelta(hours=1)).isoformat(), "inclusive": False, "citation": source}
        case = await tools.update(opened, requirements=[requirement("R-IF", "observation", source)],
                                  ledger=[hypothesis()], options=[{"id": "one", "label": "One", "steps": ["prep", "run"]}],
                                  steps=[{"id": "prep", "label": "準備", "duration_seconds": 900},
                                         {"id": "run", "label": "切替", "duration_seconds": 1800,
                                          "after": ["prep"], "complete_by": limit}],
                                  progress=[{"step_id": "prep", "started_at": START.isoformat(),
                                             "observed_at": tools.time.isoformat(), "remaining_seconds": 300,
                                             "remaining_range": {"low": 120, "high": 540}, "citation": source}],
                                  checks=[check("proof", "one", observed(observation, source), requirement_ids=["R-IF"])])
        await tools.check(case, "proof")
        proposal = await tools.propose(case)
        option = proposal["options"][0]
        assert option["status"] == "available" and option["steps"][0]["status"] == "in_progress"
        assert datetime.fromisoformat(option["latest_decision"]["at"]) == START + timedelta(minutes=30)
        assert option["duration_comparison"]["longer"]["cutoff"] == option["latest_decision"]
        tools.time += timedelta(minutes=5)
        state = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert state["proposal_status"] == "reevaluate"

    asyncio.run(exercise())


def test_proposal_expires_when_other_work_needs_a_resource_progress_update(tools):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            options=[{"id": "one", "label": "One", "steps": ["review"]}],
            steps=[{"id": id_, "label": id_, "duration_seconds": 30, "resource": "lab"} for id_ in ("other", "review")],
            progress=[{"step_id": "other", "started_at": START.isoformat(), "observed_at": START.isoformat(),
                       "remaining_seconds": 30, "citation": source}],
            checks=[check("proof", "one", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "proof")
        proposal = await tools.propose(case)
        assert proposal["options"][0]["status"] == "available"
        tools.time = START + timedelta(seconds=30)
        current = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert current["proposal_status"] == "reevaluate" and current["recheck_ids"] == []
        revised = await tools.propose(case, expected_proposal_id=proposal["proposal_id"])
        assert revised["options"][0]["status"] == "conditional"
        assert revised["options"][0]["blockers"][0]["reason"] == "resource_progress_unknown"

    asyncio.run(exercise())


def test_completed_preparation_extends_the_start_boundary(tools):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        limit = {"at": (START + timedelta(hours=2)).isoformat(), "inclusive": False, "citation": source}
        case = await tools.update(
            case, ledger=[hypothesis()], requirements=[requirement("R-IF", "observation", source)],
            options=[{"id": "one", "label": "One", "steps": ["prepare", "run"]}],
            steps=[{"id": "prepare", "label": "Prepare", "duration_seconds": 900},
                   {"id": "run", "label": "Run", "duration_seconds": 2700, "after": ["prepare"], "window_id": "slot"}],
            windows=[{"id": "slot", "label": "Slot", "book_by": limit, "use_by": limit}],
            receipts=[{"window_id": "slot", "secured_at": START.isoformat(), "use_by": limit, "citation": source}],
            checks=[check("accept", "one", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "accept")
        tools.time = START + timedelta(hours=1)
        assert (await tools.propose(case))["options"][0]["status"] == "expired"
        case = await tools.update(case, progress=[{
            "step_id": "prepare", "started_at": (tools.time - timedelta(minutes=15)).isoformat(),
            "completed_at": tools.time.isoformat(), "observed_at": tools.time.isoformat(), "citation": observation,
        }])
        assert not case["recheck_ids"]
        cutoff = START + timedelta(minutes=75)
        for offset, status in ((-1, "available"), (0, "expired"), (1, "expired")):
            replay = await tools.propose(case, as_of=(cutoff + timedelta(microseconds=offset)).isoformat())
            option = replay["options"][0]
            assert option["status"] == status
            assert option["latest_decision"]["at"] == cutoff.isoformat(timespec="microseconds")
            assert option["steps"][0]["status"] == "completed"

    asyncio.run(exercise())


def test_saved_rfp_test_plan_is_rechecked_when_target_changes(tools, tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    (root / ".gitignore").write_text(".pytest.ini\n.github/workflows/\n")
    (root / "core.py").write_text("def answer(): return 1\n")
    (root / "test_alpha.py").write_text("from core import answer\ndef test_alpha(): assert answer()\n")
    for args in (("init", "-q"), ("add", "."), ("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                                "-c", "commit.gpgsign=false", "commit", "-qm", "initial")):
        subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)
    config = tmp_path / "host.json"
    settings = json.loads(config.read_text())
    settings["projects"] = [{"id": "project", "name": "Project", "root": str(root)}]
    config.write_text(json.dumps(settings))
    tools.config = load_config(config)
    tools.reconnect()
    (root / "core.py").write_text("def answer(): return 2\n")

    async def exercise():
        case = await tools.create()
        case = await tools.update(case, ledger=[hypothesis()], options=[{"id": "one", "label": "One"}],
                                  checks=[check("plan", "one", {"operation": "test_plan", "input": {"projectId": "project"}})])
        run = await tools.check(case, "plan")
        assert run["data"]["verdict"] == "supporting"
        proposal = await tools.propose(case)
        assert proposal["executions"] == {"plan": run["data"]["execution_id"]}
        (root / "README.md").write_text("Independent notes\n")
        unchanged = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert unchanged["proposal_status"] == "current"
        assert unchanged["executions"] == proposal["executions"]
        for args in (("add", "README.md"), ("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                             "-c", "commit.gpgsign=false", "commit", "-qm", "documentation")):
            subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)
        unchanged = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert unchanged["proposal_status"] == "current"
        assert unchanged["executions"] == proposal["executions"]
        (root / "test_alpha.py").unlink()
        (root / "test_beta.py").write_text(
            "from core import answer\ndef test_beta(): assert answer()\ndef check_beta(): assert answer()\n"
        )
        current = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert current["recheck_ids"] == ["plan"]
        assert current["recheck_reasons"] == {"plan": "test_plan_target_changed"}
        assert current["recheck_details"]["plan"] == {"categories": ["code_and_tests", "git_revision"],
                                                      "paths": ["test_alpha.py", "test_beta.py"]}
        assert current["proposal_status"] == "reevaluate"
        refreshed = (await tools.check(case, "plan"))["data"]
        row = (await tools.call("read", {"case_id": case["case_id"], "execution_id": refreshed["execution_id"]}))["data"]
        assert row["data"]["plan"]["selection"]["ordered_tests"] == ["test_beta.py::test_beta"]
        old = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": proposal["proposal_id"]}))["data"]
        assert old["executions"] == proposal["executions"]
        (root / ".pytest.ini").write_text("[pytest]\npython_functions = check_*\n")
        workflow = root / ".github/workflows/ci.yml"
        workflow.parent.mkdir(parents=True)
        workflow.write_text("jobs:\n  test:\n    steps:\n      - run: pytest\n")
        changed = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert changed["recheck_ids"] == ["plan"]
        assert changed["recheck_details"]["plan"] == {"categories": ["test_configuration"],
                                                      "paths": [".github/workflows/ci.yml", ".pytest.ini"]}
        (root / "junit.xml").write_text("<testsuite />\n")
        changed = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert changed["recheck_details"]["plan"] == {"categories": ["test_configuration", "test_evidence"],
                                                      "paths": [".github/workflows/ci.yml", ".pytest.ini", "junit.xml"]}
        updated_plan = (await tools.check(case, "plan"))["data"]
        row = (await tools.call("read", {"case_id": case["case_id"], "execution_id": updated_plan["execution_id"]}))["data"]
        assert row["data"]["plan"]["selection"]["ordered_tests"] == ["test_beta.py::check_beta"]
        workflow.unlink()
        for name in (".pytest.ini", "junit.xml"):
            (root / name).unlink()
        await tools.check(case, "plan")

        actual_basis = server.Calculations.test_plan_basis
        scanned = False

        def racing_basis(calculations, inputs):
            nonlocal scanned
            target = actual_basis(calculations, inputs)
            if not scanned:
                scanned = True
                (root / "test_beta.py").write_text("from core import answer\ndef test_beta(): assert answer() == 2\n")
            return target

        monkeypatch.setattr(server.Calculations, "test_plan_basis", racing_basis)
        new_proposal = await tools.propose(case, expected_proposal_id=proposal["proposal_id"])
        assert new_proposal["promotion"] == "test_plan_target_changed"
        head = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert head["current_proposal_id"] == proposal["proposal_id"]

    asyncio.run(exercise())


def test_migrate_v1_and_preserve_existing_artifact(tmp_path):
    path = tmp_path / "old.sqlite3"
    with sqlite3.connect(path) as db:
        db.executescript(SCHEMA)
        db.execute("PRAGMA user_version = 1")
        case_id, artifact_id = id_(), id_()
        db.execute("INSERT INTO projects VALUES (?, 'Existing project', ?, ?)", (case_id, START.isoformat(), START.isoformat()))
        payload, digest = canonical({"schema_version": "kakudo.test-plan.v1", "example": "existing plan"})
        db.execute("""INSERT INTO artifacts (id, project_id, kind, schema_version, producer, created_at, payload, payload_sha256)
                      VALUES (?, ?, 'test_plan', 'kakudo.test-plan.v1', 'mcp', ?, ?, ?)""",
                   (artifact_id, case_id, START.isoformat(), payload, digest))
    with open_store(path) as store:
        assert store.db.execute("PRAGMA user_version").fetchone() == (2,)
        assert store.get_artifact(artifact_id)["payload"]["example"] == "existing plan"
        assert store.list_projects()[0]["name"] == "Existing project"


def test_codex_update_keeps_a_compact_schema_and_validates_the_patch(tools):
    async def exercise():
        listed = (await tools.handlers[types.ListToolsRequest](types.ListToolsRequest())).root
        schema = next(tool.inputSchema for tool in listed.tools if tool.name == "kakudo_rfp_update")
        assert len(server.encode(schema)) < 5000
        assert schema["properties"]["changes_json"]["type"] == "string"
        resources = (await tools.handlers[types.ListResourcesRequest](types.ListResourcesRequest())).root.resources
        uri = next(item.uri for item in resources if str(item.uri) == "kakudo://rfp/update-schema")
        response = await tools.handlers[types.ReadResourceRequest](types.ReadResourceRequest(params={"uri": uri}))
        inner = json.loads(response.root.contents[0].text)
        assert {"checks", "requirements", "ledger", "options", "answer", "study"} <= inner["properties"].keys()
        assert "case_id" not in inner["properties"]
        requests = tools.handlers[types.ReadResourceRequest]
        observation = await requests(types.ReadResourceRequest(params={"uri": str(uri) + "/ObservationCheck"}))
        fragment = json.loads(observation.root.contents[0].text)
        assert {"citation", "observed_at", "observed", "expected"} <= set(fragment["required"])
        assert "expected_source" in fragment["properties"] and "$defs" not in fragment

        case = await tools.create()
        args = {"case_id": case["case_id"], "base_case_version_id": case["case_version_id"], "request_id": id_()}
        rejected = await tools.raw("kakudo_rfp_update", {**args, "changes_json": '{"checks":[{}]}'})
        assert rejected.isError is True
        error = json.loads(rejected.content[0].text)
        assert error["reason"] == "invalid_input"
        assert {item["path"] for item in error["fields"]} >= {"checks.0.id", "checks.0.engine"}
        accepted = await tools.raw("kakudo_rfp_update", {**args, "changes_json": '{"ledger":[{"id":"H-001","kind":"hypothesis","statement":"仮説"}]}'})
        assert accepted.structuredContent["status"] == "complete"

    asyncio.run(exercise())


def test_unbooked_window_includes_booking_time_in_the_work_deadline(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        deadline = {"at": (START + timedelta(minutes=8)).isoformat(), "inclusive": True, "citation": source}
        case = await tools.update(case, options=[{"id": "one", "label": "One", "steps": ["work"]}],
                                  steps=[{"id": "work", "label": "Run", "duration_seconds": 300, "window_id": "slot"}],
                                  windows=[{"id": "slot", "label": "Slot", "book_by": deadline, "use_by": deadline,
                                            "booking_seconds": 300}])
        option = (await tools.propose(case))["options"][0]
        assert option["status"] == "expired"
        assert option["steps"][0]["starts_at"] == (START + timedelta(minutes=5)).isoformat(timespec="microseconds")
        assert "window_use_closed" in {item["reason"] for item in option["blockers"]}

    asyncio.run(exercise())


def test_schedule_can_use_idle_time_before_a_waiting_step(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        deadline = {"at": (START + timedelta(minutes=1)).isoformat(), "inclusive": True, "citation": source}
        case = await tools.update(case, options=[{"id": "one", "label": "One", "steps": ["wait", "prep", "later", "early"]}],
                                  steps=[{"id": "wait", "label": "Wait", "duration_seconds": 3600},
                                         {"id": "prep", "label": "Prep", "duration_seconds": 5},
                                         {"id": "later", "label": "Later", "duration_seconds": 15, "after": ["wait"], "resource": "team"},
                                         {"id": "early", "label": "Early", "duration_seconds": 10, "after": ["prep"],
                                          "resource": "team", "complete_by": deadline}])
        option = (await tools.propose(case))["options"][0]
        assert option["status"] == "conditional"  # No acceptance requirements have been entered yet.
        by_id = {item["id"]: item for item in option["steps"]}
        assert by_id["early"]["starts_at"] == (START + timedelta(seconds=5)).isoformat(timespec="microseconds")
        assert by_id["later"]["starts_at"] == (START + timedelta(hours=1)).isoformat(timespec="microseconds")

    asyncio.run(exercise())


def test_blocked_step_does_not_reserve_resource_from_ready_work(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        closes = {"at": (START + timedelta(minutes=1)).isoformat(), "inclusive": True, "citation": source}
        case = await tools.update(case, ledger=[{"id": "Q", "kind": "question", "statement": "Approval?"}],
                                  options=[{"id": "one", "label": "One", "steps": ["blocked", "early"]}],
                                  steps=[{"id": "blocked", "label": "Blocked", "duration_seconds": 3600,
                                          "approval_ids": ["Q"], "resource": "team"},
                                         {"id": "early", "label": "Early", "duration_seconds": 30, "resource": "team",
                                          "complete_by": closes}])
        proposal = await tools.propose(case)
        option = proposal["options"][0]
        assert option["status"] == "conditional" and option["ready_steps"] == ["early"]
        approval_input = next(item for item in proposal["important_inputs"] if item["reason"] == "approval_required")
        assert approval_input["statement"] == "Approval?"
        assert approval_input["decision_deadline"]["reason"] == "step_deadline"
        assert approval_input["decision_deadline"]["id"] == "early"

    asyncio.run(exercise())


def test_existing_receipt_must_meet_a_revised_booking_deadline(tools):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        book_by = {"at": (START + timedelta(hours=1)).isoformat(), "inclusive": False, "citation": source}
        use_by = {**book_by, "at": (START + timedelta(hours=2)).isoformat()}
        window = {"id": "slot", "label": "接続試験枠", "book_by": book_by, "use_by": use_by}
        case = await tools.update(
            case, windows=[window], requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            receipts=[{"window_id": "slot", "secured_at": START.isoformat(), "use_by": use_by, "citation": source}],
            steps=[{"id": "connect", "label": "接続", "duration_seconds": 10, "window_id": "slot"}],
            options=[{"id": "trial", "label": "試作", "steps": ["connect"]}],
            checks=[check("if", "trial", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "if")
        assert (await tools.propose(case))["options"][0]["status"] == "available"

        tools.time += timedelta(minutes=5)
        revised = await tools.update(case, windows=[{**window, "book_by": {**book_by, "at": START.isoformat()}}])
        option = (await tools.propose(revised))["options"][0]
        assert option["status"] == "expired"
        assert [item["reason"] for item in option["blockers"]] == ["reservation_closed"]
        assert (await tools.propose(case, as_of=START.isoformat()))["options"][0]["status"] == "available"

    asyncio.run(exercise())


def test_current_proposal_is_reevaluated_when_short_receipt_lapses(tools):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        book_by = {"at": (START + timedelta(hours=2)).isoformat(), "inclusive": False, "citation": source}
        use_by = {**book_by, "at": (START + timedelta(hours=3)).isoformat()}
        receipt_end = START + timedelta(minutes=20)
        case = await tools.update(
            case, ledger=[hypothesis()], requirements=[requirement("R-IF", "observation", source)],
            windows=[{"id": "slot", "label": "接続試験枠", "book_by": book_by, "use_by": use_by}],
            receipts=[{"window_id": "slot", "secured_at": START.isoformat(), "citation": source,
                       "use_by": {**use_by, "at": receipt_end.isoformat()}}],
            steps=[{"id": "connect", "label": "接続", "duration_seconds": 1800, "window_id": "slot"}],
            options=[{"id": "trial", "label": "試作", "steps": ["connect"]}],
            checks=[check("if", "trial", observed(observation, source), requirement_ids=["R-IF"])],
        )
        await tools.check(case, "if")
        first = await tools.propose(case)
        assert first["options"][0]["status"] == "expired"
        assert first["next_change"]["reason"] == "receipt_expired"
        tools.time = receipt_end
        read = await tools.call("read", {"case_id": case["case_id"]})
        assert read["data"]["proposal_status"] == "reevaluate"
        revised = await tools.propose(case, expected_proposal_id=first["proposal_id"])
        assert revised["options"][0]["status"] == "conditional"
        assert [item["reason"] for item in revised["options"][0]["blockers"]] == ["reservation_receipt_required"]

    asyncio.run(exercise())


@pytest.mark.parametrize("effect", ["failed_requirements", "approvals"])
def test_waiting_accounts_for_a_future_negative_outcome(tools, effect):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        outcome = {"id": "refusal", "available_after_seconds": 60, "probability": 1,
                   "probability_basis": source, "losses": {"one": 1}, "fallback_loss": 10}
        outcome[effect] = {"one": ["R-IF"]} if effect == "failed_requirements" else {"F-APPROVAL": False}
        case = await tools.update(case, requirements=[requirement("R-IF", "observation", source)],
                                  ledger=[hypothesis(), {"id": "F-APPROVAL", "kind": "fact", "statement": "Approved",
                                                          "value": True, "citation": source}],
                                  options=[{"id": "one", "label": "One", "approval_ids": ["F-APPROVAL"]}],
                                  checks=[check("scope", "one", observed(observation, source), requirement_ids=["R-IF"])],
                                  study={"loss_unit": "点", "outcomes": [outcome], "paths": [{"id": "wait"}]})
        await tools.check(case, "scope")
        plan = await tools.propose(case)
        assert plan["options"][0]["status"] == "available"
        result = plan["study"]["paths"][0]["branches"][0]
        assert result["status"] == "fallback" and result["loss"] == 10

    asyncio.run(exercise())


def test_read_marks_a_proposal_stale_on_engine_revision_change(tools, monkeypatch):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        case = await tools.update(case, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
                                  options=[{"id": "one", "label": "One"}],
                                  checks=[check("scope", "one", observed(observation, source), requirement_ids=["R-IF"])])
        await tools.check(case, "scope")
        proposal = await tools.propose(case)
        monkeypatch.setattr(server, "engine_revision", lambda *_: "changed-engine")
        tools.reconnect()
        result = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert result["recheck_ids"] == ["scope"]
        assert result["current_proposal_id"] == proposal["proposal_id"] and result["proposal_status"] == "reevaluate"
        saved = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": proposal["proposal_id"]}))["data"]
        assert saved["options"][0]["status"] == "available"

    asyncio.run(exercise())


def test_future_fact_cannot_be_used_as_an_approval(tools):
    async def exercise():
        case = await tools.create()
        result = await tools.call("update", {"request_id": id_(), "case_id": case["case_id"],
            "base_case_version_id": case["case_version_id"], "ledger": [{
                "id": "F-APPROVAL", "kind": "fact", "statement": "Approval later", "value": True,
                "observed_at": (START + timedelta(hours=1)).isoformat(), "citation": cite(case),
            }], "options": [{"id": "one", "label": "One", "approval_ids": ["F-APPROVAL"]}]})
        assert result["status"] == "failed" and result["data"]["reason"] == "ledger_observation_in_future"
        current = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert current["case_version_id"] == case["case_version_id"]

    asyncio.run(exercise())


def test_approval_derived_from_an_estimate_remains_unconfirmed(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        case = await tools.update(case, ledger=[
            {"id": "E-REVIEW", "kind": "estimate", "statement": "Approval expected", "value": True},
            {"id": "F-APPROVAL", "kind": "fact", "statement": "Approval derived from estimate", "value": True,
             "citation": source, "depends_on": ["E-REVIEW"]},
        ], options=[{"id": "one", "label": "One", "approval_ids": ["F-APPROVAL"]}])
        option = (await tools.propose(case))["options"][0]
        assert {item["reason"] for item in option["blockers"]} == {"approval_required", "mandatory_requirements_not_defined"}

    asyncio.run(exercise())


@pytest.mark.parametrize("unit,expected", [("ms", "needs_input"), ("rps", "conditional")])
def test_binding_checks_engine_units_and_transitive_assumptions(tools, unit, expected):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        case = await tools.update(case, requirements=[requirement("R-SLO", "slo", source)],
                                  options=[{"id": "one", "label": "One"}],
                                  ledger=[hypothesis(), {"id": "E-PEAK", "kind": "estimate", "statement": "Forecast",
                                                          "value": 3, "unit": unit},
                                          {"id": "F-LOAD", "kind": "fact", "statement": "Derived load",
                                           "value": 3, "unit": unit, "citation": source, "depends_on": ["E-PEAK"]}],
                                  checks=[check("slo", "one", {"operation": "slo", "input": {
                                      "arrivalRps": 3, "workers": 4, "serviceMs": 10, "targetMs": 100,
                                  }}, requirement_ids=["R-SLO"], bindings=[{"field": "input.arrivalRps",
                                                                             "ledger_id": "F-LOAD", "unit": unit}])])
        run = await tools.check(case, "slo")
        assert run["data"]["verdict"] == expected
        if unit == "ms":
            assert run["missingInputs"][0]["reason"] == "unit_mismatch"
        else:
            assert "E-PEAK" in run["assumptions"]
        assert (await tools.propose(case))["options"][0]["status"] == "conditional"

    asyncio.run(exercise())


@pytest.mark.parametrize("unit,verdict", [("ms", "needs_input"), ("件", "verified")])
def test_constraint_binding_checks_the_unit_of_a_variable_limit(tools, unit, verdict):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        engine = {"operation": "constraint", "problem": {
            "version": 1, "cost_unit": "円", "variables": [{"id": "records", "unit": "件", "min": 0, "max": 10000}],
            "requirements": [{"id": "R-LIMIT", "statement": "4,000件を扱える", "class": "hard",
                              "bound": {"variable": "records", "operator": ">=", "value": 4000}}],
        }}
        case = await tools.update(
            case, options=[{"id": "one", "label": "One"}],
            ledger=[hypothesis(), {"id": "F-LIMIT", "kind": "fact", "statement": "現在の上限",
                                  "value": 5000, "unit": unit, "citation": source}],
            requirements=[requirement("R-LIMIT", "constraint", source)],
            checks=[check("limit", "one", engine, requirement_ids=["R-LIMIT"],
                          bindings=[{"field": "problem.variables.0.max", "ledger_id": "F-LIMIT", "unit": unit}])],
        )
        run = await tools.check(case, "limit")
        assert run["data"]["verdict"] == verdict
        if verdict == "needs_input":
            assert run["missingInputs"][0]["reason"] == "unit_mismatch"

    asyncio.run(exercise())


def test_saved_case_with_an_old_ambiguous_binding_stays_readable(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        binding = {"field": "input.arrivalRps", "ledger_id": "F-RATE", "unit": "rps"}
        engine = {"operation": "slo", "input": {"arrivalRps": 3, "workers": 4, "serviceMs": 10, "targetMs": 100}}
        case = await tools.update(
            case, options=[{"id": "one", "label": "One"}],
            ledger=[hypothesis(), {"id": "F-RATE", "kind": "fact", "statement": "Measured rate",
                                  "value": 3, "unit": "rps", "citation": source}],
            requirements=[requirement("R-SLO", "slo", source)],
            checks=[check("rate", "one", engine, requirement_ids=["R-SLO"], bindings=[binding])],
        )
        duplicate = check("rate", "one", engine, requirement_ids=["R-SLO"], bindings=[binding, binding])
        rejected = await tools.raw("kakudo_rfp_update", {"request_id": id_(), "case_id": case["case_id"],
                                   "base_case_version_id": case["case_version_id"], "checks": [duplicate]})
        assert rejected.isError and json.loads(rejected.content[0].text)["fields"][0]["path"] == "checks.0"
        with open_store() as projects, projects.write():
            store = CaseStore(projects)
            _, state = store.version(case["case_id"], case["case_version_id"])
            stored_checks = state.checks["rate"].bindings
            stored_checks.append(stored_checks[0])
            legacy_version = store.save_version(case["case_id"], case["case_version_id"], state, id_(), START)
        legacy_case = {**case, "case_version_id": legacy_version}
        read = await tools.call("read", {"case_id": case["case_id"]})
        assert read["data"]["case_version_id"] == legacy_version
        assert len(read["data"]["state"]["checks"]["rate"]["bindings"]) == 2

        result = await tools.check(legacy_case, "rate")
        assert result["data"]["verdict"] == "needs_input"
        assert result["missingInputs"][0]["reason"] == "invalid_input_binding"
        repaired = await tools.update(legacy_case, checks=[check(
            "rate", "one", engine, requirement_ids=["R-SLO"], bindings=[binding],
        )])
        assert (await tools.check(repaired, "rate"))["data"]["verdict"] == "verified"

    asyncio.run(exercise())


def test_large_proposal_returns_a_receipt_and_can_be_retrieved_in_pages(tools, monkeypatch):
    async def exercise():
        case = await tools.create()
        options = [{"id": f"option-{index}", "label": f"連携候補 {index}"} for index in range(20)]
        case = await tools.update(case, options=options)
        monkeypatch.setattr(server, "RESULT_LIMIT", 1200)
        request = {"request_id": id_(), "case_id": case["case_id"], "case_version_id": case["case_version_id"]}
        proposal = await tools.call("propose", request)
        assert proposal["status"] == "partial"
        assert proposal["data"]["reason"] == "result_too_large"
        assert proposal["data"]["promotion"] == "current"
        assert await tools.call("propose", request) == proposal
        partial = await tools.call("read", {"case_id": case["case_id"], "proposal_id": proposal["data"]["proposal_id"]})
        assert partial["status"] == "partial" and partial["data"]["reason"] == "result_too_large"

        cursor = 0
        pages = []
        while cursor is not None:
            read = await tools.call("read", {"case_id": case["case_id"], "proposal_id": proposal["data"]["proposal_id"],
                                             "cursor": cursor, "max_bytes": 110})
            assert read["status"] == "complete"
            pages.append(read["data"]["text"])
            cursor = read["data"]["next_cursor"]
        saved = json.loads("".join(pages))
        assert {item["id"] for item in saved["options"]} == {item["id"] for item in options}

    asyncio.run(exercise())


def test_attachment_batch_has_a_shared_byte_budget(tools, tmp_path, monkeypatch):
    contents = b"a" * 60
    for name in ("one.txt", "two.txt"):
        (tmp_path / name).write_bytes(contents)
    monkeypatch.setattr(rfp_documents, "MAX_PAYLOAD_BYTES", 100)

    async def exercise():
        case = await tools.create()
        documents = [{"document": {"kind": "file", "label": name, "import_root_id": "fixtures", "relative_path": name,
                                    "sha256": sha256(contents).hexdigest()}} for name in ("one.txt", "two.txt")]
        result = await tools.call("update", {"request_id": id_(), "case_id": case["case_id"],
            "base_case_version_id": case["case_version_id"], "documents": documents})
        assert result["status"] == "failed" and result["data"]["reason"] == "document_batch_too_large"
        with open_store() as store:
            assert len(store.list_artifacts(case["case_id"], "rfp_document")) == 1
        attached = await tools.update(case, documents=documents[:1])
        assert len(attached["documents"]) == 1

    asyncio.run(exercise())


def test_saved_documents_survive_source_loss_retries_and_over_twenty_versions(tools, tmp_path):
    original = "  最初の提案依頼\r\n条件の行\n "
    contents = ("𠮷日本語" * 9000 + "\r\n補足\n").encode()
    imported = tmp_path / "large.txt"
    imported.write_bytes(contents)

    async def exercise():
        case = await tools.create(original)
        initial = case.copy()
        too_big = await tools.raw("kakudo_rfp_create", {"request_id": id_(), "name": "large", "rfp": pasted(contents.decode())})
        assert too_big.isError and too_big.content[0].text == "invalid_input"
        source = {"kind": "file", "label": "添付仕様", "import_root_id": "fixtures", "relative_path": "large.txt",
                  "sha256": sha256(contents).hexdigest()}
        request = {"request_id": id_(), "case_id": case["case_id"], "base_case_version_id": case["case_version_id"],
                   "documents": [{"document": source}]}
        first = await tools.call("update", request)
        assert first["status"] == "complete", first
        version = first["data"]["documents"][0]
        imported.unlink()
        tools.reconnect()
        assert await tools.call("update", request) == first
        conflict = await tools.call("update", {**request, "documents": []})
        assert conflict["status"] == "conflict" and conflict["data"]["reason"] == "request_id_conflict"

        case_id, latest = case["case_id"], first["data"]
        for revision in range(21):
            latest = await tools.update(latest, documents=[{"document_id": initial["rfp"]["document_id"],
                                                            "document": pasted(f"改訂版 {revision}\n")}])
        first_rfp = await tools.call("read_document", {"case_id": case_id,
                                                       "document_version_id": initial["rfp"]["document_version_id"]})
        assert first_rfp["data"]["text"] == original
        assert first_rfp["data"]["sha256"] == sha256(original.encode()).hexdigest()
        original_version = await tools.call("read", {"case_id": case_id, "case_version_id": initial["case_version_id"]})
        assert original_version["data"]["state"]["documents"][initial["rfp"]["document_id"]] == initial["rfp"]

        cursor = None
        chunks = []
        doc = {"case_id": case_id, "document_version_id": version["document_version_id"]}
        while True:
            page = (await tools.call("read_document", {**doc, "cursor": cursor, "max_bytes": 11200}))["data"]
            chunks.append(page["text"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        assert "".join(chunks).encode() == contents
        partial = (await tools.call("read_document", {**doc, "start_line": 2, "end_line": 2}))["data"]
        assert partial["text"] == "補足\n"
        another = await tools.create()
        foreign = await tools.call("read_document", {**doc, "case_id": another["case_id"]})
        assert foreign["status"] == "failed" and foreign["data"]["reason"] == "record_not_found"
        with open_store() as store:
            assert len(store.list_artifacts(case_id, "rfp_document")) == 23
            store.prune(case_id, "rfp_document", keep=0)
            assert len(store.list_artifacts(case_id, "rfp_document")) == 23
            with pytest.raises(StoreError):
                store.set_pinned(version["document_version_id"], False)

    asyncio.run(exercise())


@pytest.mark.parametrize("relative", ["../foreign.txt", "shortcut.txt"])
def test_import_refuses_traversal_and_links(tools, tmp_path, relative):
    target = tmp_path / "target.txt"
    target.write_text("data")
    (tmp_path / "shortcut.txt").symlink_to(target)
    file = {"kind": "file", "label": "Attachment", "import_root_id": "fixtures", "relative_path": relative,
            "sha256": sha256(b"data").hexdigest()}

    async def exercise():
        result = await tools.call("create", {"request_id": id_(), "name": "import", "rfp": file})
        assert result["status"] == "failed" and result["data"]["reason"] in ("invalid_import_path", "import_file_unavailable")
        with open_store() as store:
            assert not store.list_projects(include_empty=True)

    asyncio.run(exercise())


def test_request_lease_fences_superseded_execution(tmp_path):
    with open_store(tmp_path / "case.sqlite3") as projects:
        store = CaseStore(projects)
        request = CreateCase(request_id=id_(), name="Case", rfp=pasted("original"))
        original = store.claim("create", request, START, 10)
        assert isinstance(original, Claim)
        assert store.claim("create", request, START + timedelta(seconds=9), 10).status == "running"
        retry = store.claim("create", request, START + timedelta(seconds=10), 10)
        assert retry.generation == original.generation + 1 and retry.received_at == original.received_at
        with pytest.raises(CaseError, match="request_superseded"):
            store.finish(original, lambda: pytest.fail("stale work was permitted to write"))
        result = CaseResult(status="complete", data={"result": 1})
        assert store.finish(retry, lambda: result) == result
        assert store.claim("create", request, START + timedelta(seconds=30), 10) == result


def capacity_problem(records):
    problem = yaml.safe_load((CHECKOUT / "constraint-repair" / "if-throughput.yaml").read_text())
    for item in problem["requirements"][:2]:
        item["class"] = "hard"
        item.pop("relax")
    problem["requirements"][0]["bound"]["value"] = records
    problem["requirements"][2]["ledger_id"] = "H-QUOTA"
    return {"operation": "constraint", "problem": problem}


def effort_check():
    fixtures = ROOT / "tests" / "fixtures" / "kakudo-mcp-v1.json"
    data = json.loads(fixtures.read_text())["effort"]["input"]
    data.update({"items": [{**item, "count": 1} for item in data["items"]],
                 "startDate": START.date().isoformat(), "dependency": "none"})
    return {"operation": "effort", "input": {**data, "allowAssumptions": True}}


def test_quote_flags_unconfirmed_effort_and_a_past_start_date(tools):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        plan = effort_check()
        plan["input"]["startDate"] = START.date().isoformat()
        options = [{"id": key, "label": key} for key in ("known", "pending", "exploratory")]
        attempts = [check(f"observed-{item['id']}", item["id"], observed(observation, source), requirement_ids=["R-IF"])
                    for item in options]
        attempts += [check("estimate-known", "known", plan),
                     check("estimate-pending", "pending", plan, depends_on=["Q-WAIT"]),
                     check("estimate-exploratory", "exploratory", plan, purpose="explore")]
        case = await tools.update(case, options=options, requirements=[requirement("R-IF", "observation", source)],
                                  ledger=[hypothesis(), {"id": "Q-WAIT", "kind": "question", "statement": "Time to get access?"}],
                                  checks=attempts)
        for attempt in attempts:
            await tools.check(case, attempt["id"])

        proposal = await tools.propose(case)
        quotes = {row["id"]: row["schedule_quote"] for row in proposal["options"]}
        assert quotes["known"]["status"] == "evidence_backed"
        assert quotes["pending"]["status"] == "conditional"
        assert quotes["pending"]["estimates"][0]["conditions"] == ["unconfirmed_effort_inputs"]
        assert quotes["exploratory"]["status"] == "conditional"
        assert quotes["exploratory"]["estimates"][0]["conditions"] == ["exploratory_effort"]
        question = next(item for item in proposal["important_inputs"] if item["id"] == "Q-WAIT")
        assert question["option_ids"] == ["pending"]

        tools.time = START + timedelta(days=1)
        current = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert current["proposal_status"] == "reevaluate"
        revised = await tools.propose(case, expected_proposal_id=proposal["proposal_id"])
        known = next(row["schedule_quote"] for row in revised["options"] if row["id"] == "known")
        assert known["status"] == "conditional" and known["estimates"][0]["conditions"] == ["start_date_passed"]
        assert revised["promotion"] == "current"

    asyncio.run(exercise())


def test_bound_check_does_not_hide_independent_verification_failure(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        reduced_batch = capacity_problem(10000)
        rate = reduced_batch["problem"]["requirements"][2]
        rate["bound"]["value"] = 20
        rate["class"] = "hard"
        rate.pop("ledger_id")
        rate.pop("relax")
        reduced_batch["problem"]["requirements"][3]["bound"]["value"] = 70
        case = await tools.update(case, requirements=[requirement("IF-001", "constraint", source)],
            options=[{"id": "one", "label": "One"}], ledger=[hypothesis(),
                {"id": "H-QUOTA", "kind": "hypothesis", "statement": "Quota"},
                {"id": "F-RATE", "kind": "fact", "statement": "Confirmed quota", "value": 20,
                 "unit": "回/分", "citation": source}], checks=[
                    check("normal", "one", capacity_problem(10000), requirement_ids=["IF-001"],
                          bindings=[{"field": "problem.requirements.2.bound.value", "ledger_id": "F-RATE", "unit": "回/分"}]),
                    check("reduced-batch", "one", reduced_batch, requirement_ids=["IF-001"]),
                ])
        assert (await tools.check(case, "normal"))["data"]["verdict"] == "verified"
        not_yet_verified = await tools.propose(case)
        assert not_yet_verified["options"][0]["status"] == "conditional"
        assert (await tools.check(case, "reduced-batch"))["data"]["verdict"] == "failed"
        proposal = await tools.propose(case, expected_proposal_id=not_yet_verified["proposal_id"])
        assert proposal["options"][0]["status"] == "blocked" and proposal["options"][0]["schedule_quote"] is None

    asyncio.run(exercise())


@pytest.mark.parametrize("rate,large_status", [(10, "blocked"), (20, "available")])
def test_first_answer_runs_only_changed_checks_and_gates_same_option_estimates(tools, rate, large_status):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        attempts = [check(f"capacity-{choice}", choice, capacity_problem(count), requirement_ids=["IF-001"],
                          bindings=[{"field": "problem.requirements.2.bound.value", "ledger_id": "Q-API", "unit": "回/分"}])
                    for choice, count in (("small", 5000), ("large", 10000))]
        provisional_input = capacity_problem(10000)
        premise = provisional_input["problem"]["requirements"][2]
        premise["class"] = "hard"
        premise.pop("ledger_id")
        premise.pop("relax")
        attempts.append(check("capacity-preview", "large", provisional_input, requirement_ids=["IF-001"]))
        attempts.extend(check(f"effort-{choice}", choice, effort_check(), depends_on=["Q-API"])
                        for choice in ("small", "large", "unknown"))
        attempts.append(check("independent", "small", observed(observation, source), requirement_ids=["IF-TEST"]))
        options = [{"id": name, "label": name} for name in ("small", "large", "unknown")]
        options[0]["cost_basis"] = {"unit": "円", "per_person_day": 50000, "fixed_cost": 10000, "citation": source}
        case = await tools.update(case, requirements=[requirement("IF-001", "constraint", source),
                                                       requirement("IF-TEST", "observation", source, option_ids=["small"])],
                                  ledger=[hypothesis(), {"id": "Q-API", "kind": "question", "statement": "API 呼出上限はいくつか"},
                                          {"id": "H-QUOTA", "kind": "hypothesis", "statement": "毎分10回までを想定"}],
                                  options=options, checks=attempts)
        pending = await tools.check(case, "capacity-large")
        assert pending["status"] == "needs_input" and pending["missingInputs"][0]["ledger_id"] == "Q-API"
        preview = await tools.check(case, "capacity-preview")
        assert preview["data"]["report"]["proof"] == "UNSAT"
        unaffected = await tools.check(case, "independent")
        before = await tools.check(case, "effort-large")
        assert before["status"] == "conditional", before
        provisional = await tools.propose(case)
        original_large = next(row for row in provisional["options"] if row["id"] == "large")
        assert original_large["status"] == "conditional"
        assert [(item["check_id"], item["adoption_basis"]) for item in original_large["requirements"][0]["evidence"]] == [
            ("capacity-preview", False), ("capacity-large", True),
        ]
        cap_input = next(row for row in provisional["important_inputs"] if row["id"] == "Q-API")
        assert cap_input["reason"] == "unresolved_input" and set(cap_input["option_ids"]) == {"large", "small"}
        assert cap_input["statement"] == "API 呼出上限はいくつか"
        original_version = case["case_version_id"]
        tools.time += timedelta(minutes=5)
        answer = {"document": pasted(f"呼出上限は毎分{rate}回です。", "顧客回答"), "observed_at": tools.time.isoformat(),
                  "resolves": ["Q-API"], "fact": {"id": "F-QUOTA", "value": rate, "unit": "回/分"},
                  "citation": {"start_line": 1, "end_line": 1}}
        case = await tools.update(case, answer=answer)
        assert set(case["recheck_ids"]) == {item["id"] for item in attempts if item["id"] not in ("independent", "capacity-preview")}
        assert case["reused_executions"] == {"independent": unaffected["data"]["execution_id"],
                                             "capacity-preview": preview["data"]["execution_id"]}
        for item in case["recheck_ids"]:
            checked = await tools.check(case, item)
            assert checked["status"] in ("complete", "conditional"), checked
            if item.startswith("capacity"):
                run = (await tools.call("read", {"case_id": case["case_id"], "execution_id": checked["data"]["execution_id"]}))["data"]
                assert run["inputs"]["problem"]["requirements"][2]["bound"]["value"] == rate
                assert run["inputs"]["problem"]["requirements"][2]["class"] == "hard"
        evaluated = await tools.propose(case)
        options = {item["id"]: item for item in evaluated["options"]}
        assert options["small"]["status"] == "available", options
        assert options["small"]["schedule_quote"]["status"] == "evidence_backed"
        estimate = options["small"]["schedule_quote"]["estimates"][0]
        assert estimate["modeled_cost"]["p80"] == 50000 * estimate["person_days"]["p80"] + 10000
        assert options["small"]["requirements"][1]["evidence"][0]["case_version_id"] == original_version
        assert options["large"]["status"] == large_status
        assert (options["large"]["schedule_quote"] is None) == (large_status == "blocked")
        assert options["unknown"]["status"] == "conditional"
        assert options["unknown"]["schedule_quote"]["status"] == "conditional"
        assert options["small"]["schedule_quote"]["estimates"][0]["calendar_days"] == before["data"]["report"]["completionCalendarDays"]
        assert options["unknown"]["requirements"][0]["evidence"] == []

    asyncio.run(exercise())


def test_design_adoption_and_business_expectations_are_distinct(tools):
    sample = CHECKOUT / "order-shipping"
    file_names = ["ledger.yaml", "orders.openapi.yaml", "shipment.schema.json"]
    design = json.loads((sample / "design.json").read_text())

    async def exercise():
        case = await tools.create("配送先と顧客IDを引き渡す。")
        source = cite(case)
        case = await tools.update(case, documents=[{"document": pasted((sample / name).read_text(), name)}
                                                   for name in file_names])
        files = [{"name": item["label"], "document_version_id": item["document_version_id"]} for item in case["documents"]]
        setups = [("normal", "address-present", "合成ギフト配送先"), ("uncertain", "missing-evidence", "合成マスタ住所"),
                  ("wrong-value", "address-present", "合成マスタ住所"), ("empty", "insufficient-candidates", None)]
        attempts = []
        for id_, case_name, destination in setups:
            expected = {"shipment.destination": destination, "shipment.customer_id": "C-TEST-01"}
            engine = {"operation": "design", "design": design, "case_id": case_name, "files": files,
                      "expectations": [{"sample_index": 0, "expected": expected,
                                        "citation": source, "requirement_ids": ["R-ADDRESS"]}] if destination else []}
            attempts.append(check(id_, id_, engine, requirement_ids=["R-ADDRESS"]))
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-ADDRESS", "design", source)],
                                  options=[{"id": id_, "label": id_} for id_, _, _ in setups], checks=attempts)
        checks = {id_: (await tools.check(case, id_))["data"] for id_, _, _ in setups}
        assert checks["normal"]["verdict"] == "verified" and checks["normal"]["report"]["adoption"] == "adoptable"
        assert checks["uncertain"]["verdict"] == "partial" and checks["uncertain"]["report"]["adoption"] == "partial"
        assert checks["uncertain"]["report"]["business_checks"][0]["passed"] is True
        assert checks["uncertain"]["report"]["confirmations"][0]["id"] == "Q-001"
        assert checks["wrong-value"]["verdict"] == "failed" and checks["wrong-value"]["report"]["adoption"] == "adoptable"
        assert checks["wrong-value"]["report"]["business_checks"][0]["passed"] is False
        assert checks["empty"]["report"]["candidate_shortages"][0]["field"] == "shipment.destination"
        for id_ in ("normal", "uncertain", "wrong-value"):
            run = await tools.call("read", {"case_id": case["case_id"], "execution_id": checks[id_]["execution_id"]})
            assert "error" not in run["data"]["data"]["samples"][0]["result"]
        evaluated = await tools.propose(case)
        assert {row["id"]: row["status"] for row in evaluated["options"]} == {
            "normal": "available", "uncertain": "conditional", "wrong-value": "blocked", "empty": "conditional",
        }

    asyncio.run(exercise())


def test_existing_virtual_if_checks_the_expected_fault(tools):
    design = json.loads((CHECKOUT / "semantic-integration" / "artifacts" / "integration-design.json").read_text())

    async def exercise():
        case = await tools.create("未対応の単位を受け取ったら処理を止める。")
        source = cite(case)
        virtual = {"operation": "virtual_if", "flow": design["flow"],
                   "mappings": design["optimization"]["selected_mappings"], "order_no": design["execution"]["order_no"],
                   "fault": {"scenario": "unknown_unit"}, "expect_success": False, "expect_error": "UNKNOWN_UNIT",
                   "citation": source}
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-FAULT", "virtual_if", source)],
                                  options=[{"id": "one", "label": "One"}],
                                  checks=[check("fault", "one", virtual, requirement_ids=["R-FAULT"])])
        run = (await tools.check(case, "fault"))["data"]
        assert run["verdict"] == "verified" and run["report"]["success"] is False
        assert "UNKNOWN_UNIT" in run["report"]["error"]
        proposal = await tools.propose(case)
        assert proposal["options"][0]["requirements"][0]["evidence"][0]["execution_id"] == run["execution_id"]

    asyncio.run(exercise())


def test_design_verifies_an_explicitly_expected_sample_rejection(tools):
    sample = CHECKOUT / "order-shipping"
    file_names = ["ledger.yaml", "orders.openapi.yaml", "shipment.schema.json"]
    design = json.loads((sample / "design.json").read_text())
    design["cases"]["address-present"]["samples"][0]["order.shipping_address"] = 42

    async def exercise():
        case = await tools.create("型が違う配送先はエラーとして扱う。")
        source = cite(case)
        case = await tools.update(case, documents=[{"document": pasted((sample / name).read_text(), name)}
                                                   for name in file_names])
        files = [{"name": item["label"], "document_version_id": item["document_version_id"]} for item in case["documents"]]
        engine = {"operation": "design", "design": design, "case_id": "address-present", "files": files,
                  "expectations": [{"sample_index": 0, "expected": {"error": "input_outside_domain",
                                  "location": "/order.shipping_address"}, "citation": source, "requirement_ids": ["R-ERROR"]}]}
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-ERROR", "design", source)],
                                  options=[{"id": "one", "label": "One"}],
                                  checks=[check("reject", "one", engine, requirement_ids=["R-ERROR"])])
        checked = (await tools.check(case, "reject"))["data"]
        assert checked["report"]["business_checks"][0]["passed"] is True
        assert checked["verdict"] == "verified"
        assert (await tools.propose(case))["options"][0]["status"] == "available"

    asyncio.run(exercise())


@pytest.mark.parametrize("outcome,verdict", [(None, "failed"), ("output", "verified")])
def test_design_distinguishes_error_looking_business_output(tools, outcome, verdict):
    sample = CHECKOUT / "order-shipping"
    design = json.loads((sample / "design.json").read_text())
    target = json.loads((sample / "shipment.schema.json").read_text())
    expected = {"error": "input_outside_domain", "location": "/order.shipping_address"}
    aliases = {"shipment.destination": "error", "shipment.customer_id": "location"}
    target["required"] = [aliases[key] for key in target["required"]]
    target["properties"] = {aliases[key]: field for key, field in target["properties"].items()}
    design["target"]["field_basis"] = dict.fromkeys(expected, "F-003")
    for candidate in design["candidates"].values():
        candidate["outputs"] = {aliases[key]: expression for key, expression in candidate["outputs"].items()}
    design["cases"]["address-present"]["samples"][0].update(
        {"order.shipping_address": expected["error"], "order.customer_id": expected["location"]})

    async def exercise():
        case = await tools.create("変換結果に error と location の業務項目を含む。")
        source = cite(case)
        ledger = (sample / "ledger.yaml").read_text()
        for original, alias in aliases.items():
            ledger = ledger.replace(original, alias)
        files = {"ledger.yaml": ledger,
                 "orders.openapi.yaml": (sample / "orders.openapi.yaml").read_text(),
                 "shipment.schema.json": json.dumps(target)}
        case = await tools.update(case, documents=[{"document": pasted(text, name)} for name, text in files.items()])
        expectation = {"sample_index": 0, "expected": expected, "citation": source, "requirement_ids": ["R-RESULT"]}
        if outcome:
            expectation["outcome"] = outcome
        engine = {"operation": "design", "design": design, "case_id": "address-present", "expectations": [expectation],
                  "files": [{"name": item["label"], "document_version_id": item["document_version_id"]}
                            for item in case["documents"]]}
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-RESULT", "design", source)],
                                  options=[{"id": "one", "label": "One"}],
                                  checks=[check("result", "one", engine, requirement_ids=["R-RESULT"])])
        result = (await tools.check(case, "result"))["data"]
        assert result["report"]["adoption"] == "adoptable"
        assert result["verdict"] == verdict
        comparison = result["report"]["business_checks"][0]
        assert comparison["passed"] is (verdict == "verified")
        assert comparison["expected_outcome"] == (outcome or "error") and comparison["actual_outcome"] == "output"

    asyncio.run(exercise())


def test_wait_can_only_choose_options_still_available_in_each_branch(tools):
    hour = timedelta(hours=1)

    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        closes = {"at": (START + hour).isoformat(), "inclusive": False, "citation": source}
        use_by = {**closes, "at": (START + 10 * hour).isoformat(), "inclusive": True}
        study = {"loss_unit": "点", "outcomes": [{"id": "reply", "available_at": (START + 2 * hour).isoformat(), "probability": 1,
                                                  "probability_basis": source, "losses": {"fast": 50, "slot": 30, "fallback": 60},
                                                  "approvals": {"Q-ACCESS": True}, "resolves": ["Q-ACCESS"]}],
                 "paths": [{"id": "commit", "decide_now": "fast"}, {"id": "wait"}]}
        case = await tools.update(case, ledger=[hypothesis(), {"id": "Q-ACCESS", "kind": "question", "statement": "接続承認"}],
                                  requirements=[requirement("R-IF", "observation", source)],
                                  steps=[{"id": "baseline", "label": "共通試作", "duration_seconds": 200},
                                         {"id": "use-slot", "label": "予約枠で確認", "duration_seconds": 100,
                                          "after": ["baseline"], "window_id": "slot"}],
                                  windows=[{"id": "slot", "label": "接続試験枠", "book_by": closes, "use_by": use_by,
                                            "booking_seconds": 60}],
                                  options=[{"id": "fast", "label": "今決める案", "decide_by": closes},
                                           {"id": "slot", "label": "枠を使う案", "steps": ["baseline", "use-slot"]},
                                           {"id": "fallback", "label": "回答後の代替案", "approval_ids": ["Q-ACCESS"]}],
                                  checks=[check(id_, id_, observed(observation, source), requirement_ids=["R-IF"])
                                          for id_ in ("fast", "slot", "fallback")], study=study)
        case_unbooked = case
        for id_ in ("fast", "slot", "fallback"):
            assert (await tools.check(case, id_))["data"]["verdict"] == "verified"
        initial = await tools.propose(case)
        assert initial["study"]["recommended_path_id"] == "commit"
        approval_input = next(item for item in initial["important_inputs"] if item["id"] == "Q-ACCESS")
        assert approval_input["statement"] == "接続承認"
        reply_timing = next(row for row in approval_input["reply_timing"] if row["path_id"] == "wait")
        assert reply_timing["reply_at"] == (START + 2 * hour).isoformat(timespec="microseconds")
        booking_input = next(item for item in initial["important_inputs"] if item["reason"] == "reservation_receipt_required")
        assert booking_input["decision_deadline"]["reason"] == "reservation_closed"
        assert booking_input["decision_deadline"]["inclusive"] is False
        wait = next(path for path in initial["study"]["paths"] if path["id"] == "wait")
        assert wait["expected_loss"] == 60 and wait["branches"][0]["available_options"] == ["fallback"]
        lost_slot = next(row for row in wait["branches"][0]["reply_windows"] if row["option_id"] == "slot")
        assert lost_slot["timely_reply"] is False and lost_slot["answer_by"]["reason"] == "reservation_closed"
        assert next(item for item in initial["options"] if item["id"] == "slot")["ready_steps"] == ["baseline"]

        tools.time += timedelta(minutes=10)
        with_plan = await tools.update(case, study={**study, "outcomes": [
            {**study["outcomes"][0], "reservations": {"slot": {"status": "secured"}}},
        ], "paths": [*study["paths"], {
            "id": "reserve_wait", "reserve_windows": ["slot"], "start_steps": ["baseline"], "cost": 2,
        }]})
        planned = await tools.propose(with_plan)
        assert planned["study"]["recommended_path_id"] == "reserve_wait"
        simulated = next(path for path in planned["study"]["paths"] if path["id"] == "reserve_wait")
        assert simulated["expected_loss"] == 32 and simulated["prior_steps"][0]["id"] == "baseline"
        assert simulated["branches"][0]["option_id"] == "slot"
        assert simulated["branches"][0]["decision_at"] == wait["branches"][0]["decision_at"]
        saved_slot = next(row for row in simulated["branches"][0]["reply_windows"] if row["option_id"] == "slot")
        assert saved_slot["timely_reply"] is True and saved_slot["answer_by"]["reason"] == "window_use_closed"
        assert simulated["decision_deadline"]["at"] < simulated["branches"][0]["reply_at"] < saved_slot["answer_by"]["at"]
        assert next(item for item in planned["options"] if item["id"] == "slot")["status"] == "conditional"

        receipt = {"window_id": "slot", "secured_at": tools.time.isoformat(), "use_by": use_by, "citation": source}
        booked = await tools.update(with_plan, receipts=[receipt])
        tools.time = START + hour
        replay = await tools.propose(case_unbooked, as_of=START.isoformat())
        assert replay["promotion"] == "replay"
        assert replay["study"] == initial["study"]
        for offset, fast in ((-1, "available"), (0, "expired"), (1, "expired")):
            as_of = (START + hour + timedelta(microseconds=offset)).isoformat()
            no_receipt = await tools.propose(case_unbooked, as_of=as_of)
            has_receipt = await tools.propose(booked, as_of=as_of)
            no = {item["id"]: item["status"] for item in no_receipt["options"]}
            yes = {item["id"]: item["status"] for item in has_receipt["options"]}
            assert no["fast"] == yes["fast"] == fast
            assert no["slot"] == "expired"  # booking takes another minute
            assert yes["slot"] == "available"
            assert yes["fallback"] == "conditional"

        answer = {"document": pasted("接続試験を承認します。"), "observed_at": tools.time.isoformat(),
                  "resolves": ["Q-ACCESS"], "fact": {"id": "F-ACCESS", "value": True},
                  "citation": {"start_line": 1, "end_line": 1}}
        answered = await tools.update(booked, answer=answer)
        assert not answered["recheck_ids"]
        at_same_time = await tools.propose(answered, as_of=tools.time.isoformat())
        statuses = {item["id"]: item["status"] for item in at_same_time["options"]}
        assert statuses == {"fast": "expired", "slot": "available", "fallback": "available"}

    asyncio.run(exercise())


def test_preparation_duration_can_change_a_time_limited_choice(tools):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)],
            ledger=[hypothesis(), {"id": "Q", "kind": "question", "statement": "採用の承認"}],
            options=[{"id": "slot", "label": "期限付きの変更", "approval_ids": ["Q"], "decide_by": {
                "at": (START + timedelta(seconds=100)).isoformat(), "inclusive": False, "citation": source,
            }}],
            checks=[check("slot", "slot", observed(observation, source), requirement_ids=["R-IF"])],
            steps=[{"id": "prepare", "label": "先行作業", "duration_seconds": 60, "duration_range": {"low": 30, "high": 120}}],
            study={"loss_unit": "点", "outcomes": [{"id": "approved", "available_after_seconds": 40,
                                                    "approvals": {"Q": True}, "resolves": ["Q"], "losses": {"slot": 10},
                                                    "fallback_loss": 100, "probability": 1, "probability_basis": source}],
                   "paths": [{"id": "prepare", "start_steps": ["prepare"]}]},
        )
        await tools.check(case, "slot")
        study = (await tools.propose(case, summary=True))["study"]
        assert study["recommended_path_id"] is None
        path = study["paths"][0]
        assert path["status"] == "conditional" and path["expected_loss"] is None
        assert path["preparation_timing"]["shorter"]["branches"][0]["option_id"] == "slot"
        assert path["preparation_timing"]["longer"]["branches"][0]["loss"] == 100

    asyncio.run(exercise())


@pytest.mark.parametrize("variable_loss, expected_loss", [(10, None), (100, 80)])
def test_loss_comparison_waits_for_timing_that_can_change_the_choice(tools, variable_loss, expected_loss):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        case = await tools.update(
            opened, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            options=[{"id": "variable", "label": "Variable", "steps": ["run"]}, {"id": "backup", "label": "Backup"}],
            steps=[{"id": "run", "label": "切替", "duration_seconds": 60, "duration_range": {"low": 30, "high": 90},
                    "complete_by": {"at": (START + timedelta(seconds=100)).isoformat(), "inclusive": False, "citation": source}}],
            checks=[check(id_, id_, observed(observation, source), requirement_ids=["R-IF"])
                    for id_ in ("variable", "backup")],
            study={"loss_unit": "点", "outcomes": [{"id": "reply", "available_after_seconds": 40,
                                                    "losses": {"variable": variable_loss, "backup": 80},
                                                    "probability": 1, "probability_basis": source}],
                   "paths": [{"id": "wait"}]},
        )
        await tools.check(case, "variable")
        await tools.check(case, "backup")
        study = (await tools.propose(case))["study"]
        path = study["paths"][0]
        assert path["expected_loss"] == expected_loss
        if expected_loss is None:
            assert study["recommended_path_id"] is None
            assert path["branches"][0]["status"] == "timing_unconfirmed"
            assert path["branches"][0]["uncertain_options"] == ["variable"]
        else:
            assert study["recommended_path_id"] == "wait"
            assert path["branches"][0]["option_id"] == "backup"

    asyncio.run(exercise())


def test_reservation_outcomes_and_correlation_change_the_advice(tools):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        book = {"at": (START + timedelta(hours=2)).isoformat(), "inclusive": False, "citation": source}
        use = {**book, "at": (START + timedelta(hours=8)).isoformat()}
        option_ids = ("direct", "slot", "fallback")
        outcomes = [
            {"id": f"{reply}-{result}", "available_after_seconds": 14400,
             "losses": {"direct": 12, "slot": 26, "fallback": 42}, "approvals": {"Q-DIRECT": reply == "good"},
             "reservations": {"slot": {"status": result}}}
            for reply in ("good", "bad") for result in ("secured", "failed")
        ]
        axis = {"id": "booking", "label": "予約成功率", "confirm_with": "枠の担当者", "citation": source,
                "when_true": {"good-secured": 0.4, "bad-secured": 0.6},
                "when_false": {"good-failed": 0.4, "bad-failed": 0.6}}
        study = {"loss_unit": "点", "outcomes": outcomes,
                 "paths": [{"id": "commit", "decide_now": "fallback"}, {"id": "wait", "cost": 7},
                           {"id": "reserve", "cost": 7, "reserve_windows": ["slot"], "reservation_costs": {"slot": 6}}]}
        case = await tools.update(
            case, ledger=[hypothesis(), {"id": "Q-DIRECT", "kind": "question", "statement": "Can the direct path pass?"}],
            requirements=[requirement("R-IF", "observation", source)],
            options=[{"id": "direct", "label": "Direct", "approval_ids": ["Q-DIRECT"]},
                     {"id": "slot", "label": "Slot", "steps": ["test"]}, {"id": "fallback", "label": "Fallback"}],
            windows=[{"id": "slot", "label": "Lab", "book_by": book, "use_by": use, "booking_seconds": 1200}],
            steps=[{"id": "test", "label": "Test", "window_id": "slot", "duration_seconds": 2700}],
            checks=[check(id_, id_, observed(observation, source), requirement_ids=["R-IF"]) for id_ in option_ids],
        )
        for id_ in option_ids:
            await tools.check(case, id_)
        for probability, loss, recommendation in ((1, 33.4, "reserve"), (0.5, 38.2, "wait"), (0.625, 37, None)):
            case = await tools.update(case, study={**study, "probability_axis": {**axis, "estimate": probability}})
            proposal = await tools.propose(case)
            paths = {row["id"]: row for row in proposal["study"]["paths"]}
            assert paths["reserve"]["expected_loss"] == pytest.approx(loss)
            assert paths["wait"]["expected_loss"] == pytest.approx(37)
            assert proposal["study"]["recommended_path_id"] == recommendation
            if recommendation is None:
                assert proposal["study"]["tied_paths"] == ["reserve", "wait"]
            assert next(row for row in proposal["options"] if row["id"] == "slot")["status"] == "conditional"
            threshold = next(row for row in proposal["study"]["probability_thresholds"]
                             if set(row["paths"]) == {"wait", "reserve"})
            assert threshold["tie_probability"] == pytest.approx(0.625)
            question = next(row for row in proposal["important_inputs"] if row["id"] == "booking")
            assert question["confirm_with"] == "枠の担当者"
            assert question["decision_deadline"]["reason"] == "reservation_closed"

        correlated = {**axis, "estimate": 0.5, "when_true": {"bad-secured": 1.0},
                      "when_false": {"good-failed": 0.8, "bad-failed": 0.2}}
        case = await tools.update(case, study={**study, "probability_axis": correlated})
        comparison = (await tools.propose(case))["study"]
        assert comparison["recommended_path_id"] == "reserve"
        assert next(row for row in comparison["paths"] if row["id"] == "reserve")["expected_loss"] == pytest.approx(35)

        no_result = [{**row, "reservations": {}} if row["id"] == "bad-secured" else row for row in outcomes]
        case = await tools.update(case, study={**study, "outcomes": no_result, "probability_axis": correlated})
        comparison = (await tools.propose(case))["study"]
        assert comparison["recommended_path_id"] is None
        path = next(row for row in comparison["paths"] if row["id"] == "reserve")
        assert path["status"] == "loss_unknown"
        assert next(row for row in path["branches"] if row["outcome_id"] == "bad-secured")["status"] == "reservation_outcome_unknown"

        late_result = [{**row, "reservations": {"slot": {"status": "secured", "confirmation_seconds": 28800}}}
                       if row["id"] == "bad-secured" else row for row in outcomes]
        case = await tools.update(case, study={**study, "outcomes": late_result, "probability_axis": correlated})
        comparison = (await tools.propose(case))["study"]
        path = next(row for row in comparison["paths"] if row["id"] == "reserve")
        late = next(row for row in path["branches"] if row["outcome_id"] == "bad-secured")
        assert late["option_id"] == "fallback"
        assert late["reservations"][0]["status"] == "secured"
        assert "slot" not in late["available_options"]
        reply_window = next(row for row in late["reply_windows"] if row["option_id"] == "slot")
        assert reply_window["answer_by"]["reason"] == "window_use_closed"
        assert reply_window["timely_reply"] is True and late["decision_at"] > reply_window["answer_by"]["at"]
        assert comparison["recommended_path_id"] == "wait"

    asyncio.run(exercise())


@pytest.mark.parametrize("kind", ["synthetic", "actual"])
def test_calendar_calibration_uses_historical_versions_and_keeps_baseline_forecasts(tools, kind):
    async def open_case():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        effort = {"operation": "effort", "input": {
            "problem": "RFP delivery fixture", "items": [{"label": "IF", "type": "api", "count": 1, "complexity": "standard"}],
            "teamSize": 2, "startDate": tools.time.date().isoformat(), "acceptance": "連携の受入れ", "acceptanceCount": 1,
            "dependency": "required", "dependencyDetail": "接続承認", "dependencyWait": {"base": 2, "low": 1, "high": 3},
            "dependency_wait_cause": "approval", "cohort": "integration",
        }}
        case = await tools.update(
            case, ledger=[hypothesis()], requirements=[requirement("R-IF", "observation", source)],
            options=[{"id": "one", "label": "One"}],
            checks=[check("verify", "one", observed(observation, source), requirement_ids=["R-IF"]),
                    check("estimate", "one", effort)],
        )
        for id_ in ("verify", "estimate"):
            await tools.check(case, id_)
        return case, source

    async def exercise():
        versions = []
        for index in range(4):
            tools.time = START + timedelta(days=index * 98)
            case, source = await open_case()
            proposal = await tools.propose(case)
            quote = proposal["options"][0]["schedule_quote"]
            assert quote["status"] == "evidence_backed"
            baseline = quote["estimates"][0]["calendar_days"]
            decided = tools.time
            choice = {"proposal_id": proposal["proposal_id"], "option_id": "one",
                      "decided_at": decided.isoformat(), "citation": source}
            case = await tools.update(case, adoptions=[choice])
            tools.time = decided + timedelta(days=baseline["p80"] + 9.99)
            waits = [{"cause": cause, "started_at": (decided + timedelta(days=first)).isoformat(),
                      "ended_at": (decided + timedelta(days=last)).isoformat(), "citation": source}
                     for cause, first, last in (("approval", 1, 4), ("approval", 2, 3), ("lab", 3, 5))]
            case = await tools.update(case, actuals=[{
                "proposal_id": choice["proposal_id"], "kind": kind, "status": "accepted",
                "started_at": decided.isoformat(), "observed_at": tools.time.isoformat(),
                "accepted_at": tools.time.isoformat(), "citation": source, "waits": waits,
            }])
            versions.append({key: case[key] for key in ("case_id", "case_version_id")})

        tools.time = START + timedelta(days=98 * 4)
        case, _ = await open_case()
        pre = await tools.propose(case)
        baseline = pre["options"][0]["schedule_quote"]["estimates"][0]["calendar_days"]
        spec = {"cohort": "integration", "kind": kind, "sources": versions, "split_at": (START + timedelta(days=196)).isoformat(),
                "minimum_training": 2, "minimum_evaluation": 2, "coverage_tolerance": 0.25, "p50_max_error_days": 1}
        calibrated = await tools.update(case, calibration=spec)
        report = calibrated["calibration"]
        assert report["status"] == "validated"
        assert report["raw_metrics"]["p80_coverage"] == 0
        assert report["calibrated_metrics"]["p80_coverage"] == 1
        assert report["metric_changes"]["p80_coverage"] == 1
        assert len(report["training"]) == len(report["evaluation"]) == 2
        assert report["wait_evaluation"] == {"cases": 2, "mae_days": 1, "missing": {},
                                             "by_cause": {"approval": {"cases": 2, "mae_days": 1, "bias_days": 1}}}
        assert report["evaluation"][0]["wait_days_by_cause"] == {"approval": 3, "lab": 2}
        assert report["evaluation"][0]["recorded_wait_days"] == 4
        assert report["evaluation"][0]["execution_calendar_days"] == pytest.approx(baseline["p80"] + 9.99)
        estimate = (await tools.propose(calibrated))["options"][0]["schedule_quote"]["estimates"][0]
        if kind == "actual":
            assert estimate["baseline_calendar_days"] == baseline
            assert estimate["calendar_days"]["p80"] == pytest.approx(baseline["p80"] + 9.99)
            assert estimate["calibration"]["profile_sha256"] == report["profile_sha256"]
        else:
            assert estimate["calendar_days"] == baseline and "calibration" not in estimate
        archived = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": pre["proposal_id"]}))["data"]
        assert archived["options"][0]["schedule_quote"]["estimates"][0]["calendar_days"] == baseline
        insufficient = await tools.update(calibrated, calibration={**spec, "minimum_evaluation": 3})
        assert insufficient["calibration"]["status"] == "insufficient_data"
        after = (await tools.propose(insufficient))["options"][0]["schedule_quote"]["estimates"][0]
        assert after["calendar_days"] == baseline and "calibration" not in after

    asyncio.run(exercise())


@pytest.mark.parametrize("inclusive", [True, False])
def test_read_detects_deadline_boundary_without_rerunning_checks(tools, inclusive):
    async def exercise():
        case, observation = await tools.create_with_observation()
        source = cite(case)
        limit = START + timedelta(minutes=5)
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-IF", "observation", source)],
                                  options=[{"id": "one", "label": "One", "decide_by": {
                                      "at": limit.isoformat(), "inclusive": inclusive, "citation": source,
                                  }}], checks=[check("scope", "one", observed(observation, source), requirement_ids=["R-IF"])])
        execution = (await tools.check(case, "scope"))["data"]["execution_id"]
        first = await tools.propose(case)
        assert first["promotion"] == "current"
        for delta, expected in ((-1, "current"), (0, "current" if inclusive else "reevaluate"), (1, "reevaluate")):
            tools.time = limit + timedelta(microseconds=delta)
            read = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
            assert read["proposal_status"] == expected
            assert read["executions"] == {"scope": execution}
            assert read["current_proposal_id"] == first["proposal_id"]
        second = await tools.propose(case, expected_proposal_id=first["proposal_id"])
        assert second["options"][0]["status"] == "expired"
        assert second["promotion"] == "current" and second["executions"] == {"scope": execution}

    asyncio.run(exercise())


def test_concurrent_updates_and_delayed_old_run_preserve_current_proposal(tools, monkeypatch):
    async def exercise():
        entered, finish = asyncio.Event(), asyncio.Event()
        compute = server.Calculations.compute
        called = 0

        async def stagger(self, operation, inputs):
            nonlocal called
            called += 1
            if called == 1:
                entered.set()
                await finish.wait()
            return await compute(self, operation, inputs)

        monkeypatch.setattr(server.Calculations, "compute", stagger)
        case = await tools.create()
        source = cite(case)
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-IF", "slo", source)],
                                  options=[{"id": "one", "label": "One"}], checks=[check("slo", "one", {
                                      "operation": "slo", "input": {"arrivalRps": 3, "workers": 4, "serviceMs": 10, "targetMs": 100},
                                  }, requirement_ids=["R-IF"])])
        old_version = case["case_version_id"]
        old_id = id_()
        original = asyncio.create_task(tools.check(case, "slo", request_id=old_id))
        try:
            await asyncio.wait_for(entered.wait(), timeout=3)
            same = await tools.check(case, "slo", request_id=old_id)
            assert same["status"] == "running"
            tools.time += timedelta(seconds=1)
            args = {"case_id": case["case_id"], "base_case_version_id": old_version}
            results = await asyncio.gather(*(tools.call("update", {**args, "request_id": id_(),
                                                                  "documents": [{"document": pasted(content)}]})
                                             for content in ("補足1", "補足2")))
            assert sorted(item["status"] for item in results) == ["complete", "conflict"]
            current = next(item["data"] for item in results if item["status"] == "complete")
            conflict = next(item["data"] for item in results if item["status"] == "conflict")
            assert current["case_version_id"] == conflict["case_version_id"] and current["recheck_ids"] == ["slo"]
            new_run = (await tools.check(current, "slo"))["data"]["execution_id"]
            current_first, current_second = await asyncio.gather(tools.propose(current), tools.propose(current))
            assert {current_first["promotion"], current_second["promotion"]} == {"current", "case_or_evidence_changed"}
            promoted = next(item for item in (current_first, current_second) if item["promotion"] == "current")
        finally:
            finish.set()
        old_run = await original
        previous = await tools.call("read", {"case_id": case["case_id"], "execution_id": old_run["data"]["execution_id"]})
        assert previous["data"]["case_version_id"] == old_version
        read = (await tools.call("read", {"case_id": case["case_id"]}))["data"]
        assert read["executions"] == {"slo": new_run} and read["current_proposal_id"] == promoted["proposal_id"]
        assert read["proposal_status"] == "current"
        equal_observation = await tools.check(current, "slo")
        new_id = equal_observation["data"]["execution_id"]
        assert new_id != new_run and equal_observation["data"]["report"] == old_run["data"]["report"]
        assert (await tools.call("read", {"case_id": case["case_id"]}))["data"]["proposal_status"] == "reevaluate"

    asyncio.run(exercise())


def test_v2_system_estimate_round_trip_and_expiry(tools):
    async def exercise():
        saved = json.loads(subprocess.check_output(
            [tools.config.node, "examples/effort-estimation/run.cjs", "estimate", "--sample", "approval", "--format", "json"],
            cwd=ROOT))
        tools.time = datetime(2026, 12, 13, tzinfo=UTC)
        payload = {"schemaVersion": 2, "snapshot": saved, "validUntil": "2026-12-13"}
        response = await tools.raw("kakudo_estimate_system_v2", payload)
        assert not response.isError, response.content
        data = response.structuredContent["data"]
        assert data["versionId"] == saved["id"]
        assert data["scenarioId"] == saved["result"]["scenarios"][0]["id"]
        assert (data["cost"], data["hours"], data["currency"], data["effortUnit"]) == (291975.5, 47, "JPY", "人時")
        assert (data["inputTokens"], data["outputTokens"], data["totalTokens"], data["aiCost"]) == (
            2625000, 400000, 3025000, 5975.5)
        assert (await tools.raw("kakudo_estimate_system_v2", {**payload, "schemaVersion": 1})).isError
        case, observation = await tools.create_with_observation()
        source = cite(case)
        engine = {"operation": "system_effort", "input": {"schemaVersion": 2, "bundle": saved["config"]["bundle"],
                                                          "validUntil": "2026-12-13"}}
        reference = (await tools.raw("kakudo_estimate_system_v2", engine["input"])).structuredContent["data"]
        assert (reference["cost"], reference["aiCost"]) == (data["cost"], data["aiCost"])
        for mode, factor, total in (("scale", 10, 30250000), ("detail", None, 10091200)):
            bundle = saved["config"]["bundle"]
            usage = {**bundle["aiUsage"], "mode": mode, "factor": factor}
            trial = await tools.raw("kakudo_estimate_system_v2", {
                **engine["input"], "bundle": {**bundle, "aiUsage": usage},
            })
            assert not trial.isError, trial.content
            row = trial.structuredContent["data"]
            assert (row["tokenMode"], row["tokenFactor"], row["totalTokens"]) == (mode, factor, total)
            assert (row["hours"], row["days"], row["agentHours"]) == (data["hours"], data["days"], data["agentHours"])
            assert row["tokenIssues"] == []
        case = await tools.update(case, options=[{"id": "plan", "label": "plan"}],
                                  requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
                                  checks=[check("obs", "plan", observed(observation, source), requirement_ids=["R-IF"]),
                                          check("price", "plan", engine, purpose="explore")])
        for key in ("obs", "price"):
            await tools.check(case, key)
        proposal = await tools.propose(case)
        quote = proposal["options"][0]["schedule_quote"]
        assert quote["status"] == "conditional"
        assert quote["estimates"][0]["system_estimate"] == reference
        assert "exploratory_effort" in quote["estimates"][0]["conditions"]
        tools.time += timedelta(days=1)
        revised = await tools.propose(case, expected_proposal_id=proposal["proposal_id"])
        assert "estimate_expired" in revised["options"][0]["schedule_quote"]["estimates"][0]["conditions"]

    asyncio.run(exercise())


def test_legacy_effort_fixture_and_large_system_snapshot_use_distinct_units(tools):
    async def exercise():
        source = json.loads((ROOT / "tests/fixtures/kakudo-mcp-v1.json").read_text())["effort"]["input"]
        tool = "kakudo_estimate_effort"
        missing = (await tools.raw(tool, {**source, "allowAssumptions": False})).structuredContent
        assert missing["missingInputs"][0]["field"] == "items.0.count"
        legacy = (await tools.raw(tool, source)).structuredContent
        assert legacy["schemaVersion"] == "kakudo.mcp.effort-estimate.v1"
        assert legacy["provenance"]["trials"] == 10000
        assert legacy["data"]["acceptedPersonDays"]["p50"] > 0
        data = json.loads(subprocess.check_output(
            [tools.config.node, "examples/effort-estimation/run.cjs", "estimate", "--sample", "knowledge", "--format", "json"],
            cwd=ROOT))
        assert len(json.dumps(data).encode()) > 65536
        payload = {"schemaVersion": 2, "snapshot": data}
        response = await tools.raw("kakudo_estimate_system_v2", payload)
        assert not response.isError, response.content
        assert response.structuredContent["data"]["cost"] == data["result"]["scenarios"][0]["point"]["cost"]
        assert response.structuredContent["data"]["cost"] == 547170.6
        assert response.structuredContent["data"]["totalTokens"] == 3950000
        assert "snapshot" not in response.structuredContent["provenance"]["inputs"]
        data["result"]["scenarios"][0]["point"]["cost"] = 5
        assert (await tools.raw("kakudo_estimate_system_v2", payload)).isError

    asyncio.run(exercise())
