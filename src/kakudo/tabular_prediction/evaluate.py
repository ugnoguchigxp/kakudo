"""Run the prediction assessment against the reserved rows of a saved table."""

import numpy as np
import pandas as pd

from .contracts import ClassificationEvaluation, PredictionSettings
from .metrics import classification_comparison, classification_score, regression_comparison, regression_score
from .models import RANDOM_STATE, candidates, feature_values, pipeline
from .table import InputRequired, diagnose_columns, numeric, partition, ranking, read_table, require_values


class EvaluationFailed(RuntimeError):
    """The estimator could not produce an assessment."""


def _baseline(frame, final_labels, settings, test_rows):
    column = settings.evaluation.baseline_column
    if column is None:
        median = float(final_labels.median())
        if not np.isfinite(median):
            raise InputRequired("evaluation", "non_finite_baseline")
        return pd.Series(median, index=test_rows)
    source = frame.loc[test_rows, column]
    if isinstance(settings.evaluation, ClassificationEvaluation):
        require_values(source, "missing_test_baseline")
        result = ranking(source)
        require_values(result, "invalid_numeric_values")
        return result
    result = numeric(source)
    require_values(result, "missing_test_baseline")
    return result


def _class_counts(labels, folds, positive):
    classes = set(labels.loc[folds.training])
    if len(classes) != 2 or positive not in classes:
        raise InputRequired(labels.name, "binary_labels_required", partition="training", classes=len(classes),
                            positive_rows=int(labels.loc[folds.training].eq(positive).sum()))
    counts = {}
    for name, rows in (("training", folds.training), ("selection", folds.selection), ("test", folds.test)):
        current = labels.loc[rows]
        positives = int(current.eq(positive).sum())
        if set(current) != classes:
            raise InputRequired(labels.name, "incompatible_or_insufficient_classes", partition=name,
                                rows=len(rows), positive_rows=positives)
        counts[name] = {"positive_rows": positives, "negative_rows": len(rows) - positives}
    return counts


def _predict(algorithm, settings, features, labels, train, evaluate):
    evaluation = settings.evaluation
    classification = isinstance(evaluation, ClassificationEvaluation)
    model = pipeline(algorithm, settings.features, classification)
    model.fit(features.loc[train], labels.loc[train])
    inputs = features.loc[evaluate]
    if classification:
        positive = list(model.classes_).index(evaluation.positive_label)
        predictions = model.predict_proba(inputs)[:, positive]
    else:
        predictions = model.predict(inputs)
    if not np.isfinite(predictions).all():
        raise EvaluationFailed("non_finite_predictions")
    return pd.Series(predictions, index=evaluate)


def _select(settings, frame, features, labels, folds):
    evaluation = settings.evaluation
    classification = isinstance(evaluation, ClassificationEvaluation)
    selection = frame.loc[folds.selection]
    observed = labels.loc[folds.selection]
    current_ranks = None
    if classification:
        ranks = ranking(selection[evaluation.baseline_column])
        batches = selection[evaluation.batch_column]
        # A historical batch can lack the current ordering entirely.
        current_ranks = ranks.mask(batches.isin(batches[ranks.isna()]))
    scores = []
    for name in candidates(classification):
        try:
            predicted = _predict(name, settings, features, labels, folds.training, folds.selection)
            if classification:
                score = classification_score(selection, observed, predicted, current_ranks, settings)
            else:
                score = regression_score(observed, predicted)
        except (ValueError, ArithmeticError, EvaluationFailed):
            scores.append({"algorithm": name, "status": "failed", "reason": "candidate_failed"})
        else:
            scores.append({"algorithm": name, "status": "complete", "score": score})
    successful = [score for score in scores if score["status"] == "complete"]
    if not successful:
        raise EvaluationFailed("prediction_candidates_failed")
    best = (max if classification else min)(successful, key=lambda score: score["score"])
    return best["algorithm"], scores


def _evaluate(frame, settings, summary, expected_test_ids):
    evaluation = settings.evaluation
    classification = isinstance(evaluation, ClassificationEvaluation)
    folds = partition(frame, settings, expected_test_ids=expected_test_ids)
    summary["split"] = {**settings.split.model_dump(mode="json"), **folds.counts}
    fit_rows = folds.training.append(folds.selection)
    frame = frame.loc[fit_rows.append(folds.test)]
    labels = frame[settings.label_column]
    if classification:
        summary["class_counts"] = _class_counts(labels, folds, evaluation.positive_label)
    else:
        labels = numeric(labels)
    baseline = _baseline(frame, labels.loc[fit_rows], settings, folds.test)
    features = feature_values(frame, settings.features)
    selected, scores = _select(settings, frame, features, labels, folds)
    summary["selection"] = {"algorithm": selected, "candidates": scores,
                            "metric": "hits_at_review_limit" if classification else "mae"}
    try:
        predictions = _predict(selected, settings, features, labels, fit_rows, folds.test)
    except (ValueError, ArithmeticError) as error:
        raise EvaluationFailed("selected_prediction_failed") from error
    observed = labels.loc[folds.test]
    group = folds.groups.loc[folds.test]
    if classification:
        comparison, details, passed = classification_comparison(
            frame.loc[folds.test], observed, predictions, baseline, group, settings)
    else:
        comparison, details, passed = regression_comparison(observed, predictions, baseline, group, evaluation)
    summary["evaluation"] = {**evaluation.model_dump(mode="json", exclude_none=True), **comparison}
    return {"status": "complete", "verdict": "verified" if passed else "failed", "missingInputs": [],
            "data": {"summary": summary, "traces": details}}


def evaluate(text: str, settings: PredictionSettings, source_issues: dict | None = None, *,
             expected_test_ids: set[str] | None = None) -> dict:
    summary = None
    try:
        columns = settings.required_columns()
        for kind, reason in (("uncached_formulas", "missing_cached_formula_values"), ("cell_errors", "spreadsheet_cell_errors")):
            affected = {column: count for column, count in (source_issues or {}).get(kind, {}).items() if column in columns}
            if affected:
                raise InputRequired("document_id", reason, columns=affected)
        frame = read_table(text, columns)
        summary = {"rows": len(frame), "columns": diagnose_columns(frame), "random_state": RANDOM_STATE}
        return _evaluate(frame, settings, summary, expected_test_ids)
    except InputRequired as error:
        return {"status": "needs_input", "verdict": "needs_input", "missingInputs": [error.issue],
                "data": {"summary": summary} if summary is not None else None}
