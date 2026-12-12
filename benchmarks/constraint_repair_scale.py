"""Measure constraint repair on synthetic requirement sets with planted conflicts of known cost."""

from __future__ import annotations

import argparse
import json
import platform
import random
import sys
from collections import defaultdict
from functools import wraps
from importlib.metadata import version
from time import perf_counter

try:
    import resource
except ImportError:
    resource = None

from importlib import import_module

from kakudo.constraint_repair.cpsat import Checker, HittingSets
from kakudo.constraint_repair.models import ConstraintProblem
from kakudo.constraint_repair.z3check import Z3Check

diagnose_module = import_module("kakudo.constraint_repair.diagnose")


def generate(size: int, seed: int) -> tuple[dict, dict]:
    """Return a constraint document and what is known about its conflicts.

    Planted structures use disjoint variables, so the cheapest repair is the sum of
    each structure's cheapest repair. One structure is planted per 30 requirements.
    """
    rng = random.Random(seed)
    variables, requirements = [], []
    known = {"pairs": 0, "overlapping": 0, "triples": 0, "conflicts": 0, "cheapest_cost": 0}

    def variable(name: str, high: int = 1000) -> str:
        variables.append({"id": name, "unit": "件", "min": 0, "max": high})
        return name

    def add(id_: str, cls: str, var: str, operator: str, value: int, **extra) -> None:
        requirements.append({"id": id_, "statement": f"合成要件 {id_}", "class": cls,
                             "bound": {"variable": var, "operator": operator, "value": value}, **extra})

    def capacity(id_: str, names: list[str], limit: int) -> None:
        requirements.append({"id": id_, "statement": f"合成容量 {id_}", "class": "hard",
                             "relation": {"left": [{"coef": 1, "vars": [name]} for name in names], "operator": "<=",
                                          "right": [{"coef": limit}]}})

    structures = max(1, size // 30)
    for index in range(structures):
        kind = index % 3
        prefix = f"S{index:04d}"
        if kind == 0:
            x = variable(f"{prefix}_x")
            gap, unit_cost = rng.randint(1, 50), rng.randint(1, 20) * 1000
            add(f"{prefix}-LIMIT", "relaxable", x, "<=", 100, relax={"limit": 1000, "cost_per_unit": unit_cost})
            add(f"{prefix}-NEED", "hard", x, ">=", 100 + gap)
            known["pairs"] += 1
            known["conflicts"] += 1
            known["cheapest_cost"] += gap * unit_cost
        elif kind == 1:
            a, b, c = (variable(f"{prefix}_{name}", 20) for name in "abc")
            costs = [rng.randint(1, 20) * 100000 for _ in range(3)]
            add(f"{prefix}-A", "relaxable", a, ">=", 7, relax={"limit": 5, "fixed_cost": costs[0]})
            add(f"{prefix}-B", "relaxable", b, ">=", 5, relax={"limit": 3, "fixed_cost": costs[1]})
            add(f"{prefix}-C", "relaxable", c, ">=", 5, relax={"limit": 3, "fixed_cost": costs[2]})
            capacity(f"{prefix}-CAP1", [a, b], 10)
            capacity(f"{prefix}-CAP2", [a, c], 10)
            known["overlapping"] += 1
            known["conflicts"] += 2
            known["cheapest_cost"] += min(costs[0], costs[1] + costs[2])
        else:
            names = [variable(f"{prefix}_{name}", 20) for name in "xyz"]
            costs = [rng.randint(1, 20) * 10000 for _ in range(3)]
            for name, cost in zip(names, costs, strict=True):
                add(f"{prefix}-{name[-1].upper()}", "relaxable", name, ">=", 4, relax={"limit": 0, "fixed_cost": cost})
            capacity(f"{prefix}-CAP", names, 10)
            known["triples"] += 1
            known["conflicts"] += 1
            known["cheapest_cost"] += min(costs)

    filler = 0
    while len(requirements) < size:
        var = variable(f"F{filler:05d}")
        low = rng.randint(0, 400)
        if filler % 2 == 0:
            add(f"F{filler:05d}-LOW", "hard", var, ">=", low)
        else:
            add(f"F{filler:05d}-HIGH", "soft", var, "<=", low + rng.randint(0, 500), remove_cost=rng.randint(1, 100) * 1000)
        filler += 1
    document = {"version": 1, "title": f"合成要件 {size} 件", "cost_unit": "円",
                "variables": variables, "requirements": requirements}
    return document, known


def timed(totals: dict, counts: dict, name: str, function):
    @wraps(function)
    def wrapper(*args, **kwargs):
        start = perf_counter()
        try:
            return function(*args, **kwargs)
        finally:
            totals[name] += perf_counter() - start
            counts[name] += 1
    return wrapper


def measure(size: int, seed: int, time_limit_ms: int) -> dict:
    document, known = generate(size, seed)
    start = perf_counter()
    problem = ConstraintProblem.model_validate(document)
    load_seconds = perf_counter() - start

    totals, counts = defaultdict(float), defaultdict(int)
    originals = {
        (Checker, "core"): Checker.core,
        (Z3Check, "check"): Z3Check.check,
        (HittingSets, "__call__"): HittingSets.__call__,
        (diagnose_module, "cheapest_repair"): diagnose_module.cheapest_repair,
    }
    names = {Checker: "cp_sat_checks", Z3Check: "z3_checks", HittingSets: "hitting_set"}
    try:
        for (owner, attribute), function in originals.items():
            name = names.get(owner, attribute)
            setattr(owner, attribute, timed(totals, counts, name, function))
        start = perf_counter()
        report = diagnose_module.diagnose(problem, time_limit_ms=time_limit_ms,
                                          max_conflicts=known["conflicts"] + 10, alternatives=3)
        total_seconds = perf_counter() - start
    finally:
        for (owner, attribute), function in originals.items():
            setattr(owner, attribute, function)

    repair = report["repair"] or {}
    return {
        "requirements": len(problem.requirements), "variables": len(problem.variables), "seed": seed,
        "planted": known, "status": report["status"], "stopped": report["limits"]["stopped"],
        "conflicts_found": len(report["conflicts"]), "conflicts_complete": report["conflicts_complete"],
        "conflicts_proven": sum(item["proof"] == "UNSAT" for item in report["conflicts"]),
        "repair_status": repair.get("status"), "repair_cost": repair.get("cost"),
        "cost_gap_from_known": None if repair.get("cost") is None else repair["cost"] - known["cheapest_cost"],
        "changes": repair.get("change_count"), "alternatives": len(report["alternatives"]),
        "single_changes": len(report["single_changes"]),
        "seconds": {"load": round(load_seconds, 3), "total": round(total_seconds, 3),
                    **{name: round(value, 3) for name, value in sorted(totals.items())}},
        "calls": dict(sorted(counts.items())),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[300, 3000])
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--time-limit-ms", type=int, default=600_000)
    args = parser.parse_args()
    results = [measure(size, args.seed, args.time_limit_ms) for size in args.sizes]
    environment = {
        "python": platform.python_version(), "platform": platform.platform(), "machine": platform.machine(),
        "ortools": version("ortools"), "z3-solver": version("z3-solver"),
    }
    if resource is not None:
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        environment["peak_rss_mib"] = round(peak / (1024 * 1024 if sys.platform == "darwin" else 1024), 1)
    print(json.dumps({"environment": environment, "results": results}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
