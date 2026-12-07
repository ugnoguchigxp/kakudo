from collections import defaultdict
from math import ceil
from statistics import median

from .intake import Dataset
from .models import ObservedEvent, Order, Stage


def precedes(left: ObservedEvent, right: ObservedEvent) -> bool | None:
    first, second = left.event, right.event
    if first.occurred_at != second.occurred_at:
        return first.occurred_at < second.occurred_at
    if left.row.source == right.row.source and first.sequence is not None and second.sequence is not None:
        if first.sequence != second.sequence:
            return first.sequence < second.sequence
    return None


def elapsed(start: ObservedEvent, end: ObservedEvent) -> float:
    return (end.event.occurred_at - start.event.occurred_at).total_seconds()


def distribution(values: list[float]) -> dict:
    if not values:
        return {"samples": 0, "p50_seconds": None, "p90_seconds": None}
    values = sorted(values)
    return {
        "samples": len(values),
        "p50_seconds": median(values),
        "p90_seconds": values[ceil(0.9 * len(values)) - 1],
    }


def _interval(
    dataset: Dataset, order: Order, events: list[ObservedEvent], stage: Stage, terminal: ObservedEvent | None,
) -> dict:
    by_activity: dict[str, list[ObservedEvent]] = defaultdict(list)
    for observed in events:
        by_activity[observed.event.activity].append(observed)
    starts, ends = by_activity[stage.start], by_activity[stage.end]
    completions = by_activity.get(stage.completion, []) if stage.completion else []
    result = {
        "instance_id": events[0].event.instance_id,
        "status": "measured",
        "seconds": None,
        "work_seconds": None,
        "elapsed_seconds": None,
        "event_keys": [observed.key for observed in events],
    }
    if events[0].event.instance_id is None:
        result["status"] = "missing_instance"
        return result

    def difference(boundaries: list[ObservedEvent], next_boundaries: list[ObservedEvent]) -> float | None:
        if len(boundaries) != 1 or len(next_boundaries) != 1:
            return None
        start, end = boundaries[0], next_boundaries[0]
        if precedes(start, end) is not True or start.event.occurred_at < order.received_at:
            return None
        if terminal is not None and end.key != terminal.key and precedes(end, terminal) is not True:
            return None
        if not all(dataset.trusted(event.row.source, order.id) for event in (start, end)):
            return None
        return elapsed(start, end)

    result["seconds"] = difference(starts, ends)
    result["work_seconds"] = difference(ends, completions)
    result["elapsed_seconds"] = difference(starts, completions)
    if result["seconds"] is None:
        if len(starts) > 1 or len(ends) > 1:
            result["status"] = "multiple_boundaries"
        elif not starts:
            result["status"] = "missing_start"
        elif not ends:
            result["status"] = "missing_end"
        else:
            result["status"] = "uncertain_interval"
    return result


def stage_intervals(
    dataset: Dataset, order: Order, events: list[ObservedEvent], stage: Stage, terminal: ObservedEvent | None,
) -> list[dict]:
    instances: dict[tuple[str, str], list[ObservedEvent]] = defaultdict(list)
    for observed in events:
        event = observed.event
        if event.activity not in {stage.start, stage.end, stage.completion}:
            continue
        if terminal is not None and precedes(terminal, observed) is True:
            continue
        key = ("missing", observed.key) if event.instance_id is None else ("instance", event.instance_id)
        instances[key].append(observed)
    return [_interval(dataset, order, attempt, stage, terminal) for attempt in instances.values()]
