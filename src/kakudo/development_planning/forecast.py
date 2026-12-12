"""Compare plans over weighted scenarios and replayed observations."""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime, timedelta
from fractions import Fraction
from functools import cache

from .models import Case, Plan, by_id, utc
from .observations import Snapshot
from .quality import Reports, effect_window, verify
from .schedule import Run, Simulation, World
from .sensitivity import scenario_sensitivity
from .timing import start_limits


def _worlds(case: Case, snapshot: Snapshot) -> tuple[list[World], str | None]:
    acquired = {key: record.acquired_by_cutoff for key, record in snapshot.bookings.items()
                if record.acquired_by_cutoff is not None}
    compatible = [
        scenario for scenario in case.scenarios
        if scenario.probability != 0
        and all(scenario.reservations.get(key, outcome) == outcome for key, outcome in acquired.items())
    ]
    if not compatible:
        return [], "reservation_result_conflicts_with_scenarios"
    study = case.study
    watched = snapshot.work.get(study.id, ()) if study else ()
    known = watched[-1].result if watched else None
    worlds = []
    for scenario in compatible:
        prior = None if scenario.probability is None else Fraction(scenario.probability)
        results = scenario.study_results if study else {None: 1}
        for outcome, chance in results.items():
            if not chance or (known not in {None, "failed"} and known != outcome):
                continue
            worlds.append(World(scenario, outcome, None if prior is None else prior * Fraction(chance)))
    if not worlds:
        return [], "study_result_conflicts_with_scenarios"
    if all(world.probability is not None for world in worlds):
        total = sum(world.probability for world in worlds)
        worlds = [World(world.scenario, world.study_result, world.probability / total) for world in worlds]
    return worlds, None


def _quantile(worlds, runs, probability: Fraction, timezone) -> str | None:
    cumulative = Fraction(0)
    points = sorted((run.acceptance_at, world.probability) for world, run in zip(worlds, runs, strict=True)
                    if run.acceptance_at is not None)
    for at, weight in points:
        cumulative += weight
        if cumulative >= probability:
            return at.astimezone(timezone).date().isoformat()
    return None


def _within_limits(case: Case, run: Run) -> bool:
    return run.acceptance_at is not None and run.acceptance_at <= case.deadline and run.total <= case.budget_yen


def _scored_plans(case: Case, snapshot: Snapshot, as_of: datetime, worlds: list[World],
                  observed_quality: dict, *, defer_until: datetime | None = None) -> list[tuple[Plan, list[Run]]]:
    results = []
    for plan in case.plans:
        runs = []
        for world in worlds:
            estimate = world.scenario.plan_quality.get(plan.id, world.scenario.quality)
            runs.append(Simulation(case, plan, world, snapshot, as_of, estimate, observed_quality,
                                   defer_until=defer_until).simulate())
        results.append((plan, runs))
    return results


def _aggregate(case: Case, worlds: list[World], runs: list[Run]) -> dict:
    totals = [run.total for run in runs]
    accepted = [run.acceptance_at for run in runs if run.acceptance_at]
    limits = [min(totals), max(totals)]
    result = {"cost_range_yen": limits, "expected_cost_yen": None, "accepted_probability": None,
              "within_limits_probability": None, "p50": None, "p80": None,
              "expected_usage_minutes": None, "expected_waiting_minutes": None, "expected_external_wait_minutes": None,
              "first_acceptance_at": min(accepted) if accepted else None}
    if any(world.probability is None for world in worlds):
        return result
    expected = Fraction(0)
    acceptance = Fraction(0)
    joint = Fraction(0)
    usage = defaultdict(Fraction)
    waiting = Fraction(0)
    external = Fraction(0)
    for world, run in zip(worlds, runs, strict=True):
        expected += world.probability * run.total
        acceptance += world.probability * (run.acceptance_at is not None)
        joint += world.probability * _within_limits(case, run)
        for resource, minutes in run.usage_minutes.items():
            usage[resource] += world.probability * minutes
        waiting += world.probability * run.waiting_minutes
        external += world.probability * run.external_wait_minutes
    return {**result, "expected_cost_yen": expected, "accepted_probability": acceptance,
            "within_limits_probability": joint,
            "p50": _quantile(worlds, runs, Fraction(1, 2), case.start_at.tzinfo),
            "p80": _quantile(worlds, runs, Fraction(4, 5), case.start_at.tzinfo),
            "expected_usage_minutes": dict(usage), "expected_waiting_minutes": waiting,
            "expected_external_wait_minutes": external}


def _recommend(case: Case, rows: list[dict]) -> list[str]:
    eligible = [row for row in rows if row["within_limits_probability"] is not None
                and row["within_limits_probability"] >= case.required_probability]
    if not eligible:
        return []
    minimum = min(row["expected_cost_yen"] for row in eligible)
    return [row["id"] for row in eligible if row["expected_cost_yen"] == minimum]


def _explicit_deadlines(case: Case, snapshot: Snapshot, as_of: datetime) -> dict:
    deadlines = defaultdict(list)
    for booking in case.reservations:
        if booking.id not in snapshot.bookings and booking.book_by >= as_of:
            deadlines[utc(booking.book_by)].append({"reservation": booking.id})
    for task in case.tasks:
        if task.latest_start and task.latest_start >= as_of and task.id not in snapshot.work:
            deadlines[utc(task.latest_start)].append({"task": task.id})
    return deadlines


def _decisions(deadlines, probe) -> list[dict]:
    boundaries = []
    for cutoff, causes in sorted(deadlines.items()):
        minute = timedelta(minutes=1)
        if datetime.max.replace(tzinfo=UTC) - cutoff < minute:
            continue
        before = probe(cutoff)["recommendation"]
        after = probe(cutoff + minute)["recommendation"]
        if before != after:
            boundaries.append({"at": cutoff, "conditions": causes, "at_cutoff": before, "one_minute_later": after})
    return boundaries


def _scenario_timing(case, world, run):
    within = _within_limits(case, run)
    conditions = [] if within else list(run.issues)
    if run.acceptance_at is not None and run.acceptance_at > case.deadline:
        final = next((step for step in reversed(run.steps) if step["end_at"] == run.acceptance_at), None)
        conditions.append({"code": "acceptance_deadline_missed", "task": final["task"] if final else None,
                           "deadline": case.deadline})
    if run.total > case.budget_yen:
        conditions.append({"code": "budget_exceeded", "budget_yen": case.budget_yen})
    return {"scenario": world.scenario.id, "study_result": world.study_result, "within_limits": within,
            "requires_new_action": bool(run.assumed_bookings) or any(row["kind"] == "forecast" for row in run.steps),
            "accepted_at": run.acceptance_at, "total_yen": run.total, "conditions": conditions}


def _timing_point(case, worlds, scored):
    weighted = all(world.probability is not None for world in worlds)
    plans = []
    for plan, runs in scored:
        scenarios = [_scenario_timing(case, world, run) for world, run in zip(worlds, runs, strict=True)]
        chance = sum((world.probability for world, row in zip(worlds, scenarios, strict=True)
                      if row["within_limits"]), Fraction(0)) if weighted else None
        cost = sum((world.probability * run.total for world, run in zip(worlds, runs, strict=True)),
                   Fraction(0)) if weighted else None
        plans.append({"id": plan.id, "within_limits_probability": chance, "expected_cost_yen": cost,
                      "eligible": chance >= case.required_probability if weighted else None, "scenarios": scenarios})
    return {"plans": plans, "recommendation": _recommend(case, plans)}


def _actions(case: Case, snapshot: Snapshot, as_of: datetime, scored, recommended: list[str]) -> list[dict]:
    tasks = by_id(case.tasks, "task")
    bookings = by_id(case.reservations, "reservation")
    actions = []
    for plan, runs in scored:
        if plan.id not in recommended:
            continue
        slots = sorted({key for run in runs for key in run.assumed_bookings})
        if slots:
            actions.extend({"plan": plan.id, "action": "reserve", "reservation": key, "by": bookings[key].book_by}
                           for key in slots)
            continue
        first = []
        for run in runs:
            steps = [(step["started_at"], step["task"]) for step in run.steps if step["kind"] != "observed"]
            first_at = min((at for at, _ in steps), default=None)
            first.append({(at, task) for at, task in steps if at == first_at})
        common = set.intersection(*first)
        if common:
            for start, task in sorted(common):
                active = snapshot.work.get(task)
                actions.append({"plan": plan.id, "action": "observe" if active and active[-1].result is None else "start",
                                "task": task, "at": start, "by": tasks[task].latest_start})
        else:
            actions.append({"plan": plan.id, "action": "confirm_prerequisites", "at": as_of})
    return actions


def forecast(case: Case, snapshot: Snapshot, as_of: datetime, reports: Reports) -> dict:
    observed = verify(case, snapshot, reports)
    resources = {resource.id: {"kind": resource.kind, "label": resource.label} for resource in case.resources}
    base = {"deadline": case.deadline, "budget_yen": case.budget_yen,
            "required_probability": case.required_probability, "spent_yen": snapshot.spent,
            "resources": resources, "observed_acceptance": observed, "start_limits": None, "scenario_sensitivity": None,
            "model_version": "development-planning.v1.2"}
    if observed["accepted_at"]:
        return {**base, "status": "accepted", "plans": [], "recommendation": [], "actions": [], "decision_deadlines": []}
    worlds, conflict = _worlds(case, snapshot)
    if conflict:
        return {**base, "status": "needs_confirmation", "reason": conflict,
                "plans": [], "recommendation": [], "actions": [], "decision_deadlines": []}
    scored = _scored_plans(case, snapshot, as_of, worlds, observed["quality"])
    rows = []
    study = case.study
    for plan, runs in scored:
        paths = []
        for world, run in zip(worlds, runs, strict=True):
            study_result = next((step["result"] for step in reversed(run.steps)
                                 if study and step["task"] == study.id), None)
            paths.append({"scenario": world.scenario.id, "label": world.scenario.label,
                          "source": world.scenario.source, "study_result": study_result,
                          "probability": world.probability, "accepted_at": run.acceptance_at,
                          "within_limits": _within_limits(case, run), "spent_yen": run.spent,
                          "remaining_yen": run.remaining, "total_yen": run.total,
                          "reservation_assumptions": run.assumed_bookings, "issues": run.issues,
                          "forecast_quality": run.quality,
                          "usage_minutes": dict(run.usage_minutes), "waiting_minutes": run.waiting_minutes,
                          "external_wait_minutes": run.external_wait_minutes, "steps": run.steps,
                          "effect": effect_window(case, snapshot, run.acceptance_at) if run.acceptance_at else None})
        rows.append({"id": plan.id, "label": plan.label, **_aggregate(case, worlds, runs), "paths": paths})
    rows.sort(key=lambda row: (row["within_limits_probability"] is None
                              or row["within_limits_probability"] < case.required_probability,
                              row["expected_cost_yen"] is None, row["expected_cost_yen"] or 0))
    recommended = _recommend(case, rows)
    actions = _actions(case, snapshot, as_of, scored, recommended)
    conditional = any(action["action"] == "reserve" for action in actions)
    if recommended:
        status, reason = ("conditional", "reservation_to_confirm") if conditional else ("forecast", None)
    elif any(world.probability is None for world in worlds):
        status, reason = "needs_confirmation", "scenario_probability_missing"
    else:
        status, reason = "target_unmet", "no_plan_meets_required_probability"
    at_present = utc(as_of)

    @cache
    def probe(instant):
        runs = (scored if instant == at_present else
                _scored_plans(case, snapshot, as_of, worlds, observed["quality"], defer_until=instant))
        return _timing_point(case, worlds, runs)

    deadlines = _explicit_deadlines(case, snapshot, as_of)
    decisions = [] if any(world.probability is None for world in worlds) else _decisions(deadlines, probe)
    limits = start_limits(case, as_of, snapshot, worlds, deadlines, probe)

    def sensitivity_points(alternatives):
        runs = _scored_plans(case, snapshot, as_of, alternatives, observed["quality"])
        return [{"plan_id": plan.id, "scenarios": [_scenario_timing(case, world, run)
                                                 for world, run in zip(alternatives, results, strict=True)]}
                for plan, results in runs]

    return {**base, "status": status, "reason": reason, "plans": rows, "recommendation": recommended,
            "actions": actions, "decision_deadlines": decisions, "start_limits": limits,
            "scenario_sensitivity": scenario_sensitivity(case, snapshot, worlds, sensitivity_points)}
