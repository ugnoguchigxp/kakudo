"""Reconcile locally supplied operation logs and labor records for three routes."""

from __future__ import annotations

import argparse
import json
import math
from datetime import date
from pathlib import Path
from statistics import median
from typing import Literal

from pydantic import Field, model_validator

from benchmarks.semantic_integration_quality import Digest, Record
from benchmarks.semantic_integration_routes import ROUTES
from kakudo.integration.contracts import fingerprint
from kakudo.integration.review import compare_cost_ranges
from kakudo.integration.topology import TopologyKind

CASES = {"normal", "master_update", "offline", "lost_ack"}


class Source(Record):
    reference: str = Field(min_length=1)
    start: date
    end: date
    observed_orders: int = Field(gt=0)

    @model_validator(mode="after")
    def period(self):
        if self.end < self.start:
            raise ValueError("Evidence period ends before it starts")
        return self


class Work(Source):
    owner: str = Field(min_length=1)
    category: Literal["existing_api", "shared_table", "new_api", "business_decision"]
    gap: str = Field(min_length=1)
    setup: tuple[float, float, float]
    monthly: tuple[float, float, float]


class Trial(Record):
    trial_id: str = Field(min_length=1)
    condition: Literal["normal", "master_update", "offline", "lost_ack"]
    input_digest: str = Field(pattern=Digest)
    final_digest: str = Field(pattern=Digest)
    orders: int = Field(gt=0)
    completed: int = Field(ge=0)
    window_ms: float = Field(gt=0)
    latency_ms: list[float]
    freshness_ms: list[float]
    affected: set[str] = Field(default_factory=set)
    pending: int = Field(ge=0)
    oldest_pending_ms: float | None = Field(default=None, ge=0)
    recovery_ms: float | None = Field(default=None, ge=0)
    final_pending: int = Field(ge=0)
    critical_errors: int = Field(ge=0)

    @model_validator(mode="after")
    def consistent(self):
        if (
            self.completed > self.orders
            or len(self.latency_ms) != self.completed
            or len(self.freshness_ms) != self.completed
            or any(not 0 <= t <= self.window_ms for t in self.latency_ms)
            or any(t < 0 or not math.isfinite(t) for t in self.freshness_ms)
            or (self.pending > 0) != (self.oldest_pending_ms is not None)
        ):
            raise ValueError("Run completion, timings and backlog counts are inconsistent")
        if self.condition in {"offline", "lost_ack"} and (
            not self.affected or not self.pending or self.recovery_ms is None
        ):
            raise ValueError("Outage and lost receipt runs require impact, backlog and recovery")
        return self


class Route(Record):
    id: TopologyKind
    source: Source
    required_passed: int = Field(ge=0)
    approvals: list[str]
    work: list[str]
    trials: list[Trial]


class Expected(Record):
    input_digest: str = Field(pattern=Digest)
    final_digest: str = Field(pattern=Digest)
    condition: Literal["normal", "master_update", "offline", "lost_ack"]
    orders: int = Field(gt=0)


class Operations(Record):
    kind: Literal["observed", "synthetic"]
    workload_ref: str = Field(min_length=1)
    rights_ref: str = Field(min_length=1)
    retry_ref: str = Field(min_length=1)
    rubric_ref: str = Field(min_length=1)
    reviewer: str = Field(min_length=1)
    required_count: int = Field(gt=0)
    max_latency_ms: int = Field(ge=0)
    max_freshness_ms: int = Field(ge=0)
    months: int = Field(ge=0)
    trials: dict[str, Expected]
    routes: list[Route]
    work: dict[str, Work]

    @model_validator(mode="after")
    def comparable(self):
        if len(self.routes) != len(ROUTES) or {r.id for r in self.routes} != ROUTES.keys():
            raise ValueError("All three distinct architectures are required")
        if {trial.condition for trial in self.trials.values()} != CASES:
            raise ValueError("Declare the same normal, refresh, outage and lost receipt trials for all routes")
        for route in self.routes:
            if (
                len(route.trials) != len(self.trials) or {r.trial_id for r in route.trials} != self.trials.keys()
                or route.required_passed > self.required_count
                or route.source.observed_orders != sum(r.orders for r in route.trials)
            ):
                raise ValueError(f"{route.id}: trial or required counts do not match")
            for run in route.trials:
                expected = self.trials[run.trial_id]
                if (run.input_digest, run.condition, run.orders) != (
                    expected.input_digest, expected.condition, expected.orders,
                ):
                    raise ValueError(f"{route.id}/{run.trial_id}: input conditions differ across architectures")
        return self


class CostCheck(Record):
    recommended: list[TopologyKind]
    hours: dict[TopologyKind, float]
    crossings: list[dict]


class Recalculation(Record):
    reviewer: str = Field(min_length=1)
    reference: str = Field(min_length=1)
    bands: dict[Literal["low", "central", "high"], CostCheck]


def compare_operations(evidence: Operations, check: Recalculation | None = None) -> dict:
    summaries = {}
    options = []
    operations_verified = True
    work = {
        key: {**task.model_dump(mode="json"), "source": task.reference}
        for key, task in evidence.work.items()
    }
    for route in evidence.routes:
        measured = {}
        reasons = []
        for condition in sorted(CASES):
            trials = [r for r in route.trials if r.condition == condition]
            times = sorted(t for r in trials for t in r.latency_ms)
            ages = [t for r in trials for t in r.freshness_ms]
            complete = sum(r.completed for r in trials)
            mismatches = [
                r.trial_id for r in trials if
                r.final_digest != evidence.trials[r.trial_id].final_digest or r.final_pending
                or r.critical_errors or r.completed != r.orders
            ]
            if mismatches:
                reasons.append(f"{condition}: 完了・残高・障害復旧の照合が不一致")
            measured[condition] = {
                "orders": sum(r.orders for r in trials), "completed": complete,
                "orders_per_second": complete * 1000 / sum(r.window_ms for r in trials),
                "p50_ms": median(times) if times else None,
                "p95_ms": times[math.ceil(0.95 * len(times)) - 1] if times else None,
                "freshness_max_ms": max(ages, default=None),
                "mismatches": mismatches,
            }
        result_verified = not reasons
        operations_verified &= result_verified and bool(route.work) and set(route.work) <= work.keys()
        if route.required_passed != evidence.required_count:
            reasons.append("必須項目不足")
        if not route.approvals or not all(ref.strip() for ref in route.approvals):
            reasons.append("承認根拠なし")
        freshness = [measured[c]["freshness_max_ms"] for c in ("normal", "master_update")]
        options.append({
            "id": route.id, "work": route.work, "blockers": reasons, "verified": result_verified,
            "latency_ms": measured["normal"]["p95_ms"] or 0,
            "age_ms": max(freshness) if all(age is not None for age in freshness) else None,
        })
        summaries[route.id] = {
            "measurements": measured,
            "source": route.source.model_dump(mode="json"),
            "trials": [{**r.model_dump(mode="json"), "affected": sorted(r.affected)} for r in route.trials],
        }
    comparison = compare_cost_ranges(
        options, work, evidence.months, evidence.max_latency_ms, evidence.max_freshness_ms,
    )
    computed = {
        k: {
            "recommended": sorted(v["recommended"]), "crossings": v["crossings"],
            "hours": {r["id"]: r["hours"] for r in v["options"] if not r["blockers"]},
        }
        for k, v in comparison.items() if k != "robust"
    }
    reviewed = evidence.kind == "observed" and operations_verified
    reproduced = None
    if check:
        if check.reviewer == evidence.reviewer:
            raise ValueError("The check needs a different reviewer")
        values = {
            key: {**value.model_dump(), "recommended": sorted(value.recommended)}
            for key, value in check.bands.items()
        }
        reproduced = computed == values
    return {
        "kind": evidence.kind, "routes": summaries, "work": work, "costs": comparison,
        "reviewer": evidence.reviewer, "calculation_digest": fingerprint(computed), "recalculation": computed,
        "independent_check": reproduced,
        "15": "needs_review" if reviewed else "evidence_required",
        "16": "needs_review" if reviewed and reproduced else "independent_check_required",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", nargs="?", type=Path)
    parser.add_argument("--schema", action="store_true")
    parser.add_argument("--check-schema", action="store_true")
    parser.add_argument("--check", type=Path, help="別担当による検算結果のJSON")
    args = parser.parse_args()
    if not args.schema and not args.check_schema and not args.input:
        parser.error("Specify an operations log or --schema")
    if args.check_schema:
        report = Recalculation.model_json_schema()
    elif args.schema:
        report = Operations.model_json_schema()
    else:
        evidence = Operations.model_validate_json(args.input.read_bytes())
        check = Recalculation.model_validate_json(args.check.read_bytes()) if args.check else None
        report = compare_operations(evidence, check)
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
