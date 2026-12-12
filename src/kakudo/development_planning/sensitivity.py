"""Replay explicit pairs of task durations without weighting them as new scenarios."""

from dataclasses import replace
from itertools import product
from time import monotonic

from .models import AttemptEstimate, by_id


MAX_REPLAYS = 32_000
SEARCH_SECONDS = 6


def _target(task, records):
    if not records:
        return 0
    last = records[-1]
    if last.result == "failed" and last.attempt <= task.retries:
        return last.attempt
    return None


def _change_attempt(scenario, task, position, minutes):
    estimates = list(scenario.attempts.get(task.id, ()))
    original = estimates[-1] if estimates else AttemptEstimate()
    # The final estimate applies to subsequent attempts, so restore it after the edited attempt.
    through = min(task.retries + 1, position + 2)
    estimates.extend(original for _ in range(len(estimates), through))
    estimates[position] = estimates[position].model_copy(update={"minutes": minutes})
    return tuple(estimates)


def scenario_sensitivity(case, snapshot, worlds, evaluate):
    spec = case.sensitivity
    if spec is None:
        return None
    bases = [world for world in worlds if world.scenario.id == spec.scenario]
    tasks = by_id(case.tasks, "task")
    selected = []
    axes = []
    for axis in spec.axes:
        task = tasks[axis.task]
        progress = snapshot.work.get(task.id, ())
        position = _target(task, progress)
        selected.append((task, position))
        axes.append({"task": task.id, "label": task.label, "values": [item.model_dump() for item in axis.values],
                     "attempt": position + 1 if position is not None else None,
                     "observation_id": progress[-1].id if progress else None})

    result = {"scenario": spec.scenario, "axes": axes, "points": [], "status": "complete", "reason": None}
    if not bases:
        return {**result, "status": "needs_confirmation", "reason": "sensitivity_scenario_excluded"}
    combinations = spec.combinations or product(*(tuple(value.minutes for value in axis.values) for axis in spec.axes))
    seen = {}
    expires = monotonic() + SEARCH_SECONDS
    max_points = max(1, MAX_REPLAYS // (len(case.plans) * len(bases)))
    for pair in combinations:
        active = tuple(minutes for (_, position), minutes in zip(selected, pair, strict=True) if position is not None)
        if active not in seen:
            if len(seen) >= max_points or monotonic() >= expires:
                result.update(status="partial", reason="search_limit")
                break
            scenario = bases[0].scenario
            attempts = dict(scenario.attempts)
            for (task, position), minutes in zip(selected, pair, strict=True):
                if position is not None:
                    attempts[task.id] = _change_attempt(scenario, task, position, minutes)
            scenario = scenario.model_copy(update={"attempts": attempts, "probability": None})
            alternatives = [replace(world, scenario=scenario, probability=None) for world in bases]
            seen[active] = evaluate(alternatives)
        result["points"].append({"minutes": pair, "plans": seen[active]})
    return result
