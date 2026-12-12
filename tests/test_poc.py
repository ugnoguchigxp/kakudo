"""PoC record provenance, cross-case retrieval, and reproducible statistics."""

import asyncio
from contextlib import closing
from datetime import timedelta
import json
import sqlite3
import subprocess
import sys

import pytest

from test_rfp_cases import START, check, cite, id_, pasted, requirement, tools

from kakudo.integration.retrieval import ModelUnavailableError, check_ruri_availability
from kakudo.poc.contracts import PocStats
from kakudo.poc.index import INDEX_FILENAME, CaseHistory, Record
from kakudo.poc.statistics import compute_statistics
from kakudo.project_store import data_directory, open_store
from kakudo.rfp.contracts import PocCondition, PocCriterion, ProductionObservation
from kakudo.rfp.store import CaseStore


CONDITION = {"name": "batch_size", "value": 100, "unit": "件"}
CRITERION = {"metric": "duplicate_orders", "unit": "件", "comparison": "le", "threshold": 0, "window_seconds": 60}


async def poc(tools, operation, **params):
    result = await tools.raw(f"kakudo_poc_{operation}", params)
    assert not result.isError, result.content
    assert json.loads(result.content[0].text) == result.structuredContent
    return result.structuredContent


async def add_document(tools, case, payload):
    case = await tools.update(case, documents=[{"document": pasted(json.dumps(payload), "検証記録")}])
    return case, {"document_version_id": case["documents"][0]["document_version_id"], "start_line": 1, "end_line": 1}


async def record_case(tools, *, problem="再送時の注文の冪等性", approach="同じ受付IDを使って重複を防止",
                      check_id="replay", kind="actual", run=True, criterion_definition=CRITERION,
                      batch_size=100, measurement_unit=None, observed_pointer="/duplicate_orders"):
    measured = 0 if measurement_unit is None else {"value": 0, "unit": measurement_unit}
    selected = 0 if observed_pointer.endswith("/value") else measured
    original = await tools.create(json.dumps({"duplicate_orders": measured}))
    criterion = cite(original)
    case, source = await add_document(tools, original, {"duplicate_orders": measured, "work_seconds": 90, "wait_seconds": 300})
    case = await tools.update(
        case, ledger=[{"id": "H-001", "kind": "hypothesis", "statement": problem}],
        requirements=[{**requirement("R-DUP", "observation", criterion), "statement": problem}],
        options=[{"id": "queue", "label": approach}],
        checks=[{**check(check_id, "queue", {
            "operation": "observation", "observed_at": tools.time.isoformat(), "citation": source,
            "observed_pointer": observed_pointer, "expected_source": criterion, "expected_pointer": observed_pointer,
            "observed": selected, "expected": selected,
        }, requirement_ids=["R-DUP"]), "poc": {
            "approach": approach, "method": "replay", "environment": "test", "data_kind": kind,
            "conditions": [{**CONDITION, "value": batch_size}], "criterion": criterion_definition,
            "period_start": (tools.time - timedelta(seconds=60)).isoformat(), "period_end": tools.time.isoformat(),
        }}],
    )
    before_run = tools.time
    tools.time += timedelta(seconds=1)
    execution = (await tools.check(case, check_id))["data"] if run else None
    return case, source, execution, before_run


async def decide(tools, case, source, execution, *, adopt=True):
    proposal = await tools.propose(case)
    assert proposal["options"][0]["status"] == "available"
    tools.time += timedelta(seconds=1)
    adoption = {"proposal_id": proposal["proposal_id"], "option_id": "queue",
                "decided_at": tools.time.isoformat(), "citation": source}
    decision = {**adoption, "id": "decision", "status": "adopted" if adopt else "rejected",
                "execution_ids": [execution["execution_id"]], "reason": "重複の検証結果を方式選定に使った。"}
    case = await tools.update(case, adoptions=[adoption] if adopt else [], poc_decisions=[decision],
                              poc_timings=[{"execution_id": execution["execution_id"], "citation": source,
                                            "work_seconds": 90, "wait_seconds": 300}])
    return case, proposal


async def production(tools, case, proposal, execution, *, value, kind="actual", recorded_value=None):
    start = tools.time
    tools.time += timedelta(minutes=1)
    case, source = await add_document(tools, case, {"duplicate_orders": value})
    entry = {"id": "production-window", "proposal_id": proposal["proposal_id"], "execution_id": execution["execution_id"],
             "kind": kind, "criterion": CRITERION, "conditions": [CONDITION],
             "observed_at": tools.time.isoformat(), "period_start": start.isoformat(), "period_end": tools.time.isoformat(),
             "citation": source, "pointer": "/duplicate_orders", "value": value if recorded_value is None else recorded_value}
    return case, entry


def test_poc_criterion_and_units():
    rule = PocCriterion.model_validate(CRITERION)
    assert rule.accepts(0) and not rule.accepts(1)
    with pytest.raises(ValueError):
        PocCondition.model_validate({"name": "cap", "value": 6})


def test_poc_delivery_error_compares_the_calibrated_quote_used_at_adoption():
    document_id = id_()
    proposal_id = id_()
    version_id = id_()
    source = {"document_version_id": document_id, "start_line": 1, "end_line": 1}
    accepted = (START + timedelta(days=5)).isoformat()
    state = {
        "checks": {}, "inherited_executions": [], "active_documents": [document_id], "adoptions": {proposal_id: {
            "proposal_id": proposal_id, "option_id": "one", "citation": source,
            "decided_at": START.isoformat(), "recorded_at": START.isoformat(),
            "forecast": {"cohort": "integration", "engine_version": "fixture", "eligible": True,
                         "start_date": START.date().isoformat(), "calendar_days": {"p50": 4, "p80": 6},
                         "baseline_calendar_days": {"p50": 2, "p80": 3}},
        }},
        "actuals": {proposal_id: {"proposal_id": proposal_id, "kind": "actual", "status": "accepted",
                                 "started_at": START.isoformat(), "accepted_at": accepted,
                                 "observed_at": accepted, "citation": source}},
    }
    case = CaseHistory(id_(), "承認済み見積もり", {version_id: Record(version_id, accepted, state)},
                       documents={document_id})
    groups, excluded = compute_statistics([case], PocStats(metric="delivery_time"))
    group, = groups
    assert excluded == {}
    assert group["p50_error_days"]["p50"] == 1
    assert group["p80_met_count"] == 1


def test_history_from_mcp_and_cli_tracks_versions_and_different_conditions(tools):
    async def exercise():
        case, source, execution, before_run = await record_case(tools)
        original_execution_id = execution["execution_id"]
        original_case_version = case["case_version_id"]
        assert execution["verdict"] == "verified"
        earlier = (await poc(tools, "search", query="R-DUP", as_of=before_run.isoformat()))["data"]["results"][0]
        assert earlier["verification"]["execution_id"] is None
        no_match = await poc(tools, "search", query="R-DUP", filters={"conditions": [{**CONDITION, "value": 200}]})
        assert no_match["data"]["results"] == []

        tools.time += timedelta(seconds=1)
        repeated = (await tools.check(case, "replay"))["data"]
        case, proposal = await decide(tools, case, source, repeated)
        result = await poc(tools, "search", query="R-DUP", compare_conditions=[{**CONDITION, "value": 200}])
        hit, = result["data"]["results"]
        assert hit["verification"]["execution_id"] == repeated["execution_id"]
        assert hit["verification"]["case_version_id"] == original_case_version
        assert hit["condition_comparison"]["different"][0]["recorded"] == CONDITION
        assert hit["verification"]["decisions"][0]["proposal_id"] == proposal["proposal_id"]
        assert hit["other_executions"][0]["execution_id"] == original_execution_id
        assert hit["verification"]["proposal_uses"][0]["requirement_ids"] == ["R-DUP"]

        case, entry = await production(tools, case, proposal, repeated, value=0, recorded_value=1)
        failed = await tools.call("update", {"case_id": case["case_id"], "base_case_version_id": case["case_version_id"],
                                             "request_id": id_(), "production_observations": [entry]})
        assert failed["data"]["reason"] == "production_value_source_mismatch"
        case = await tools.update(case, production_observations=[{**entry, "value": 0}])
        with_observation = await poc(tools, "search", query="R-DUP", filters={"production_observed": True})
        assert with_observation["data"]["results"][0]["verification"]["production_observations"][0]["value"] == 0
        tracked = await poc(tools, "stats", metric="production_pass", filters={"production_observed": True})
        untracked = await poc(tools, "stats", metric="production_pass", filters={"production_observed": False})
        assert tracked["data"]["groups"][0]["outcomes"] == {"passed": 1}
        assert untracked["data"]["groups"] == []
        before_observation = await poc(tools, "search", query="R-DUP", filters={"production_observed": True},
                                       as_of=before_run.isoformat())
        assert before_observation["data"]["results"] == []

        cli = subprocess.run([sys.executable, "-m", "kakudo", "poc", "search", "R-DUP",
                              "--as-of", tools.time.isoformat(), "--filters", '{"production_observed": true}'],
                             text=True, capture_output=True, check=True, timeout=20)
        assert json.loads(cli.stdout)["data"] == with_observation["data"]
        index_path = data_directory() / INDEX_FILENAME
        with closing(sqlite3.connect(index_path)) as index, index:
            index.execute("UPDATE projections SET payload = ? WHERE id = ?", ("not-json", case["case_version_id"]))
        recovered = await poc(tools, "search", query="R-DUP", filters={"production_observed": True})
        assert recovered["data"] == with_observation["data"]
        assert recovered["provenance"]["projected_artifacts"] == 1
        index_path.unlink()
        rebuilt = await poc(tools, "search", query="R-DUP", filters={"production_observed": True})
        assert rebuilt["data"] == recovered["data"]
        assert rebuilt["provenance"]["projected_artifacts"] > 1

        current, current_source, _, _ = await record_case(tools, run=False, batch_size=200)
        prior = await poc(tools, "search", query="R-DUP", filters={"case_ids": [case["case_id"]]},
                          compare_conditions=[{**CONDITION, "value": 200}])
        reference = prior["data"]["results"][0]["verification"]
        assert reference["case_id"] != current["case_id"] and reference["execution_id"] == repeated["execution_id"]
        wrong_case = await tools.call("update", {
            "case_id": current["case_id"], "base_case_version_id": current["case_version_id"], "request_id": id_(),
            "poc_timings": [{"execution_id": reference["execution_id"], "citation": current_source, "work_seconds": 90}],
        })
        assert wrong_case["data"]["reason"] == "record_not_found"
        new_run = (await tools.check(current, "replay"))["data"]
        assert new_run["verdict"] == "verified" and new_run["execution_id"] != reference["execution_id"]
    asyncio.run(exercise())


def test_statistics_preserve_denominators_and_exclude_synthetic_results(tools):
    async def exercise():
        for value in (0, 1, None, "rejected"):
            case, source, execution, _ = await record_case(tools, batch_size=100.0 if value == 1 else 100)
            case, proposal = await decide(tools, case, source, execution, adopt=value != "rejected")
            if type(value) is int:
                case, entry = await production(tools, case, proposal, execution, value=value)
                await tools.update(case, production_observations=[entry])
        synthetic, source, execution, _ = await record_case(tools, kind="synthetic")
        synthetic, proposal = await decide(tools, synthetic, source, execution)
        synthetic, entry = await production(tools, synthetic, proposal, execution, value=0, kind="synthetic")
        await tools.update(synthetic, production_observations=[entry])

        stats = await poc(tools, "stats", metric="production_pass")
        group, = stats["data"]["groups"]
        assert (group["poc_passed"], group["production_observed"], group["production_passed"]) == (4, 2, 1)
        assert group["outcomes"] == {"failed": 1, "not_adopted": 1, "passed": 1, "untracked": 1}
        assert group["pass_rate"] == 0.5 and group["follow_up_rate"] == 0.5
        timings = (await poc(tools, "stats", metric="verification_time"))["data"]["groups"]
        assert timings[0]["work_seconds"] == {"n": 4, "p50": 90, "p80": 90, "min": 90, "max": 90}
        assert timings[0]["decision_use_count"] == 4
        synthetic_stats = await poc(tools, "stats", metric="production_pass", filters={"data_kind": "synthetic"})
        assert synthetic_stats["data"]["groups"][0]["production_passed"] == 1
    asyncio.run(exercise())


def test_hybrid_falls_back_to_lexical_without_local_models(tools, monkeypatch):
    def unavailable(**_):
        raise ModelUnavailableError("fixture")

    monkeypatch.setattr("kakudo.poc.service.RuriProvider", unavailable)

    async def exercise():
        await record_case(tools)
        result = await poc(tools, "search", query="R-DUP", mode="hybrid")
        assert result["data"]["mode"] == "lexical"
        assert result["provenance"]["fallback"] == "semantic_search_unavailable"
        assert result["data"]["results"][0]["matching"]["exact"] is True
    asyncio.run(exercise())


def test_poc_delivery_statistics_reuse_frozen_forecasts(tools):
    async def exercise():
        for status in ("accepted", "ongoing"):
            case, source, execution, _ = await record_case(tools, kind=None)
            state = (await tools.call("read", {"case_id": case["case_id"]}))["data"]["state"]
            supplemental = {**state["checks"]["replay"], "id": "supplemental"}
            case = await tools.update(case, checks=[supplemental, check("forecast", "queue", {
                "operation": "effort", "input": {
                    "problem": "受注連携の納品", "acceptance": "連携の受入れ", "acceptanceCount": 1,
                    "items": [{"label": "受注 API", "type": "api", "count": 1, "complexity": "standard"}],
                    "teamSize": 2, "startDate": tools.time.date().isoformat(),
                    "dependency": "none", "cohort": "integration",
                },
            })])
            await tools.check(case, "supplemental")
            await tools.check(case, "forecast")
            case, proposal = await decide(tools, case, source, execution)
            forecast = proposal["options"][0]["schedule_quote"]["estimates"][0]["calendar_days"]
            start = tools.time
            tools.time += timedelta(days=2)
            observed_at = tools.time.isoformat()
            case = await tools.update(case, actuals=[{"proposal_id": proposal["proposal_id"],
                                               "kind": "actual", "status": status, "started_at": start.isoformat(),
                                               "observed_at": observed_at, "citation": source,
                                               "accepted_at": observed_at if status == "accepted" else None}])
            if status == "accepted":
                expected_error = (tools.time - start).total_seconds() / 86400 - forecast["p50"]
                case, entry = await production(tools, case, proposal, execution, value=0)
                await tools.update(case, production_observations=[entry])
                observed_proposal = proposal["proposal_id"]
            else:
                unobserved_proposal = proposal["proposal_id"]
        group, = (await poc(tools, "stats", metric="delivery_time"))["data"]["groups"]
        assert group["scope"]["cohort"] == "integration"
        assert group["case_count"] == 2 and group["calendar_days"]["n"] == 1
        assert group["p50_error_days"]["p50"] == pytest.approx(expected_error)
        assert group["excluded"] == {"ongoing": 1}
        for filters in ({"method": "replay"}, {"method": "replay", "data_kind": "actual"}):
            filtered, = (await poc(tools, "stats", metric="delivery_time", filters=filters))["data"]["groups"]
            assert filtered == group
        for observed, proposal_id in ((True, observed_proposal), (False, unobserved_proposal)):
            filters = {"method": "replay", "production_observed": observed}
            filtered, = (await poc(tools, "stats", metric="delivery_time", filters=filters))["data"]["groups"]
            assert [reference["proposal_id"] for reference in filtered["references"]] == [proposal_id]

    asyncio.run(exercise())


def test_poc_consults_cached_ruri_for_a_paraphrase(tools):
    if not check_ruri_availability()["available"]:
        pytest.skip("local Ruri runtime and weights are needed for the live retrieval check")

    async def exercise():
        target, _, _, _ = await record_case(tools, problem="冪等性の保証", approach="再送時の重複を防止")
        for question, method in (
            ("経理データの通貨換算", "通貨と為替レートの確認"),
            ("倉庫作業の人員", "仕分けのシフトを作成"),
            ("大量レコードの所要時間", "API の負荷測定"),
            ("在庫差分と棚卸", "在庫数を照合"),
            ("移行時の停止時間", "稼働前のロールバックを確認"),
            ("接続の認証設定", "アクセス権の事前照合"),
        ):
            await record_case(tools, problem=question, approach=method, run=False)
        query = "同じ連携依頼を何度送っても結果を一つにする"
        lexical = await poc(tools, "search", query=query, limit=5)
        hybrid = await poc(tools, "search", query=query, mode="hybrid", limit=5)
        assert hybrid["data"]["mode"] == "hybrid"
        assert hybrid["provenance"]["model"]["embedding_model"] == "cl-nagoya/ruri-v3-310m"
        hit = next(result for result in hybrid["data"]["results"]
                   if result["verification"]["case_id"] == target["case_id"])
        assert hit["matching"]["embedding"] is not None
        ranks = []
        for result in (lexical, hybrid):
            ranks.append(next((index for index, hit in enumerate(result["data"]["results"], 1)
                               if hit["verification"]["case_id"] == target["case_id"]), None))
        print(f"PoC held-out paraphrase: lexical rank={ranks[0]}, hybrid rank={ranks[1]}")

    asyncio.run(exercise())


def test_poc_finds_both_capacity_trials_and_the_as_of_bound(tools):
    def capacity(bound):
        return {"operation": "constraint", "problem": {
            "version": 1, "cost_unit": "点",
            "variables": [{"id": "records", "unit": "件", "min": 0, "max": 20000},
                          {"id": "rate", "unit": "回/分", "min": 0, "max": 100}],
            "requirements": [
                {"id": "R-CAP", "statement": "20分で9600件", "class": "hard",
                 "bound": {"variable": "records", "operator": ">=", "value": 9600}},
                {"id": "CAP", "statement": "API呼出上限", "class": "hard",
                 "bound": {"variable": "rate", "operator": "<=", "value": bound}},
                {"id": "BATCH", "statement": "20分、60件/呼出", "class": "hard",
                 "relation": {"left": [{"coef": 1, "vars": ["records"]}], "operator": "<=",
                              "right": [{"coef": 1200, "vars": ["rate"]}]}},
            ],
        }}

    async def exercise():
        case = await tools.create("20分で9600件の受注をAPI連携する。")
        source = cite(case)
        before = await tools.update(case, options=[{"id": "direct", "label": "API直結"}],
                                    ledger=[{"id": "H-001", "kind": "hypothesis", "statement": "呼出制限内で容量を確保"}],
                                    requirements=[requirement("R-CAP", "constraint", source)],
                                    checks=[check("capacity", "direct", capacity(6), requirement_ids=["R-CAP"])])
        failed = (await tools.check(before, "capacity"))["data"]
        assert failed["verdict"] == "failed"
        cutoff = tools.time
        tools.time += timedelta(seconds=1)
        case = await tools.update(before, checks=[check("capacity", "direct", capacity(10), requirement_ids=["R-CAP"])])
        passed = (await tools.check(case, "capacity"))["data"]
        assert passed["verdict"] == "verified"

        def bounds(result):
            return [term for term in result["conditions"] if term["name"] == "requirements.CAP"]

        # Both MCP requests share an index file and use their own source cutoff.
        early, current = await asyncio.gather(
            poc(tools, "search", query="R-CAP", as_of=cutoff.isoformat()),
            poc(tools, "search", query="R-CAP", filters={"conditions": [
                {"name": "requirements.CAP", "operator": "<=", "unit": "回/分", "value": 10},
            ]}),
        )
        first, = early["data"]["results"]
        later, = current["data"]["results"]
        assert first["verification"]["execution_id"] == failed["execution_id"]
        assert bounds(first["verification"])[0]["value"] == 6
        assert first["other_execution_count"] == 0
        assert later["verification"]["execution_id"] == passed["execution_id"]
        assert bounds(later["verification"])[0]["value"] == 10
        unfiltered = (await poc(tools, "search", query="R-CAP"))["data"]["results"]
        assert len(unfiltered) == 1 and unfiltered[0]["other_execution_count"] == 1
        matching = (await poc(tools, "search", query="R-CAP",
                              compare_conditions=[bounds(first["verification"])[0]]))["data"]["results"]
        match, = matching
        assert match["verification"]["execution_id"] == failed["execution_id"]
        assert match["condition_comparison"]["different"] == []
        assert match["other_executions"][0]["execution_id"] == passed["execution_id"]

        for _ in range(5):
            tools.time += timedelta(seconds=1)
            await tools.check(case, "capacity")
        repeated, = (await poc(tools, "search", query="R-CAP"))["data"]["results"]
        assert repeated["verification"]["verdict"] == "verified"
        assert repeated["other_execution_count"] == 6
        assert repeated["other_executions"][0]["execution_id"] == failed["execution_id"]
    asyncio.run(exercise())


def test_search_separates_reused_check_ids_by_option(tools):
    async def exercise():
        case, _, queue_run, _ = await record_case(tools)
        state = (await tools.call("read", {"case_id": case["case_id"]}))["data"]["state"]
        file_check = state["checks"]["replay"]
        file_check["option_id"] = "file"
        file_check["poc"]["conditions"] = [{**CONDITION, "value": 200}]
        tools.time += timedelta(seconds=1)
        case = await tools.update(case, options=[{"id": "file", "label": "ファイル取込"}], checks=[file_check])
        file_run = (await tools.check(case, "replay"))["data"]
        queue, file = (await poc(tools, "search", query="R-DUP", compare_conditions=[CONDITION]))["data"]["results"]
        assert queue["option_id"] == queue["verification"]["option_id"] == "queue"
        assert file["option_id"] == file["verification"]["option_id"] == "file"
        assert queue["verification"]["execution_id"] == queue_run["execution_id"]
        assert file["verification"]["execution_id"] == file_run["execution_id"]
        assert queue["other_executions"] == file["other_executions"] == []
    asyncio.run(exercise())


def test_production_statistics_require_units_from_cited_records(tools):
    async def exercise():
        unsuitable, _, run, _ = await record_case(tools, measurement_unit="箱", observed_pointer="/duplicate_orders/value")
        assert run["verdict"] == "verified"
        filters = {"case_ids": [unsuitable["case_id"]]}
        bad_poc = (await poc(tools, "stats", metric="production_pass", filters=filters))["data"]
        assert bad_poc["groups"] == [] and bad_poc["excluded"] == {"criterion_not_verified": 1}

        case, source, replay, _ = await record_case(tools, measurement_unit="件")
        case, proposal = await decide(tools, case, source, replay)
        case, entry = await production(tools, case, proposal, replay, value=0)
        case, wrong_unit = await add_document(tools, case, {"duplicate_orders": {"value": 0, "unit": "箱"}})
        legacy_entry = {**entry, "citation": wrong_unit, "pointer": "/duplicate_orders/value"}
        refused = await tools.call("update", {"case_id": case["case_id"], "base_case_version_id": case["case_version_id"],
                                              "request_id": id_(), "production_observations": [legacy_entry]})
        assert refused["data"]["reason"] == "production_value_source_mismatch"

        # This exact shape could be saved before source units were checked at write time.
        with open_store() as projects, projects.write():
            cases = CaseStore(projects)
            _, state = cases.version(case["case_id"], case["case_version_id"])
            state.production_observations[entry["id"]] = ProductionObservation.model_validate(legacy_entry)
            legacy_version = cases.save_version(case["case_id"], case["case_version_id"], state, id_(), tools.time)
        case = {**case, "case_version_id": legacy_version}
        legacy_time = tools.time
        filters = {"case_ids": [case["case_id"]]}
        legacy, = (await poc(tools, "stats", metric="production_pass", filters=filters))["data"]["groups"]
        assert legacy["outcomes"] == {"source_mismatch": 1}
        assert legacy["production_observed"] == 0 and legacy["pass_rate"] is None
        hits = await poc(tools, "search", query="R-DUP", filters={**filters, "production_observed": True})
        assert hits["data"]["results"] == []

        tools.time += timedelta(seconds=1)
        case, corrected = await add_document(tools, case, {"duplicate_orders": {"value": 0, "unit": "件"}})
        await tools.update(case, production_observations=[{**entry, "citation": corrected}])
        current, = (await poc(tools, "stats", metric="production_pass", filters=filters))["data"]["groups"]
        assert current["outcomes"] == {"passed": 1}
        restored, = (await poc(tools, "stats", metric="production_pass", filters=filters,
                               as_of=legacy_time.isoformat()))["data"]["groups"]
        assert restored == legacy
    asyncio.run(exercise())


def test_poc_rate_requires_matching_scope_and_a_measured_poc_criterion(tools):
    async def exercise():
        case, source, run, _ = await record_case(tools)
        original_id = case["case_id"]
        case, proposal = await decide(tools, case, source, run)
        case, entry = await production(tools, case, proposal, run, value=0)
        mismatched = {**entry, "conditions": [{**CONDITION, "value": 200}]}
        case = await tools.update(case, production_observations=[mismatched])
        assert (await poc(tools, "stats", metric="production_pass"))["data"]["groups"][0]["outcomes"] == (
            {"conditions_differ": 1}
        )
        tools.time += timedelta(seconds=1)
        case = await tools.update(case, production_observations=[entry])
        measured_at = tools.time
        tools.time += timedelta(seconds=1)
        # Replacing the report retires the old observation for the current result, not for earlier snapshots.
        saved_state = (await tools.call("read", {"case_id": original_id}))["data"]["state"]
        document_id = next(doc["document_id"] for doc in saved_state["documents"].values()
                           if doc["document_version_id"] == entry["citation"]["document_version_id"])
        await tools.update(case, documents=[{"document_id": document_id, "document": pasted('{"duplicate_orders":2}')}])
        filters = {"case_ids": [original_id]}
        past = (await poc(tools, "stats", metric="production_pass", filters=filters,
                          as_of=measured_at.isoformat()))["data"]["groups"][0]
        current = (await poc(tools, "stats", metric="production_pass", filters=filters))["data"]["groups"][0]
        assert past["production_passed"] == 1
        assert current["outcomes"] == {"untracked": 1}

        unsuitable, _, _, _ = await record_case(tools, criterion_definition={**CRITERION, "comparison": "ge", "threshold": 1})
        stats = (await poc(tools, "stats", metric="production_pass",
                           filters={"case_ids": [unsuitable["case_id"]]}))["data"]
        assert stats["groups"] == []
        assert stats["excluded"] == {"criterion_not_verified": 1}
    asyncio.run(exercise())
