"""Check the assessment against reserved rows and hand-scored expectations."""

import csv
from io import StringIO
import json
from pathlib import Path
from statistics import median

import pytest
from pydantic import ValidationError

pd = pytest.importorskip("pandas")
pytest.importorskip("sklearn")

from kakudo.tabular_prediction.contracts import PredictionSettings, RegressionEvaluation
from kakudo.tabular_prediction.evaluate import evaluate
from kakudo.tabular_prediction.metrics import regression_comparison, top_rows
from kakudo.tabular_prediction.table import read_table

EXAMPLES = Path(__file__).resolve().parents[1] / "examples/workflow-delay"


def assessment_settings():
    return PredictionSettings.model_validate_json((EXAMPLES / "prediction-settings.json").read_text())


def sample_table():
    return (EXAMPLES / "prediction-approval.csv").read_text()


def change_rows(change):
    reader = csv.DictReader(StringIO(sample_table()))
    buffer = StringIO(newline="")
    writer = csv.DictWriter(buffer, fieldnames=reader.fieldnames, lineterminator="\n")
    writer.writeheader()
    for row in reader:
        change(row)
        writer.writerow(row)
    return buffer.getvalue()


def test_reserved_orders_match_the_hand_scored_review_budget():
    expected = json.loads((EXAMPLES / "prediction-expected.json").read_text())
    checked = evaluate(sample_table(), assessment_settings())
    assert (checked["status"], checked["verdict"]) == ("complete", "verified")
    summary = checked["data"]["summary"]
    for key in ("training_rows", "selection_rows", "test_rows"):
        assert summary["split"][key] == expected[key]
    scored = summary["evaluation"]
    for key in ("positive_rows", "baseline_hits", "prediction_hits", "additional_hits"):
        assert scored[key] == expected[key]
    assert scored["baseline_reviewed"] == scored["prediction_reviewed"] == expected["reviewed_per_method"]
    by_date = [detail for detail in checked["data"]["traces"] if detail["column"] == "review_date"]
    assert [(row["baseline_hits"], row["prediction_hits"]) for row in by_date] == [(1, 2), (0, 1)]


def test_changed_test_values_do_not_change_model_selection():
    settings = assessment_settings()

    def change(row):
        if row["review_date"].startswith("2026-11"):
            row["missed_deadline"] = "0" if row["missed_deadline"] == "1" else "1"
            row["approval_wait_minutes"] = ""
            row["order_route"] = "unseen"

    original = evaluate(sample_table(), settings)["data"]["summary"]
    revised = evaluate(change_rows(change), settings)["data"]["summary"]
    assert revised["selection"] == original["selection"]
    assert revised["split"] == original["split"]
    assert revised["class_counts"]["test"]["positive_rows"] == 5


@pytest.fixture
def workbook_comparison(tmp_path, monkeypatch):
    openpyxl = pytest.importorskip("openpyxl")
    from kakudo.tabulens.services import workbook_loader

    monkeypatch.setattr(workbook_loader, "UPLOAD_DIR", tmp_path)
    workbook_id = "8e181517-9afe-4c55-9892-65fc8907a9e3"
    reader = csv.DictReader(StringIO(sample_table()))
    full = list(reader.fieldnames)
    evaluation_columns = [name for name in full if name not in {"missed_deadline", "outcome_recorded_at"}]
    workbook = openpyxl.Workbook()
    training = workbook.active
    training.title = "教師データ"
    evaluation = workbook.create_sheet("評価対象")
    complete = workbook.create_sheet("最終評価と実績")
    answers = workbook.create_sheet("答え合わせ")
    training.append(full)
    evaluation.append(evaluation_columns)
    complete.append(full)
    answers.append(["注文番号", "実績", "確定日時"])
    answer_rows = []
    for row in reader:
        if row["review_date"].startswith("2026-11"):
            evaluation.append([row[name] for name in evaluation_columns])
            complete.append([row[name] for name in full])
            answer_rows.append({"注文番号": row["order_id"], "実績": row["missed_deadline"], "確定日時": row["outcome_recorded_at"]})
        else:
            training.append([row[name] for name in full])
    answer_rows.reverse()
    for answer in answer_rows:
        answers.append(list(answer.values()))
    workbook.save(tmp_path / f"{workbook_id}.xlsx")
    source = {
        "kind": "workbook", "workbook_id": workbook_id,
        "training_sheet": {"name": "教師データ"}, "evaluation_sheet": {"name": "評価対象"},
        "answer_sheet": {"name": "答え合わせ", "id_column": "注文番号", "label_column": "実績", "label_time_column": "確定日時"},
    }
    return source, answer_rows


@pytest.mark.parametrize("separate_answers", [True, False])
def test_workbook_comparison_matches_the_reserved_orders(workbook_comparison, separate_answers):
    from kakudo.tabulens.comparison import WorkbookComparisonSource, prepare_comparison

    source, _ = workbook_comparison
    if not separate_answers:
        source["evaluation_sheet"] = {"name": "最終評価と実績"}
        del source["answer_sheet"]
    settings = assessment_settings()
    field_limit = csv.field_size_limit()
    document, test_ids = prepare_comparison(WorkbookComparisonSource.model_validate(source), settings)
    assert csv.field_size_limit() == field_limit
    result = evaluate(document.text, settings, expected_test_ids=test_ids)
    assert result == evaluate(sample_table(), settings)
    assert len(test_ids) == 8

    changed = settings.model_copy(update={"split": settings.split.model_copy(update={
        "test_from": settings.split.test_from.replace(day=3),
    })})
    issue, = evaluate(document.text, changed, expected_test_ids=test_ids)["missingInputs"]
    assert issue["reason"] == "evaluation_sheet_mismatch"


@pytest.mark.parametrize(("invalid", "message"), [("missing", "にありません"), ("duplicate", "重複しています")])
def test_workbook_comparison_requires_unambiguous_answer_rows(workbook_comparison, invalid, message):
    from kakudo.tabulens.comparison import WorkbookComparisonSource, prepare_comparison
    from kakudo.tabulens.errors import AnalysisInputError

    source, answer_rows = workbook_comparison
    rows = answer_rows[:-1] if invalid == "missing" else [*answer_rows, answer_rows[-1]]
    source["answer_sheet"]["edits"] = {"columns": list(answer_rows[0]), "rows": rows}
    with pytest.raises(AnalysisInputError, match=message):
        prepare_comparison(WorkbookComparisonSource.model_validate(source), assessment_settings())


def test_csv_diagnostic_uses_the_line_in_the_saved_document():
    text = sample_table().replace(",standard,0,", ',"first\rsecond",0,', 1)
    bad_time = "2026-10-13T14:00:00"
    text = text.replace(bad_time + "+09:00", bad_time, 1)
    issue, = evaluate(text, assessment_settings())["missingInputs"]
    assert issue["reason"] == "invalid_timestamp"
    assert bad_time + "," in text.split("\n")[issue["first_line"] - 1]


def test_csv_with_carriage_return_records_keeps_rows_distinct():
    text = sample_table().replace("\n", "\r")
    result = evaluate(text, assessment_settings())
    assert result["verdict"] == "verified"
    assert result["data"]["summary"]["evaluation"]["rows"] == 8


def test_late_labels_are_excluded_with_the_selection_batch():
    def change(row):
        if row["order_id"] == "10-12-1":
            row["outcome_recorded_at"] = ""
        if row["order_id"] == "10-19-1":
            row["outcome_recorded_at"] = "2026-11-02T00:00:00+09:00"

    result = evaluate(change_rows(change), assessment_settings())
    assert result["status"] == "complete"
    split = result["data"]["summary"]["split"]
    assert (split["training_rows"], split["training_excluded_rows"]) == (15, 1)
    assert (split["selection_rows"], split["selection_excluded_batches"]) == (4, 1)


@pytest.mark.parametrize(("changes", "reason"), [
    ({"order_route": None}, "missing_csv_columns"),
    ({"missed_deadline": ""}, "missing_test_outcomes"),
    ({"review_at": "2026-11-02T14:00:00"}, "invalid_timestamp"),
    ({"review_date": "2026-10-19"}, "review_batch_crosses_split"),
    ({"current_review_rank": "NaN"}, "invalid_numeric_values"),
])
def test_invalid_assessment_rows_preserve_the_requested_split(changes, reason):
    if "order_route" in changes:
        text = sample_table().replace(",order_route,", ",renamed_route,", 1)
    else:
        def change(row):
            if row["order_id"] == "11-02-1":
                row.update(changes)

        text = change_rows(change)
    result = evaluate(text, assessment_settings())
    assert (result["status"], result["verdict"]) == ("needs_input", "needs_input")
    assert result["missingInputs"][0]["reason"] == reason


def test_equal_scores_use_row_ids_and_share_the_review_budget():
    settings = assessment_settings()
    frame = read_table(sample_table(), settings.required_columns()).tail(4).iloc[::-1]
    selected = top_rows(frame, pd.Series(0.5, index=frame.index), settings)
    assert list(frame.loc[selected, "order_id"]) == ["11-03-1", "11-03-2"]


def test_constant_predictions_keep_the_current_order_within_ties():
    def change(row):
        row["approval_wait_minutes"] = "0"
        row["order_route"] = "standard"
        if row["review_date"].startswith("2026-11"):
            prefix = "first" if row["missed_deadline"] == "1" else "last"
            row["order_id"] = f"{prefix}-{row['order_id']}"
        if row["order_id"] == "10-19-1":
            row["current_review_rank"] = ""

    result = evaluate(change_rows(change), assessment_settings())
    assert (result["status"], result["verdict"]) == ("complete", "failed")
    report = result["data"]["summary"]["evaluation"]
    assert report["baseline_hits"] == report["prediction_hits"] == report["both_hits"] == 1
    assert report["additional_hits"] == 0


def test_current_ranking_preserves_differences_between_large_integers():
    def change(row):
        if row["review_date"].startswith("2026-11"):
            row["current_review_rank"] = str(2**60 + 100 - int(row["approval_wait_minutes"]))

    result = evaluate(change_rows(change), assessment_settings())
    assert result["verdict"] == "failed"
    report = result["data"]["summary"]["evaluation"]
    assert report["baseline_hits"] == report["prediction_hits"] == 3
    assert report["additional_hits"] == 0


def test_outcome_columns_cannot_become_features_or_the_current_rule():
    settings = assessment_settings().model_dump(mode="json")
    settings["features"]["outcome_recorded_at"] = "categorical"
    with pytest.raises(ValidationError, match="outcome columns"):
        PredictionSettings.model_validate_json(json.dumps(settings))
    del settings["features"]["outcome_recorded_at"]
    settings["evaluation"]["baseline_column"] = settings["label_column"]
    with pytest.raises(ValidationError, match="outcome columns"):
        PredictionSettings.model_validate_json(json.dumps(settings))


def test_machine_identity_does_not_generalize_to_reserved_equipment():
    settings = PredictionSettings.model_validate({
        "row_id_column": "id", "label_column": "shortage", "features": {"machine": "categorical"},
        "split": {"kind": "group", "group_column": "machine", "selection_groups": ["B0", "B1"],
                  "test_groups": ["C0", "C1"]},
        "evaluation": {"kind": "classification", "positive_label": "1", "batch_column": "batch",
                       "baseline_column": "rank", "baseline_order": "ascending",
                       "limit_per_batch": 2, "minimum_additional_hits": 1},
    })
    rows = [f"{batch}{shortage}-{case},{batch}{shortage},{batch},{case},{shortage}"
            for batch in "ABC" for shortage in (0, 1) for case in range(4)]
    result = evaluate("id,machine,batch,rank,shortage\n" + "\n".join(rows), settings)
    assert result["verdict"] == "failed"
    summary = result["data"]["summary"]
    assert summary["split"]["test_rows"] == 8
    assert summary["evaluation"]["baseline_hits"] == 1
    assert summary["evaluation"]["prediction_hits"] == 1
    assert summary["evaluation"]["additional_hits"] == 0
    assert {row["value"] for row in result["data"]["traces"] if row["column"] == "machine"} == {"C0", "C1"}


def test_regression_evaluates_the_human_forecast_on_the_same_rows():
    settings = PredictionSettings.model_validate({
        "row_id_column": "shift_id", "label_column": "actual", "features": {"units": "numeric"},
        "split": {"kind": "group", "group_column": "period", "selection_groups": ["select"], "test_groups": ["test"]},
        "evaluation": {"kind": "regression", "unit": "人時", "baseline_column": "estimate",
                       "minimum_mae_improvement": 1.0},
    })
    rows = [f"{period}-{unit},{period},{unit},{2 * unit + 5},{2 * unit + 8}"
            for period in ("train", "select", "test") for unit in range(4)]
    result = evaluate("shift_id,period,units,actual,estimate\n" + "\n".join(rows), settings)
    assert result["verdict"] == "verified"
    summary = result["data"]["summary"]
    assert summary["selection"]["algorithm"] == "linear_regression"
    report = summary["evaluation"]
    assert report["rows"] == 4 and report["baseline"] == {"mae": 3.0, "mean_error": 3.0}
    assert report["prediction"]["mae"] == pytest.approx(0)
    assert report["mae_improvement"] == pytest.approx(3)


def test_regression_preserves_small_paired_improvements_beside_large_common_errors():
    settings = RegressionEvaluation(kind="regression", unit="人時", baseline="training_median",
                                    minimum_mae_improvement=5.0)
    report, details, passed = regression_comparison(pd.Series([0.0, 0.0]), pd.Series([1e20, 0.0]),
                                                    pd.Series([1e20, 10.0]), pd.Series(["lot", "lot"]), settings)
    assert report["baseline"]["mae"] == report["prediction"]["mae"] == 5e19
    assert report["mae_improvement"] == details[0]["mae_improvement"] == 5
    assert passed


def test_regression_error_means_handle_large_finite_values_and_cancellation():
    settings = RegressionEvaluation(kind="regression", unit="人時", baseline="training_median",
                                    minimum_mae_improvement=1.0)
    labels = pd.Series([0.0] * 5)
    baseline = pd.Series([1e308, 1e308, -1e308, -1e308, 1e-30])
    model = pd.Series([1e308, 1e308, 1e308, 1e308, 0.0])
    result, _, passed = regression_comparison(labels, model, baseline, pd.Series(["lot"] * 5), settings)
    assert result["baseline"]["mean_error"] == 1e-30 / 5
    assert result["prediction"]["mean_error"] == pytest.approx(4.0 / 5.0 * 1e308)
    assert not passed


def test_staffing_mae_uses_only_the_earlier_shifts_to_build_the_baseline():
    sample = EXAMPLES.parent / "factory-staffing/sample-staffing-history.csv"
    data = list(csv.DictReader(StringIO(sample.read_text())))
    selection_day, test_day = "2026-08-01", "2026-08-29"
    settings = PredictionSettings.model_validate_json(json.dumps({
        "row_id_column": "shift_id", "label_column": "required_hours",
        "features": {"planned_units": "numeric", "changeovers": "numeric", "shift": "categorical"},
        "split": {"kind": "time", "time_column": "estimate_at", "label_time_column": "reported_at",
                  "selection_from": selection_day + "T00:00:00+09:00", "test_from": test_day + "T00:00:00+09:00",
                  "test_until": "2026-10-01T00:00:00+09:00"},
        "evaluation": {"kind": "regression", "unit": "人時", "baseline": "training_median", "minimum_mae_improvement": 1.0},
    }))
    buffer = StringIO(newline="")
    writer = csv.writer(buffer)
    writer.writerow(["shift_id", "estimate_at", "reported_at", "required_hours", "planned_units", "changeovers", "shift"])
    for row in data:
        day = row["date"]
        writer.writerow([f"{day}-{row['shift']}", f"{day}T00:00:00+09:00", f"{day}T23:00:00+09:00",
                         row["required_hours"], row["planned_units"], row["changeovers"], row["shift"]])
    baseline = median(float(row["required_hours"]) for row in data if row["date"] < test_day)
    actual = [float(row["required_hours"]) for row in data if row["date"] >= test_day]
    expected_mae = sum(abs(value - baseline) for value in actual) / len(actual)
    result = evaluate(buffer.getvalue(), settings)
    assert result["status"] == "complete"
    report = result["data"]["summary"]["evaluation"]
    assert report["rows"] == len(actual) == 90
    assert report["baseline"]["mae"] == pytest.approx(expected_mae)
