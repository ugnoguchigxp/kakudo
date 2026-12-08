"""Replay the synthetic acceptance cases and record end-to-end cost and runtime."""

from __future__ import annotations

import argparse
import json
import platform
import resource
import subprocess
import sys
from pathlib import Path
from time import monotonic

from kakudo.manufacturing_logistics.planner import plan
from kakudo.manufacturing_logistics.samples import sample
from kakudo.manufacturing_logistics.verification import verify_result


CASES = {"delayed": "OPTIMAL", "empty-short": "INFEASIBLE", "due-short": "INFEASIBLE",
         "benchmark": "OPTIMAL", "time-limit": "UNKNOWN"}


def measure(case: str, seed: int) -> dict:
    scenario = sample("delayed" if case == "time-limit" else case, seed)
    started = monotonic()
    result = plan(scenario, time_limit=0 if case == "time-limit" else 4, alternatives_limit=0)
    receipt = verify_result(scenario, result)
    elapsed = monotonic() - started
    proposal = result["proposal"]
    if proposal["status"] != CASES[case] or receipt["status"] != "PASS":
        raise RuntimeError(f"{case}: {proposal['status']} / {receipt}")
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    peak_bytes = rss if sys.platform == "darwin" else rss * 1024
    return {"case": case, "seed": seed, "sites": len(scenario.sites), "vehicles": len(scenario.vehicles),
            "lots": len(scenario.lots), "registered_trips": len(scenario.trips), "candidates": proposal["candidate_count"],
            "status": proposal["status"], "cost_yen": proposal["cost_yen"], "lower_bound_yen": proposal["lower_bound_yen"],
            "solve_seconds": proposal["elapsed_seconds"], "plan_and_verify_seconds": round(elapsed, 6),
            "peak_rss_bytes": peak_bytes, "verification": receipt, "solver": result["solver"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=CASES)
    parser.add_argument("--seed", type=int, default=1508)
    args = parser.parse_args()
    if args.case:
        output = measure(args.case, args.seed)
    else:
        entries = [json.loads(subprocess.check_output([sys.executable, str(Path(__file__)), "--case", case,
                                                       "--seed", str(args.seed)], text=True)) for case in CASES]
        output = {"system": platform.platform(), "cpu": platform.machine(), "python": platform.python_version(), "cases": entries}
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
