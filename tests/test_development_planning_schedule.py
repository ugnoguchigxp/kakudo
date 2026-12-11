from datetime import datetime
from fractions import Fraction
import json
from pathlib import Path

import pytest

from kakudo.development_planning.forecast import forecast
from kakudo.development_planning.models import Case
from kakudo.development_planning.observations import ObservationLog, snapshot
from kakudo.development_planning.quality import Reports
from kakudo.development_planning.schedule import Simulation, World


EXAMPLE = Path(__file__).resolve().parents[1] / "examples/development-planning"


def time(value):
    return datetime.fromisoformat(value + ":00+09:00")


START = time("2026-12-14T09:00")


@pytest.fixture
def source():
    return json.loads((EXAMPLE / "shipping.json").read_bytes())


def predict(source, log=None, at=START):
    case = Case.model_validate(source)
    observed = ObservationLog.model_validate(log) if log else None
    return forecast(case, snapshot(case, observed, at), at, Reports(EXAMPLE, EXAMPLE))


@pytest.mark.parametrize(("progress_id", "completed_id"), [("aaa", "zzz"), ("zzz", "aaa")])
@pytest.mark.parametrize("known_at", [None, time("2026-12-14T11:01")])
def test_same_time_progress_and_receipts_use_cumulative_values(source, progress_id, completed_id, known_at):
    case = Case.model_validate(source)
    at = time("2026-12-14T11:00")
    work = {"kind": "work", "task": "probe-prepare", "at": at, "started_at": START, "source": "test"}
    booking = {"kind": "reservation", "reservation": "review-slot", "status": "confirmed", "at": START, "source": "test"}
    log = ObservationLog.model_validate({"schema_version": 1, "case_id": case.id, "case_revision": case.revision, "events": [
        {**work, "id": completed_id, "result": "passed", "cost_yen": 20000, "usage_minutes": {"engineer": 120}},
        {**work, "id": progress_id, "known_at": known_at, "remaining_minutes": 10, "cost_yen": 18000, "usage_minutes": {"engineer": 110}},
        {**booking, "id": "a-booking-update", "cost_yen": 100},
        {**booking, "id": "z-booking-original", "cost_yen": 0},
    ]})
    known = snapshot(case, log, known_at or at)
    (completed,) = known.work["probe-prepare"]
    assert completed.id == completed_id and completed.result == "passed"
    assert known.bookings["review-slot"].latest.id == "a-booking-update"
    assert known.spent == 20100


def test_conflicting_remaining_times_need_distinct_observation_times(source):
    case = Case.model_validate(source)
    work = {"kind": "work", "task": "probe-prepare", "at": START, "started_at": START, "source": "test",
            "cost_yen": 0, "usage_minutes": {"engineer": 0}}
    log = ObservationLog.model_validate({"schema_version": 1, "case_id": case.id, "case_revision": case.revision, "events": [
        {**work, "id": "a", "remaining_minutes": 120}, {**work, "id": "b", "remaining_minutes": 90},
    ]})
    with pytest.raises(ValueError, match="conflicting remaining times at the same instant"):
        snapshot(case, log, START)


@pytest.mark.parametrize(("capacity", "second_hour"), [(0, None), (1, 10), (2, 9)])
def test_capacity_and_early_release(source, capacity, second_hour):
    source["plans"] = [{"id": "parallel", "label": "parallel", "nodes": [
        {"task": "first"}, {"task": "second"}, {"task": "review", "after": ["first", "second"]},
    ]}]
    source["tasks"] = [task for task in source["tasks"] if task["id"] == "review"]
    for i in ("first", "second"):
        source["tasks"].append({"id": i, "label": i, "minutes": 60, "limit_minutes": 180,
                                "demands": {"agent": 1}, "source": "test"})
    next(resource for resource in source["resources"] if resource["id"] == "agent")["capacity"] = capacity
    source["scenarios"] = [dict(source["scenarios"][0], probability=1, study_results={})]
    case = Case.model_validate(source)
    run = Simulation(case, case.plans[0], World(case.scenarios[0], None, Fraction(1)),
                     snapshot(case, None, START), START, case.scenarios[0].quality).simulate()
    if second_hour is None:
        assert run.acceptance_at is None
        assert {issue["task"] for issue in run.issues} == {"first", "second"}
    else:
        started = next(step["started_at"] for step in run.steps if step["task"] == "second")
        assert started == time(f"2026-12-14T{second_hour:02d}:00")
        assert run.usage_minutes["agent"] == 120


def test_initial_comparison_uses_joint_chance_and_prices_discarded_work(source):
    data = predict(source)
    assert data["recommendation"] == ["probe-first"]
    assert data["actions"] == [{"plan": "probe-first", "action": "reserve", "reservation": "review-slot",
                                "by": time("2026-12-15T12:00")}]
    rows = {row["id"]: row for row in data["plans"]}
    assert [(rows[key]["expected_cost_yen"], rows[key]["within_limits_probability"]) for key in
            ("configure-first", "implement-first", "probe-first")] == [
        (42000, Fraction(3, 5)), (100000, Fraction(1)), (90000, Fraction(1)),
    ]
    assert rows["configure-first"]["p50"] == "2026-12-17"
    assert rows["configure-first"]["p80"] is None
    assert rows["configure-first"]["paths"][1]["total_yen"] == 30000
    assert rows["probe-first"]["paths"][0]["external_wait_minutes"] == 120
    assert any(boundary["one_minute_later"] == [] for boundary in data["decision_deadlines"])


def test_any_prerequisite_can_unlock_review_when_another_has_no_capacity(source):
    source["plans"] = [{"id": "either", "label": "either", "nodes": [
        {"task": "available"}, {"task": "no-capacity"}, {"task": "review", "after_any": ["available", "no-capacity"]},
    ]}]
    source["tasks"] = [task for task in source["tasks"] if task["id"] == "review"]
    for key, resource in (("available", "agent"), ("no-capacity", "ci")):
        source["tasks"].append({"id": key, "label": key, "minutes": 60,
                                "demands": {resource: 1}, "source": "test"})
    next(resource for resource in source["resources"] if resource["id"] == "ci")["capacity"] = 0
    source["scenarios"] = [dict(source["scenarios"][0], probability=1, study_results={})]
    row, = predict(source)["plans"]
    assert row["within_limits_probability"] == 1
    assert [step["task"] for step in row["paths"][0]["steps"]] == ["available", "review"]


def test_late_answer_changes_plan_and_missed_booking_blocks_it(source):
    for world in source["scenarios"]:
        world.setdefault("attempts", {}).update(probe=[{"minutes": 1501}])
    result = predict(source)
    assert result["recommendation"] == ["implement-first"]
    option = next(plan for plan in result["plans"] if plan["id"] == "probe-first")
    assert option["within_limits_probability"] == Fraction(3, 5)
    for at, eligible in (("2026-12-15T11:59", True), ("2026-12-15T12:00", True), ("2026-12-15T12:01", False)):
        now = time(at)
        log = {"schema_version": 1, "case_id": "shipping", "case_revision": "v1", "events": [{
            "id": "booking", "kind": "reservation", "at": now.isoformat(), "source": "test",
            "reservation": "review-slot", "status": "confirmed",
        }]}
        result = predict(source, log, now)
        assert bool(result["recommendation"]) is eligible


def test_rerun_after_study_uses_actual_cost_and_observed_branch(source):
    progress = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    assert predict(source, progress) == predict(source, {**progress, "events": progress["events"][:1]})
    data = predict(source, progress, time("2026-12-14T13:00"))
    assert data["spent_yen"] == 20000
    assert {action["task"] for action in data["actions"]} == {"implement"}
    plan = next(row for row in data["plans"] if row["id"] == "probe-first")
    path, = plan["paths"]
    assert path["probability"] == 1 and path["study_result"] == "unavailable"
    assert path["remaining_yen"] == 100000 and path["total_yen"] == 120000


def test_resolved_branch_does_not_require_a_slot_for_the_discarded_branch(source):
    source["reservations"].append({
        "id": "app-only-slot", "resource": "partner-env",
        "window": {"start": "2026-12-15T09:00:00+09:00", "end": "2026-12-15T12:00:00+09:00"},
        "book_by": "2026-12-14T12:00:00+09:00", "fee_yen": 5000, "source": "test",
    })
    next(task for task in source["tasks"] if task["id"] == "app-test")["reservation"] = "app-only-slot"
    progress = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    progress["events"][-1]["result"] = "available"
    rows = {row["id"]: row for row in predict(source, progress, time("2026-12-14T13:00"))["plans"]}
    adaptive = rows["probe-first"]
    assert adaptive["within_limits_probability"] == 1
    assert adaptive["expected_cost_yen"] == 70000
    assert rows["implement-first"]["within_limits_probability"] == 0


def test_observation_on_a_skipped_branch_cannot_unlock_review(source):
    progress = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    at = time("2026-12-14T14:00")
    progress["events"].append({
        "id": "test-in-other-branch", "kind": "work", "at": at.isoformat(), "source": "test",
        "task": "config-test", "started_at": "2026-12-14T13:00:00+09:00", "result": "passed",
        "cost_yen": 10000, "usage_minutes": {"ci": 60, "partner-env": 60},
    })
    source["scenarios"][1]["attempts"]["implement"] = [{"result": "failed"}]
    row = next(row for row in predict(source, progress, at)["plans"] if row["id"] == "probe-first")
    assert row["within_limits_probability"] == 0
    path, = row["paths"]
    assert path["spent_yen"] == 30000
    assert path["accepted_at"] is None
    assert [step["task"] for step in path["steps"] if step["kind"] == "forecast"] == ["implement"]


@pytest.mark.parametrize("running", [False, True])
def test_observed_work_requires_prerequisite_known_at_its_start(source, running):
    progress = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    progress["events"][-1]["known_at"] = time("2026-12-14T14:00")
    at = time("2026-12-14T17:00")
    event = {"id": "implement-before-result-known", "kind": "work", "at": at.isoformat(), "source": "test",
             "started_at": "2026-12-14T13:00:00+09:00", "task": "implement", "cost_yen": 60000,
             "usage_minutes": {"agent": 240}}
    event.update({"remaining_minutes": 60} if running else {"result": "passed"})
    progress["events"].append(event)
    data = predict(source, progress, at)
    adaptive = next(row for row in data["plans"] if row["id"] == "probe-first")
    direct = next(row for row in data["plans"] if row["id"] == "implement-first")
    issue = "active_work_incompatible_with_plan" if running else "observed_prerequisites_missing"
    assert adaptive["within_limits_probability"] == 0
    assert issue in {item["code"] for item in adaptive["paths"][0]["issues"]}
    if not running:
        assert direct["within_limits_probability"] == 1


def test_confirmed_reservation_conditions_the_same_scenarios(source):
    for scenario, confirmed in zip(source["scenarios"], (True, False), strict=True):
        scenario["reservations"] = {"review-slot": confirmed}
    log = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    log["events"] = log["events"][:1]
    result = predict(source, log)
    assert result["recommendation"] == ["configure-first"]
    path, = result["plans"][0]["paths"]
    assert path["scenario"] == "available" and path["probability"] == 1
    source["scenarios"][0]["reservations"]["review-slot"] = False
    contradiction = predict(source, log)
    assert contradiction["reason"] == "reservation_result_conflicts_with_scenarios"
    assert contradiction["recommendation"] == []


@pytest.mark.parametrize("cancelled", [False, True])
def test_timely_confirmation_survives_later_receipt_update_but_not_cancellation(source, cancelled):
    log = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    first = log["events"][0]
    at = time("2026-12-15T12:01")
    log["events"] = [first, {**first, "id": "booking-receipt-update", "at": at.isoformat(), "cost_yen": 100,
                            "status": "unavailable" if cancelled else "confirmed"}]
    data = predict(source, log, at)
    direct = next(row for row in data["plans"] if row["id"] == "configure-first")
    assert direct["within_limits_probability"] == (0 if cancelled else Fraction(3, 5))
    assert direct["paths"][0]["spent_yen"] == 100


def test_no_probability_is_fabricated_for_unweighted_cases(source):
    source["scenarios"][1]["probability"] = None
    data = predict(source)
    assert data["status"] == "needs_confirmation"
    assert data["plans"][0]["within_limits_probability"] is None
    assert data["plans"][0]["paths"][0]["total_yen"] == 50000


def test_study_result_is_used_only_when_known_and_updates_scenario_weights(source):
    source["scenarios"][0]["study_results"] = {"available": "0.80", "unavailable": "0.20"}
    source["scenarios"][1]["study_results"] = {"available": "0.25", "unavailable": "0.75"}
    log = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    log["events"][-1]["known_at"] = time("2026-12-14T14:00")
    while_waiting = predict(source, log, time("2026-12-14T13:00"))
    branch = next(row for row in while_waiting["plans"] if row["id"] == "probe-first")
    assert len(branch["paths"]) == 4
    updated = predict(source, log, time("2026-12-14T14:00"))
    branch = next(row for row in updated["plans"] if row["id"] == "probe-first")
    assert [path["probability"] for path in branch["paths"]] == [Fraction(2, 7), Fraction(5, 7)]
    assert all(path["study_result"] == "unavailable" for path in branch["paths"])


def test_retry_spend_and_closed_quality_path(source):
    source["budget_yen"] = 200000
    app = next(task for task in source["tasks"] if task["id"] == "implement")
    app["retries"] = 1
    source["scenarios"][0]["attempts"] = {"implement": [{"result": "failed"}, {"result": "passed"}]}
    source["scenarios"][0]["plan_quality"] = {"implement-first": {**source["scenarios"][0]["quality"],
        "checks": {key: value for key, value in source["scenarios"][0]["quality"]["checks"].items()
                   if key != "external-replay"}}}
    plan = next(row for row in predict(source)["plans"] if row["id"] == "implement-first")
    path = plan["paths"][0]
    assert path["total_yen"] == 160000
    assert [step["result"] for step in path["steps"] if step["task"] == "implement"] == ["failed", "passed"]
    assert path["accepted_at"] is None
    assert path["issues"][-1]["required"] == ["external-replay"]


def test_observed_failure_blocks_forecast_until_its_retest_is_planned(source):
    now = time("2026-12-14T13:00")
    progress = json.loads((EXAMPLE / "shipping-progress.json").read_bytes())
    commit = source["quality"]["target_commit"]
    tests = next(task for task in source["tasks"] if task["id"] == "app-test")
    tests.pop("test_checks", None)
    progress["events"].append({"id": "replay-failed", "kind": "test", "at": now.isoformat(), "source": "CI",
                               "commit": commit, "catalog_revision": "shipping-cases-v1", "check": "external-replay",
                               "environment": "partner-test", "runner": "pytest", "assertions": [],
                               "result": "failed"})

    def direct_path():
        plan = next(row for row in predict(source, progress, now)["plans"] if row["id"] == "implement-first")
        return plan["paths"][0]

    assert direct_path()["accepted_at"] is None
    assert direct_path()["forecast_quality"]["missing_required"] == ["external-replay"]
    tests["test_checks"] = ["external-replay"]
    assert direct_path()["accepted_at"] == time("2026-12-17T15:00")
    assert direct_path()["forecast_quality"]["passed"]


def test_ongoing_cost_is_added_once_and_capacity_remains_occupied(source):
    at = time("2026-12-14T11:00")
    log = {"schema_version": 1, "case_id": "shipping", "case_revision": "v1", "events": [{
        "id": "partial-implementation", "kind": "work", "at": at.isoformat(), "source": "test",
        "started_at": START.isoformat(), "task": "implement", "remaining_minutes": 120, "cost_yen": 57000,
        "usage_minutes": {"agent": 120},
    }]}
    direct = next(row for row in predict(source, log, at)["plans"] if row["id"] == "implement-first")
    path = direct["paths"][0]
    assert path["spent_yen"] == 57000 and path["remaining_yen"] == 43000
    assert path["usage_minutes"]["agent"] == 240


def test_simultaneous_deadline_and_budget_use_the_same_scenario(source):
    source["deadline"] = time("2026-12-14T13:00")
    source["horizon"] = time("2026-12-14T17:00")
    source["resources"][-1]["windows"] = [{"start": START, "end": source["horizon"]}]
    source["reservations"] = []
    source["tasks"] = [
        {"id": "make", "label": "実行", "minutes": 60, "limit_minutes": 300, "demands": {"agent": 1}, "source": "test"},
        {"id": "review", "label": "受入", "kind": "acceptance", "minutes": 60, "demands": {"reviewer": 1},
         "source": "test"},
    ]
    source["plans"] = [{"id": "make", "label": "実行", "nodes": [{"task": "make"}, {"task": "review", "after": ["make"]}]}]
    for scenario, attempts in zip(source["scenarios"], ([{"fixed_yen": 200000}], [{"minutes": 300}]), strict=True):
        scenario["study_results"] = {}
        scenario["attempts"] = {"make": attempts}
    row, = predict(source)["plans"]
    assert row["accepted_probability"] == 1
    assert row["within_limits_probability"] == 0
    early, cheap = row["paths"]
    assert early["accepted_at"] <= source["deadline"] < cheap["accepted_at"]
    assert cheap["total_yen"] <= source["budget_yen"] < early["total_yen"]
