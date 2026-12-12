import asyncio
from datetime import datetime, timedelta
from fractions import Fraction
from itertools import product
from pathlib import Path
from time import perf_counter
import json

import pytest

from kakudo.rfp import questions
from test_rfp_cases import START, check, cite, hypothesis, id_, observed, pasted, requirement, tools


HOLDOUT = Path(__file__).resolve().parents[1] / "benchmarks/rfp/question-priority.json"


def hour(minutes):
    return (START + timedelta(minutes=minutes)).isoformat()


def question(id_, source, cost=1, group=None):
    return {"id": id_, "confirm_with": "回答担当", "source_group": group or id_, "cost": cost,
            "wait_seconds": 7200, "citation": source}


async def booking_case(tools, *, reply=150, open_until=150, unavailable=False, weighted=True, failure=False):
    opened, observation = await tools.create_with_observation()
    source = cite(opened)
    scope = requirement("R-IF", "observation", source)
    options = [{"id": "A", "label": "現行案"},
               {"id": "B", "label": "通常の実行案", "approval_ids": ["Q"],
                "decide_by": {"at": hour(open_until), "inclusive": False, "citation": source}},
               {"id": "B-held", "label": "予約枠を使う案", "approval_ids": ["Q"], "steps": ["review"],
                "decide_by": {"at": hour(165), "inclusive": False, "citation": source}}]
    reservation = {"id": "slot", "label": "受入枠", "booking_seconds": 300,
                   "book_by": {"at": hour(140), "inclusive": False, "citation": source},
                   "use_by": {"at": hour(180), "inclusive": False, "citation": source}}
    outcomes = [{"id": id_, "available_at": hour(reply), "losses": {"A": 40, "B": 10, "B-held": 10},
                 "approvals": {"Q": good}, "reservations": {"slot": {"status": "failed" if failure else "secured"}},
                 **({"probability": 0.5, "probability_basis": source} if weighted else {})}
                for id_, good in (("yes", True), ("no", False))]
    responses = {id_: {"Q": None if unavailable else {"id": id_, "value": good, "available_at": hour(reply),
                                                      "approvals": {"Q": good},
                                                      "passed_requirements": {"B": ["R-IF"], "B-held": ["R-IF"]} if good else {}}}
                 for id_, good in (("yes", True), ("no", False))}
    study = {"loss_unit": "点", "outcomes": outcomes,
             "paths": [{"id": "now", "decide_now": "A"}, {"id": "wait", "cost": 5},
                       {"id": "hold", "reserve_windows": ["slot"], "reservation_costs": {"slot": 4}}],
             "question_plan": {"questions": [question("Q", source, cost=5)], "responses": responses}}
    steps = [{"id": "review", "label": "受入", "window_id": "slot", "duration_seconds": 600}]
    if failure:
        steps.append({"id": "handoff", "label": "引き継ぎ", "after": ["review"], "duration_seconds": 60})
        study["paths"][-1]["start_steps"] = ["review", "handoff"]
    case = await tools.update(opened, ledger=[hypothesis(), {"id": "Q", "kind": "question", "statement": "条件が揃うか"}],
                              requirements=[scope], options=options, windows=[reservation], study=study,
                              steps=steps,
                              checks=[check(item["id"], item["id"], observed(observation, source), requirement_ids=["R-IF"],
                                            depends_on=["Q"] if item["id"] != "A" else [])
                                      for item in options])
    for item in options:
        await tools.check(case, item["id"])
    return case, study, source


def test_single_question_respects_exclusive_reply_and_reservation_limits(tools):
    async def exercise():
        case, study, source = await booking_case(tools)
        tools.time = START + timedelta(minutes=60)
        first = await tools.propose(case)
        result = first["question_priority"]
        assert result["status"] == "compared" and result["baseline_loss"] == 40
        assert {row["kind"]: row["expected_loss"] for row in result["alternatives"]} == {
            "decide": 40, "ask": 45, "reserve": 34}
        assert result["next_action"]["reservation_ids"] == ["slot"]
        assert datetime.fromisoformat(result["next_action"]["deadline"]["at"]) == datetime.fromisoformat(hour(135))
        assert not result["next_action"]["deadline"]["inclusive"]
        assert result["alternatives"][0]["net_value"] == 6
        assert next(row for row in first["options"] if row["id"] == "B-held")["status"] == "conditional"

        tools.time = START + timedelta(minutes=135)
        edge = await tools.propose(case, summary=True)
        assert edge["question_priority"]["next_action"]["option_id"] == "A"
        assert edge["question_priority"]["baseline_loss"] == 40

        for row in study["question_plan"]["responses"].values():
            row["Q"]["available_at"] = hour(149)
        changed = await tools.update(case, study=study, decision_preview=True)
        revised = (await tools.propose(changed))["question_priority"]
        assert revised["next_action"]["question_id"] == "Q" and revised["policy"]["expected_loss"] == 30

        tools.time = START + timedelta(minutes=149)
        answered = await tools.update(changed, answer={"document": pasted("予約なしでも受入条件を満たします。"),
            "observed_at": hour(149), "citation": {"start_line": 1, "end_line": 1},
            "resolves": ["Q"], "fact": {"id": "F-ANSWER", "value": True}})
        pending = await tools.propose(answered)
        assert set(pending["recheck_ids"]) == {"B", "B-held"}
        assert next(row for row in pending["options"] if row["id"] == "B")["status"] == "conditional"
        await tools.call("check", {"request_id": id_(), "case_id": answered["case_id"],
                                   "case_version_id": answered["case_version_id"], "check_ids": pending["recheck_ids"]})
        current = (await tools.propose(answered))["question_priority"]
        assert current["next_action"]["option_id"] == "B" and current["policy"]["expected_loss"] == 10
        assert current["observed"]["Q"]["fact_ids"] == ["F-ANSWER"]
        assert all(row.get("question_id") != "Q" for row in current["alternatives"])
        historical = await tools.propose(case, as_of=hour(60))
        assert historical["question_priority"] == result
        assert historical["promotion"] == "replay"

    asyncio.run(exercise())


def test_reservation_is_made_only_after_an_answer_that_needs_it(tools):
    async def exercise():
        case, _, _ = await booking_case(tools, reply=130, open_until=125)
        tools.time = START + timedelta(minutes=60)
        result = (await tools.propose(case))["question_priority"]
        assert result["next_action"]["question_id"] == "Q"
        assert result["policy"]["expected_loss"] == 32
        follow_up = {row["after"]["response_id"]: row["action"] for row in result["follow_up"]}
        assert follow_up["yes"]["kind"] == "reserve" and follow_up["yes"]["reservation_ids"] == ["slot"]
        assert follow_up["no"]["option_id"] == "A"
        upfront = next(row for row in result["alternatives"] if row["kind"] == "reserve")
        assert upfront["expected_loss"] == 34

    asyncio.run(exercise())


def test_real_reply_and_receipt_update_only_the_affected_checks(tools):
    async def exercise():
        case, _, source = await booking_case(tools)
        tools.time = START + timedelta(minutes=60)
        original = await tools.propose(case)
        tools.time += timedelta(minutes=5)
        recorded = await tools.update(case, documents=[{"document": pasted("10:05に受入枠を確保。", "予約票")}])
        receipt = {**source, "document_version_id": recorded["documents"][0]["document_version_id"]}
        held = await tools.update(recorded, receipts=[{"window_id": "slot", "secured_at": hour(65),
            "use_by": {"at": hour(180), "inclusive": False, "citation": source}, "citation": receipt}])
        pending = await tools.propose(held)
        assert pending["question_priority"]["next_action"]["kind"] == "ask"
        assert pending["question_priority"]["policy"]["expected_loss"] == 30
        tools.time = START + timedelta(minutes=150)
        answered = await tools.update(held, answer={"document": pasted("受入条件を満たすことを確認。"),
            "observed_at": hour(150), "resolves": ["Q"], "fact": {"id": "F-ANSWER", "value": True},
            "citation": {"start_line": 1, "end_line": 1}})
        assert set(answered["recheck_ids"]) == {"B", "B-held"}
        await tools.call("check", {"request_id": id_(), "case_id": answered["case_id"],
                                   "case_version_id": answered["case_version_id"], "check_ids": answered["recheck_ids"]})
        current = await tools.propose(answered)
        assert current["question_priority"]["next_action"]["option_id"] == "B-held"
        assert {row["id"]: row["status"] for row in current["options"]} == {
            "A": "available", "B": "expired", "B-held": "available"}
        archived = (await tools.call("read", {"case_id": case["case_id"], "proposal_id": original["proposal_id"]}))["data"]
        assert archived["question_priority"] == original["question_priority"]

    asyncio.run(exercise())


def test_fixed_reply_window_and_declared_decision_cost(tools):
    async def exercise():
        case, study, _ = await booking_case(tools, reply=100)
        study["paths"] = [{"id": "now", "decide_now": "A", "cost": 2}]
        study["question_plan"]["questions"][0]["wait_seconds"] = 1800
        updated = await tools.update(case, study=study)
        tools.time = START + timedelta(minutes=60)
        before = await tools.propose(updated)
        assert before["next_change"]["reason"] == "question_reply_enters_wait_window"
        assert datetime.fromisoformat(before["next_change"]["at"]) == datetime.fromisoformat(hour(70))
        assert before["question_priority"]["policy"]["expected_loss"] == 42
        tools.time = START + timedelta(minutes=70)
        first = await tools.propose(updated)
        assert first["next_change"]["reason"] == "question_reply_time" and first["next_change"]["inclusive"]
        assert first["question_priority"]["policy"]["expected_loss"] == 31
        assert first["question_priority"]["next_action"]["kind"] == "ask"
        tools.time = START + timedelta(minutes=100, microseconds=1)
        after = await tools.propose(updated)
        assert after["question_priority"]["next_action"]["kind"] == "decide"

    asyncio.run(exercise())


@pytest.mark.parametrize(("unanswered", "weighted", "failure", "status", "best"), [
    (True, True, False, "compared", "decide"), (False, True, True, "compared", "decide"),
    (False, False, False, "probability_unknown", None),
])
def test_unknown_and_failed_branches_have_no_fictitious_benefit(tools, unanswered, weighted, failure, status, best):
    async def exercise():
        case, _, _ = await booking_case(tools, unavailable=unanswered, weighted=weighted, failure=failure)
        tools.time = START + timedelta(minutes=60)
        result = (await tools.propose(case))["question_priority"]
        assert result["status"] == status
        if best:
            assert result["next_action"]["kind"] == best
        else:
            assert result["next_action"] is None
            assert result["reason"] == "probability_not_established"
            assert all(row["expected_loss"] is None for row in result["alternatives"])
        branch = next(row for row in result["alternatives"] if row["kind"] == "ask")["branches"][0]
        assert branch["status"] == ("unanswered" if unanswered else "answered")
        if failure:
            held = next(row for row in result["alternatives"] if row["kind"] == "reserve")
            assert held["expected_loss"] == 44 and held["branches"][0]["reservations"][0]["status"] == "failed"

    asyncio.run(exercise())


def test_loss_missing_keeps_the_recommendation_conditional(tools):
    async def exercise():
        case, study, _ = await booking_case(tools, reply=100)
        study["paths"] = [{"id": "now", "decide_now": "A"}]
        del study["outcomes"][0]["losses"]["B"]
        updated = await tools.update(case, study=study)
        tools.time += timedelta(minutes=60)
        result = (await tools.propose(updated))["question_priority"]
        assert result["status"] == "conditional" and result["next_action"] is None
        ask = next(row for row in result["alternatives"] if row["kind"] == "ask")
        yes = next(event["next"] for event in ask["branches"] if event["response_id"] == "yes")
        assert yes["missing_losses"] == {"B": ["yes"]}
        assert ask["expected_loss_bounds"][0] < ask["expected_loss_bounds"][1]

    asyncio.run(exercise())


def _oracle(worlds, remaining, costs):
    stop = Fraction(0 if all(all(world) for world in worlds) else 50)
    if not remaining:
        return stop, None
    alternatives = [(stop, None)]
    for index in remaining:
        groups = [[world for world in worlds if world[index] is answer] for answer in (False, True)]
        loss = costs[index] + sum(Fraction(len(group), len(worlds)) * _oracle(
            group, [other for other in remaining if other != index], costs)[0] for group in groups if group)
        alternatives.append((loss, index))
    return min(alternatives, key=lambda item: item[0])


def test_follow_up_questions_match_exhaustive_choices_and_shared_sources(tools, monkeypatch):
    async def exercise():
        opened, observation = await tools.create_with_observation()
        source = cite(opened)
        ids = ["Q1", "Q2", "Q3"]
        worlds = list(product((False, True), repeat=3))
        outcomes, responses = [], {}
        for index, world in enumerate(worlds):
            id_ = str(index)
            outcomes.append({"id": id_, "available_after_seconds": 60, "losses": {"A": 50, "B": 0},
                             "probability": 0.125, "probability_basis": source})
            responses[id_] = {key: {"id": "yes" if value else "no", "value": value, "available_after_seconds": 60,
                                    "approvals": {key: value}} for key, value in zip(ids, world, strict=True)}
        configured = [question(id_, source, index + 1) for index, id_ in enumerate(ids)]
        study = {"loss_unit": "点", "outcomes": outcomes, "paths": [{"id": "now", "decide_now": "A"}],
                 "question_plan": {"questions": configured, "responses": responses}}
        options = [{"id": "A", "label": "現行"}, {"id": "B", "label": "新しい構成", "approval_ids": ids}]
        case = await tools.update(opened, ledger=[hypothesis(), *({"id": id_, "kind": "question", "statement": id_}
                                                                 for id_ in ids)],
                                  options=options, requirements=[requirement("R-IF", "observation", source)], study=study,
                                  checks=[check(id_, id_, observed(observation, source), requirement_ids=["R-IF"])
                                          for id_ in ("A", "B")])
        for id_ in ("A", "B"):
            await tools.check(case, id_)
        first = (await tools.propose(case))["question_priority"]
        oracle, action = _oracle(worlds, [0, 1, 2], [1, 2, 3])
        assert first["policy"]["expected_loss"] == oracle == Fraction(93, 2)
        assert first["next_action"]["question_id"] == ids[action] == "Q1"
        branches = {row["response_id"]: row["next"] for row in first["policy"]["branches"]}
        assert branches["no"]["option_id"] == "A" and branches["yes"]["question_id"] == "Q2"

        original = configured[1]["source_group"]
        configured[1]["source_group"] = configured[0]["source_group"]
        shared = await tools.update(case, study=study)
        duplicate = (await tools.propose(shared))["question_priority"]
        assert duplicate["next_action"]["option_id"] == "A" and duplicate["policy"]["expected_loss"] == 50
        configured[1]["source_group"] = original

        monkeypatch.setattr(questions, "MAX_EVALUATIONS", 4)
        limited = await tools.update(shared, study=study)
        partial = (await tools.propose(limited))["question_priority"]
        assert partial["reason"] == "search_limit" and partial["next_action"] is None
        assert partial["policy"]["expected_loss_bounds"][0] < partial["policy"]["expected_loss_bounds"][1]

    asyncio.run(exercise())


async def _holdout_case(tools, item, use_question_plan):
    tools.time = START
    opened = await tools.create(item["rfp"])
    case = await tools.update(opened, documents=[
        {"document": pasted('{"total":5000}', "受入条件の値")},
        {"document": pasted('{"total":5000}', "受入測定値")},
        {"document": pasted("共通の受入要件は2行目。先方の承認は共同方式を選ぶ場合だけ確認する。", "要件範囲の確認")},
        {"document": pasted(json.dumps({"outcome_probabilities": [0.5, 0.5], **item}, ensure_ascii=False), "回答と費用の試算")},
    ])
    expected, measured, review, source = ({"document_version_id": doc["document_version_id"], "start_line": 1, "end_line": 1}
                                          for doc in case["documents"])
    options = [{"id": "standard", "label": "現行方式"}, *(
        {"id": id_, "label": item[id_], "approval_ids": [key], "decide_by": {
            "at": (START + timedelta(seconds=item[f"{id_}_cutoff_seconds"])).isoformat(),
            "inclusive": False, "citation": source}}
        for id_, key in (("decisive", "Q-VITAL"), ("optional", "Q-OPTIONAL")))]
    losses = {id_: item[f"{id_}_loss"] for id_ in ("standard", "decisive", "optional")}
    outcomes = [{"id": id_, "available_after_seconds": item["decisive_reply_seconds"], "probability": 0.5,
                 "probability_basis": source, "losses": losses}
                for id_ in ("yes", "no")]
    study = {"loss_unit": "点", "outcomes": outcomes, "paths": [{"id": "now", "decide_now": "standard"}]}
    if use_question_plan:
        definitions = [question("Q-VITAL", source, item["decisive_cost"]), question("Q-OPTIONAL", source)]
        study["question_plan"] = {"questions": definitions, "responses": {id_: {
            "Q-VITAL": {"id": id_, "value": id_ == "yes", "available_after_seconds": item["decisive_reply_seconds"],
                         "approvals": {"Q-VITAL": id_ == "yes"}},
            "Q-OPTIONAL": {"id": "yes", "value": True, "available_after_seconds": item["optional_reply_seconds"],
                            "approvals": {"Q-OPTIONAL": True}}} for id_ in ("yes", "no")}}
    required = requirement("R-IF", "observation", cite(opened, line=2))
    required["citations"].append(expected)
    scope_review = {"citation": review, "exclusions": [
        {"source": cite(opened, line=line), "reason": reason} for line, reason in (
            (1, "選定の背景"), (3, "既存案の説明"), (4, "比較案の承認条件はQ-VITALに記録"), (5, "任意の比較案"))]}
    case = await tools.update(case, ledger=[hypothesis(), {"id": "Q-VITAL", "kind": "question", "statement": item["decisive"]},
                                            {"id": "Q-OPTIONAL", "kind": "question", "statement": item["optional"]}],
                              options=options, requirements=[required], scope_review=scope_review, study=study,
                              checks=[check(opt["id"], opt["id"], observed(measured, expected), requirement_ids=["R-IF"])
                                      for opt in options])
    assert case["requirements_scope"]["status"] == "covered"
    await tools.call("check", {"request_id": id_(), "case_id": case["case_id"], "case_version_id": case["case_version_id"],
                               "check_ids": [row["id"] for row in options]})
    return case


async def _measure_first_confirmation(tools, item, use_question_plan):
    case = await _holdout_case(tools, item, use_question_plan)
    timer = perf_counter()
    proposal = await tools.propose(case, summary=True)
    elapsed = round((perf_counter() - timer) * 1000, 2)
    if use_question_plan:
        next_action = proposal["question_priority"]["next_action"]
        assert next_action["kind"] == "ask"
        first = next_action["question_id"]
    else:
        first = proposal["important_inputs"][0]["id"]
    wait = item["decisive_reply_seconds"] if first == "Q-VITAL" else item["optional_reply_seconds"]
    tools.time += timedelta(seconds=wait)
    answered = await tools.update(case, answer={"document": pasted("担当者が許可しました。"),
        "observed_at": tools.time.isoformat(), "citation": {"start_line": 1, "end_line": 1},
        "resolves": [first], "fact": {"id": "F-ANSWER", "value": True}})
    updated = await tools.propose(answered)
    before = {option["id"]: option["status"] for option in proposal["options"]}
    after = {option["id"]: option["status"] for option in updated["options"]}
    assert before["decisive"] == "conditional" and after["standard"] == "available", updated["options"]
    selected = "decisive" if after["decisive"] == "available" else "standard"
    return {"first": first, "selected": selected, "missed_critical": int(first != "Q-VITAL"),
            "unnecessary_questions": int(first == "Q-OPTIONAL"), "missed_deadlines": int(after["decisive"] == "expired"),
            "unsupported_acceptance": int(before["decisive"] == "available") + int(after[selected] != "available"),
            "proposal_ms": elapsed, "response_bytes": len(json.dumps(proposal, ensure_ascii=False).encode()),
            "question_evaluations": proposal.get("question_priority", {}).get("evaluations")}


@pytest.mark.parametrize("fixture", json.loads(HOLDOUT.read_text()), ids=lambda row: row["id"])
def test_holdout_confirmation_order_through_mcp(tools, fixture):
    async def exercise():
        before = await _measure_first_confirmation(tools, fixture, False)
        after = await _measure_first_confirmation(tools, fixture, True)
        assert (before["first"], before["selected"]) == ("Q-OPTIONAL", "standard")
        assert (after["first"], after["selected"]) == ("Q-VITAL", "decisive")
        for key in ("missed_critical", "unnecessary_questions", "missed_deadlines"):
            assert (before[key], after[key]) == (1, 0)
        assert before["unsupported_acceptance"] == after["unsupported_acceptance"] == 0
        print(json.dumps({"case": fixture["id"], "before": before, "after": after}, ensure_ascii=False))

    asyncio.run(exercise())
