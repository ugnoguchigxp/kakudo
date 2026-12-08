import itertools
import json
import subprocess
import sys
from copy import deepcopy

import pytest
from pydantic import ValidationError

from kakudo.ledger import load_ledger
from kakudo.manufacturing_logistics.inputs import Inputs, put_boxes
from kakudo.manufacturing_logistics.models import Assignment, Scenario
from kakudo.manufacturing_logistics.planner import plan
from kakudo.manufacturing_logistics.samples import sample, stamp, window
from kakudo.manufacturing_logistics.verification import assess, verify_result


def fixture(case="delayed"):
    return sample(case).model_dump(mode="json")


def solve(raw):
    scenario = Scenario.model_validate(raw)
    return plan(scenario, alternatives_limit=0)


def assessment(result):
    return result["proposal"]["assessment"]


def issues(result, plan="proposal"):
    return {item["code"] for item in result[plan]["issues"]}


def test_registers_sample_assumptions():
    ledger = load_ledger("examples/manufacturing-logistics-optimization/ledger.yaml")
    assert {entry.id for entry in ledger.entries} >= {"E-001", "E-002", "E-003", "F-001"}


def test_input_checks_offsets_unique_ids_and_references():
    raw = fixture()
    raw["lots"][0]["ready_at"] = "2026-12-08T09:00:00Z"
    with pytest.raises(ValidationError, match=r"\+09:00"):
        Scenario.model_validate(raw)
    raw = fixture()
    raw["sites"].append(raw["sites"][0])
    with pytest.raises(ValidationError, match="重複したID"):
        Scenario.model_validate(raw)
    raw = fixture()
    raw["lots"][0]["container"] = "ABSENT"
    with pytest.raises(ValidationError, match="ABSENT"):
        Scenario.model_validate(raw)


def test_fixed_timeline_and_rounded_cutoff():
    scenario = sample("delayed")
    trip = Inputs(scenario).schedules["LATER"]
    assert (trip.start, trip.departure, trip.arrival, trip.received, trip.line_supply, trip.pickup_at,
            trip.return_arrival, trip.returned, trip.end) == (530, 570, 630, 660, 675, 660, 735, 750, 760)
    raw = fixture()
    raw["lots"][0]["due_at"] = "2026-12-08T11:14:59.999999+09:00"
    assert solve(raw)["proposal"]["status"] == "INFEASIBLE"
    raw["lots"][0]["due_at"] = "2026-12-08T11:15:00.000001+09:00"
    assert solve(raw)["proposal"]["status"] == "OPTIMAL"
    raw["lots"][0]["ready_at"] = "2026-12-08T09:00:00.000001+09:00"
    assert "READY" in issues(solve(raw))


def test_examples_match_hand_calculations_and_a_valid_current_plan():
    result = plan(sample("delayed"))
    proposal = result["proposal"]
    verified = assessment(result)
    assert result["selected"] == "proposal" and proposal["status"] == "OPTIMAL"
    assert proposal["cost_yen"] == proposal["lower_bound_yen"] == 14000
    assert issues(result, "baseline") == {"READY", "READY_DOCK"}
    assert verified["verification"] == "PASS" and verified["law"]["status"] == "UNKNOWN"
    shipment = verified["plan"]["trips"][0]
    assert shipment["line_supply"] == stamp("11:15")
    assert shipment["empty_received"] == stamp("12:30")
    assert shipment["empties"] == [{"container": "BOX", "boxes": 8}]
    assert [(row["site"], row["initial"], row["ending"]) for row in verified["plan"]["stocks"]] == [
        ("A", 0, 8), ("B", 8, 0),
    ]
    assert verified["plan"]["costs"]["changes_yen"] == 2000

    standard = plan(sample("standard"))
    assert standard["selected"] == "baseline"
    assert standard["baseline"]["plan"]["costs"]["total_yen"] == 12000
    assert standard["baseline"]["plan"]["trips"][0]["line_supply"] == stamp("10:45")
    assert standard["alternatives"][0]["cost_yen"] == 14000
    assert plan(sample("standard"), requested_change="MOVE-DOCK")["selected"] == "proposal"


def test_wide_area_plan_resolves_the_kofu_dock_conflict_for_all_lanes():
    scenario = sample("nationwide")
    result = plan(scenario, requested_change="KOFU-LATER")
    assert result["selected"] == "proposal" and result["proposal"]["status"] == "OPTIMAL"
    assert {(item["code"], tuple(item["subjects"])) for item in result["baseline"]["issues"]} == {("SITE_CAPACITY", ("KOFU",))}
    checked = assessment(result)["plan"]
    assert checked["totals"] == {"trips": 19, "lots": 38, "empties": 152, "wait_minutes": 0}
    assert len(checked["stocks"]) == 19
    assert {item["route"] for item in checked["trips"]} == {route.id for route in scenario.routes}
    assert {item["start"][11:16] for trip in checked["trips"] if trip["route"] == "KAWAGOE-KOFU"
            for item in trip["events"] if item["kind"] == "receive"} == {"10:30"}
    assert all(row["ending"] == row["required"] for row in checked["stocks"])
    assert verify_result(scenario, result)["verified_plans"] == 1


def test_wide_area_cost_comparison_keeps_the_same_deliveries_and_returns():
    scenario = sample("cost-comparison")
    result = plan(scenario)
    assert result["selected"] == "proposal" and result["proposal"]["status"] == "OPTIMAL"
    assert result["baseline"]["verification"] == assessment(result)["verification"] == "PASS"
    current, proposal = result["baseline"]["plan"], assessment(result)["plan"]
    assert current["totals"] == {"trips": 19, "lots": 38, "empties": 152, "wait_minutes": 50}
    assert proposal["totals"] == (current["totals"] | {"wait_minutes": 0})
    fields = ("line_supply", "empty_received", "delivered", "empties")
    assert {trip["route"]: [trip[key] for key in fields] for trip in current["trips"]} == {
        trip["route"]: [trip[key] for key in fields] for trip in proposal["trips"]
    }
    assert current["costs"]["total_yen"] == 598_250
    assert proposal["costs"]["total_yen"] == 597_000
    assert proposal["costs"]["crew_yen"] - current["costs"]["crew_yen"] == -1750
    assert proposal["costs"]["changes_yen"] - current["costs"]["changes_yen"] == 500
    assert result["comparison"] == {"cost_difference_yen": -1250, "wait_difference_minutes": -50}
    assert verify_result(scenario, result)["status"] == "PASS"
    altered = deepcopy(result)
    altered["comparison"]["cost_difference_yen"] = 0
    assert verify_result(scenario, altered)["status"] == "FAIL"


def test_deadline_priority_buys_supply_margin_but_still_enforces_due_times():
    scenario = sample("cost-comparison")
    result = plan(scenario, priority="deadline")
    proposal = result["proposal"]
    checked = assessment(result)["plan"]
    assert result["priority"] == "deadline" and proposal["status"] == "OPTIMAL"
    assert proposal["cost_yen"] == 600_500 and proposal["lower_bound_yen"] is None
    first_lane = next(trip for trip in checked["trips"] if trip["route"] == "KAWAGOE-KOFU")
    assert first_lane["line_supply"] == stamp("10:00")
    assert checked["totals"] == {"trips": 19, "lots": 38, "empties": 152, "wait_minutes": 0}
    assert result["comparison"] == {"cost_difference_yen": 2250, "wait_difference_minutes": -50}
    assert verify_result(scenario, result)["status"] == "PASS"

    raw = fixture("cost-comparison")
    for lot in raw["lots"]:
        if lot["origin"] == "KAWAGOE" and lot["destination"] == "KOFU":
            lot["due_at"] = stamp("09:59")
    too_early = plan(Scenario.model_validate(raw), priority="deadline", alternatives_limit=0)
    assert too_early["selected"] is None and too_early["proposal"]["status"] == "INFEASIBLE"
    assert "DUE" in issues(too_early)


def test_optimizer_matches_independent_small_enumeration():
    for case, optimum in (("delayed", 14000), ("standard", 12000), ("empty-short", None), ("due-short", None)):
        data = Inputs(sample(case))
        costs = []
        for trip, boxes in itertools.product(("REGULAR", "LATER"), range(1, 9)):
            assignment = Assignment(trip=trip, vehicle="V01", driver="D01", lots=("LOT1",),
                                    empties=({"container": "BOX", "boxes": boxes},))
            outcome = assess(data, (assignment,))
            if outcome["plan"]:
                costs.append(outcome["plan"]["costs"]["total_yen"])
        assert min(costs, default=None) == optimum == plan(data.scenario)["proposal"]["cost_yen"]


def test_proven_conflict_and_timeout_are_distinguished():
    missing = plan(sample("empty-short"))["proposal"]
    assert missing["status"] == "INFEASIBLE"
    assert {item["code"] for item in missing["conflict_ids"]} == {"EMPTY_BALANCE", "EMPTY_REQUIRED"}
    late = plan(sample("due-short"))
    assert late["proposal"]["status"] == "INFEASIBLE" and "DUE" in issues(late)
    timed_out = plan(sample("delayed"), time_limit=0)
    assert timed_out["proposal"]["status"] == "UNKNOWN"
    assert not timed_out["proposal"]["conflict_ids"]


def test_at_the_same_time_available_empty_boxes_can_be_collected():
    raw = fixture("empty-short")
    raw["stocks"][1]["movements"] = [{"id": "RELEASE", "at": stamp("11:00"), "boxes": 1, "reference": "解包済み"}]
    assert assessment(solve(raw))["plan"]["totals"]["empties"] == 8
    raw["stocks"][1]["movements"][0]["at"] = "2026-12-08T11:00:00.000001+09:00"
    result = solve(raw)
    assert result["proposal"]["status"] == "INFEASIBLE" and "EMPTY_BALANCE" in issues(result)


def test_registered_positions_and_exact_layouts_are_checked():
    raw = fixture()
    raw["patterns"][0]["outbound"]["positions"][0]["limit_g"] = 9999
    raw["patterns"][0]["outbound"]["positions"] = raw["patterns"][0]["outbound"]["positions"][:8]
    scenario = Scenario.model_validate(raw)
    with_boxes = [("LOT1", "BOX", 10000, 8)]
    assert put_boxes(scenario.patterns[0].outbound, with_boxes) is None
    assert "PACKING" in issues(plan(scenario))
    raw["patterns"][0]["outbound"]["positions"][0]["limit_g"] = 10000
    raw["patterns"][0]["outbound"]["allow_partial"] = False
    assert solve(raw)["proposal"]["status"] == "OPTIMAL"
    raw["lots"][0]["quantity"] = 70
    assert solve(raw)["proposal"]["status"] == "INFEASIBLE"


def overlapping():
    raw = fixture("standard")
    raw["lots"].append(raw["lots"][0] | {"id": "LOT2"})
    raw["trips"] = [raw["trips"][0], raw["trips"][0] | {"id": "SECOND", "service": "SECOND"}]
    raw["patterns"][0]["outbound"]["positions"] = raw["patterns"][0]["outbound"]["positions"][:8]
    raw["stocks"][1]["initial"] = 16
    for site in raw["sites"]:
        site.update(docks=2, crews=2)
    for key in ("vehicles", "drivers"):
        raw[key].append(raw[key][0] | {"id": raw[key][0]["id"][:1] + "02"})
    return raw


@pytest.mark.parametrize(("resource", "code"), [("vehicles", "VEHICLE_CAPACITY"), ("drivers", "DRIVER_CAPACITY"),
                                                ("docks", "DOCK_CAPACITY"), ("crews", "CREW_CAPACITY")])
def test_shared_resources_bound_overlapping_trips(resource, code):
    raw = overlapping()
    if resource in {"vehicles", "drivers"}:
        raw[resource].pop()
    else:
        raw["sites"][1][resource] = 1
    result = solve(raw)
    assert result["proposal"]["status"] == "INFEASIBLE"
    assert code in {item["code"] for item in result["proposal"]["conflict_ids"]}


def test_two_trips_cannot_collect_the_same_boxes_and_are_independently_checked():
    raw = overlapping()
    raw["stocks"][1]["initial"] = 8
    scenario = Scenario.model_validate(raw)
    checked = assessment(plan(scenario))
    assert checked["plan"]["totals"] == {"lots": 2, "trips": 2, "empties": 8, "wait_minutes": 0}
    first, second = checked["assignments"]
    damaged = [first, second | {"vehicle": first["vehicle"], "driver": first["driver"],
                                "empties": [{"container": "BOX", "boxes": 8}]}]
    invalid = assess(Inputs(scenario), tuple(Assignment.model_validate(item) for item in damaged))
    assert invalid["verification"] == "FAIL"
    assert {issue["code"] for issue in invalid["issues"]} >= {"ASSET_DUPLICATE", "EMPTY_BALANCE"}


def test_prior_drive_and_waiting_are_counted_without_turning_them_into_breaks():
    raw = fixture()
    raw["drivers"][0]["activities"] = [{"kind": "drive", "start": "2026-12-07T23:30:00+09:00", "end": stamp("00:00")}]
    raw["rulebook"]["rules"][1].update(days=2, maximum_minutes=150)
    assert solve(raw)["proposal"]["status"] == "UNKNOWN"
    raw["drivers"][0]["history_since"] = "2026-12-07T00:00:00+09:00"
    assert solve(raw)["proposal"]["status"] == "OPTIMAL"
    raw["rulebook"]["rules"][1]["maximum_minutes"] = 149
    assert "DUTY_LIMIT" in issues(solve(raw))

    raw = fixture("standard")
    raw["trips"][0]["load_at"] = stamp("08:20")
    raw["lots"][0]["ready_at"] = stamp("08:20")
    raw["rulebook"]["rules"][0].update(metric="work", maximum_minutes=239)
    data = Inputs(Scenario.model_validate(raw))
    assert any(item.kind == "wait" and item.end - item.start == 10 for item in data.schedules["REGULAR"].events)
    assert "DUTY_LIMIT" in {item["code"] for item in assess(data, data.scenario.baseline, baseline=True)["issues"]}


def test_field_evidence_and_rule_coverage_fail_closed():
    raw = fixture()
    raw["data_kind"] = "field"
    assert solve(raw)["proposal"]["status"] == "UNKNOWN"
    evidence = {"kind": "field", "reference": "テスト用の確認記録", "valid_from": raw["day"], "valid_through": raw["day"]}
    for row in (*raw["routes"], *raw["patterns"], *raw["vehicles"], *raw["drivers"]):
        row["evidence"] = evidence
    raw["rulebook"]["scope_review"] = evidence
    assert assessment(solve(raw))["law"]["status"] == "UNKNOWN"
    assert assessment(solve(raw))["verification"] == "PASS"
    raw["rulebook"]["rules"][-1]["implementation"] = "unsupported"
    assert assessment(solve(raw))["law"]["status"] == "UNSUPPORTED"


def test_verification_rejects_altered_input_times_positions_and_costs():
    scenario = sample("delayed")
    good = plan(scenario)
    assert verify_result(scenario, good)["verified_plans"] == 1
    assert verify_result(sample("empty-short"), good)["status"] == "FAIL"
    for keys, value in ((["trips", 0, "line_supply"], stamp("11:14")),
                        (["trips", 0, "loads", "inbound", "positions", 0, "position"], "BAD"),
                        (["costs", "total_yen"], 0)):
        altered = deepcopy(good)
        pointer = assessment(altered)["plan"]
        for key in keys[:-1]:
            pointer = pointer[key]
        pointer[keys[-1]] = value
        assert verify_result(scenario, altered)["status"] == "FAIL"


def test_benchmark_case_has_twenty_lots_and_a_replayable_current_plan():
    situation = sample("benchmark", 1508)
    assert sample("benchmark", 1508) == situation
    assert sample("benchmark", 17).lots != situation.lots
    result = plan(situation, alternatives_limit=0)
    assert result["proposal"]["status"] == "OPTIMAL"
    assert result["baseline"]["plan"]["totals"]["lots"] == 20
    assert assessment(result)["plan"]["costs"]["total_yen"] == 60000


def test_cli_generates_plans_and_verifies_saved_json(tmp_path):
    command = [sys.executable, "-m", "kakudo", "manufacturing-logistics"]
    source = tmp_path / "input.json"
    source.write_text(subprocess.check_output([*command, "sample", "delayed"], text=True), encoding="utf-8")
    result = tmp_path / "result.json"
    result.write_text(subprocess.check_output([*command, "plan", str(source)], text=True), encoding="utf-8")
    receipt = json.loads(subprocess.check_output([*command, "verify", str(source), str(result)], text=True))
    assert receipt["status"] == "PASS" and receipt["verified_plans"] == 1
    saved = json.loads(result.read_text(encoding="utf-8"))
    saved["proposal"]["cost_yen"] = 500
    result.write_text(json.dumps(saved), encoding="utf-8")
    check = subprocess.run([*command, "verify", str(source), str(result)], capture_output=True, text=True, check=False)
    assert check.returncode == 2 and json.loads(check.stdout)["status"] == "FAIL"
