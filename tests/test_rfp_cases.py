"""Exercise the RFP tool contracts and real Kakudo engines without starting a server process."""

import asyncio
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import shutil
import sqlite3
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


def observed(source):
    return {"operation": "observation", "citation": source, "observed_at": START.isoformat(),
            "expected": {"total": 5000}, "observed": {"total": 5000}}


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
        option = (await tools.propose(case))["options"][0]
        assert option["status"] == "conditional" and option["ready_steps"] == ["early"]

    asyncio.run(exercise())


def test_existing_receipt_must_meet_a_revised_booking_deadline(tools):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        book_by = {"at": (START + timedelta(hours=1)).isoformat(), "inclusive": False, "citation": source}
        use_by = {**book_by, "at": (START + timedelta(hours=2)).isoformat()}
        window = {"id": "slot", "label": "接続試験枠", "book_by": book_by, "use_by": use_by}
        case = await tools.update(
            case, windows=[window], requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
            receipts=[{"window_id": "slot", "secured_at": START.isoformat(), "use_by": use_by, "citation": source}],
            steps=[{"id": "connect", "label": "接続", "duration_seconds": 10, "window_id": "slot"}],
            options=[{"id": "trial", "label": "試作", "steps": ["connect"]}],
            checks=[check("if", "trial", observed(source), requirement_ids=["R-IF"])],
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
        case = await tools.create()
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
            checks=[check("if", "trial", observed(source), requirement_ids=["R-IF"])],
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
        case = await tools.create()
        source = cite(case)
        outcome = {"id": "refusal", "available_after_seconds": 60, "probability": 1,
                   "probability_basis": source, "losses": {"one": 1}, "fallback_loss": 10}
        outcome[effect] = {"one": ["R-IF"]} if effect == "failed_requirements" else {"F-APPROVAL": False}
        case = await tools.update(case, requirements=[requirement("R-IF", "observation", source)],
                                  ledger=[hypothesis(), {"id": "F-APPROVAL", "kind": "fact", "statement": "Approved",
                                                          "value": True, "citation": source}],
                                  options=[{"id": "one", "label": "One", "approval_ids": ["F-APPROVAL"]}],
                                  checks=[check("scope", "one", observed(source), requirement_ids=["R-IF"])],
                                  study={"loss_unit": "点", "outcomes": [outcome], "paths": [{"id": "wait"}]})
        await tools.check(case, "scope")
        plan = await tools.propose(case)
        assert plan["options"][0]["status"] == "available"
        result = plan["study"]["paths"][0]["branches"][0]
        assert result["status"] == "fallback" and result["loss"] == 10

    asyncio.run(exercise())


def test_read_marks_a_proposal_stale_on_engine_revision_change(tools, monkeypatch):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        case = await tools.update(case, requirements=[requirement("R-IF", "observation", source)], ledger=[hypothesis()],
                                  options=[{"id": "one", "label": "One"}],
                                  checks=[check("scope", "one", observed(source), requirement_ids=["R-IF"])])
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
        case = await tools.create()
        source = cite(case)
        plan = effort_check()
        plan["input"]["startDate"] = START.date().isoformat()
        options = [{"id": key, "label": key} for key in ("known", "pending", "exploratory")]
        attempts = [check(f"observed-{item['id']}", item["id"], observed(source), requirement_ids=["R-IF"])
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
        case = await tools.create()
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
        attempts.append(check("independent", "small", observed(source), requirement_ids=["IF-TEST"]))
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
        case = await tools.create()
        source = cite(case, line=2)
        closes = {"at": (START + hour).isoformat(), "inclusive": False, "citation": source}
        use_by = {**closes, "at": (START + 10 * hour).isoformat(), "inclusive": True}
        study = {"loss_unit": "点", "outcomes": [{"id": "reply", "available_at": (START + 2 * hour).isoformat(), "probability": 1,
                                                  "probability_basis": source, "losses": {"fast": 50, "slot": 30, "fallback": 60},
                                                  "approvals": {"Q-ACCESS": True}}],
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
                                  checks=[check(id_, id_, observed(source), requirement_ids=["R-IF"])
                                          for id_ in ("fast", "slot", "fallback")], study=study)
        case_unbooked = case
        for id_ in ("fast", "slot", "fallback"):
            assert (await tools.check(case, id_))["data"]["verdict"] == "verified"
        initial = await tools.propose(case)
        assert initial["study"]["recommended_path_id"] == "commit"
        wait = next(path for path in initial["study"]["paths"] if path["id"] == "wait")
        assert wait["expected_loss"] == 60 and wait["branches"][0]["available_options"] == ["fallback"]
        assert next(item for item in initial["options"] if item["id"] == "slot")["ready_steps"] == ["baseline"]

        tools.time += timedelta(minutes=10)
        with_plan = await tools.update(case, study={**study, "paths": [*study["paths"], {
            "id": "reserve_wait", "reserve_windows": ["slot"], "start_steps": ["baseline"], "cost": 2,
        }]})
        planned = await tools.propose(with_plan)
        assert planned["study"]["recommended_path_id"] == "reserve_wait"
        simulated = next(path for path in planned["study"]["paths"] if path["id"] == "reserve_wait")
        assert simulated["expected_loss"] == 32 and simulated["prior_steps"][0]["id"] == "baseline"
        assert simulated["branches"][0]["option_id"] == "slot"
        assert simulated["branches"][0]["decision_at"] == wait["branches"][0]["decision_at"]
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


@pytest.mark.parametrize("inclusive", [True, False])
def test_read_detects_deadline_boundary_without_rerunning_checks(tools, inclusive):
    async def exercise():
        case = await tools.create()
        source = cite(case)
        limit = START + timedelta(minutes=5)
        case = await tools.update(case, ledger=[hypothesis()], requirements=[requirement("R-IF", "observation", source)],
                                  options=[{"id": "one", "label": "One", "decide_by": {
                                      "at": limit.isoformat(), "inclusive": inclusive, "citation": source,
                                  }}], checks=[check("scope", "one", observed(source), requirement_ids=["R-IF"])])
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
