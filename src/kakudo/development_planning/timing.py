"""Find changes in eligibility while postponing new actions from a fixed forecast."""

from datetime import timedelta
from heapq import merge
from time import monotonic

from .models import Case, by_id, utc


MINUTE = timedelta(minutes=1)
MAX_REPLAYS = 32_000
SEARCH_SECONDS = 6


def _serial(plan, tasks) -> bool:
    predecessors = {node.task: next(iter(node.after), None) for node in plan.nodes}
    return (all(len(node.after) <= 1 and not node.after_any and not node.when
                and not tasks[node.task].retries for node in plan.nodes)
            and len(set(predecessors.values())) == len(predecessors))


def _minutes(start, end):
    first = start.replace(second=0, microsecond=0)
    if first < start:
        if end - first < MINUTE:
            return first, 0
        first += MINUTE
    return first, (end - first) // MINUTE + 1


def _serial_boundaries(case, first, count, anchors, sample):
    # With one world and a serial plan, waiting can only shrink the set of placements.
    # The completed plan has fixed costs, so rank changes only at eligibility boundaries.
    selected = set(anchors)
    for position in range(len(case.plans)):
        low, high = 0, count
        while low < high:
            middle = (low + high) // 2
            at = first + MINUTE * middle
            if sample(at)["plans"][position]["scenarios"][0]["within_limits"]:
                low = middle + 1
            else:
                high = middle
        selected.update(first + MINUTE * index for index in (low - 1, low) if 0 <= index < count)
    return [(instant, sample(instant)) for instant in sorted(selected)]


class SearchLimit(Exception):
    """The forecast can report the range already checked."""


def _intervals(times, values):
    intervals = []
    start = None
    previous = None
    for at, eligible in zip(times, values, strict=True):
        if eligible and start is None:
            start = at
        if not eligible and start is not None:
            intervals.append({"from": start, "through": previous})
            start = None
        previous = at
    if start is not None:
        intervals.append({"from": start, "through": previous})
    return intervals


def _plan_timing(times, rows, complete):
    base = rows[0]
    intervals = _intervals(times, (point["eligible"] for point in rows))
    scenarios = []
    changes = []
    for index, first in enumerate(base["scenarios"]):
        passes = [point["scenarios"][index]["within_limits"] for point in rows]
        scenarios.append({**first, "eligible_intervals": _intervals(times, passes)})
    for index, (left, right) in enumerate(zip(rows, rows[1:])):
        affected = [outcome for prior, outcome in zip(left["scenarios"], right["scenarios"], strict=True)
                    if prior["within_limits"] != outcome["within_limits"]]
        if affected:
            changes.append({"before": times[index], "after": times[index + 1],
                            "probability_before": left["within_limits_probability"],
                            "probability_after": right["within_limits_probability"], "scenarios": affected})
    passing = [scenario for scenario in base["scenarios"] if scenario["within_limits"]]
    needs_action = any(row["requires_new_action"] for row in passing) if passing and base["eligible"] is not False else None
    return {"plan_id": base["id"], "eligible_now": base["eligible"], "requires_new_action": needs_action,
            "eligible_intervals": intervals, "scenarios": scenarios, "changes": changes,
            "latest_eligible_at": intervals[-1]["through"] if complete and intervals and needs_action is not False else None}


def _reservations_closed(point):
    expired = {"reservation_cutoff", "reservation_window_elapsed"}
    return all(any(reason["code"] in expired for reason in outcome["conditions"])
               for plan in point["plans"] for outcome in plan["scenarios"])


def start_limits(case: Case, as_of, snapshot, worlds, explicit_times, probe):
    start, end = utc(as_of), utc(case.deadline)
    result = {"from": start, "through": end, "resolution_seconds": 60, "checked_through": None,
              "status": "complete", "reason": None, "plans": [], "recommendation_changes": []}
    if start > end:
        result["reason"] = "deadline_passed"
        return result

    first, count = _minutes(start, end)
    anchors = sorted({start, end, *(at for at in explicit_times if start <= at <= end)})
    max_points = max(1, MAX_REPLAYS // (len(case.plans) * len(worlds)))
    budget = monotonic() + SEARCH_SECONDS
    evaluated = set()

    def sample(at):
        if at not in evaluated and at != start:
            if len(evaluated) >= max_points or monotonic() >= budget:
                raise SearchLimit
            evaluated.add(at)
        return probe(at)

    tasks = by_id(case.tasks, "task")
    serial = (len(worlds) == 1 and not case.reservations and not snapshot.work
              and all(_serial(plan, tasks) for plan in case.plans))
    points = []
    if serial and count > 2:
        try:
            points = _serial_boundaries(case, first, count, anchors, sample)
        except SearchLimit:
            pass
    if not points:
        times = merge(anchors, (first + MINUTE * index for index in range(count)))
        progressing = any(entries[-1].result is None for entries in snapshot.work.values())
        try:
            for at in times:
                if not points or at != points[-1][0]:
                    point = sample(at)
                    points.append((at, point))
                    # Without running work, the frozen branches cannot free a pending slot after its cutoff.
                    if at < end and case.reservations and not progressing and _reservations_closed(point):
                        points.append((end, sample(end)))
                        break
        except SearchLimit:
            result.update(status="partial", reason="search_limit")

    times, samples = zip(*points, strict=True)
    complete = result["status"] == "complete"
    result.update(checked_through=times[-1], evaluated=len(evaluated) + 1)
    result["plans"] = [_plan_timing(times, rows, complete) for rows in
                       zip(*(sample["plans"] for sample in samples), strict=True)]
    result["recommendation_changes"] = [
        {"before": times[index], "after": times[index + 1],
         "recommendation_before": left["recommendation"], "recommendation_after": right["recommendation"]}
        for index, (left, right) in enumerate(zip(samples, samples[1:]))
        if left["recommendation"] != right["recommendation"]
    ]
    return result
