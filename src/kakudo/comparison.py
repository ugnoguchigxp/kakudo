"""Re-solve disputed mappings and compare the resulting plans by ledger costs."""

from __future__ import annotations

from dataclasses import dataclass, replace
from fractions import Fraction
from itertools import combinations
from typing import cast

from .comparison_cost import CATEGORIES, SCENARIOS, PlanCosts, collect_costs, decimal_text
from .design import DesignRun, dependencies, typed_entry
from .design_report import build_report
from .ledger import Decision, Estimate, Question
from .mapping.problem import require_candidate
from .mapping.solver import solve


@dataclass(frozen=True)
class ComparedPlan:
    id: str
    report: dict
    costs: PlanCosts


def _disputes(run: DesignRun, base: dict) -> tuple[list[dict], list[str]]:
    selected = set(base["selected_candidate_ids"])
    by_field: dict[str, list[str]] = {}
    for candidate in run.problem.candidates:
        if candidate.ledger_id is None:
            continue
        for output in candidate.outputs:
            by_field.setdefault(output, []).append(candidate.ledger_id)

    disputes, alternatives = [], set()
    for output, candidates in sorted(by_field.items()):
        if len(candidates) > 1:
            fixed = sorted(set(candidates) - selected)
            disputes.append({"kind": "competing_output", "output": output, "candidate_ids": sorted(candidates),
                             "alternatives": fixed})
            alternatives.update(fixed)
    for item in base["meaning_unconfirmed"]:
        id_ = item["candidate_id"]
        if id_ in selected:
            fixed = sorted({id2 for group in by_field.values() if id_ in group for id2 in group} - selected)
        else:
            fixed = [id_]
        disputes.append({"kind": "unconfirmed_meaning", "candidate_id": id_, "question_ids": item["question_ids"],
                         "alternatives": fixed})
        alternatives.update(fixed)
    return disputes, sorted(alternatives)


def _plan_row(plan: ComparedPlan, scale: int) -> dict:
    report, costs = plan.report, plan.costs
    amounts = {}
    for index, scenario in enumerate(SCENARIOS):
        if costs.unit is None:
            amounts[scenario] = None
            continue
        breakdown = {category: sum((Fraction(line.values[index]) for line in costs.lines if line.category == category),
                                   Fraction(0)) for category in CATEGORIES}
        amounts[scenario] = {key: decimal_text(value, scale) for key, value in
                             {**breakdown, "total": costs.total(index)}.items()}
    return {
        "id": plan.id,
        "adoption": report["adoption"],
        "selected_candidate_ids": report["selected_candidate_ids"],
        "questions": [row for row in report["confirmations"] if row["affects_selection"]],
        "mapping": report["mapping"],
        "samples": report["samples"],
        "solve": report["solve"],
        "cost": {
            "unit": costs.unit,
            "issues": list(costs.issues),
            "scenarios": amounts,
            "items": [{
                "category": line.category, "estimate_id": line.estimate_id, "ledger_id": line.entry.id,
                "statement": line.entry.statement, "unit": line.unit,
                "values": {scenario: decimal_text(Fraction(value), scale) for scenario, value in zip(SCENARIOS, line.values, strict=True)},
            } for line in costs.lines],
        },
    }


def _rankings(plans: list[ComparedPlan], scale: int) -> dict:
    result = {}
    for index, scenario in enumerate(SCENARIOS):
        ordered = sorted(plans, key=lambda plan: (plan.costs.total(index), plan.id))
        adoption_ranks = {}
        cheapest = None
        rank = 0
        for position, plan in enumerate((plan for plan in ordered if plan.report["adoption"] == "adoptable"), start=1):
            total = plan.costs.total(index)
            if total != cheapest:
                rank, cheapest = position, total
            adoption_ranks[plan.id] = rank

        ranked = []
        cheapest = None
        for position, plan in enumerate(ordered, start=1):
            total = plan.costs.total(index)
            if total != cheapest:
                rank, cheapest = position, total
            ranked.append({"plan_id": plan.id, "total": decimal_text(total, scale), "cost_rank": rank,
                           "adoption_rank": adoption_ranks.get(plan.id)})
        result[scenario] = ranked
    return result


def _thresholds(run: DesignRun, plans: list[ComparedPlan], scale: int) -> list[dict]:
    grouped: dict[str, dict] = {}
    standard = {plan.id: plan.costs.total(1) for plan in plans}
    decision_dependencies = {
        entry.id: {basis.id for basis in dependencies(run.entries, entry.depends_on)}
        for entry in run.entries.values() if isinstance(entry, Decision) and entry.status != "replaced"
    }
    for left, right in combinations(plans, 2):
        left_items = {line.entry.id: line for line in left.costs.lines}
        right_items = {line.entry.id: line for line in right.costs.lines}
        # A shared line changes both totals by the same amount and cannot change their order.
        for id_ in sorted(left_items.keys() ^ right_items.keys()):
            increasing, constant = (left, right) if id_ in left_items else (right, left)
            line = left_items.get(id_) or right_items[id_]
            if not isinstance(line.entry, Estimate):
                continue
            low, typical, high = (Fraction(value) for value in line.values)
            other_costs = standard[increasing.id] - typical
            threshold = standard[constant.id] - other_costs
            if not low < threshold < high:
                continue
            estimate = grouped.setdefault(id_, {
                "estimate_id": id_, "statement": line.entry.statement, "basis": line.entry.basis, "unit": line.unit,
                "low": decimal_text(low, scale), "typical": decimal_text(typical, scale), "high": decimal_text(high, scale),
                "review_decision_ids": [], "crossings": [],
            })
            related = {id_, line.estimate_id}
            estimate["review_decision_ids"] = sorted({*estimate["review_decision_ids"],
                *(decision for decision, ids in decision_dependencies.items() if not related.isdisjoint(ids))})
            estimate["crossings"].append({
                "value": decimal_text(threshold, scale), "equal_total": decimal_text(standard[constant.id], scale),
                "below": increasing.id, "above": constant.id,
                "affects_adoption_rank": increasing.report["adoption"] == constant.report["adoption"] == "adoptable",
            })
    return [grouped[key] for key in sorted(grouped)]


def compare(run: DesignRun, base: dict) -> dict:
    """Build the cost comparison for one common input scope."""
    for question_id, costs in run.design.question_costs.items():
        typed_entry(run.entries, question_id, Question)
        for id_ in (*costs.confirmation_estimate_ids, *costs.rework_estimate_ids):
            typed_entry(run.entries, id_, Estimate)
    disputes, alternatives = _disputes(run, base)
    if run.solution.status != "optimal":
        return {"status": "base_not_optimal", "disputes": disputes, "plans": [], "fixed_trials": [],
                "rankings": {}, "next_measurements": []}

    base_selection = run.solution.selection
    assert base_selection is not None, "an optimal solution always has a selection"
    plans = [ComparedPlan("optimum", base, collect_costs(run, base))]
    selections = {tuple(base_selection): plans[0].id}
    trials = []
    candidate_keys = {candidate.ledger_id: candidate.id for candidate in run.problem.candidates}
    for id_ in alternatives:
        problem = require_candidate(run.problem, candidate_keys[id_])
        alternative = replace(run, problem=problem, solution=solve(problem))
        selection = alternative.solution.selection
        plan_id = None
        if selection is not None:
            key = tuple(selection)
            if key not in selections:
                plan_id = f"fixed-{id_}"
                report = build_report(alternative)
                plans.append(ComparedPlan(plan_id, report, collect_costs(alternative, report)))
                selections[key] = plan_id
            plan_id = selections[key]
        trials.append({"fixed_candidate_id": id_, "plan_id": plan_id, "status": alternative.solution.status,
                       "proof": alternative.solution.proof.model_dump(mode="json")})

    scale = max((max(0, -cast(int, value.as_tuple().exponent)) for plan in plans for line in plan.costs.lines for value in line.values),
                default=0)
    comparable = [plan for plan in plans if plan.costs.unit is not None]
    units = {plan.costs.unit for plan in comparable}
    unit = next(iter(units)) if len(units) == 1 else None
    if unit is None:
        comparable = []
    return {
        "status": "compared" if len(comparable) > 1 else "insufficient_costs_or_plans",
        "unit": unit,
        "disputes": disputes,
        "plans": [_plan_row(plan, scale) for plan in plans],
        "fixed_trials": trials,
        "rankings": _rankings(comparable, scale),
        "next_measurements": _thresholds(run, comparable, scale),
    }
