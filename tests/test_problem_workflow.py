from pathlib import Path

import pytest

from kakudo.problem.comparison import Projection, cohort
from kakudo.problem.contracts import Reduction, WorkflowCheck
from kakudo.problem.workflow import WorkflowInputError, measure_workflow

EXAMPLES = Path(__file__).resolve().parents[1] / "examples/workflow-delay"


def check(**settings):
    return WorkflowCheck(operation="workflow", id="timeline", document_id="00000000-0000-0000-0000-000000000000",
                         stages=["approval", "integration"], **settings)


def reduction(stage, interval):
    return Reduction(stage=stage, interval=interval, low_seconds=0, high_seconds=1500, basis="試算の範囲")


@pytest.mark.parametrize("inclusive, boundary", [(True, 1080), (False, 1081)])
def test_workflow_reduction_respects_deadline_boundary_and_observed_interval(inclusive, boundary):
    text = (EXAMPLES / "approval.csv").read_text()
    measured = measure_workflow(text, check(inclusive_deadline=inclusive))
    summary = measured["summary"]
    assert (summary["items"], summary["observed_late_cases"], summary["serial_cases"]) == (2, 1, 2)
    assert summary["stages"]["approval"]["waiting"]["total_seconds"] == 2760
    group = cohort(measured, "late_cases")
    approval = Projection(group, reduction("approval", "waiting"))
    integration = Projection(group, reduction("integration", "processing"))
    assert approval.first_better(group.baseline) == boundary
    assert approval.value(boundary - 1) == 1 and approval.value(boundary) == 0
    assert integration.value(1500) == 1


def test_workflow_does_not_infer_missing_events_or_compare_overlapping_or_duplicated_paths():
    text = (EXAMPLES / "approval.csv").read_text()
    missing_start = text.replace("2026-12-09T17:10:00+09:00", "", 1)
    result = measure_workflow(missing_start, check())
    assert result["summary"]["observed_late_cases"] == 1
    assert result["summary"]["diagnostic_counts"] == {"timestamp_missing": 1}
    assert [row["item_id"] for row in result["traces"]] == ["ORD-002"]
    overlapping = text.replace("integration,2026-12-09T17:13:00+09:00", "integration,2026-12-09T17:12:59+09:00", 1)
    duplicate = overlapping + overlapping.splitlines()[3] + "\n"
    result = measure_workflow(duplicate, check())
    assert result["summary"]["diagnostic_counts"] == {"duplicate_stage": 1, "stages_overlap_or_out_of_order": 1}
    assert result["traces"] == []


@pytest.mark.parametrize("deadline, observed, late", [
    ("2026-12-09T08:00:00Z", 2, 1),
    ("2026-12-09T17:30:00+09:00", 1, 0),
    ("invalid", 1, 0),
])
def test_duplicate_row_deadlines_are_checked_independently_of_the_stage(deadline, observed, late):
    text = (EXAMPLES / "approval.csv").read_text()
    duplicate = text.splitlines()[1].rsplit(",", 1)[0] + f",{deadline}\n"
    result = measure_workflow(text + duplicate, check())
    summary = result["summary"]
    assert (summary["observed_deadline_cases"], summary["observed_late_cases"]) == (observed, late)
    assert summary["diagnostic_counts"]["duplicate_stage"] == 1
    assert summary["diagnostic_counts"].get("deadline_unreliable", 0) == 2 - observed
    assert [row["item_id"] for row in result["traces"]] == ["ORD-002"]


def test_columns_without_deadline_still_measure_duration_and_preserve_source_lines():
    text = ('ID,工程,可能,開始,完了\r\n'
            '"品番,1",approval,2026-12-09T07:00:00Z,2026-12-09T16:05:00+09:00,2026-12-09T16:08:00+09:00\r\n'
            '"品番,1",integration,2026-12-09T16:08:00+09:00,2026-12-09T16:09:00+09:00,2026-12-09T16:11:00+09:00\r\n')
    profile = WorkflowCheck.model_validate({**check().model_dump(), "columns": {
        "item_id": "ID", "stage": "工程", "ready_at": "可能", "started_at": "開始", "completed_at": "完了",
        "deadline_at": None,
    }})
    result = measure_workflow(text, profile)
    assert result["summary"]["diagnostics"] == []
    assert result["traces"][0]["source_lines"] == {"approval": 2, "integration": 3}
    group = cohort(result, "elapsed_seconds")
    assert group.public_value(group.baseline) == 660
    assert group.public_value(Projection(group, reduction("approval", "waiting")).value(500)) == 360
    assert cohort(result, "late_cases").traces == []
    with pytest.raises(WorkflowInputError, match="missing_csv_columns"):
        measure_workflow(text, check())
