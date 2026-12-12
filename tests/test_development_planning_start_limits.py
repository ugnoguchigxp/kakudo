from datetime import UTC, datetime, timedelta
from pathlib import Path
import json
import subprocess
import sys

import pytest

from kakudo.development_planning import timing
from kakudo.development_planning.forecast import forecast
from kakudo.development_planning.models import Case
from kakudo.development_planning.observations import ObservationLog, snapshot
from kakudo.development_planning.quality import Reports


EXAMPLE = Path(__file__).resolve().parents[1] / "examples/development-planning"


def at(value):
    return datetime.fromisoformat(f"2026-12-14T{value}:00+09:00")


@pytest.fixture
def source():
    return json.loads((EXAMPLE / "start-limits.json").read_bytes())


def predict(source, when=None, events=()):
    case = Case.model_validate(source)
    when = when or case.start_at
    log = ObservationLog.model_validate({"schema_version": 1, "case_id": case.id, "case_revision": case.revision,
                                        "events": events})
    return forecast(case, snapshot(case, log, when), when, Reports(EXAMPLE, EXAMPLE))


def test_serial_boundary_matches_minute_enumeration(source):
    source["deadline"] = at("13:00")
    checked = [at("09:00") + timedelta(minutes=i) for i in range(241)]
    expected = max(instant for instant in checked if instant + timedelta(hours=2) <= source["deadline"])
    result = predict(source)["start_limits"]
    plan, = result["plans"]
    boundary, = plan["changes"]
    assert plan["latest_eligible_at"] == expected == at("11:00")
    assert boundary["before"] == at("11:00") and boundary["after"] == at("11:01")
    assert boundary["scenarios"][0]["conditions"][0]["code"] == "acceptance_deadline_missed"
    assert result["checked_through"] == at("13:00") and result["evaluated"] < len(checked)
    for when in (at("10:59"), at("11:00"), at("11:01")):
        assert bool(predict(source, when)["recommendation"]) is (when <= expected)
    assert predict(source, at("09:00").astimezone(UTC))["start_limits"] == result


def test_minute_grid_reports_subminute_boundary_as_range(source):
    source["deadline"] = at("13:00") + timedelta(seconds=30)
    plan, = predict(source)["start_limits"]["plans"]
    assert plan["latest_eligible_at"] == at("11:00")
    change, = plan["changes"]
    assert (change["before"], change["after"]) == (at("11:00"), at("11:01"))


def test_parallel_work_can_become_eligible_after_deferral(source):
    del source["sensitivity"]
    source["deadline"] = at("09:07")
    first, acceptance = source["tasks"]
    first.update(minutes=3, limit_minutes=3)
    acceptance.update(minutes=1, limit_minutes=1)
    second = {**first, "id": "approval", "minutes": 1, "limit_minutes": 1,
              "earliest_start": at("09:02"), "latest_start": at("09:02")}
    source["tasks"] = [second, first, acceptance]
    source["plans"][0]["nodes"] = [{"task": "approval"}, {"task": "implement"},
                                  {"task": "review", "after": ["approval", "implement"]}]
    result = predict(source)["start_limits"]
    plan, = result["plans"]
    assert plan["eligible_now"] is False
    assert plan["eligible_intervals"] == [{"from": at("09:02"), "through": at("09:02")}]
    assert [change["after"] for change in result["recommendation_changes"]] == [at("09:02"), at("09:03")]


def test_freeze_progress_and_booking_receipts_at_evaluation_time(source):
    source["deadline"] = at("13:00")
    source["reservations"] = [{"id": "review-slot", "resource": "team", "book_by": at("10:30"), "source": "slot",
                               "window": {"start": at("11:30"), "end": at("13:00")}}]
    source["tasks"][1]["reservation"] = "review-slot"
    progress = {"id": "live", "kind": "work", "task": "implement", "at": at("09:00"), "started_at": at("09:00"),
                "cost_yen": 0, "remaining_minutes": 70, "usage_minutes": {"team": 0}, "source": "progress"}
    later = {"id": "receipt", "kind": "reservation", "at": at("10:00"), "reservation": "review-slot",
             "status": "confirmed", "source": "receipt"}
    deferred = predict(source, events=(progress, later))
    plan, = deferred["start_limits"]["plans"]
    assert plan["latest_eligible_at"] == at("10:30")
    assert deferred["start_limits"] == predict(source, events=(progress,))["start_limits"]
    plan, = predict(source, at("10:00"), (progress, later))["start_limits"]["plans"]
    assert plan["latest_eligible_at"] == at("11:30")


def test_calendar_gap_and_unweighted_scenario(source):
    source["deadline"] = at("14:00")
    source["resources"][0]["windows"] = [{"start": at("09:00"), "end": at("10:30")},
                                        {"start": at("12:30"), "end": at("14:00")}]
    source["scenarios"][0]["probability"] = None
    plan, = predict(source)["start_limits"]["plans"]
    assert plan["eligible_now"] is None and plan["latest_eligible_at"] is None
    outcome, = plan["scenarios"]
    assert outcome["eligible_intervals"] == [{"from": at("09:00"), "through": at("09:00")}]


def test_search_limit_does_not_claim_a_latest_start(source, monkeypatch):
    monkeypatch.setattr(timing, "MAX_REPLAYS", 2)
    result = predict(source)["start_limits"]
    plan, = result["plans"]
    assert result["status"] == "partial" and result["checked_through"] < at("11:30")
    assert plan["latest_eligible_at"] is None


def test_joint_duration_effect_keeps_base_forecast(source):
    result = predict(source)
    sensitivity = result["scenario_sensitivity"]
    assert sensitivity["status"] == "complete"
    expected = [((60, 60), "11:00", True), ((60, 90), "11:30", True),
                ((90, 60), "11:30", True), ((90, 90), "12:00", False)]
    for point, (minutes, accepted, eligible) in zip(sensitivity["points"], expected, strict=True):
        plan, = point["plans"]
        scenario, = plan["scenarios"]
        assert point["minutes"] == minutes
        assert scenario["accepted_at"] == at(accepted) and scenario["within_limits"] is eligible
    base = predict({key: value for key, value in source.items() if key != "sensitivity"})
    assert result["plans"] == base["plans"] and result["start_limits"] == base["start_limits"]


def test_sensitivity_respects_allowed_pairs_and_observed_duration(source):
    source["sensitivity"]["combinations"] = [[60, 60], [90, 90]]
    progress = {"id": "recorded", "kind": "work", "task": "implement", "at": at("10:00"), "started_at": at("09:00"),
                "cost_yen": 2000, "result": "passed", "usage_minutes": {"team": 60}, "source": "work log"}
    result = predict(source, at("10:00"), (progress,))["scenario_sensitivity"]
    assert result["axes"][0]["observation_id"] == "recorded" and result["axes"][0]["attempt"] is None
    assert [item["minutes"] for item in result["points"]] == [(60, 60), (90, 90)]
    assert [item["plans"][0]["scenarios"][0]["accepted_at"] for item in result["points"]] == [at("11:00"), at("11:30")]


def test_sensitivity_rejects_an_invalid_pair(source):
    source["sensitivity"]["combinations"] = [[30, 60]]
    with pytest.raises(ValueError, match="distinct pair of axis values"):
        Case.model_validate(source)


def test_cli_reports_the_same_cutoff_and_joint_delay_in_both_formats():
    command = [sys.executable, "-m", "kakudo", "development-planning", "forecast", str(EXAMPLE / "start-limits.json"),
               "--as-of", at("09:00").isoformat(), "--format"]
    report = json.loads(subprocess.check_output([*command, "json"], text=True))
    markdown = subprocess.check_output([*command, "markdown"], text=True)
    assert datetime.fromisoformat(report["start_limits"]["plans"][0]["latest_eligible_at"]) == at("09:30")
    assert "最終着手 2026-12-14T09:30+09:00" in markdown
    assert "| 90分 | 90分 | 直接改修する | — | 2026-12-14T12:00+09:00 | 6,000 円 | 受入が期限を超過 |" in markdown
