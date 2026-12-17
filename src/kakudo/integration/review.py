"""Policy, calibration and auditable field decisions shared by every integration link."""

from __future__ import annotations

from collections import defaultdict
from fractions import Fraction
from math import isfinite, sqrt
from typing import Any, Literal

from pydantic import Field, model_validator

from .candidates import MappingCandidate
from .contracts import fingerprint
from .dsl import DslNode
from .schema import FieldSpec, IntegrationModel

Mode = Literal["coverage", "balanced", "precision"]
THRESHOLDS: dict[Mode, int] = {"coverage": 90, "balanced": 95, "precision": 99}
REVIEW_RULES = "if-review-v1"
MIN_CALIBRATION_FAMILIES = 5
MIN_CALIBRATION_TARGETS = 100


class SelectionPolicy(IntegrationModel):
    mode: Mode = "balanced"
    minimum_pct: float | None = Field(default=None, ge=0, le=100)
    margin_pct: float = Field(default=2, ge=0, le=100)
    max_api_budget: int | None = Field(default=None, ge=0)
    pins: dict[str, str] = Field(default_factory=dict)
    exclude: set[str] = Field(default_factory=set)

    @property
    def threshold(self) -> float:
        return THRESHOLDS[self.mode] if self.minimum_pct is None else self.minimum_pct


class Approval(IntegrationModel):
    design_id: str | None = None
    link_id: str | None = None
    target: str
    candidate_id: str
    revision: str
    reviewer: str = Field(min_length=1)
    evidence: str = Field(min_length=1)
    timestamp: str
    revoked: bool = False
    answer: str = Field(min_length=1)


def _truncation_question(node: DslNode) -> str | None:
    if node.op == "Cast" and node.target_type == "string" and node.max_length is not None and node.rounding != "exact":
        return f"最大{node.max_length}文字を超えると末尾が欠けます。業務上、省略してよいか確認してください。"
    for child in node.args:
        if question := _truncation_question(child):
            return question
    return None


def revision(c: MappingCandidate, basis: str) -> str:
    parts = [basis, c.target_field_id, c.candidate_id, c.source_field_ids, c.dsl.model_dump(mode="json"), c.required_apis]
    # Invalidate approvals made before the risk was disclosed, only for affected expressions.
    if question := _truncation_question(c.dsl):
        parts.append(question)
    return fingerprint(parts)


def calibration_group(c: MappingCandidate, rank: int, gap: int | None) -> str:
    return fingerprint(
        [
            c.proposed_by,
            c.pattern,
            c.dsl.op,
            c.semantic_score // 500,
            min(rank, 4),
            None if gap is None else min(gap // 200, 5),
        ]
    )


class Observation(IntegrationModel):
    family: str = Field(min_length=1)
    target: str = Field(min_length=1)
    group: str
    correct: bool


class Calibration(IntegrationModel):
    version: str
    generator: str
    rules: str = REVIEW_RULES
    observations: list[Observation]

    @model_validator(mode="after")
    def unique_labels(self):
        seen = {}
        for obs in self.observations:
            key = (obs.family, obs.target, obs.group)
            if key in seen and seen[key] != obs.correct:
                raise ValueError("Conflicting calibration labels")
            seen[key] = obs.correct
        return self

    def estimate(self, group: str, *, generator: str, family: str) -> dict:
        if generator != self.generator or self.rules != REVIEW_RULES:
            return {"pct": None, "reason": "校正版が異なる"}
        data = {(o.family, o.target): o.correct for o in self.observations if o.group == group and o.family != family}
        n = len(data)
        hits = sum(data.values())
        families = len({key[0] for key in data})
        evidence = {
            "hits": hits, "n": n, "families": families, "version": self.version,
            "generator": self.generator, "rules": self.rules, "pct": None,
            "families_missing": max(0, MIN_CALIBRATION_FAMILIES - families),
            "targets_missing": max(0, MIN_CALIBRATION_TARGETS - n),
        }
        if evidence["targets_missing"] or evidence["families_missing"]:
            return {**evidence, "reason": "校正用の正解例が不足"}
        # Wilson interval for the observed proportion, not an LLM self-rating.
        z = 1.959963984540054
        p = hits / n
        denom = 1 + z * z / n
        center = (p + z * z / (2 * n)) / denom
        half = z * sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
        return {
            **evidence,
            "pct": 100 * hits / n,
            "interval": [max(0, 100 * (center - half)), min(100, 100 * (center + half))],
        }


def confidence_value(evidence: dict) -> Fraction | None:
    if evidence["pct"] is None:
        return None
    if "hits" in evidence and "n" in evidence:
        return Fraction(100 * evidence["hits"], evidence["n"])
    return Fraction(str(evidence["pct"]))


def assess_candidates(
    fields: list[FieldSpec],
    candidates: list[MappingCandidate],
    policy: SelectionPolicy,
    *,
    basis: str | dict[str, str],
    generator: str,
    family: str,
    calibration: Calibration | None = None,
    approvals: list[Approval] | None = None,
    preview: bool = False,
) -> tuple[list[MappingCandidate], dict]:
    """Only a valid signed-off choice or a calibrated, unambiguous candidate can count."""
    if set(policy.pins) - {f.field_id for f in fields}:
        raise ValueError("Unknown field pin")
    groups = defaultdict(list)
    for c in candidates:
        groups[c.target_field_id].append(c)
    accepted = {a.target: a for a in approvals or []}
    eligible = []
    reviews = {}
    estimates = {}
    for f in fields:
        rows = []
        seen = set()
        ranked = sorted(groups[f.field_id], key=lambda c: (not c.hard_valid, -c.semantic_score, c.candidate_id))
        for c in ranked:
            identity = fingerprint([c.source_field_ids, c.dsl.model_dump(mode="json"), c.required_apis])
            if identity in seen:
                continue
            seen.add(identity)
            blocked = not c.hard_valid or c.dsl.op in {"Reject", "Require"} or c.candidate_id in policy.exclude
            loss = _truncation_question(c.dsl)
            rows.append(
                {
                    "candidate_id": c.candidate_id,
                    "revision": revision(c, basis if isinstance(basis, str) else basis[c.candidate_id]),
                    "score": c.semantic_score / 100,
                    "scoring": (
                        "retrieval"
                        if c.retrieval_points is not None
                        else "fixed"
                        if c.proposed_by != "synthesizer" and c.semantic_score == 7500
                        else "rule"
                    ),
                    "base_score": c.retrieval_points / 100 if c.retrieval_points is not None else None,
                    "adjustment": (c.semantic_score - c.retrieval_points) / 100
                    if c.retrieval_points is not None
                    else None,
                    "origin": c.proposed_by,
                    "sources": c.source_field_ids,
                    "apis": c.required_apis,
                    "operation": c.dsl.op,
                    "formula": c.dsl.model_dump(mode="json", exclude_none=True),
                    "rationale": c.rationale,
                    "question": " ".join(filter(None, [c.question_text, loss])) if loss else c.question_text,
                    "contact": c.question_contact or ("業務仕様責任者" if loss else None),
                    "confirmation": c.requires_confirmation or c.certainty == "unconfirmed" or bool(loss),
                    "status": "excluded" if blocked else "review",
                    "reason": c.rejection_reason or ("選択不可" if blocked else ""),
                    "confidence": {"pct": None},
                    "_candidate": c,
                }
            )
        active = [r for r in rows if r["status"] != "excluded"]
        for index, r in enumerate(active):
            other = active[1 if index == 0 else 0] if len(active) > 1 else None
            gap = abs(r["_candidate"].semantic_score - other["_candidate"].semantic_score) if other else None
            group = calibration_group(r["_candidate"], index + 1, gap)
            r["group"] = group
            r["score_gap"] = (
                gap / 100
                if (
                    other
                    and gap is not None
                    and r["origin"] == other["origin"]
                    and r["scoring"] == other["scoring"] != "fixed"
                    and r["operation"] == other["operation"]
                )
                else None
            )
            if calibration:
                if group not in estimates:
                    estimates[group] = calibration.estimate(group, generator=generator, family=family)
                r["confidence"] = estimates[group]
            else:
                r["confidence"] = {"pct": None, "reason": "未校正"}
        scores = {r["candidate_id"]: confidence_value(r["confidence"]) for r in active}
        values = sorted((score for score in scores.values() if score is not None), reverse=True)
        margin = values[0] - values[1] if len(values) > 1 else None
        sign = accepted.get(f.field_id)
        manual = next(
            (
                r
                for r in active
                if sign
                and not sign.revoked
                and sign.reviewer.strip()
                and sign.evidence.strip()
                and r["candidate_id"] == sign.candidate_id
                and r["revision"] == sign.revision
            ),
            None,
        )
        pin = policy.pins.get(f.field_id)
        if pin and not any(r["candidate_id"] == pin for r in active):
            raise ValueError(f"Invalid pinned candidate for {f.field_id}")
        for row in active:
            c = row["_candidate"]
            pct = scores[row["candidate_id"]]
            if pin and pin != c.candidate_id:
                row["reason"] = "他の候補を試算中"
                continue
            if manual is row:
                row.update(status="confirmed", reason="担当者確認済み")
                eligible.append(c.model_copy(update={"requires_confirmation": False, "certainty": "spec_fact"}))
                continue
            if manual and not pin:
                row["reason"] = "別候補を確認済み"
                continue
            if row["confirmation"]:
                row["reason"] = "業務ルールの承認待ち"
            elif pct is None:
                row["reason"] = row["confidence"]["reason"]
            elif len(values) != len(active):
                row["reason"] = "競合候補が未校正"
            elif margin is not None and (margin == 0 or margin < Fraction(str(policy.margin_pct))):
                row["reason"] = "次点と僅差"
            elif pct != values[0]:
                row["reason"] = "上位候補あり"
            elif pct < Fraction(str(policy.threshold)):
                row["reason"] = "確信度が下限未満"
            else:
                row.update(status="automatic", reason="自動選択の条件を満たす")
                eligible.append(c)
                continue
            if preview:
                eligible.append(c.model_copy(update={"requires_confirmation": True}))
        for r in rows:
            r.pop("_candidate")
        reviews[f.field_id] = {
            "required": f.required,
            "name": f.name,
            "candidates": rows,
            "margin_pct": float(margin) if margin is not None else None,
            "stale": bool(sign and not sign.revoked and not manual),
        }
    return eligible, reviews


def summarize_review(reviews: dict, selected: dict[str, MappingCandidate]) -> dict:
    counts = {"required": 0, "covered": 0, "optional": 0, "review": 0, "none": 0, "automatic": 0, "confirmed": 0}
    for fid, field in reviews.items():
        counts["required"] += int(field["required"])
        choice = selected.get(fid)
        active = [r for r in field["candidates"] if r["status"] != "excluded"]
        row = next((r for r in active if choice and r["candidate_id"] == choice.candidate_id), None)
        status = row["status"] if row else ("review" if active else "none")
        field.update(selected_id=row["candidate_id"] if row else None, status=status)
        counts[status] += 1
        if status in {"confirmed", "automatic"}:
            counts["covered" if field["required"] else "optional"] += 1
    return counts


def compare_costs(options: list[dict], months: int = 12, limit_ms: int | None = None) -> dict:
    if months < 0 or (limit_ms is not None and limit_ms < 0):
        raise ValueError("Negative duration or latency limit")
    rows = []
    for option in options:
        reasons = list(option.get("blockers", []))
        if limit_ms is not None and option["latency_ms"] > limit_ms:
            reasons.append("許容時間超過")
        rows.append({**option, "hours": round(option["setup"] + months * option["monthly"], 6), "blockers": reasons})
    available = [r for r in rows if not r["blockers"]]
    best = min((r["hours"] for r in available), default=None)
    crossings = []
    for index, a in enumerate(available):
        for b in available[index + 1 :]:
            diff = a["monthly"] - b["monthly"]
            if diff and (m := (b["setup"] - a["setup"]) / diff) >= 0:
                if all(
                    a["setup"] + m * a["monthly"] <= r["setup"] + m * r["monthly"] + 1e-9 for r in available
                ):
                    crossings.append({"a": a["id"], "b": b["id"], "months": round(m, 3)})
    return {
        "months": months,
        "options": rows,
        "recommended": [r["id"] for r in available if r["hours"] == best],
        "crossings": crossings,
    }


def compare_cost_ranges(options: list[dict], work: dict, months=12, limit_ms=None, freshness_ms=None):
    """Single work ledger shared by all routes. A missing source is never zero effort."""
    if len({r["id"] for r in options}) != len(options):
        raise ValueError("Duplicate option")
    if freshness_ms is not None and freshness_ms < 0:
        raise ValueError("Negative freshness")
    totals = {k: [] for k in ("low", "central", "high")}
    for option in options:
        reasons = list(option.get("blockers", []))
        if not option.get("verified"):
            reasons.append("業務結果未照合")
        if freshness_ms is not None and (option.get("age_ms") is None or option["age_ms"] > freshness_ms):
            reasons.append("鮮度未確認または超過")
        tasks = list(dict.fromkeys(option["work"]))
        if not tasks:
            reasons.append("工数未登録")
        values = []
        for key in tasks:
            entry = work.get(key)
            if not entry or not str(entry.get("source") or "").strip():
                reasons.append(f"{key} の実績根拠なし")
                continue
            for field in ("setup", "monthly"):
                bounds = entry[field]
                if (
                    len(bounds) != 3
                    or any(type(v) not in (int, float) or not isfinite(v) or v < 0 for v in bounds)
                    or not bounds[0] <= bounds[1] <= bounds[2]
                ):
                    raise ValueError(f"Invalid estimates for {key}")
            values.append(entry)
        for i, rows in enumerate(totals.values()):
            rows.append(
                {
                    **option,
                    "work": tasks,
                    "blockers": reasons,
                    **{field: sum(v[field][i] for v in values) for field in ("setup", "monthly")},
                }
            )
    result: dict[str, Any] = {k: compare_costs(rows, months, limit_ms) for k, rows in totals.items()}
    # A route is robust only when its upper cost beats each other route's
    # lower cost, after cancelling any identical shared tasks.
    available = [r for r in result["central"]["options"] if not r["blockers"]]

    def hours(tasks, i):
        return sum(work[k]["setup"][i] + months * work[k]["monthly"][i] for k in tasks)

    result["robust"] = [
        r["id"]
        for r in available
        if all(
            hours(set(r["work"]) - set(other["work"]), 2) <= hours(set(other["work"]) - set(r["work"]), 0)
            for other in available
        )
    ]
    return result


GENERATOR = "synthesis-v2"


def review_basis(fields, candidates, api_index, *, tables=None):
    """Bind approvals only to referenced contracts (including lookup keys, units and permissions)."""
    from .contracts import dependencies

    index = {f.field_id: f for api in api_index.values() for f in api.all_fields}
    index.update({f.field_id: f for f in fields})
    result = {}
    for c in candidates:
        refs = sorted({c.target_field_id, *c.source_field_ids, *dependencies(c.dsl)})
        apis = sorted({*c.required_apis, *(index[r].api_id for r in refs if r in index)})
        result[c.candidate_id] = fingerprint(
            [
                GENERATOR,
                [index[r].model_dump(mode="json") if r in index else r for r in refs],
                [
                    api_index[a].model_dump(mode="json", exclude={"request_fields", "response_fields"})
                    for a in apis
                    if a in api_index
                ],
                [
                    f.model_dump(mode="json")
                    for a in apis
                    if a in api_index and a in c.required_apis and api_index[a].lookup_keys
                    for f in api_index[a].response_fields
                ],
                tables or {},
                c.question_text,
                c.requires_confirmation,
                c.certainty,
            ]
        )
    return result


def select_review(
    fields,
    candidates,
    api_index,
    policy,
    *,
    approvals=None,
    calibration=None,
    family="demo",
    preview=True,
    weights=None,
    allow_confirmations=True,
    available_permissions=None,
):
    """Solve for released fields first. A speculative choice cannot displace a released one."""
    from .optimizer import optimize_mapping_cpsat

    pool = []
    for c in candidates:
        missing = [
            a
            for a in c.required_apis
            if a not in api_index
            or (available_permissions is not None and set(api_index[a].required_permissions) - available_permissions)
        ]
        pool.append(
            c.model_copy(update={"hard_valid": False, "rejection_reason": "API・権限不足 " + ", ".join(missing)})
            if missing
            else c
        )
    eligible, fields_review = assess_candidates(
        fields,
        pool,
        policy,
        basis=review_basis(fields, pool, api_index),
        generator=GENERATOR,
        family=family,
        approvals=approvals,
        calibration=calibration,
        preview=preview,
    )
    released = [c for c in eligible if not c.requires_confirmation]
    kwargs: dict[str, Any] = dict(max_api_budget=policy.max_api_budget, weights=weights, prioritize_coverage=True)
    confirmed = {
        r["candidate_id"] for f in fields_review.values() for r in f["candidates"] if r["status"] == "confirmed"
    }
    accepted = optimize_mapping_cpsat(fields, released, api_index, pinned_ids=confirmed, **kwargs)
    chosen = accepted
    if preview and accepted.solver_status == "OPTIMAL":
        original = {c.candidate_id: c for c in pool}
        # Trial runs still require the actual input value for any unconfirmed business rule.
        trial = [original[c.candidate_id] if c.requires_confirmation else c for c in eligible]
        chosen = optimize_mapping_cpsat(
            fields,
            trial,
            api_index,
            allow_confirmations=allow_confirmations,
            pinned_ids=set(accepted.selected_candidate_ids) | set(policy.pins.values()),
            **kwargs,
        )
    counts = summarize_review(fields_review, chosen.selected_mappings)
    for field in fields_review.values():
        if not field["selected_id"]:
            for row in field["candidates"]:
                if row["status"] != "excluded":
                    row["constraint"] = (
                        "API予算・選択制約" if policy.max_api_budget is not None else "確認条件・選択制約"
                    )
    return chosen, {
        "fields": fields_review,
        "counts": counts,
        "policy": policy.model_dump(mode="json"),
        "threshold": policy.threshold,
        "released": accepted.selected_candidate_ids,
        "missing": accepted.missing_required_fields,
        "generator": GENERATOR,
        "rules": REVIEW_RULES,
        "family": family,
        "solver": chosen.solver_status,
        "preview": preview,
    }


def field_changes(before: dict, after: dict) -> dict:
    def state(item):
        if not item:
            return None
        selected = next((c for c in item["candidates"] if c["candidate_id"] == item["selected_id"]), None)
        return {"id": item["selected_id"], "revision": selected and selected["revision"], "status": item["status"]}

    return {
        fid: {"before": state(before.get(fid)), "after": state(after.get(fid))}
        for fid in sorted(set(before) | set(after))
        if state(before.get(fid)) != state(after.get(fid))
    }
