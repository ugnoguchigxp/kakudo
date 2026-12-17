"""Score held-out field predictions and paired review records using independent labels.

Run with python -m benchmarks.semantic_integration_quality [private-evaluation.json].
No production data, credentials or labels are embedded in the generator.
"""

from __future__ import annotations

import argparse
import csv
import json
from collections import Counter
from collections.abc import Sequence
from pathlib import Path
from statistics import median
from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from benchmarks.review_order_shipping import AnswerKey, Review, score
from benchmarks.semantic_integration_study_inputs import Digest, Shape, StudyInputs
from kakudo.integration.contracts import fingerprint
from kakudo.integration.openapi_project import ReviewCase, result_checksum
from kakudo.integration.review import GENERATOR, REVIEW_RULES, THRESHOLDS, Calibration, Mode, Observation, confidence_value
from kakudo.integration.topology import TopologyResult

SHAPES = {"unidirectional", "bidirectional", "four_system"}
TARGETS = {mode: (THRESHOLDS[mode], recall) for mode, recall in zip(THRESHOLDS, (90, 80, 60), strict=True)}
EvidenceKind = Literal["synthetic", "independent"]
PHASES = {"preparation", "normalization", "candidates", "ledger", "decision", "report"}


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
    forbidden_candidates: set[str] = Field(default_factory=set)
    critical_candidates: set[str] = Field(default_factory=set)
    ranked: list[str]
    confidence: dict[str, float | None]
    predictions: dict[Mode, Prediction]

    @model_validator(mode="after")
    def validate_run(self):
        if set(self.predictions) != set(TARGETS):
            raise ValueError("All policies must evaluate the same target.")
        if len(set(self.ranked)) != len(self.ranked) or set(self.ranked) != set(self.confidence):
            raise ValueError("Supply one confidence (or null) per distinct candidate.")
        if any(v is not None and not 0 <= v <= 100 for v in self.confidence.values()):
            raise ValueError("Confidence must be a percentage.")
        if self.correct & (self.critical_candidates | self.forbidden_candidates):
            raise ValueError("A correct candidate cannot also be forbidden or critical")
        for p in self.predictions.values():
            if p.selected is not None and p.selected not in self.ranked:
                raise ValueError("Selected candidate missing from the evaluated pool.")
        return self


class Phase(Record):
    name: Literal["preparation", "normalization", "candidates", "ledger", "decision", "report"]
    start: float = Field(ge=0)
    end: float = Field(ge=0)


class CaseReview(Review):
    decisions: dict[str, Literal["adopt", "hold"]] | None = None
    reasons: dict[str, str] = Field(default_factory=dict)
    phases: list[Phase] | None = None
    evidence_ref: str = ""
    material_digest: str = ""
    run_plans: dict[str, str] = Field(default_factory=dict)
    experience: str = ""


class Assignment(Record):
    participant: str = Field(min_length=1)
    method: Literal["manual", "kakudo"]
    order: int = Field(ge=1)
    experience: str = Field(min_length=1)


class CaseProtocol(Record):
    material_digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    assignments: list[Assignment] = Field(min_length=2)
    priorities: list[str] = Field(min_length=1)
    deadline_seconds: int = Field(gt=0)
    permission_ref: str = Field(min_length=1)
    adoption_questions: list[str] | None = None

    @model_validator(mode="after")
    def unique_participants(self):
        if {x.method for x in self.assignments} != {"manual", "kakudo"} or len(
            {x.participant for x in self.assignments}
        ) != len(self.assignments):
            raise ValueError("Assign distinct participants to both methods within each case")
        return self


class Comparison(Record):
    family: str = Field(min_length=1)
    shape: Shape
    case_id: str = Field(min_length=1)
    key: AnswerKey
    candidates: set[str]
    records: list[CaseReview]
    evidence_ref: str = Field(min_length=1)
    includes_preparation_and_report: bool
    authorized_anonymous: bool
    protocol: CaseProtocol | None = None

    def rubric_digest(self) -> str:
        protocol = self.protocol
        return fingerprint([
            sorted(self.candidates), self.key.decisions, self.key.confirmations,
            sorted(self.key.adoptable_candidate_ids or ()),
            protocol.model_dump(
                mode="json", exclude={"adoption_questions"} if protocol.adoption_questions is None else set(),
            ) if protocol else None,
        ])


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
        "critical": sum(p.critical_error or p.selected in r.critical_candidates for r, p in predictions),
        "forbidden": sum(c in r.forbidden_candidates for r, c in selected),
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
    manual = []
    assisted = []
    correct = True
    timed = case.includes_preparation_and_report
    protocol = case.protocol
    adoption_questions = (protocol.adoption_questions or ()) if protocol else ()
    if not set(adoption_questions) <= case.key.decisions.keys():
        raise ValueError(f"{case.case_id}: adoption questions must be recorded in the decision key")
    if protocol and (
        {(x.participant, x.method, x.order, x.experience) for x in protocol.assignments}
        != {(x.participant, x.method, x.order, x.experience) for x in case.records}
    ):
        raise ValueError(f"{case.case_id}: results do not match the recorded assignments")
    for run, record in zip(records, case.records, strict=True):
        adopted = record.adopted_candidate_ids or set()
        run["accuracy"] = 100 * (len(case.key.decisions) - run["decision_errors"]) / len(case.key.decisions)
        if record.decisions is not None:
            if set(record.decisions) - case.candidates:
                raise ValueError(f"{case.case_id}: unknown decision option")
            if adopted != {k for k, v in record.decisions.items() if v == "adopt"}:
                raise ValueError(f"{case.case_id}: adoption and decision records differ")
            matched = sum(
                record.decisions.get(k) == ("adopt" if k in acceptable else "hold") for k in case.candidates
            )
            run["accuracy"] = min(run["accuracy"], 100 * matched / len(case.candidates))
            if any(record.answers.get(q) not in adopted for q in adoption_questions):
                correct = False
        if protocol and (
            record.decisions is None or set(record.reasons) != set(record.decisions)
            or not all(reason.strip() for reason in record.reasons.values()) or not record.evidence_ref.strip()
            or record.material_digest != protocol.material_digest
        ):
            correct = False
        phases = phase_times(record.phases)
        if record.phases is not None:
            timed &= phases is not None
        if phases is not None:
            run["total_seconds"] = sum(phases.values())
            run["phase_seconds"] = phases
        if protocol:
            timed &= phases is not None
            finish = max(p.end for p in record.phases or []) if phases is not None else run["total_seconds"]
            correct &= finish <= protocol.deadline_seconds
        if run["method"] == "kakudo":
            correct &= (
                not run["incorrect_adoption_count"]
                and all(record.answers.get(q) == case.key.decisions[q] for q in adoption_questions)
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
            for key in ("participant", "experience", "decisions", "reasons", "phases", "run_plans"):
                r.pop(key, None)
    m = median(r["total_seconds"] for r in manual)
    a = median(r["total_seconds"] for r in assisted)
    correct &= min(r["accuracy"] for r in assisted) >= median(r["accuracy"] for r in manual)
    return {
        "id": case.case_id,
        "manual": manual,
        "assisted": assisted,
        "quality": correct and case.authorized_anonymous,
        "ratio": a / m if timed else None,
        "evidence_ref": case.evidence_ref,
    }


def phase_times(phases: list[Phase] | None) -> dict[str, float] | None:
    if not phases or {p.name for p in phases} != PHASES:
        return None
    end = 0.0
    times = {}
    for item in sorted(phases, key=lambda p: (p.start, p.end)):
        if not end <= item.start <= item.end:
            return None
        end = item.end
        times[item.name] = times.get(item.name, 0) + item.end - item.start
    return times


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
            and not (m["critical"] or m["forbidden"] or m["false_required"] or m["below_threshold"])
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


class CalibrationLink(Record):
    family: str = Field(min_length=1)
    target: str = Field(min_length=1)
    groups: dict[str, str]


class CaseResultSeal(Record):
    case_id: str = Field(min_length=1)
    result_digest: str = Field(pattern=Digest)


class Audit(Record):
    """External labels and the frozen candidate manifest, kept outside generation."""

    generator: str = Field(min_length=1)
    version: str = Field(min_length=1)
    rules: str = Field(min_length=1)
    source: str = Field(min_length=1)
    reviewer: str = Field(min_length=1)
    observations: list[Observation]
    manifest: list[CalibrationLink]
    prior_passes: dict[str, str]
    case_runs: list[CaseResultSeal] = Field(default_factory=list)


class Target(Record):
    family: str = Field(min_length=1)
    target: str = Field(min_length=1)
    shape: Shape
    required: bool


class TargetKey(Record):
    family: str = Field(min_length=1)
    target: str = Field(min_length=1)
    correct: set[str]
    forbidden: set[str]
    critical_candidates: dict[str, str]
    critical_outcomes: dict[Mode, list[str]]

    @model_validator(mode="after")
    def disjoint(self):
        if self.correct & (self.forbidden | self.critical_candidates.keys()):
            raise ValueError("Correct candidates cannot be forbidden or critical")
        return self


class HeldOutKey(Record):
    """Private answer key fixed by the evaluator before the generated results are inspected."""

    version: str = Field(min_length=1)
    critical_definitions: dict[str, str]
    targets: list[TargetKey]

    @model_validator(mode="after")
    def complete(self):
        if len({(r.family, r.target) for r in self.targets}) != len(self.targets):
            raise ValueError("Duplicate target in the held-out answer key")
        if not self.critical_definitions or any(not key or not value for key, value in self.critical_definitions.items()):
            raise ValueError("The held-out answer key must define critical errors")
        for row in self.targets:
            codes = set(row.critical_candidates.values()) | {
                code for items in row.critical_outcomes.values() for code in items
            }
            if codes - self.critical_definitions.keys():
                raise ValueError("Unknown critical error in the held-out answer key")
        return self

    def digest(self) -> str:
        return fingerprint({
            "version": self.version,
            "critical_definitions": self.critical_definitions,
            "targets": [
                {
                    **row.model_dump(exclude={"correct", "forbidden", "critical_outcomes"}),
                    "correct": sorted(row.correct), "forbidden": sorted(row.forbidden),
                    "critical_outcomes": {mode: sorted(codes) for mode, codes in row.critical_outcomes.items()},
                }
                for row in sorted(self.targets, key=lambda row: (row.family, row.target))
            ],
        })

    def validate_labels(self, data: Evaluation) -> None:
        lookup = {(row.family, row.target): row for row in self.targets}
        if self.version != data.version or set(lookup) != {(r.family, r.target) for r in data.held_out}:
            raise ValueError("事前固定した初見正解表と評価対象が一致しません")
        for row in data.held_out:
            key = lookup[row.family, row.target]
            if (
                row.correct != key.correct or row.forbidden_candidates != key.forbidden
                or row.critical_candidates != key.critical_candidates.keys()
                or any(
                    pred.critical_error != bool(key.critical_outcomes.get(mode, []))
                    for mode, pred in row.predictions.items()
                )
            ):
                raise ValueError(f"{row.family}/{row.target}: 事前固定した正解・禁止・重大誤りと一致しません")


class Series(Record):
    family: str = Field(min_length=1)
    split: Literal["development", "calibration", "held_out", "cases"]
    specification_digests: list[str] = Field(min_length=1)
    reference: str = Field(min_length=1)
    design_digest: str | None = Field(default=None, pattern=Digest)

    def validate_inputs(self, inputs: StudyInputs) -> None:
        if sorted(system.specification for system in inputs.systems.values()) != sorted(self.specification_digests):
            raise ValueError(f"{self.family}: OpenAPI files differ from the registered checksums")
        if self.design_digest and inputs.digest() != self.design_digest:
            raise ValueError(f"{self.family}: 事前登録した仕様・補足定義・中継・接続・構成と一致しません")


class RegisteredPlan(Record):
    design_id: str = Field(pattern=Digest)
    revision: str = Field(pattern=Digest)


class CaseRegistration(Record):
    case_id: str = Field(min_length=1)
    family: str = Field(min_length=1)
    shape: Shape
    rubric_digest: str = Field(pattern=Digest)
    input_hash: str | None = Field(default=None, pattern=Digest)
    plans: dict[str, RegisteredPlan] = Field(default_factory=dict)

    @model_validator(mode="after")
    def valid_plans(self):
        if bool(self.plans) != bool(self.input_hash) or len({
            (plan.design_id, plan.revision) for plan in self.plans.values()
        }) != len(self.plans):
            raise ValueError("Record an input and distinct design revisions for all case options")
        return self


class Inventory(Record):
    """The evaluator freezes this inventory without consulting generated candidates."""

    version: str = Field(min_length=1)
    kind: EvidenceKind
    fixed_at: AwareDatetime
    evaluator: str = Field(min_length=1)
    source: str = Field(min_length=1)
    series: list[Series]
    groups: set[str]
    targets: list[Target]
    cases: list[CaseRegistration]
    held_out_key_digest: str | None = Field(default=None, pattern=Digest)

    @model_validator(mode="after")
    def disjoint(self):
        families = {s.family: s.split for s in self.series}
        digests = [digest for s in self.series for digest in s.specification_digests]
        if (
            len(families) != len(self.series)
            or len(digests) != len(set(digests))
            or any(len(h) != 64 or any(c not in "0123456789abcdef" for c in h) for h in digests)
        ):
            raise ValueError("仕様の系列または原本ハッシュが重複しています")
        if len({(r.family, r.target) for r in self.targets}) != len(self.targets) or any(
            families.get(t.family) != "held_out" for t in self.targets
        ):
            raise ValueError("初見の対象一覧に重複または系列違いがあります")
        if len({r.case_id for r in self.cases}) != len(self.cases) or any(
            families.get(c.family) != "cases" for c in self.cases
        ):
            raise ValueError("案件一覧に重複または系列違いがあります")
        return self

    def digest(self):
        record = self.model_dump(mode="json", exclude={"groups"}, exclude_none=True)
        for case in record["cases"]:
            if not case["plans"]:
                del case["plans"]
        return fingerprint({**record, "groups": sorted(self.groups)})

    def validate_evaluation(self, data: Evaluation):
        expected = {
            "development": data.development_families,
            "calibration": data.calibration_families,
            "held_out": {r.family for r in data.held_out},
            "cases": {r.family for r in data.comparisons},
        }
        if self.version != data.version or any(
            families != {s.family for s in self.series if s.split == split}
            for split, families in expected.items()
        ):
            raise ValueError("事前登録した版・系列と評価結果が一致しません")
        if {(r.family, r.target, r.shape, r.required) for r in self.targets} != {
            (r.family, r.target, r.shape, r.required) for r in data.held_out
        }:
            raise ValueError("事前登録した初見対象の欠落または変更があります")
        if {(r.case_id, r.family, r.shape, r.rubric_digest) for r in self.cases} != {
            (r.case_id, r.family, r.shape, r.rubric_digest()) for r in data.comparisons
        }:
            raise ValueError("事前登録した案件・正解表・手順と評価結果が一致しません")


class CapturedTarget(Target):
    ranked: list[str]
    groups: dict[str, str]
    confidence: dict[str, float | None]
    confirmation: set[str]
    selected: dict[str, str | None]


class Capture(Record):
    version: str = Field(min_length=1)
    generator: str = Field(min_length=1)
    rules: str = Field(min_length=1)
    inventory_digest: str = Field(pattern=Digest)
    targets: list[CapturedTarget]
    design_ids: dict[str, dict[str, str]]
    study_inputs: dict[str, StudyInputs] = Field(default_factory=dict)


class AdoptionPlan(Record):
    designId: str = Field(pattern=Digest)
    revision: str = Field(pattern=Digest)
    runId: str = Field(pattern=r"^[a-f0-9]{32}$")
    coverage: str
    success: bool | None
    adoption: Literal["HOLD", "READY"]
    pending: list[str]
    reasonCount: int = Field(ge=0)


class AdoptionEvidence(Record):
    format: Literal["kakudo.if-adoption-evidence.v1"]
    inputHash: str = Field(pattern=Digest)
    resultChecksum: str = Field(pattern=Digest)
    plans: list[AdoptionPlan]

    @model_validator(mode="after")
    def run_ids(self):
        if len({p.runId for p in self.plans}) != len(self.plans) or any(
            p.adoption == "READY" and (p.success is not True or p.pending or p.reasonCount) for p in self.plans
        ):
            raise ValueError("採否の証拠に不整合があります")
        return self


def audited_evaluation(
    data: Evaluation, audit: Audit | None, inventory: Inventory | None = None, capture: Capture | None = None,
    adoption_evidence: list[AdoptionEvidence] | None = None,
    *,
    policy_runs: dict[str, dict[str, dict]] | None = None, held_out_key: HeldOutKey | None = None,
    case_results: list[dict] | None = None,
) -> dict:
    """Rebuild confidences and compare both records with the separately frozen inputs."""

    def result(issues):
        return {
            "version": data.version,
            "issues": issues,
            "gates": {str(k): "unmeasured" for k in (12, 18, 19, 20)},
        }

    if not audit:
        return result(["独立校正、全候補の記録、評価者の根拠が未登録"])
    if audit.generator != GENERATOR or audit.version != data.version or audit.rules != REVIEW_RULES:
        raise ValueError("評価器・生成器・校正の版が一致しません")
    if inventory:
        inventory.validate_evaluation(data)
    if held_out_key:
        held_out_key.validate_labels(data)
        if not inventory or inventory.held_out_key_digest != held_out_key.digest():
            raise ValueError("初見正解表の版が事前登録の検査値と一致しません")
    if policy_runs is not None:
        if not inventory:
            raise ValueError("事前登録した系列一覧がありません")
        rebuilt = capture_reviews(inventory, policy_runs)
        if capture is not None and capture != rebuilt:
            raise ValueError("候補の保存記録が元のSDK結果と一致しません")
        capture = rebuilt
    target_keys = {(r.family, r.target) for r in data.held_out}
    recorded = {(r.family, r.target): r for r in capture.targets} if capture else {}
    if capture and (
        not inventory or capture.inventory_digest != inventory.digest()
        or (capture.version, capture.generator, capture.rules) != (data.version, audit.generator, audit.rules)
        or len(recorded) != len(capture.targets) or set(recorded) != target_keys
        or set(capture.design_ids) != {r.family for r in data.held_out}
        or any(set(ids) != set(TARGETS) or not all(ids.values()) for ids in capture.design_ids.values())
    ):
        raise ValueError("候補の保存記録が事前登録の対象・生成版と一致しません")
    registered_inputs = (
        validate_study_inputs(inventory, capture.study_inputs)
        if inventory and capture and capture.study_inputs else False
    )
    calibration_data = Calibration(
        version=audit.version, generator=audit.generator, rules=audit.rules, observations=audit.observations
    )
    observations = calibration_data.observations
    if {x.family for x in observations} != data.calibration_families or any(
        not all(s.strip() and s == s.strip() for s in (x.family, x.target, x.group)) for x in observations
    ):
        raise ValueError("校正系列と実際の正解記録が一致しません")
    index = {(x.family, x.target): x.groups for x in audit.manifest}
    if len(index) != len(audit.manifest) or set(index) != target_keys:
        raise ValueError("初見の項目が重複または欠落しています")
    # A new competing group may appear only in the calibration material. Do not
    # silently drop it just because none of the held-out targets retrieves it.
    groups_in_run = {group for groups in index.values() for group in groups.values()} | {
        obs.group for obs in observations
    }
    required_groups = groups_in_run | (inventory.groups if inventory else set())
    estimates = {
        group: calibration_data.estimate(group, generator=audit.generator, family="")
        for group in sorted(required_groups)
    }
    issues = []
    if inventory is None:
        issues.append({"reason": "独立して固定した系列・対象・区分の一覧がありません"})
    elif groups_in_run - inventory.groups:
        issues.append({"reason": "未登録の校正区分", "groups": sorted(groups_in_run - inventory.groups)})
    for row in data.held_out:
        groups = index[row.family, row.target]
        if set(groups) != set(row.ranked) or any(not g.strip() for g in groups.values()):
            raise ValueError("候補が欠落しています")
        saved = recorded.get((row.family, row.target))
        selected = {mode: p.selected for mode, p in row.predictions.items()}
        if saved and (
            (saved.shape, saved.required) != (row.shape, row.required)
            or saved.groups != groups or saved.ranked != row.ranked or saved.confidence != row.confidence
            or saved.selected != selected
        ):
            raise ValueError("保存した候補・順位・選択の欠落または置き換えがあります")
        for key, group in groups.items():
            if row.confidence[key] != estimates[group]["pct"]:
                raise ValueError("確信度を再計算した値と一致しません")
        choices = [p.selected for p in row.predictions.values() if p.selected is not None]
        if choices:
            exact = {key: confidence_value(estimates[group]) for key, group in groups.items()}
            scores = sorted((p for p in exact.values() if p is not None), reverse=True)
            if (
                len(scores) != len(groups)
                or len(scores) > 1
                and scores[0] - scores[1] < 2
                or any(
                    exact[choice] != scores[0]
                    or saved is not None and choice in saved.confirmation
                    for choice in choices
                )
            ):
                issues.append(
                    dict(family=row.family, target=row.target, reason="未校正、僅差または下位候補を自動選択")
                )
    report = evaluate(data)
    gates = report["gates"]
    gates["12"] = (
        "unmeasured"
        if not estimates
        else ("pass" if all(v["pct"] is not None for v in estimates.values()) else "fail")
    )
    if any("target" in issue for issue in issues):
        gates["18"] = "fail"
    if gates["12"] == "pass" and (inventory is None or groups_in_run - inventory.groups):
        gates["12"] = "blocked"
    if gates["18"] == "pass" and (not registered_inputs or policy_runs is None or not held_out_key):
        gates["18"] = "blocked"
        issues.append({"reason": "固定済みの初見正解表・入力設計または3方針の元のSDK結果が不足しています"})
    if gates["19"] == "pass" and not complete_protocols(
        data.comparisons, adoption_evidence or [], inventory=inventory,
        originals=case_results or [], seals=audit.case_runs,
    ):
        gates["19"] = "blocked"
        issues.append({"reason": "事前登録の割当・案・入力または案件別の元のSDK結果と採否が一致しません"})
    for n in (18, 19, 20):
        prerequisites = [
            i
            for i in range(1, n)
            if (
                gates.get(str(i)) != "pass"
                if i in (12, 18, 19)
                else not audit.prior_passes.get(f"{i:02d}", "").strip()
            )
        ]
        if prerequisites and gates[str(n)] == "pass":
            gates[str(n)] = "blocked"
    checked_gates = dict(gates)
    if inventory and inventory.kind == "synthetic":
        gates.update({k: "blocked" for k, v in gates.items() if v == "pass"})
        issues.append({"reason": "合成試験のため受入の根拠から除外"})
    return {
        **report,
        "checked_gates": checked_gates,
        "estimates": estimates,
        "issues": issues,
        "source": audit.source,
        "reviewer": audit.reviewer,
        "generator": audit.generator,
        "rules": audit.rules,
        "inventory_digest": inventory.digest() if inventory else None,
    }


def original_case_result(result: dict) -> tuple[ReviewCase, AdoptionEvidence]:
    if result.get("format") != "kakudo.virtual-result.v1" or result.get("checksum") != result_checksum(result):
        raise ValueError("採否評価に使う元のSDK結果の形式・検査値が一致しません")
    context = ReviewCase.model_validate(result.get("reviewCase"))
    proof = AdoptionEvidence.model_validate({**result["reviewEvidence"], "resultChecksum": result["checksum"]})
    if proof.inputHash != result.get("inputHash") or len(proof.plans) != len(result["plans"]):
        raise ValueError("採否の証拠と元の入力・案が一致しません")
    for p, row in zip(proof.plans, result["plans"], strict=True):
        reasons = row.get("reasons")
        if (
            any(row.get(k) != getattr(p, k) for k in ("designId", "revision", "runId", "coverage", "success", "adoption"))
            or not isinstance(reasons, list) or len(reasons) != p.reasonCount
            or (p.adoption == "READY" and row.get("optimization", {}).get("status") != "OPTIMAL")
        ):
            raise ValueError("採否の証拠と元の実行結果が一致しません")
    return context, proof


def complete_protocols(
    cases: list[Comparison], evidence: list[AdoptionEvidence], *, inventory: Inventory | None = None,
    originals: Sequence[dict] = (), seals: Sequence[CaseResultSeal] = (),
) -> bool:
    if not inventory or not originals or not seals:
        return False
    frozen_results = {(seal.case_id, seal.result_digest) for seal in seals}
    if len(frozen_results) != len(seals):
        raise ValueError("同じ元のSDK結果が複数回登録されています")
    saved = {}
    used_run_ids: set[str] = set()
    for original in originals:
        context, proof = original_case_result(original)
        run_ids = {plan.runId for plan in proof.plans}
        if (
            (context.case_id, fingerprint(original)) not in frozen_results
            or proof.resultChecksum in saved or used_run_ids & run_ids
        ):
            raise ValueError("元のSDK結果が固定記録と一致しないか、別の証拠と重複しています")
        saved[proof.resultChecksum] = (context, proof)
        used_run_ids.update(run_ids)
    if len(saved) != len(frozen_results) or len({p.resultChecksum for p in evidence}) != len(evidence) or any(
        item.resultChecksum not in saved or saved[item.resultChecksum][1] != item for item in evidence
    ):
        raise ValueError("提出した実行結果・抜粋と固定記録が一致しません")

    sessions = [record for case in cases for record in case.records]
    rotated = {
        p for p in {r.participant for r in sessions}
        if {r.method for r in sessions if r.participant == p} == {"manual", "kakudo"}
    }
    complete = (
        all(case.protocol is not None and case.protocol.adoption_questions is not None for case in cases)
        and len(rotated) >= 2
        and len({(r.participant, r.order) for r in sessions}) == len(sessions)
        and all(r.decisions is not None and set(r.decisions) == case.candidates for case in cases for r in case.records)
    )
    if not complete:
        return False
    registrations = {item.case_id: item for item in inventory.cases}
    referenced = set()
    for case in cases:
        registered = registrations.get(case.case_id)
        if (
            not case.protocol or not registered or not registered.input_hash
            or (registered.family, registered.shape, registered.rubric_digest) != (
                case.family, case.shape, case.rubric_digest(),
            )
            or set(registered.plans) != case.candidates
        ):
            return False
        for trial in case.records:
            if trial.method != "kakudo":
                continue
            if trial.evidence_ref not in saved or set(trial.run_plans) != case.candidates or not trial.decisions:
                return False
            referenced.add(trial.evidence_ref)
            context, proof = saved[trial.evidence_ref]
            actual = {plan.runId: plan for plan in proof.plans}
            if (
                context.case_id != case.case_id or context.material_digest != case.protocol.material_digest
                or proof.inputHash != registered.input_hash or set(trial.run_plans.values()) != actual.keys()
            ):
                return False
            for alias, option in registered.plans.items():
                plan = actual[trial.run_plans[alias]]
                if (plan.designId, plan.revision) != (option.design_id, option.revision) or (
                    trial.decisions[alias] == "adopt" and plan.adoption != "READY"
                ):
                    return False
    return referenced == saved.keys()


def validate_study_inputs(inventory: Inventory, inputs: dict[str, StudyInputs]) -> bool:
    targets = {}
    for target in inventory.targets:
        targets.setdefault(target.family, set()).add(target.shape)
    if set(inputs) != targets.keys():
        raise ValueError("初見対象の入力設計が欠落しています")
    families = {s.family: s for s in inventory.series if s.split == "held_out"}
    for family, design in inputs.items():
        if {design.shape()} != targets[family]:
            raise ValueError(f"{family}: 保存した接続の形態と事前登録が一致しません")
        families[family].validate_inputs(design)
    return all(families[family].design_digest for family in inputs)


def capture_reviews(inventory: Inventory, runs: dict[str, dict[str, dict]], *, diagnostic: bool = False) -> Capture:
    """Read the saved SDK selections made without pins, approvals or speculative choices."""
    if set(runs) != {t.family for t in inventory.targets}:
        raise ValueError("対象系列の保存結果が欠落しています")
    rows: dict[tuple[str, str], CapturedTarget] = {}
    targets = {(t.family, t.target): t for t in inventory.targets}
    design_ids = {}
    study_inputs = {}
    for family, inputs in runs.items():
        series = {mode: bundle.get("result", bundle) for mode, bundle in inputs.items()}
        if set(series) != set(TARGETS):
            raise ValueError("全3方針の保存結果が必要です")
        design_ids[family] = {}
        specifications = {bundle["spec_id"] for bundle in series.values()}
        settings = {
            fingerprint([bundle.get(key) for key in ("scenario", "architecture", "weights", "permissions")])
            for bundle in series.values()
        }
        if len(specifications) != 1 or not all(specifications) or len(settings) != 1:
            raise ValueError("方針間で入力仕様の版または制約が異なります")
        registered = series["balanced"].get("study_inputs")
        if any(bundle.get("study_inputs") != registered for bundle in series.values()):
            raise ValueError("方針間で入力設計が異なります")
        inputs = StudyInputs.model_validate(registered) if registered is not None else None
        if inputs is None and not diagnostic:
            raise ValueError("保存結果に接続と入力仕様の記録がありません")
        if inputs:
            study_inputs[family] = inputs
        limits = {}
        for mode in THRESHOLDS:
            bundle = series[mode]
            design_id = bundle["design_id"]
            saved = {k: v for k, v in bundle.items() if k not in {"checksum", "artifact_id", "project_id"}}
            if not design_id or bundle.get("history") or bundle.get("checksum") != fingerprint(saved):
                raise ValueError("初見で自動選択した設計の保存版が必要です")
            design_ids[family][mode] = design_id
            network = bundle.get("network")
            shape = "unidirectional" if bundle["scenario"] == "uni" else bundle["scenario"]
            if inputs and (
                not network or inputs.spec_id != bundle["spec_id"] or inputs.shape() != shape
                or network.get("topology") != inputs.topology
                or [(l.link_id, l.target_system_id, l.target_api_id, l.direction_kind) for l in inputs.links] != [
                    (l["link_id"], l["target_system_id"], l["target_api_id"], l["direction_kind"]) for l in network["links"]
                ]
            ):
                raise ValueError(f"{family}/{mode}: 保存した形態・接続・仕様が入力設計と一致しません")
            reviews = (
                {link["link_id"] + "|": link["review"] for link in network["links"]}
                if network else {"": bundle["review"]}
            )
            found = set()
            for prefix, review in reviews.items():
                policy = review["policy"]
                budget = policy.get("max_api_budget")
                if (
                    review.get("generator") != GENERATOR or review.get("rules") != REVIEW_RULES
                    or review.get("family") != family or review.get("preview") is not False
                    or review.get("policy", {}).get("mode") != mode or review.get("threshold") != THRESHOLDS[mode]
                    or policy.get("pins") or policy.get("exclude") or policy.get("margin_pct") != 2
                    or review.get("solver") != "OPTIMAL"
                    or limits.setdefault(prefix, budget) != budget
                ):
                    raise ValueError(f"{family}/{mode}: 固定した自動選択方針と一致しません")
                for field, details in review["fields"].items():
                    key = (family, prefix + field)
                    target = targets.get(key)
                    if not target or key in found or (target.shape, target.required) != (shape, details["required"]):
                        raise ValueError(f"{family}/{mode}: 事前登録した対象と一致しません")
                    found.add(key)
                    pool = [c for c in details["candidates"] if c["status"] != "excluded"]
                    snapshot = {
                        "ranked": [c["candidate_id"] for c in pool],
                        "groups": {c["candidate_id"]: c["group"] for c in pool},
                        "confidence": {c["candidate_id"]: c["confidence"]["pct"] for c in pool},
                        "confirmation": {c["candidate_id"] for c in pool if c["confirmation"]},
                    }
                    if key not in rows:
                        rows[key] = CapturedTarget(**target.model_dump(), **snapshot, selected={})
                    row = rows[key]
                    if any(getattr(row, key) != value for key, value in snapshot.items()):
                        raise ValueError(f"{family}/{mode}: 方針間で候補集合が異なります")
                    choice = details.get("selected_id")
                    if choice and (details.get("status") != "automatic" or choice not in row.ranked):
                        raise ValueError(f"{family}/{mode}: 自動選択以外の選択が含まれています")
                    row.selected[mode] = choice
            if found != {key for key in targets if key[0] == family}:
                raise ValueError(f"{family}/{mode}: 保存結果から対象項目が欠落しています")
            if inputs:
                plan = TopologyResult.model_validate(network)
                for link in plan.links:
                    fields = link.review["fields"]
                    selected = {fid: value.candidate_id for fid, value in link.selected_mappings.items()}
                    if (
                        {f.field_id: f.required for f in link.target_fields}
                        != {fid: item["required"] for fid, item in fields.items()}
                        or selected != {
                            fid: item["selected_id"] for fid, item in fields.items() if item.get("selected_id")
                        }
                    ):
                        raise ValueError(f"{family}/{mode}: 設計の対象と選択が保存した評価内訳と一致しません")
                expected = fingerprint([
                    inputs.digest(), mode, plan.signature(), {link.link_id: link.review for link in plan.links},
                ])
                if design_id != expected:
                    raise ValueError(f"{family}/{mode}: 保存結果の設計版と入力設計が一致しません")
    if study_inputs:
        validate_study_inputs(inventory, study_inputs)
    return Capture(
        version=inventory.version, generator=GENERATOR, rules=REVIEW_RULES,
        inventory_digest=inventory.digest(), design_ids=design_ids, targets=list(rows.values()), study_inputs=study_inputs,
    )


def calibration_shortages(summary: dict, collection: list[dict], observations: Calibration | None = None) -> dict:
    """Count the entire active pool and expose the shortage even for unused groups."""
    counts: dict[str, Counter] = {}
    first_targets: dict[str, set[str]] = {}
    for scenario in summary["scenarios"].values():
        for link in scenario["links"]:
            for target, field in link["review"]["fields"].items():
                active = [c for c in field["candidates"] if c["status"] != "excluded"]
                for candidate in active:
                    group = candidate["group"]
                    tally = counts.setdefault(group, Counter())
                    tally["candidates"] += 1
                    tally["competing"] += int(len(active) > 1)
                    if len(active) == 1 and field["required"] and not candidate["confirmation"]:
                        tally["required_single"] += 1
                        first_targets.setdefault(group, set()).add(target)
    reference = {row["校正区分ID"]: int(row["有効候補数（延べ）"]) for row in collection}
    if len(reference) != len(collection):
        raise ValueError("収集表に重複する区分があります")
    calibration_data = observations or Calibration(version="unmeasured", generator=GENERATOR, observations=[])
    rows = []
    observed = {o.group for o in calibration_data.observations}
    for group in dict.fromkeys([*reference, *sorted(counts.keys() | observed)]):
        tally = counts.get(group, Counter())
        rows.append({
            "group": group,
            "candidates": tally["candidates"],
            "competing": tally["competing"],
            "required_single": tally["required_single"],
            "distinct_required_single": len(first_targets.get(group, ())),
            "reference_candidates": reference.get(group),
            **calibration_data.estimate(group, generator=GENERATOR, family="demo"),
        })
    return {
        "active_candidates": sum(row["candidates"] for row in rows),
        "active_groups": len(counts),
        "unregistered_groups": sorted((counts.keys() | observed) - reference.keys()),
        "collection_matches": reference == {group: row["candidates"] for group, row in counts.items()},
        "groups": rows,
    }


def read_policy_runs(path: Path) -> dict:
    return {
        family: {
            mode: json.loads((path.parent / value).read_bytes()) if isinstance(value, str) else value
            for mode, value in modes.items()
        }
        for family, modes in json.loads(path.read_bytes()).items()
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, nargs="?")
    parser.add_argument("--schema", action="store_true")
    parser.add_argument("--audit", type=Path, help="独立校正・対象一覧と前段の証拠")
    parser.add_argument("--audit-schema", action="store_true")
    parser.add_argument("--inventory", type=Path, help="評価開始前に独立して固定した系列・対象・案件一覧")
    parser.add_argument("--inventory-schema", action="store_true")
    parser.add_argument("--capture", type=Path, help="採点前に保存した3方針の生成記録")
    parser.add_argument("--capture-runs", type=Path, help="系列・方針別のSDK結果パスを記したJSON")
    parser.add_argument("--diagnostic-capture", action="store_true", help="入力設計を含まない旧版を診断用に読み込む")
    parser.add_argument("--policy-runs", type=Path, help="評価時に照合する3方針の元のSDK結果")
    parser.add_argument("--held-out-key", type=Path, help="事前固定した初見の正解・禁止・重大誤りの定義")
    parser.add_argument("--held-out-key-schema", action="store_true")
    parser.add_argument("--describe-held-out-key", action="store_true", help="事前登録する正解表の検査値を出力")
    parser.add_argument("--collection-summary", type=Path, help="同梱例のscenarios-summary.json")
    parser.add_argument("--collection-csv", type=Path, help="全対象区分を固定した収集表")
    parser.add_argument("--calibration", type=Path, help="不足を集計するローカルの正解記録")
    parser.add_argument("--case-keys", type=Path, help="案件ID別の非公開正解表")
    parser.add_argument("--case-evidence", type=Path, nargs="+", help="画面・SDKが出力した採否の証拠")
    parser.add_argument("--case-results", type=Path, nargs="+", help="担当者の案件別の元のSDK結果")
    parser.add_argument("--seal-case-results", action="store_true", help="保存した元の結果から監査資料用の case_runs を出力")
    args = parser.parse_args()
    inventory = Inventory.model_validate_json(args.inventory.read_bytes()) if args.inventory else None
    key = HeldOutKey.model_validate_json(args.held_out_key.read_bytes()) if args.held_out_key else None
    if args.held_out_key_schema:
        result = HeldOutKey.model_json_schema()
    elif args.describe_held_out_key:
        if not key:
            parser.error("--describe-held-out-key requires --held-out-key")
        result = {"held_out_key_digest": key.digest()}
    elif args.seal_case_results:
        if not args.case_results:
            parser.error("--seal-case-results requires --case-results")
        case_runs = []
        for path in args.case_results:
            original = json.loads(path.read_bytes())
            context, _ = original_case_result(original)
            case_runs.append(CaseResultSeal(case_id=context.case_id, result_digest=fingerprint(original)).model_dump())
        result = {"case_runs": case_runs}
    elif args.inventory_schema:
        result = Inventory.model_json_schema()
    elif args.audit_schema:
        result = Audit.model_json_schema()
    elif args.schema:
        result = Evaluation.model_json_schema()
    elif args.capture_runs:
        if not inventory:
            parser.error("--capture-runs requires --inventory")
        result = capture_reviews(
            inventory, read_policy_runs(args.capture_runs), diagnostic=args.diagnostic_capture,
        ).model_dump(mode="json")
    elif args.collection_summary:
        if not args.collection_csv:
            parser.error("--collection-summary requires --collection-csv")
        labels = Calibration.model_validate_json(args.calibration.read_bytes()) if args.calibration else None
        with args.collection_csv.open(encoding="utf-8-sig", newline="") as handle:
            result = calibration_shortages(json.loads(args.collection_summary.read_bytes()), list(csv.DictReader(handle)), labels)
    else:
        source = json.loads(args.input.read_bytes()) if args.input else {
            "version": "local", "development_families": ["demo"], "calibration_families": [],
            "held_out": [], "comparisons": [],
        }
        if args.case_keys:
            keys = json.loads(args.case_keys.read_bytes())
            if set(keys) != {case["case_id"] for case in source["comparisons"]} or any(
                "key" in case for case in source["comparisons"]
            ):
                parser.error("非公開の正解表と案件IDが一致しません")
            for case in source["comparisons"]:
                case["key"] = keys[case["case_id"]]
        records = Evaluation.model_validate_json(json.dumps(source, ensure_ascii=False))
        audit = Audit.model_validate_json(args.audit.read_text()) if args.audit else None
        capture = Capture.model_validate_json(args.capture.read_bytes()) if args.capture else None
        proofs = [AdoptionEvidence.model_validate_json(path.read_bytes()) for path in args.case_evidence or []]
        originals = [json.loads(path.read_bytes()) for path in args.case_results or []]
        result = {
            "diagnostics": evaluate(records), **audited_evaluation(
                records, audit, inventory, capture, proofs,
                policy_runs=read_policy_runs(args.policy_runs) if args.policy_runs else None,
                held_out_key=key, case_results=originals,
            ),
        }
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
