from __future__ import annotations

from importlib.metadata import version
from math import isfinite
from time import monotonic

from .inputs import Inputs
from .models import RESULT_SCHEMA, PlanPriority, Scenario
from .solver import solve
from .verification import assess, compare_plans, input_hash


def plan(scenario: Scenario, *, requested_change: str | None = None, priority: PlanPriority = "cost", time_limit: float = 4,
         alternatives_limit: int = 3) -> dict:
    if priority not in ("cost", "deadline"):
        raise ValueError("試算方針を確認してください。")
    if not isfinite(time_limit) or not 0 <= time_limit <= 30:
        raise ValueError("探索時間は0〜30秒で指定してください。")
    if not 0 <= alternatives_limit <= 3:
        raise ValueError("代替案の上限は0〜3件で指定してください。")
    data = Inputs(scenario)
    if requested_change is not None and requested_change not in data.changes:
        raise ValueError(f"変更候補 {requested_change} が登録されていません。")
    baseline = assess(data, scenario.baseline, baseline=True)
    deadline = monotonic() + time_limit
    proposal = solve(data, requested_change, time_limit, priority)
    alternatives = []
    checked = proposal["assessment"]
    proposed_plan = checked["plan"] if checked else None
    used_changes = {item["id"] for item in proposed_plan["changes"]} if proposed_plan else set()
    if requested_change is None:
        available = sorted((item for item in scenario.changes if item.id not in used_changes),
                           key=lambda item: (item.cost_yen, item.id))
        for item in available[:alternatives_limit]:
            remaining = deadline - monotonic()
            if remaining <= 0:
                break
            trial = solve(data, item.id, remaining, priority)
            if trial["assessment"] and trial["assessment"]["plan"]:
                alternatives.append(trial)
    current = baseline["plan"]
    same_plan = checked and checked["assignments"] == baseline["assignments"]
    return {"schema_version": RESULT_SCHEMA, "input_sha256": input_hash(scenario), "data_kind": scenario.data_kind,
            "rulebook_version": scenario.rulebook.version, "solver": {"name": "CP-SAT", "version": version("ortools")},
            "as_of": scenario.as_of.isoformat(), "seed": scenario.seed, "requested_change": requested_change, "priority": priority,
            "baseline": baseline, "proposal": proposal, "alternatives": alternatives, "comparison": compare_plans(current, proposed_plan),
            "selected": "baseline" if current and (same_plan or not proposed_plan) else ("proposal" if proposed_plan else None)}
