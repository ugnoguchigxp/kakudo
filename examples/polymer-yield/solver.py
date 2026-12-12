"""Exact optimization solvers for polymer-yield using OR-Tools CP-SAT and GLOP."""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ortools.linear_solver import pywraplp
from ortools.sat.python import cp_model


@dataclass(frozen=True)
class SequenceSolution:
    feasible: bool
    order: list[int]
    total_purge_g: float
    completion_min: float
    status: str


def solve_sequence_cpsat(
    jobs: list[dict[str, Any]],
    purge_matrix: dict[str, dict[str, float]],
    time_matrix: dict[str, dict[str, float]],
    initial_state: str,
    end_state: str | None = None,
    enforce_deadlines: bool = False,
) -> SequenceSolution:
    """Solve asymmetric sequence-dependent setup optimization via OR-Tools CP-SAT."""
    n = len(jobs)
    if n == 0:
        return SequenceSolution(True, [], 0.0, 0.0, "OPTIMAL")

    scale = 10  # 0.1g / 0.1min precision
    model = cp_model.CpModel()

    # Nodes: 0..n-1 are jobs, n is virtual depot (start = initial_state, end = end_state or 0 cost)
    depot = n
    arcs = []
    arc_vars: dict[tuple[int, int], cp_model.IntVar] = {}
    purge_terms = []

    def purge_cost(from_state: str, to_state: str) -> int:
        if from_state == to_state:
            return 0
        return int(round(float(purge_matrix.get(from_state, {}).get(to_state, 60.0)) * scale))

    def switch_time(from_state: str, to_state: str) -> int:
        if from_state == to_state:
            return 0
        return int(round(float(time_matrix.get(from_state, {}).get(to_state, 6.0)) * scale))

    for u in range(n + 1):
        for v in range(n + 1):
            if u == v:
                continue
            var = model.new_bool_var(f"x_{u}_{v}")
            arc_vars[(u, v)] = var
            arcs.append((u, v, var))

            if u == depot:
                c = purge_cost(initial_state, jobs[v]["stateKey"])
            elif v == depot:
                c = purge_cost(jobs[u]["stateKey"], end_state) if end_state else 0
            else:
                c = purge_cost(jobs[u]["stateKey"], jobs[v]["stateKey"])
            if c > 0:
                purge_terms.append(c * var)

    model.add_circuit(arcs)

    # Time tracking for precedence & deadlines (MTZ-style Big-M)
    durations = [int(round(float(j.get("durationMin", 60.0)) * scale)) for j in jobs]
    max_horizon = sum(durations) + (n + 1) * 300 * scale
    completion = [model.new_int_var(0, max_horizon, f"comp_{i}") for i in range(n)]

    for v in range(n):
        t0 = switch_time(initial_state, jobs[v]["stateKey"])
        model.add(completion[v] >= t0 + durations[v]).only_enforce_if(arc_vars[(depot, v)])

        if enforce_deadlines and jobs[v].get("dueMin") is not None:
            due = int(round(float(jobs[v]["dueMin"]) * scale))
            model.add(completion[v] <= due)

        for u in range(n):
            if u == v:
                continue
            tu = switch_time(jobs[u]["stateKey"], jobs[v]["stateKey"])
            model.add(completion[v] >= completion[u] + tu + durations[v]).only_enforce_if(arc_vars[(u, v)])

    makespan = model.new_int_var(0, max_horizon, "makespan")
    for u in range(n):
        end_t = switch_time(jobs[u]["stateKey"], end_state) if end_state else 0
        model.add(makespan >= completion[u] + end_t).only_enforce_if(arc_vars[(u, depot)])

    # Primary: minimize total purge; tiny tie-breaker on makespan
    model.minimize(sum(purge_terms) * 100 + makespan)

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = 5.0
    status = solver.solve(model)

    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return SequenceSolution(False, [], 0.0, 0.0, solver.status_name(status))

    # Reconstruct tour from depot
    next_map: dict[int, int] = {}
    for (u, v), var in arc_vars.items():
        if solver.value(var):
            next_map[u] = v

    order: list[int] = []
    cur = next_map[depot]
    while cur != depot:
        order.append(cur)
        cur = next_map[cur]

    total_purge = sum(solver.value(var) * (
        purge_cost(initial_state, jobs[v]["stateKey"]) if u == depot
        else (purge_cost(jobs[u]["stateKey"], end_state) if (v == depot and end_state)
              else (0 if v == depot else purge_cost(jobs[u]["stateKey"], jobs[v]["stateKey"])))
    ) for (u, v), var in arc_vars.items()) / scale

    return SequenceSolution(
        feasible=True,
        order=order,
        total_purge_g=round(total_purge, 2),
        completion_min=round(solver.value(makespan) / scale, 2),
        status=solver.status_name(status),
    )


def solve_blend_lp(
    products: list[dict[str, Any]],
    recycled_supply_g: float,
    recycled_cost_per_kg: float = 1100.0,
) -> dict[str, Any]:
    """Solve continuous recycled blend ratio optimization using OR-Tools GLOP LP."""
    solver = pywraplp.Solver.CreateSolver("GLOP")
    if solver is None:
        raise RuntimeError("GLOP solver unavailable")

    vars_recycled = []
    objective = solver.Objective()

    for idx, prod in enumerate(products):
        mass_g = max(0.0, float(prod["totalMassG"]))
        allow = bool(prod.get("allowRecycled", False))
        max_ratio = float(prod.get("maxFeasibleRatio", 0.0)) if allow else 0.0
        upper_g = mass_g * max(0.0, min(1.0, max_ratio))
        var = solver.NumVar(0.0, upper_g, f"recycled_{idx}")
        vars_recycled.append(var)

        virgin_cost = float(prod.get("virginCostPerKg", 2800.0))
        # Minimize cost = sum (mass_g - r_g)/1000 * virgin_cost + r_g/1000 * recycled_cost
        objective.SetCoefficient(var, (recycled_cost_per_kg - virgin_cost) / 1000.0)

    supply_ct = solver.Constraint(0.0, max(0.0, float(recycled_supply_g)), "recycled_supply")
    for var in vars_recycled:
        supply_ct.SetCoefficient(var, 1.0)

    objective.SetMinimization()
    status = solver.Solve()
    if status != pywraplp.Solver.OPTIMAL:
        return {"feasible": False, "products": [], "totalRecycledUsedG": 0.0}

    results = []
    total_recycled = 0.0
    total_cost = 0.0
    for prod, var in zip(products, vars_recycled, strict=True):
        mass_g = max(0.0, float(prod["totalMassG"]))
        rec_g = var.solution_value()
        vir_g = max(0.0, mass_g - rec_g)
        v_cost = float(prod.get("virginCostPerKg", 2800.0))
        total_recycled += rec_g
        total_cost += (vir_g / 1000.0) * v_cost + (rec_g / 1000.0) * recycled_cost_per_kg
        results.append(
            {
                "id": prod["id"],
                "assignedRatio": round(rec_g / mass_g, 4) if mass_g > 0 else 0.0,
                "recycledUsedG": round(rec_g, 2),
                "virginUsedG": round(vir_g, 2),
            }
        )

    return {
        "feasible": True,
        "totalRecycledUsedG": round(total_recycled, 2),
        "optimizedMaterialCostYen": round(total_cost, 1),
        "products": results,
    }


def solve_spool_mip(
    jobs: list[dict[str, Any]],
    spools: list[dict[str, Any]],
    printers: list[dict[str, Any]],
) -> dict[str, Any]:
    """Solve single-spool assignment for non-mid-swap printers and pool feasibility via CP-SAT."""
    model = cp_model.CpModel()
    printer_map = {p["id"]: p for p in printers}
    scale = 10

    assign_vars: dict[tuple[int, int], cp_model.IntVar] = {}
    for j_idx, job in enumerate(jobs):
        printer = printer_map.get(job["printerId"], {"canMidSwap": False})
        req = int(round(float(job["requiredG"]) * scale))
        eligible_spools = []
        for s_idx, sp in enumerate(spools):
            if sp["resin"] != job["resin"] or sp["color"] != job["color"]:
                continue
            if sp.get("compatiblePrinters") and job["printerId"] not in sp["compatiblePrinters"]:
                continue
            rem = int(round(float(sp["remainingG"]) * scale))
            if not printer.get("canMidSwap", False) and rem < req:
                continue
            var = model.new_bool_var(f"use_{j_idx}_{s_idx}")
            assign_vars[(j_idx, s_idx)] = var
            eligible_spools.append((s_idx, var, rem))

        if not eligible_spools:
            return {"feasible": False, "reason": f"Job {job['id']} has no valid spool"}

        if not printer.get("canMidSwap", False):
            model.add(sum(v for _, v, _ in eligible_spools) == 1)
        else:
            model.add(sum(v * rem for _, v, rem in eligible_spools) >= req)

    for s_idx, sp in enumerate(spools):
        rem = int(round(float(sp["remainingG"]) * scale))
        used_terms = [
            assign_vars[(j_idx, s_idx)] * int(round(float(jobs[j_idx]["requiredG"]) * scale))
            for j_idx in range(len(jobs))
            if (j_idx, s_idx) in assign_vars
        ]
        if used_terms:
            # For single-spool jobs, capacity cannot exceed remainingG
            single_terms = [
                assign_vars[(j_idx, s_idx)] * int(round(float(jobs[j_idx]["requiredG"]) * scale))
                for j_idx in range(len(jobs))
                if (j_idx, s_idx) in assign_vars and not printer_map.get(jobs[j_idx]["printerId"], {}).get("canMidSwap", False)
            ]
            if single_terms:
                model.add(sum(single_terms) <= rem)

    # Prefer smaller remaining spools first (remnant consumption)
    model.minimize(
        sum(
            var * int(round(float(spools[s_idx]["remainingG"])))
            for (_, s_idx), var in assign_vars.items()
        )
    )

    solver = cp_model.CpSolver()
    status = solver.solve(model)
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return {"feasible": False, "reason": solver.status_name(status)}

    assignments = []
    for j_idx, job in enumerate(jobs):
        chosen = [
            spools[s_idx]["id"]
            for s_idx in range(len(spools))
            if (j_idx, s_idx) in assign_vars and solver.value(assign_vars[(j_idx, s_idx)])
        ]
        assignments.append({"jobId": job["id"], "spools": chosen})
    return {"feasible": True, "status": solver.status_name(status), "assignments": assignments}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Input JSON scenario file")
    args = parser.parse_args()
    data = json.loads(args.input.read_text(encoding="utf-8"))
    seq = solve_sequence_cpsat(
        data["jobs"],
        data["purgeMatrix"],
        data["timeMatrix"],
        data.get("initialState", "PLA:white"),
        data.get("endState"),
        bool(data.get("enforceDeadlines", False)),
    )
    print(json.dumps(seq.__dict__, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
