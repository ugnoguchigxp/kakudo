from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from kakudo.development_planning.models import Case, QualityEstimate, QualityPolicy
from kakudo.development_planning.observations import ObservationLog, snapshot
from kakudo.development_planning.quality import Reports, assess, observed_quality, verify


EXAMPLE = Path(__file__).resolve().parents[1] / "examples/development-planning"
ACCEPTANCE = datetime.fromisoformat("2026-12-17T15:00:00+09:00")


@pytest.fixture
def case():
    return Case.model_validate_json((EXAMPLE / "shipping.json").read_bytes())


@pytest.fixture
def log_data():
    return json.loads((EXAMPLE / "shipping-accepted.json").read_bytes())


def reports():
    return Reports(EXAMPLE, EXAMPLE)


@pytest.mark.parametrize(("covered", "removals", "blocked"), [
    (900, (), ()),
    (899, (), ("unit",)),
    (900, ("internal-map-fields",), ("internal",)),
    (900, ("external-currency",), ("external",)),
])
def test_thresholds_count_the_entire_scope(case, covered, removals, blocked):
    sample = case.scenarios[0].quality
    estimate = QualityEstimate.model_validate({"unit": {"covered": covered, "total": 1000}, "unit_result": "passed",
                                               "checks": {key: value for key, value in sample.checks.items()
                                                          if key not in removals}})
    result = assess(case.quality, estimate)
    assert result["blocking_layers"] == list(blocked)
    assert result["layers"]["internal"]["total"] == 20
    assert result["layers"]["external"]["total"] == 20


def test_missing_scope_is_pending_even_when_other_evidence_is_complete(case):
    data = case.quality.model_dump(mode="json")
    data["optional_layers"].pop("external")
    data["unit_files"] = {}
    policy = QualityPolicy.model_validate(data)
    result = assess(policy, case.scenarios[0].quality.model_copy(update={"unit": None}))
    assert result["blocking_layers"] == ["unit", "external"]


def test_actual_reports_and_approval_verify_acceptance(case, log_data):
    imported = reports()
    record = verify(case, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE), imported)
    assert record["accepted_at"] == ACCEPTANCE
    assert record["quality"]["layers"]["unit"]["covered"] == 900
    assert record["quality"]["layers"]["unit"]["branches"] == {"covered": 90, "total": 100}
    assert record["quality"]["layers"]["external"]["covered"] == 16
    assert set(imported.fingerprints) == {
        "reports/shipping-coverage.json", "reports/shipping-unit.xml", "reports/shipping-integration.xml",
    }


def test_required_case_is_not_replaceable_by_an_optional_case(case, log_data):
    replay = next(event for event in log_data["events"] if event["id"] == "observed-external-replay")
    replay.pop("junit")
    replay["result"] = "skipped"
    log_data["events"].append({
        **replay, "id": "additional-optional-proof", "check": "external-large-input",
        "result": "passed", "assertions": ["result"],
    })
    record = verify(case, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE), reports())
    assert record["accepted_at"] is None
    assert record["quality"]["layers"]["external"]["percent"] == 80
    assert record["quality"]["missing_required"] == ["external-replay"]


def test_evidence_matches_commit_context_and_assertions(case, log_data):
    event = next(row for row in log_data["events"] if row["id"] == "observed-external-replay")
    event.update(commit="older-target")
    proof = observed_quality(case.quality, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE).events,
                             reports())
    assert "observed-external-replay" in proof["ignored_test_observations"]
    assert proof["missing_required"] == ["external-replay"]
    event.update(commit=case.quality.target_commit, assertions=["result"])
    proof = observed_quality(case.quality, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE).events,
                             reports())
    assert proof["unusable_results"] == {"observed-external-replay": "missing_assertions"}


def test_playwright_can_prove_both_layers_with_real_external_assertions(case, log_data):
    rules = case.quality.model_dump(mode="json")
    rules["optional_layers"]["e2e"] = {"applies": True, "basis": "利用者による出荷確認"}
    check = next(row for row in rules["checks"] if row["id"] == "external-replay")
    rules["checks"].append({**check, "id": "e2e-replay", "layer": "e2e", "environment": "browser-test"})
    policy = QualityPolicy.model_validate(rules)
    external = next(row for row in log_data["events"] if row["id"] == "observed-external-replay")
    external.update(runner="playwright", environment="browser-test", external_environment="partner-test")
    log_data["events"].append({**external, "id": "browser-evidence", "check": "e2e-replay"})
    events = snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE).events
    assert observed_quality(policy, events, reports())["passed"]
    external["external_environment"] = "mock-environment"
    events = snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE).events
    actual = observed_quality(policy, events, reports())
    assert actual["layers"]["e2e"]["status"] == "passed"
    assert actual["missing_required"] == ["external-replay"]


def test_approval_requires_evidence_available_at_that_time(case, log_data):
    approval = log_data["events"][-1]
    approval["at"] = "2026-12-15T10:59:00+09:00"
    record = verify(case, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE), reports())
    assert record["quality"]["passed"]
    assert record["reason"] == "quality_evidence_missing_at_approval"
    approval["at"] = "2026-12-17T15:00:00+09:00"
    approval["owner"] = "wrong-owner"
    record = verify(case, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE), reports())
    assert record["reason"] == "approval_missing"


def test_conflicting_results_at_the_same_time_cannot_certify_a_required_case(case, log_data):
    proof = next(row for row in log_data["events"] if row["id"] == "observed-external-replay")
    other = {**proof, "id": "another-external-replay", "result": "failed"}
    other.pop("junit")
    log_data["events"].append(other)
    verification = verify(case, snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE), reports())
    assert verification["status"] == "pending"
    assert verification["quality"]["missing_required"] == ["external-replay"]
    assert verification["quality"]["unusable_results"] == {
        proof["id"]: "conflicting_test_results", other["id"]: "conflicting_test_results",
    }


@pytest.mark.parametrize("event_id", ["aa-first", "zz-last"])
def test_conflicting_approval_cannot_be_resolved_by_observation_id(case, log_data, event_id):
    log_data["events"].append({**log_data["events"][-1], "id": event_id, "decision": "rejected"})
    observation = snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE)
    result = verify(case, observation, reports())
    assert result["quality"]["passed"]
    assert result["status"] == "pending" and result["reason"] == "approval_conflict"
    assert result["approval"] is None


def test_incomplete_unit_suite_report_cannot_pass(tmp_path):
    (tmp_path / "unit.xml").write_text(
        '<testsuite name="unit" tests="3" failures="0"><testcase classname="scope" name="one" /></testsuite>',
        encoding="utf-8",
    )
    assert Reports(tmp_path, tmp_path).unit_result("unit.xml") == "skipped"


@pytest.mark.parametrize(("second", "result"), [("", "passed"), ("<failure/>", "failed")])
def test_unit_suite_verdict_uses_cases_when_the_importer_groups_by_file(tmp_path, second, result):
    (tmp_path / "unit.xml").write_text(
        '<testsuites name="bun test" tests="2"><testsuite name="unit" file="scope.test.ts" tests="2">'
        '<testcase classname="scope" name="first" />'
        f'<testcase classname="scope" name="second">{second}</testcase></testsuite></testsuites>',
        encoding="utf-8",
    )
    assert Reports(tmp_path, tmp_path).unit_result("unit.xml") == result


def test_duplicate_coverage_file_keys_are_rejected(tmp_path):
    (tmp_path / "unit.json").write_text(
        '{"files":{"shipping.py":{"executed_lines":[],"missing_lines":[1]},'
        '"shipping.py":{"executed_lines":[1],"missing_lines":[]}}}',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicated JSON key"):
        Reports(tmp_path, tmp_path).coverage("unit.json", {"shipping.py": 1})


def test_duplicate_observations_are_idempotent_but_conflicts_are_invalid(case, log_data):
    original = snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE)
    log_data["events"].append(dict(log_data["events"][0]))
    replay = snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE)
    assert replay.events == original.events and replay.spent == original.spent == Decimal(120000)
    log_data["events"][-1]["cost_yen"] = 1
    with pytest.raises(ValueError, match="Conflicting observations"):
        snapshot(case, ObservationLog.model_validate(log_data), ACCEPTANCE)


def test_cyclic_or_incomplete_plans_are_invalid(case):
    data = case.model_dump(mode="json")
    data["plans"][0]["nodes"][0]["after"] = ["review"]
    with pytest.raises(ValidationError, match="cyclic dependencies"):
        Case.model_validate(data)
    data["plans"][0]["nodes"][0].pop("after")
    data["plans"][0]["nodes"][-1].pop("after")
    with pytest.raises(ValidationError, match="every task must lead to acceptance"):
        Case.model_validate(data)


def test_plan_rejects_acceptance_without_a_human_and_unreachable_study_guards(case):
    data = case.model_dump(mode="json")
    review = next(task for task in data["tasks"] if task["id"] == "review")
    demands = review["demands"]
    review.update(demands={"agent": 1}, qualification=None, reservation=None)
    with pytest.raises(ValidationError, match="acceptance needs a human"):
        Case.model_validate(data)
    review["demands"] = demands
    adaptive = next(plan for plan in data["plans"] if plan["id"] == "probe-first")
    node = next(node for node in adaptive["nodes"] if node["task"] == "configure")
    node["when"]["probe"] = "passed"
    with pytest.raises(ValidationError, match="unknown result probe/passed"):
        Case.model_validate(data)
