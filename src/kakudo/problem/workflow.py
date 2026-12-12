"""Measure recorded intervals and prepare serial workflow scenarios."""

from collections import Counter, defaultdict
import csv
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from io import StringIO
from itertools import pairwise
import re
from statistics import median

from .contracts import WorkflowCheck

SECOND_US = 1_000_000
MICROSECOND = timedelta(microseconds=1)
MAX_ROWS = 50_000
MAX_DIAGNOSTICS = 30
STAGE_TIMES = ("ready_at", "started_at", "completed_at")


class WorkflowInputError(ValueError):
    def __init__(self, reason: str, **details):
        super().__init__(reason)
        self.details = {"field": "workflow_source", "reason": reason, **details}


@dataclass
class Diagnostics:
    counts: Counter = field(default_factory=Counter)
    examples: list[dict] = field(default_factory=list)

    def add(self, reason: str, line: int | None, item_id: str | None = None, **details):
        self.counts[reason] += 1
        if len(self.examples) < MAX_DIAGNOSTICS:
            self.examples.append({"reason": reason, "line": line, "item_id": item_id, **details})


@dataclass(frozen=True)
class Stage:
    line: int
    ready: datetime | None
    started: datetime | None
    completed: datetime | None

    def intervals(self) -> dict[str, int]:
        return {
            name: (end - start) // MICROSECOND
            for name, start, end in (("waiting", self.ready, self.started),
                                     ("processing", self.started, self.completed))
            if start is not None and end is not None and start <= end
        }


@dataclass
class Item:
    stages: dict[str, Stage] = field(default_factory=dict)
    duplicates: set[str] = field(default_factory=set)
    deadlines: set[datetime] = field(default_factory=set)
    invalid_deadline: bool = False
    inconsistent: bool = False


def _header(reader, check: WorkflowCheck) -> tuple[int, dict[str, int]]:
    header = [part.strip() for part in next(reader, [])]
    if not header or len(set(header)) != len(header) or "" in header:
        raise WorkflowInputError("invalid_csv_header")
    columns = {field: column for field, column in check.columns.model_dump().items() if column is not None}
    missing = sorted(set(columns.values()) - set(header))
    if missing:
        raise WorkflowInputError("missing_csv_columns", columns=missing)
    return len(header), {key: header.index(value) for key, value in columns.items()}


def _time(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        raise ValueError("timestamps need their UTC offset")
    return parsed.astimezone(UTC)


def _stage(values, line, item_id, item, diagnostics) -> Stage:
    times = {}
    for name in STAGE_TIMES:
        value = values[name]
        if not value:
            diagnostics.add("timestamp_missing", line, item_id, field=name, stage=values["stage"])
            continue
        try:
            times[name] = _time(value)
        except (ValueError, OverflowError):
            diagnostics.add("invalid_timestamp", line, item_id, field=name, stage=values["stage"])
    stage = Stage(line, times.get("ready_at"), times.get("started_at"), times.get("completed_at"))
    ordered = [time for time in (stage.ready, stage.started, stage.completed) if time is not None]
    if ordered != sorted(ordered):
        item.inconsistent = True
        diagnostics.add("invalid_stage_order", line, item_id, stage=values["stage"])
    return stage


def _record_deadline(values, line, item_id, item, diagnostics):
    if value := values.get("deadline_at"):
        try:
            item.deadlines.add(_time(value))
        except (ValueError, OverflowError):
            item.invalid_deadline = True
            diagnostics.add("invalid_timestamp", line, item_id, field="deadline_at", stage=values["stage"])


def _items(text: str, check: WorkflowCheck, diagnostics: Diagnostics) -> tuple[dict[str, Item], int]:
    if re.search(r"\r(?!\n)", text):
        raise WorkflowInputError("use_lf_or_crlf_csv")
    reader = csv.reader(StringIO(text.removeprefix("\ufeff"), newline=""), strict=True)
    try:
        width, positions = _header(reader, check)
        line = reader.line_num + 1
        items = defaultdict(Item)
        unidentified = 0
        for number, row in enumerate(reader, 1):
            if number > MAX_ROWS:
                raise WorkflowInputError("csv_row_limit", max_rows=MAX_ROWS)
            if row:
                item_column = positions["item_id"]
                item_id = row[item_column].strip() if item_column < len(row) else ""
                if not item_id or len(item_id) > 200:
                    diagnostics.add("invalid_item_id", line)
                    unidentified += 1
                elif len(row) != width:
                    items[item_id].inconsistent = True
                    diagnostics.add("invalid_csv_row_width", line, item_id)
                else:
                    values = {key: row[index].strip() for key, index in positions.items()}
                    name, item = values["stage"], items[item_id]
                    if name not in check.stages:
                        item.inconsistent = True
                        diagnostics.add("unexpected_stage", line, item_id, stage=name[:160])
                    else:
                        _record_deadline(values, line, item_id, item, diagnostics)
                        if name in item.stages:
                            item.duplicates.add(name)
                            diagnostics.add("duplicate_stage", line, item_id, stage=name)
                        else:
                            item.stages[name] = _stage(values, line, item_id, item, diagnostics)
            line = reader.line_num + 1
    except csv.Error as error:
        raise WorkflowInputError("invalid_csv", line=reader.line_num) from error
    if not items and not unidentified:
        raise WorkflowInputError("empty_csv")
    return items, unidentified


def _duration_summary(values: list[int]) -> dict:
    return {"count": len(values), "median_seconds": median(values) / SECOND_US if values else None,
            "total_seconds": sum(values) / SECOND_US}


def _deadline(item_id, item, check, diagnostics):
    if item.invalid_deadline or len(item.deadlines) > 1:
        diagnostics.add("deadline_unreliable", None, item_id)
        return None
    if not item.deadlines and check.columns.deadline_at is not None:
        diagnostics.add("deadline_missing", None, item_id)
    return next(iter(item.deadlines), None)


def _trace(item_id, item, intervals, check, slack_us, diagnostics):
    if item.inconsistent or item.duplicates or any(len(intervals.get(name, {})) != 2 for name in check.stages):
        return None
    stages = [item.stages[name] for name in check.stages]
    # Holding one interval fixed while shifting subsequent times requires a serial path.
    for previous, current in pairwise(stages):
        if previous.completed > current.ready:
            diagnostics.add("stages_overlap_or_out_of_order", current.line, item_id)
            return None
    return {"item_id": item_id, "elapsed_us": (stages[-1].completed - stages[0].ready) // MICROSECOND,
            "slack_us": slack_us, "intervals": intervals,
            "source_lines": {name: item.stages[name].line for name in check.stages}}


def is_late(slack_us: int, inclusive: bool) -> bool:
    return slack_us < 0 if inclusive else slack_us <= 0


def measure_workflow(text: str, check: WorkflowCheck) -> dict:
    diagnostics = Diagnostics()
    items, unidentified = _items(text, check, diagnostics)
    durations = defaultdict(list)
    traces = []
    observed_deadlines = late = 0
    for item_id, item in items.items():
        intervals = {}
        for name in check.stages:
            stage = item.stages.get(name)
            if stage is None:
                diagnostics.add("stage_missing", None, item_id, stage=name)
            elif name not in item.duplicates:
                intervals[name] = stage.intervals()
                for interval, duration in intervals[name].items():
                    durations[name, interval].append(duration)
        final_name = check.stages[-1]
        final = item.stages.get(final_name) if final_name not in item.duplicates else None
        deadline = _deadline(item_id, item, check, diagnostics)
        slack_us = None
        if not item.inconsistent and deadline is not None and final and final.completed is not None:
            observed_deadlines += 1
            slack_us = (deadline - final.completed) // MICROSECOND
            late += is_late(slack_us, check.inclusive_deadline)
        trace = _trace(item_id, item, intervals, check, slack_us, diagnostics)
        if trace is not None:
            traces.append(trace)
    summary = {
        "items": len(items), "unidentified_rows": unidentified, "observed_deadline_cases": observed_deadlines,
        "observed_late_cases": late, "serial_cases": len(traces),
        "serial_cases_with_deadline": sum(row["slack_us"] is not None for row in traces),
        "stages": {name: {interval: _duration_summary(durations[name, interval])
                          for interval in ("waiting", "processing")} for name in check.stages},
        "diagnostic_counts": dict(diagnostics.counts), "diagnostics": diagnostics.examples,
        "inclusive_deadline": check.inclusive_deadline,
    }
    return {"summary": summary, "traces": traces}
