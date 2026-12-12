"""Score held-out field predictions and paired review records using independent labels.

Run with python -m benchmarks.semantic_integration_quality [private-evaluation.json].
No production data, credentials or labels are embedded in the generator.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import median
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from benchmarks.review_order_shipping import AnswerKey, Review, score

SHAPES = {"unidirectional", "bidirectional", "four_system"}
TARGETS = {"coverage": (90, 90), "balanced": (95, 80), "precision": (99, 60)}
Shape = Literal["unidirectional", "bidirectional", "four_system"]


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class Prediction(Record):
    selected: str | None = None
    confirmed: str | None = None
    reason: str = ""
    critical_error: bool = False


class HeldOut(Record):
    family: str = Field(min_length=1)
    shape: Shape
    target: str = Field(min_length=1)
    required: bool
    correct: set[str]
    ranked: list[str]
    confidence: dict[str, float | None]
    predictions: dict[str, Prediction]

    @model_validator(mode="after")
    def validate_run(self):
        if set(self.predictions) != set(TARGETS):
            raise ValueError("All policies must evaluate the same target.")
        if len(set(self.ranked)) != len(self.ranked) or set(self.ranked) != set(self.confidence):
            raise ValueError("Supply one confidence (or null) per distinct candidate.")
        if any(v is not None and not 0 <= v <= 100 for v in self.confidence.values()):
            raise ValueError("Confidence must be a percentage.")
        for p in self.predictions.values():
            if p.selected is not None and p.selected not in self.ranked:
                raise ValueError("Selected candidate missing from the evaluated pool.")
        return self


class Comparison(Record):
    family: str = Field(min_length=1)
    shape: Shape
    case_id: str = Field(min_length=1)
    key: AnswerKey
    candidates: set[str]
    records: list[Review]
    evidence_ref: str = Field(min_length=1)
    includes_preparation_and_report: bool
    authorized_anonymous: bool


class Evaluation(Record):
    version: str = Field(min_length=1)
    development_families: set[str]
    calibration_families: set[str]
    held_out: list[HeldOut]
    comparisons: list[Comparison]

    @model_validator(mode="after")
    def split(self):
        held = {x.family for x in self.held_out}
        real = {x.family for x in self.comparisons}
        known = self.development_families | self.calibration_families
        if self.development_families & self.calibration_families or known & (held | real) or held & real:
            raise ValueError("A specification family occurs in more than one split.")
        if len({(x.family, x.target) for x in self.held_out}) != len(self.held_out):
            raise ValueError("Repeated target in held-out data.")
        if len({x.case_id for x in self.comparisons}) != len(self.comparisons):
            raise ValueError("Duplicate case.")
        return self


def rate(hits, n):
    return 100 * hits / n if n else None


def metrics(rows, mode):
    predictions = [(r, r.predictions[mode]) for r in rows]
    selected = [(r, p.selected) for r, p in predictions if p.selected is not None]
    hits = sum(c in r.correct for r, c in selected)
    possible = sum(bool(r.correct) for r in rows)
    precision = rate(hits, len(selected))
    recall = rate(hits, possible)
    top3 = rate(sum(bool(set(r.ranked[:3]) & r.correct) for r in rows), possible)
    return {
        "n": len(rows),
        "selected": len(selected),
        "correct": hits,
        "possible": possible,
        "precision": precision,
        "recall": recall,
        "top3": top3,
        "f1": rate(2 * hits, len(selected) + possible) if precision is not None and recall is not None else None,
        "critical": sum(p.critical_error for _, p in predictions),
        "false_required": sum(r.required and not r.correct for r, _ in selected),
        "below_threshold": sum(r.confidence[c] is None or r.confidence[c] < TARGETS[mode][0] for r, c in selected),
        "held": dict(Counter(p.reason or "不明" for _, p in predictions if p.selected is None)),
        "corrected": sum(p.confirmed in r.correct and p.selected not in r.correct for r, p in predictions),
    }


def calibration(rows):
    bands = [[], [], [], []]
    missing = 0
    for r in rows:
        for candidate, pct in r.confidence.items():
            if pct is None:
                missing += 1
                continue
            bands[sum(pct >= threshold for threshold in (90, 95, 99))].append((pct, candidate in r.correct))
    total = sum(map(len, bands))
    errors = 0
    output = []
    for label, samples in zip(["<90", "90..<95", "95..<99", ">=99"], bands, strict=True):
        n = len(samples)
        mean = sum(p for p, _ in samples) / n if n else None
        actual = rate(sum(hit for _, hit in samples), n)
        gap = abs(mean - actual) if mean is not None and actual is not None else None
        errors += (gap or 0) * n
        output.append({"band": label, "n": n, "mean": mean, "observed": actual, "gap": gap})
    return {
        "bands": output,
        "ece": errors / total if total else None,
        "uncalibrated_pct": rate(missing, missing + total),
    }


def compare_case(case):
    records = score(case.records, case.key)
    acceptable = case.key.adoptable_candidate_ids
    if not acceptable or not acceptable < case.candidates:
        raise ValueError("Include acceptable and blocked options in each case.")
    if not case.authorized_anonymous:
        raise ValueError("Only anonymized, authorized cases are accepted.")
    manual = []
    assisted = []
    correct = True
    timed = case.includes_preparation_and_report
    for run, record in zip(records, case.records, strict=True):
        adopted = record.adopted_candidate_ids or set()
        run["accuracy"] = 100 * (len(case.key.decisions) - run["decision_errors"]) / len(case.key.decisions)
        if run["method"] == "kakudo":
            correct &= (
                not run["incorrect_adoption_count"]
                and not run["missed_or_incorrect_confirmations"]
                and bool(adopted & acceptable)
                and run["accuracy"] >= 95
            )
            assisted.append(run)
        else:
            manual.append(run)
        timed &= run["total_seconds"] > 0
    if not assisted or not manual:
        raise ValueError("Both review methods are required.")
    for group in (manual, assisted):
        for r in group:
            r.pop("participant")
    m = median(r["total_seconds"] for r in manual)
    a = median(r["total_seconds"] for r in assisted)
    correct &= min(r["accuracy"] for r in assisted) >= median(r["accuracy"] for r in manual)
    return {
        "id": case.case_id,
        "manual": manual,
        "assisted": assisted,
        "quality": correct,
        "ratio": a / m if timed else None,
        "evidence_ref": case.evidence_ref,
    }


def evaluate(data: Evaluation):
    rows = data.held_out
    groups = {row.family for row in rows}
    cal = calibration(rows)
    enough = len(groups) >= 3 and {r.shape for r in rows} == SHAPES and len(data.calibration_families) >= 5
    passed = enough and cal["ece"] is not None and cal["ece"] <= 5
    policies = {}
    for mode, (minimum, recall) in TARGETS.items():
        m = metrics(rows, mode)
        m["by_family"] = {family: metrics([r for r in rows if r.family == family], mode) for family in sorted(groups)}
        m["by_required"] = {
            str(flag): metrics([r for r in rows if r.required == flag], mode) for flag in (True, False)
        }
        passed &= (
            m["selected"] >= 100
            and (m["precision"] or 0) >= minimum
            and (m["recall"] or 0) >= recall
            and (m["top3"] or 0) >= 95
            and not (m["critical"] or m["false_required"] or m["below_threshold"])
        )
        policies[mode] = m
    cases = [compare_case(case) for case in data.comparisons]
    quality = {c.shape for c in data.comparisons} == SHAPES and all(case["quality"] for case in cases)
    ratio = median(c["ratio"] for c in cases) if cases and all(c["ratio"] is not None for c in cases) else None

    def status(ok, measured):
        return "unmeasured" if not measured else ("pass" if ok else "fail")

    return {
        "version": data.version,
        "gates": {
            "18": status(passed, rows),
            "19": status(quality, cases),
            "20": status(quality and ratio is not None and ratio <= 0.8, ratio is not None),
        },
        "policies": policies,
        "calibration": cal,
        "cases": cases,
        "median_time_ratio": ratio,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, nargs="?")
    parser.add_argument("--schema", action="store_true")
    args = parser.parse_args()
    if args.schema:
        result = Evaluation.model_json_schema()
    else:
        records = (
            Evaluation.model_validate_json(args.input.read_text())
            if args.input
            else Evaluation(
                version="local",
                development_families={"demo"},
                calibration_families=set(),
                held_out=[],
                comparisons=[],
            )
        )
        result = evaluate(records)
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
