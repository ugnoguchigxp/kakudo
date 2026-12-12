"""Mathematical mapping optimization: Min-Cost Flow bipartite baseline + OR-Tools CP-SAT + exact brute-force."""

from __future__ import annotations

import itertools
import time
from collections import defaultdict
from typing import Literal

from ortools.graph.python import min_cost_flow
from ortools.sat.python import cp_model
from pydantic import Field

from .schema import ApiSpec, FieldSpec, IntegrationModel
from .synthesis import MappingCandidate

OptimizationStatus = Literal["COMPLETE", "NEEDS_CONFIRMATION", "PARTIAL", "INFEASIBLE", "UNKNOWN"]


class OptimizationWeights(IntegrationModel):
    semantic: int = 100
    api_call: int = 450
    latency_ms: int = 2
    complexity: int = 50
    info_loss: int = 60
    external_master: int = 120
    manual_confirmation: int = 900
    operational_cost: int = 50
    cache_dependency: int = 90
    schema_fragility: int = 60


class OptimizationResult(IntegrationModel):
    status: OptimizationStatus
    solver_status: str
    optimality_proof: Literal["PROVEN_OPTIMAL", "UNKNOWN", "NOT_CHECKED"] = "NOT_CHECKED"
    objective_value: int | None = None
    selected_candidate_ids: list[str] = Field(default_factory=list)
    selected_mappings: dict[str, MappingCandidate] = Field(default_factory=dict)
    used_apis: list[str] = Field(default_factory=list)
    missing_required_fields: list[str] = Field(default_factory=list)
    confirmation_required_fields: list[str] = Field(default_factory=list)
    rejected_candidates: list[dict[str, str]] = Field(default_factory=list)
    solve_time_ms: float = 0.0
    notes: list[str] = Field(default_factory=list)


class ParetoPoint(IntegrationModel):
    max_api_budget: int
    api_count: int
    covered_fields: int
    required_covered: int
    objective_value: int
    used_apis: list[str]
    optimality_proof: str


def solve_bipartite_baseline(
    target_fields: list[FieldSpec],
    candidates: list[MappingCandidate],
) -> OptimizationResult:
    """1:1 weighted bipartite matching baseline via OR-Tools SimpleMinCostFlow."""
    t0 = time.perf_counter()
    # Filter to valid 1:1 / single-source candidates without auxiliary API expansion
    valid = [
        c for c in candidates
        if c.hard_valid and len(c.source_field_ids) == 1 and c.dsl.op not in {"Reject", "Require"}
    ]
    sources = sorted({c.source_field_ids[0] for c in valid})
    targets = [tf.field_id for tf in target_fields]
    tgt_idx = {tid: i for i, tid in enumerate(targets)}
    src_idx = {sid: i for i, sid in enumerate(sources)}

    # Keep highest-scoring candidate per (source, target) pair
    best_edge: dict[tuple[int, int], MappingCandidate] = {}
    for c in valid:
        key = (src_idx[c.source_field_ids[0]], tgt_idx[c.target_field_id])
        if key not in best_edge or c.semantic_score > best_edge[key].semantic_score:
            best_edge[key] = c

    flow = min_cost_flow.SimpleMinCostFlow()
    origin, sink = 0, 1
    src_offset = 2
    tgt_offset = 2 + len(sources)
    n_targets = len(targets)

    # Allow leaving targets unmatched via direct bypass arc (cost 0)
    flow.add_arc_with_capacity_and_unit_cost(origin, sink, n_targets, 0)
    for i in range(len(sources)):
        flow.add_arc_with_capacity_and_unit_cost(origin, src_offset + i, 1, 0)
    for j in range(n_targets):
        flow.add_arc_with_capacity_and_unit_cost(tgt_offset + j, sink, 1, 0)
    for (i, j), cand in best_edge.items():
        flow.add_arc_with_capacity_and_unit_cost(src_offset + i, tgt_offset + j, 1, -cand.semantic_score)

    flow.set_node_supply(origin, n_targets)
    flow.set_node_supply(sink, -n_targets)

    selected: dict[str, MappingCandidate] = {}
    if flow.solve() == flow.OPTIMAL:
        for arc in range(flow.num_arcs()):
            if flow.flow(arc) > 0:
                tail, head = flow.tail(arc), flow.head(arc)
                if src_offset <= tail < tgt_offset and tgt_offset <= head < tgt_offset + n_targets:
                    cand = best_edge[(tail - src_offset, head - tgt_offset)]
                    selected[cand.target_field_id] = cand

    required_ids = {tf.field_id for tf in target_fields if tf.required}
    missing = sorted(required_ids - selected.keys())
    return OptimizationResult(
        status="PARTIAL" if missing else "COMPLETE",
        solver_status="OPTIMAL_BIPARTITE_BASELINE",
        objective_value=sum(c.semantic_score for c in selected.values()),
        selected_candidate_ids=sorted(c.candidate_id for c in selected.values()),
        selected_mappings=selected,
        used_apis=sorted({a for c in selected.values() for a in c.required_apis}),
        missing_required_fields=missing,
        solve_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        notes=["重み付き二部グラフマッチング基準解（1:1制限・多対1/API依存非考慮）"],
    )


def _candidate_utility(c: MappingCandidate, weights: OptimizationWeights) -> int:
    return (
        weights.semantic * (c.semantic_score // 100)
        - weights.complexity * c.complexity
        - weights.info_loss * c.info_loss
        - weights.external_master * c.external_master_dep
        - weights.manual_confirmation * int(c.requires_confirmation)
        - weights.cache_dependency * c.cache_dependent
        - weights.schema_fragility * c.schema_fragility
    )


def optimize_mapping_cpsat(
    target_fields: list[FieldSpec],
    candidates: list[MappingCandidate],
    api_index: dict[str, ApiSpec],
    *,
    weights: OptimizationWeights | None = None,
    source_capacities: dict[str, int] | None = None,
    requires: dict[str, list[str]] | None = None,
    excludes: list[tuple[str, str]] | None = None,
    allow_confirmations: bool = True,
    previous_selection: set[str] | None = None,
    stability_bonus: int = 0,
    max_api_budget: int | None = None,
    pinned_ids: set[str] | None = None,
    prioritize_coverage: bool = False,
    verify_with_z3: bool = True,
    timeout_ms: int = 3000,
) -> OptimizationResult:
    """Generalized constrained mapping optimization using OR-Tools CP-SAT (+ optional Z3 optimality proof)."""
    t0 = time.perf_counter()
    w = weights or OptimizationWeights()
    rejected = [
        {"candidate_id": c.candidate_id, "target_field_id": c.target_field_id, "reason": c.rejection_reason or "invalid"}
        for c in candidates if not c.hard_valid
    ]
    valid = [
        c for c in candidates
        if c.hard_valid and c.dsl.op != "Reject" and (allow_confirmations or not c.requires_confirmation)
    ]

    model = cp_model.CpModel()
    x = {c.candidate_id: model.new_bool_var(f"x_{idx}") for idx, c in enumerate(valid)}
    for cid in pinned_ids or ():
        if cid not in x:
            raise ValueError(f"Unavailable candidate: {cid}")
        model.add(x[cid] == 1)
    by_target: dict[str, list[MappingCandidate]] = defaultdict(list)
    for c in valid:
        by_target[c.target_field_id].append(c)

    all_apis = sorted({api_id for c in valid for api_id in c.required_apis})
    api_used = {api_id: model.new_bool_var(f"api_{api_id}") for api_id in all_apis}
    for c in valid:
        for api_id in c.required_apis:
            model.add_implication(x[c.candidate_id], api_used[api_id])
    if max_api_budget is not None and api_used:
        model.add(sum(api_used.values()) <= max_api_budget)

    uncovered_vars: dict[str, cp_model.IntVar] = {}
    hard_missing_required: list[str] = []
    for tf in target_fields:
        group = by_target.get(tf.field_id, [])
        expr = sum(x[c.candidate_id] for c in group)
        if tf.required:
            if not group:
                hard_missing_required.append(tf.field_id)
            else:
                u = model.new_bool_var(f"uncovered_{tf.name}")
                uncovered_vars[tf.field_id] = u
                model.add(expr + u == 1)
        else:
            model.add(expr <= 1)

    for src_id, cap in (source_capacities or {}).items():
        usages = [x[c.candidate_id] for c in valid if src_id in c.source_field_ids]
        if usages:
            model.add(sum(usages) <= cap)

    for cid, reqs in (requires or {}).items():
        if cid in x:
            for req in reqs:
                if req in x:
                    model.add_implication(x[cid], x[req])
                else:
                    model.add(x[cid] == 0)

    for left, right in (excludes or []):
        if left in x and right in x:
            model.add(x[left] + x[right] <= 1)

    prev_set = previous_selection or set()
    obj_terms = []
    for c in valid:
        util = _candidate_utility(c, w)
        if c.candidate_id in prev_set:
            util += stability_bonus
        obj_terms.append(util * x[c.candidate_id])

    for u_var in uncovered_vars.values():
        # Strong penalty so CP-SAT covers all feasible required fields first
        obj_terms.append(-1_000_000 * u_var)

    for api_id, avar in api_used.items():
        api = api_index.get(api_id)
        lat = api.latency_ms if api else 40
        op_cost = round((api.cost_per_call if api else 0.001) * 1000)
        api_penalty = w.api_call + w.latency_ms * lat + w.operational_cost * op_cost
        obj_terms.append(-api_penalty * avar)

    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.max_time_in_seconds = max(0.1, timeout_ms / 1000.0)
    if prioritize_coverage:
        # Fix each optimum before moving on. A large utility must never buy one missing required field.
        for required in (True, False):
            terms = [
                x[c.candidate_id]
                for f in target_fields
                if f.required == required
                for c in by_target.get(f.field_id, [])
            ]
            if terms:
                model.maximize(sum(terms))
                code = solver.solve(model)
                if code != cp_model.OPTIMAL:
                    return OptimizationResult(
                        status="INFEASIBLE" if code == cp_model.INFEASIBLE else "UNKNOWN",
                        solver_status=solver.status_name(code),
                        missing_required_fields=[f.field_id for f in target_fields if f.required],
                    )
                model.add(sum(terms) == round(solver.objective_value))
    model.maximize(sum(obj_terms))
    status_code = solver.solve(model)

    if status_code not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return OptimizationResult(
            status="INFEASIBLE" if status_code == cp_model.INFEASIBLE else "UNKNOWN",
            solver_status=solver.status_name(status_code),
            missing_required_fields=[tf.field_id for tf in target_fields if tf.required],
            rejected_candidates=rejected,
            solve_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )

    selected: dict[str, MappingCandidate] = {}
    selected_ids: list[str] = []
    for c in valid:
        if solver.boolean_value(x[c.candidate_id]):
            selected[c.target_field_id] = c
            selected_ids.append(c.candidate_id)

    missing_req = sorted(
        hard_missing_required + [fid for fid, u in uncovered_vars.items() if solver.boolean_value(u)]
    )
    confirm_fields = sorted(
        c.target_field_id for c in selected.values() if c.requires_confirmation or c.dsl.op == "Require"
    )
    used_apis = sorted(api_id for api_id, avar in api_used.items() if solver.boolean_value(avar))

    if missing_req:
        opt_status: OptimizationStatus = "INFEASIBLE" if len(missing_req) == sum(1 for tf in target_fields if tf.required) else "PARTIAL"
    elif confirm_fields:
        opt_status = "NEEDS_CONFIRMATION"
    else:
        opt_status = "COMPLETE"

    res = OptimizationResult(
        status=opt_status,
        solver_status=solver.status_name(status_code),
        optimality_proof="NOT_CHECKED",
        objective_value=round(solver.objective_value),
        selected_candidate_ids=sorted(selected_ids),
        selected_mappings=selected,
        used_apis=used_apis,
        missing_required_fields=missing_req,
        confirmation_required_fields=confirm_fields,
        rejected_candidates=rejected,
        solve_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
    )
    # A proof against the relaxed set remains valid when pins or coverage constraints
    # attain that same upper bound. Otherwise the independent verifier reports UNKNOWN.
    if verify_with_z3 and status_code == cp_model.OPTIMAL:
        from .verifier import FormalVerifier

        proof_status = FormalVerifier(timeout_ms=2000).verify_cpsat_optimality(
            target_fields,
            valid,
            api_index,
            res,
            weights=w,
            source_capacities=source_capacities,
            requires=requires,
            excludes=excludes,
            previous_selection=previous_selection,
            stability_bonus=stability_bonus,
            max_api_budget=max_api_budget,
        )
        res = res.model_copy(update={"optimality_proof": proof_status})
    return res


def compute_cpsat_pareto_frontier(
    target_fields: list[FieldSpec],
    candidates: list[MappingCandidate],
    api_index: dict[str, ApiSpec],
    *,
    max_apis: int = 6,
    weights: OptimizationWeights | None = None,
) -> list[ParetoPoint]:
    """Enumerate exact ε-constraint CP-SAT Pareto frontier across API budgets 1..max_apis."""
    points: list[ParetoPoint] = []
    seen_keys: set[tuple[int, int, int]] = set()
    req_ids = {tf.field_id for tf in target_fields if tf.required}
    for budget in range(1, max_apis + 1):
        sol = optimize_mapping_cpsat(
            target_fields,
            candidates,
            api_index,
            weights=weights,
            max_api_budget=budget,
            verify_with_z3=True,
        )
        if sol.objective_value is None:
            continue
        mapped = {k: v for k, v in sol.selected_mappings.items() if v.dsl.op not in {"Reject", "Require"}}
        if points and len(mapped) <= points[-1].covered_fields:
            continue
        key = (len(sol.used_apis), len(mapped), sol.objective_value)
        if key in seen_keys:
            continue
        seen_keys.add(key)
        points.append(
            ParetoPoint(
                max_api_budget=budget,
                api_count=len(sol.used_apis),
                covered_fields=len(mapped),
                required_covered=len(req_ids & mapped.keys()),
                objective_value=sol.objective_value,
                used_apis=sol.used_apis,
                optimality_proof=sol.optimality_proof,
            )
        )
    return points


def brute_force_solve(
    target_fields: list[FieldSpec],
    candidates: list[MappingCandidate],
    api_index: dict[str, ApiSpec],
    *,
    weights: OptimizationWeights | None = None,
) -> OptimizationResult:
    """Exact brute-force enumeration over small instances (<= 18 valid candidates) to cross-check CP-SAT."""
    w = weights or OptimizationWeights()
    valid = [c for c in candidates if c.hard_valid and c.dsl.op != "Reject"]
    if len(valid) > 18:
        raise ValueError("brute_force_solve is restricted to <= 18 candidates")

    by_target: dict[str, list[MappingCandidate | None]] = {}
    for tf in target_fields:
        group: list[MappingCandidate | None] = [c for c in valid if c.target_field_id == tf.field_id]
        group.append(None)
        by_target[tf.field_id] = group

    ordered_targets = [tf.field_id for tf in target_fields]
    best_obj: int | None = None
    best_choice: tuple[MappingCandidate | None, ...] = ()

    for choice in itertools.product(*(by_target[fid] for fid in ordered_targets)):
        chosen = [c for c in choice if c is not None]
        chosen_targets = {c.target_field_id for c in chosen}
        missing_req = [tf.field_id for tf in target_fields if tf.required and tf.field_id not in chosen_targets]
        obj = sum(_candidate_utility(c, w) for c in chosen) - 1_000_000 * len(missing_req)
        used = {a for c in chosen for a in c.required_apis}
        for api_id in used:
            api = api_index.get(api_id)
            lat = api.latency_ms if api else 40
            op_cost = round((api.cost_per_call if api else 0.001) * 1000)
            obj -= w.api_call + w.latency_ms * lat + w.operational_cost * op_cost
        if best_obj is None or obj > best_obj:
            best_obj = obj
            best_choice = choice

    selected = {c.target_field_id: c for c in best_choice if c is not None}
    missing = sorted(tf.field_id for tf in target_fields if tf.required and tf.field_id not in selected)
    return OptimizationResult(
        status="PARTIAL" if missing else "COMPLETE",
        solver_status="BRUTE_FORCE_EXACT",
        objective_value=best_obj,
        selected_candidate_ids=sorted(c.candidate_id for c in selected.values()),
        selected_mappings=selected,
        used_apis=sorted({a for c in selected.values() for a in c.required_apis}),
        missing_required_fields=missing,
    )
