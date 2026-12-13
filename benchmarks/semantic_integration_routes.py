"""Run the same virtual order on three separately optimized architectures."""

import argparse
from collections.abc import Callable
import json
import math
import time
from pathlib import Path
from statistics import median

from kakudo.integration import (
    MultiSystemOrchestrator,
    RuriSnapshotProvider,
    default_four_system_direct_links,
    default_four_system_hub_links,
    default_four_system_hybrid_links,
    load_middleware_catalog,
    load_openapi_system,
    optimize_topology_cpsat,
)
from kakudo.integration.contracts import fingerprint
from kakudo.integration.topology import TopologyKind

ROOT = Path(__file__).resolve().parents[1] / "examples/semantic-integration"
CASES = ("normal", "duplicate", "lost_ack", "offline", "stale", "master_update")
ROUTES: dict[TopologyKind, Callable] = {
    "direct_mesh": default_four_system_direct_links,
    "canonical_hub_outbox": default_four_system_hub_links,
    "hybrid_hub": default_four_system_hybrid_links,
}


def plans():
    specs = ROOT / "specs"
    catalog = load_middleware_catalog(specs / "middleware-hub-v1.yaml")
    systems = {}
    for name in ("a-erp", "b-wms", "c-tms", "d-billing"):
        system = load_openapi_system(
            specs / f"system-{name}-v1.openapi.yaml", specs / f"system-{name}-v1.semantics.yaml"
        )
        systems[system.system_id] = system
    snapshot = RuriSnapshotProvider(ROOT / "benchmark/ruri-snapshot.json")
    # What-if input for every architecture. Never mutate or certify the demo catalog.
    sample = catalog.model_copy(deep=True)
    for table in sample.conversion_tables:
        table.availability = "existing"
        table.approved = True
    for name, links in ROUTES.items():
        systems_in_use = dict(systems)
        if name != "direct_mesh":
            systems_in_use[sample.hub_id] = sample.to_hub_system_spec()
        plan = optimize_topology_cpsat(systems_in_use, links(), sample, topology=name, ruri=snapshot)
        yield name, plan, sample


def trial(plan, catalog, case):
    orch = MultiSystemOrchestrator(catalog, design=plan)
    clock = time.perf_counter_ns
    queued = {}

    def pending(snapshot):
        return [
            (row["event_id"], row["subscriber"])
            for row in snapshot["outbox_events"] if row["status"] == "PENDING"
        ]

    def outstanding_age(now, backlog):
        return (now - min(queued[item] for item in backlog)) / 1e6 if backlog else None

    try:
        with orch._open_hub() as hub:
            enqueue = hub.enqueue_outbox

            def record_enqueue(**kwargs):
                subscribers = enqueue(**kwargs)
                for subscriber in subscribers:
                    queued[kwargs["event_id"], subscriber] = clock()
                return subscribers

            hub.enqueue_outbox = record_enqueue
        send = orch.sys_c.create_dispatch
        failed_at = None
        if case in {"lost_ack", "offline"}:

            def lose(*args, **kwargs):
                nonlocal failed_at
                failed_at = clock()
                if case == "offline":
                    raise ConnectionError("OFFLINE")
                send(*args, **kwargs)
                raise TimeoutError("ACK_LOST")

            orch.sys_c.create_dispatch = lose
        start = clock()
        if case == "master_update":
            orch.sys_a.uom_conversions["ITM-1001"]["pieces_per_box"] = 11
        run = orch.execute_end_to_end(scenario="stale_conversion_table" if case == "stale" else "none")
        initial_finish = clock()
        backlog = pending(run.db_snapshots)
        initial_error = run.error
        initial_counts = [
            len(orch.sys_b.outbound_orders),
            len(orch.sys_c.dispatches),
            len(orch.sys_d.journals),
        ]
        retry_at = None
        if case in {"lost_ack", "offline", "duplicate", "master_update"}:
            orch.sys_c.create_dispatch = send
            retry_at = clock()
            if case == "master_update":
                with orch._open_hub() as hub:
                    hub.overwrite_table_entry("mw_tbl_uom_pack_cache", "ITM-1001", "11")
            run = orch.execute_end_to_end()
        finish = clock()
        elapsed = (finish - start) / 1e6
        counts = [len(orch.sys_b.outbound_orders), len(orch.sys_c.dispatches), len(orch.sys_d.journals)]
        remaining = sum(r["status"] != "DELIVERED" for r in run.db_snapshots["outbox_events"])
        expected_pcs = 45 if case == "master_update" else 48
        actual_pcs = sum(row["allocated_pcs"] for row in orch.sys_b.balances.values())
        ok = run.success and counts == [1, 1, 1] and remaining == 0 and actual_pcs == expected_pcs
        if case == "stale":
            ok = not run.success and "STALE_CONVERSION_TABLE" in str(run.error) and not any(counts)
        if case == "lost_ack":
            ok &= "ACK_LOST" in str(initial_error) and len(backlog) == 2 and initial_counts == [1, 1, 0]
        if case == "offline":
            ok &= "OFFLINE" in str(initial_error) and len(backlog) == 2 and initial_counts == [1, 0, 0]
        if case == "master_update":
            ok &= "STALE_CONVERSION_TABLE" in str(initial_error) and initial_counts == [0, 0, 0]
        return {
            "case": case,
            "ms": round(elapsed, 3),
            "pass": ok,
            "error": run.error,
            "before_retry": initial_error,
            "completed_orders": int(run.success),
            "backlog": len(backlog),
            "waiting": [subscriber for _, subscriber in backlog],
            "oldest_pending_ms": outstanding_age(initial_finish, backlog),
            "oldest_pending_at_recovery_ms": outstanding_age(retry_at, backlog) if retry_at else None,
            "after_retry": remaining,
            "initial_updates": initial_counts,
            "recovery_ms": (finish - retry_at) / 1e6 if retry_at else None,
            "unconfirmed_ms": round((finish - failed_at) / 1e6, 3) if failed_at else None,
            "freshness_ms": elapsed if run.success and case in {"normal", "master_update"} else None,
            "updates": counts,
            "allocated_pcs": actual_pcs,
            "balances": orch.sys_b.balances,
            "journal_pcs": sum(row["ordered_total_pcs"] for row in orch.sys_d.journals.values()),
            "journal_amount_jpy": sum(row["merchandise_amount_jpy"] for row in orch.sys_d.journals.values()),
            "outcome": fingerprint([orch.sys_b.balances, orch.sys_c.dispatches, orch.sys_d.journals]),
            "staged": len(run.db_snapshots["canonical_orders"]),
        }
    finally:
        orch.close()


def measure(n):
    if not 1 <= n <= 1000:
        raise ValueError("n must be 1..1000")
    report = {
        "synthetic": True,
        "assumption": "All mapping tables supplied locally for all three routes. No approval or real cost data.",
        "workload": {
            "order": "ORD-2026-0001", "lines_per_order": 2, "parallelism": 1, "orders_per_run": 1,
            "runs_per_case": n, "attempt_limit": 3, "retry": "immediate after simulated recovery",
        },
        "routes": {},
    }
    for name, plan, catalog in plans():
        rows = [
            {**trial(plan, catalog, case), "trial": i}
            for i in range(n)
            for case in CASES
        ]
        by_case = {case: summarize([row for row in rows if row["case"] == case]) for case in CASES}
        report["routes"][name] = {
            "design_id": plan.signature(),
            "estimated_latency_ms": plan.metrics.estimated_e2e_latency_ms,
            "estimated_setup_hours": plan.metrics.setup_cost_hours,
            "estimated_monthly_hours": plan.metrics.monthly_maintenance_hours,
            "p50_ms": by_case["normal"]["p50_ms"],
            "p95_ms": by_case["normal"]["p95_ms"],
            "by_case": by_case,
            "raw": rows,
        }
    report["equivalent"] = all(
        len({r["outcome"] for r in group}) == 1 and all(r["pass"] for r in group)
        for group in zip(*(v["raw"] for v in report["routes"].values()), strict=True)
    )
    return report


def summarize(rows: list[dict]) -> dict:
    times = sorted(row["ms"] for row in rows)
    freshness = sorted(row["freshness_ms"] for row in rows if row["freshness_ms"] is not None)
    recovery = [row["recovery_ms"] for row in rows if row["recovery_ms"] is not None]
    complete = sum(row["completed_orders"] for row in rows)
    return {
        "trials": len(rows), "completed_orders": complete, "pass": sum(row["pass"] for row in rows),
        "p50_ms": median(times), "p95_ms": times[math.ceil(0.95 * len(rows)) - 1],
        "orders_per_second": 1000 * complete / sum(times) if sum(times) else None,
        "freshness_p95_ms": freshness[math.ceil(0.95 * len(freshness)) - 1] if freshness else None,
        "pending_max": max(row["backlog"] for row in rows),
        "recovery_p50_ms": median(recovery) if recovery else None,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("-n", type=int, default=20)
    args = parser.parse_args()
    result = measure(args.n)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    if not result["equivalent"]:
        raise SystemExit("Results differ or an invariant failed")
