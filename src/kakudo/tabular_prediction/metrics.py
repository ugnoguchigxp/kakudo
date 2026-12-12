"""Compare the same orders or outcomes under the existing rule and prediction."""

from math import fsum
from statistics import mean
from typing import cast

import numpy as np
import pandas as pd

from .contracts import ClassificationEvaluation, GroupSplit, PredictionSettings
from .table import InputRequired


def top_rows(frame: pd.DataFrame, scores: pd.Series, settings: PredictionSettings, *,
             ascending=False, current_ranks: pd.Series | None = None) -> pd.Index:
    evaluation = settings.evaluation
    # Only the classification comparison and score rank rows within review batches.
    assert isinstance(evaluation, ClassificationEvaluation)
    ranking = pd.DataFrame({
        "batch": frame[evaluation.batch_column], "score": scores, "id": frame[settings.row_id_column],
    })
    columns = ["batch", "score"]
    directions = [True, ascending]
    if current_ranks is not None:
        ranking["current"] = current_ranks
        columns.append("current")
        directions.append(evaluation.baseline_order == "ascending")
    ordered = ranking.sort_values([*columns, "id"], ascending=[*directions, True])
    return ordered.groupby("batch", sort=False).head(min(evaluation.limit_per_batch, len(ordered))).index


def classification_score(frame, labels, scores, current_ranks, settings):
    selected = top_rows(frame, scores, settings, current_ranks=current_ranks)
    evaluation = settings.evaluation
    # top_rows above already requires classification settings.
    assert isinstance(evaluation, ClassificationEvaluation)
    return int(labels.loc[selected].eq(evaluation.positive_label).sum())


def _hit_counts(totals):
    counts = {name: int(value) for name, value in totals.items()}
    positives = counts["positive_rows"]
    old_hits = counts["baseline_hits"]
    new_hits = counts["prediction_hits"]
    both_hits = counts["both_hits"]
    return {
        **counts, "baseline_missed": positives - old_hits, "prediction_missed": positives - new_hits,
        "baseline_only_hits": old_hits - both_hits, "prediction_only_hits": new_hits - both_hits,
        "additional_hits": new_hits - old_hits,
    }


def classification_comparison(frame, labels, scores, baseline, groups, settings):
    evaluation: ClassificationEvaluation = settings.evaluation
    baseline_rows = top_rows(frame, baseline, settings, ascending=evaluation.baseline_order == "ascending")
    prediction_rows = top_rows(frame, scores, settings, current_ranks=baseline)
    positive = labels.eq(evaluation.positive_label)
    baseline_reviewed = frame.index.isin(baseline_rows)
    prediction_reviewed = frame.index.isin(prediction_rows)
    baseline_hits = baseline_reviewed & positive
    prediction_hits = prediction_reviewed & positive
    indicators = pd.DataFrame({
        "rows": 1, "positive_rows": positive,
        "baseline_reviewed": baseline_reviewed, "prediction_reviewed": prediction_reviewed,
        "baseline_hits": baseline_hits, "prediction_hits": prediction_hits, "both_hits": baseline_hits & prediction_hits,
    }, index=frame.index)
    summary = _hit_counts(indicators.sum())
    breakdowns = {evaluation.batch_column: frame[evaluation.batch_column]}
    if isinstance(settings.split, GroupSplit) and groups.name not in breakdowns:
        breakdowns[groups.name] = groups
    details = [
        {"column": column, "value": key, **_hit_counts(totals)}
        for column, values in breakdowns.items()
        for key, totals in cast(pd.DataFrame, indicators.groupby(values).sum()).to_dict("index").items()
    ]
    return summary, details, summary["additional_hits"] >= evaluation.minimum_additional_hits


def _errors(labels, estimate) -> pd.Series:
    with np.errstate(over="ignore", invalid="ignore"):
        errors = estimate - labels
    if not np.isfinite(errors).all():
        raise InputRequired("evaluation", "non_finite_errors")
    return errors


def _mean(values: pd.Series) -> float:
    try:
        return fsum(values) / len(values)
    except OverflowError:
        # The exact-ratio fallback divides before converting the total to float.
        return mean(values)


def error_summary(errors) -> dict:
    return {"mae": _mean(errors.abs()), "mean_error": _mean(errors)}


def regression_score(labels, predictions) -> float:
    return _mean(_errors(labels, predictions).abs())


def regression_comparison(labels, predictions, baseline, groups, evaluation):
    errors = pd.DataFrame({"baseline": _errors(labels, baseline), "prediction": _errors(labels, predictions)})

    def summary(rows):
        old = error_summary(rows["baseline"])
        new = error_summary(rows["prediction"])
        # Subtract the paired errors before aggregation to retain small improvements.
        improvement = _mean(rows["baseline"].abs() - rows["prediction"].abs())
        return {"rows": len(rows), "baseline": old, "prediction": new, "mae_improvement": improvement}

    report = summary(errors)
    details = [{"column": groups.name or "decision_date", "value": key, **summary(rows)}
               for key, rows in errors.groupby(groups)]
    return report, details, report["mae_improvement"] >= evaluation.minimum_mae_improvement
