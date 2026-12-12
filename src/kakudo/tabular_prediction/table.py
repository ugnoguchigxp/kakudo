"""Read the saved table and identify the rows available for each assessment."""

import csv
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation
from io import StringIO
from typing import Any, cast

import numpy as np
import pandas as pd

from .contracts import ClassificationEvaluation, PredictionSettings, TimeSplit


class InputRequired(ValueError):
    def __init__(self, field: str, reason: str, **details):
        super().__init__(reason)
        self.issue = {"field": field, "reason": reason, **details}


def column(frame: pd.DataFrame, name: str) -> pd.Series:
    # Column labels are unique (read_table rejects duplicate headings), so selection yields a Series.
    return cast(pd.Series, frame[name])


def _label(values: pd.Series) -> str:
    # Series built from table columns are named with the CSV heading, which is a string.
    return cast(str, values.name)


def _csv_records(text: str):
    next_line = 1

    def source_lines():
        nonlocal next_line
        for physical_line in StringIO(text.removeprefix("\ufeff"), newline=""):
            # Case citations count LF, including when CSV also recognizes a lone CR.
            next_line += physical_line.count("\n")
            yield physical_line

    record_line = 1
    try:
        for row in csv.reader(source_lines(), strict=True):
            yield record_line, row
            record_line = next_line
    except csv.Error as error:
        raise InputRequired("document_id", "invalid_csv", line=record_line) from error


def table_records(text: str):
    records = _csv_records(text)
    _, header = next(records, (1, []))
    headings = [heading.strip() for heading in header]
    if not headings or "" in headings or len(set(headings)) != len(headings):
        raise InputRequired("document_id", "invalid_csv_header", line=1)

    def data_rows():
        for line, row in records:
            if not row:
                continue
            if len(row) != len(headings):
                raise InputRequired("document_id", "invalid_csv_row_width", line=line,
                                    expected=len(headings), actual=len(row))
            yield line, row

    return headings, data_rows()


def read_table(text: str, columns: set[str]) -> pd.DataFrame:
    headings, records = table_records(text)
    missing = sorted(columns - set(headings))
    if missing:
        raise InputRequired("document_id", "missing_csv_columns", columns=missing)
    positions = [index for index, name in enumerate(headings) if name in columns]
    rows = []
    lines = []
    for line, row in records:
        rows.append([row[index].strip() or None for index in positions])
        lines.append(line)
    index = pd.MultiIndex.from_arrays([lines, range(len(lines))], names=["source_line", "record"])
    return pd.DataFrame(rows, index=index, columns=[headings[position] for position in positions], dtype=object)


def diagnose_columns(frame: pd.DataFrame) -> dict:
    # TabuLens counts nulls and distinct observed values for each selected column.
    return {
        name: {"missing": int(values.isna().sum()), "distinct": int(values.nunique(dropna=True))}
        for name, values in frame.items()
    }


def _first_line(values: pd.Series, mask: pd.Series) -> int:
    return int(cast(pd.MultiIndex, values.index[mask.to_numpy()]).get_level_values("source_line")[0])


def require_values(values: pd.Series, reason="missing_values") -> None:
    missing = values.isna()
    if missing.any():
        raise InputRequired(_label(values), reason, rows=int(missing.sum()), first_line=_first_line(values, missing))


def numeric(values: pd.Series) -> pd.Series:
    numbers = cast(pd.Series, pd.to_numeric(values, errors="coerce")).astype(float)
    invalid = values.notna() & ~np.isfinite(numbers)
    if invalid.any():
        raise InputRequired(_label(values), "invalid_numeric_values", rows=int(invalid.sum()),
                            first_line=_first_line(values, invalid))
    return numbers


def ranking(values: pd.Series) -> pd.Series:
    def parse(value):
        if value is None:
            return None
        try:
            number = Decimal(value)
        except InvalidOperation:
            return None
        return number if number.is_finite() else None

    return cast(pd.Series, values.map(parse))


def _times(values: pd.Series) -> pd.Series:
    parsed = []
    for (line, _), value in cast(Iterable[tuple[tuple[int, int], Any]], values.items()):
        if value is None:
            parsed.append(None)
            continue
        try:
            instant = datetime.fromisoformat(value)
            if instant.utcoffset() is None:
                raise ValueError("missing UTC offset")
            parsed.append(instant)
        except (ValueError, OverflowError) as error:
            raise InputRequired(_label(values), "invalid_timestamp", first_line=int(line)) from error
    return pd.Series(parsed, index=values.index, name=values.name, dtype=object)


@dataclass(frozen=True)
class Partitions:
    training: pd.Index
    selection: pd.Index
    test: pd.Index
    groups: pd.Series
    counts: dict


def partition(frame: pd.DataFrame, settings: PredictionSettings, *, expected_test_ids: set[str] | None = None) -> Partitions:
    ids = column(frame, settings.row_id_column)
    require_values(ids, "missing_row_ids")
    duplicates = ids.duplicated(keep=False)
    if duplicates.any():
        raise InputRequired(_label(ids), "duplicate_row_ids", rows=int(duplicates.sum()),
                            first_line=_first_line(ids, duplicates))
    split = settings.split
    outcome_available = column(frame, settings.label_column).notna()
    if isinstance(split, TimeSplit):
        times = _times(column(frame, split.time_column))
        require_values(times, "missing_decision_times")
        training = times < split.selection_from
        selection = (times >= split.selection_from) & (times < split.test_from)
        test = (times >= split.test_from) & (times < split.test_until)
        outcome_time = _times(column(frame, split.label_time_column))
        invalid_outcomes = outcome_time.notna() & (outcome_time < times)
        if invalid_outcomes.any():
            raise InputRequired(_label(outcome_time), "outcome_before_decision", rows=int(invalid_outcomes.sum()),
                                first_line=_first_line(outcome_time, invalid_outcomes))
        outcome_available &= outcome_time.notna()
        training_available = outcome_available & (outcome_time < split.selection_from)
        selection_available = outcome_available & (outcome_time < split.test_from)
        groups = times.map(lambda value: value.date().isoformat()).rename("decision_date")
    else:
        groups = column(frame, split.group_column)
        require_values(groups, "missing_groups")
        unknown = sorted(set(split.selection_groups + split.test_groups) - set(groups))
        if unknown:
            raise InputRequired(_label(groups), "unknown_split_groups", groups=unknown)
        selection = groups.isin(split.selection_groups)
        test = groups.isin(split.test_groups)
        training = ~(selection | test)
        training_available = selection_available = outcome_available

    if expected_test_ids is not None and set(ids[test]) != expected_test_ids:
        raise InputRequired("split", "evaluation_sheet_mismatch")

    included = training | selection | test
    evaluation = settings.evaluation
    excluded_batches = 0
    if isinstance(evaluation, ClassificationEvaluation):
        batches = column(frame, evaluation.batch_column)
        require_values(cast(pd.Series, batches[included]), "missing_review_batches")
        for mask in (training, selection, test):
            if cast(pd.Series, batches[mask]).isin(cast(pd.Series, batches[~mask])).any():
                raise InputRequired(_label(batches), "review_batch_crosses_split")
        pending_batches = cast(pd.Series, batches[selection & ~selection_available]).unique()
        excluded_batches = len(pending_batches)
        selection_available = selection_available & ~batches.isin(pending_batches)

    training_rows = frame.index[training & training_available]
    selection_rows = frame.index[selection & selection_available]
    test_rows = frame.index[test]
    counts = {
        "training_rows": len(training_rows),
        "selection_rows": len(selection_rows),
        "test_rows": len(test_rows),
        "outside_split_rows": int((~included).sum()),
        "training_excluded_rows": int(training.sum()) - len(training_rows),
        "selection_excluded_rows": int(selection.sum()) - len(selection_rows),
        "selection_excluded_batches": excluded_batches,
    }
    if (test & ~outcome_available).any():
        raise InputRequired(settings.label_column, "missing_test_outcomes",
                            rows=int((test & ~outcome_available).sum()))
    if len(training_rows) < 2 or selection_rows.empty or test_rows.empty:
        raise InputRequired("split", "insufficient_split_rows", **counts)
    return Partitions(training_rows, selection_rows, test_rows, groups, counts)
