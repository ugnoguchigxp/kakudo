"""Connect ledger constraints to the selection model and check their coverage."""

from __future__ import annotations

from dataclasses import asdict, dataclass

from .ledger import AcceptedAssumption, CandidateDependency, CandidateExclusion, Constraint, InputCapacity, RequiredOutput
from .mapping.models import Experiment, SpecPair
from .mapping.solver import ModelConstraint


@dataclass(frozen=True)
class ConstraintPlan:
    experiment: Experiment
    rules: tuple[Constraint, ...]
    intended: dict[str, ModelConstraint]
    unavailable_prerequisites: frozenset[str]


def prepare_constraints(spec: SpecPair, rules: tuple[Constraint, ...], search_ms: int, verify_ms: int) -> ConstraintPlan:
    sources = {field.id for field in spec.source}
    capacities: dict[str, int] = {}
    requires: dict[str, list[str]] = {}
    excludes: list[tuple[str, str]] = []
    intended = {}
    unavailable_prerequisites = set()
    templates = {template.ledger_id: f"template:{template.id}" for template in spec.templates}

    for entry in rules:
        match entry.rule:
            case RequiredOutput(output_field=field):
                intended[entry.id] = ModelConstraint("required_output", (field,))
            case InputCapacity(input_field=field, capacity=capacity) if field in sources:
                if field in capacities and capacities[field] != capacity:
                    raise ValueError(f"{entry.id}: conflicting capacities for {field}")
                capacities[field] = capacity
                intended[entry.id] = ModelConstraint("input_capacity", (field,), capacity)
            case CandidateDependency(candidate_id=left, required_candidate_id=right) if left in templates:
                candidate = templates[left]
                required = templates.get(right, f"template:{right}")
                if right not in templates:
                    unavailable_prerequisites.add(required)
                requirements = requires.setdefault(candidate, [])
                if required not in requirements:
                    requirements.append(required)
                intended[entry.id] = ModelConstraint("dependency", (candidate, required))
            case CandidateExclusion(candidate_ids=(left, right)) if {left, right} <= templates.keys():
                first, second = sorted((templates[left], templates[right]))
                pair = (first, second)
                if pair not in excludes:
                    excludes.append(pair)
                intended[entry.id] = ModelConstraint("exclusion", pair)

    return ConstraintPlan(
        experiment=Experiment(search_ms=search_ms, verify_ms=verify_ms, capacities=capacities, requires=requires, excludes=excludes),
        rules=rules,
        intended=intended,
        unavailable_prerequisites=frozenset(unavailable_prerequisites),
    )


def audit_constraints(plan: ConstraintPlan, spec: SpecPair, encoded: tuple[ModelConstraint, ...],
                      checked_ids: set[str], question_ids: set[str], active_questions: set[str],
                      active_facts: set[str]) -> dict:
    target_evidence = {field.id: field.evidence or spec.evidence for field in spec.target}
    modeled = []
    for model_rule in sorted(encoded, key=lambda rule: (rule.kind, rule.subjects)):
        ids = [id_ for id_, intended in plan.intended.items() if intended == model_rule]
        if model_rule.kind == "output_limit":
            evidence = target_evidence[model_rule.subjects[0]]
            if evidence.ledger_id in active_facts:
                ids.append(evidence.ledger_id)
        elif model_rule.kind == "fixed_candidate":
            candidate_id = model_rule.subjects[0].removeprefix("template:")
            if candidate_id in checked_ids:
                ids.append(candidate_id)
        modeled.append({**asdict(model_rule), "ledger_ids": ids, "status": "applied" if ids else "missing_ledger_basis"})

    ledger = []
    for entry in plan.rules:
        status = "not_applied"
        detail = "この仕様または候補に対応する制約が、選択モデルにありません。"
        rule = entry.rule
        assert rule is not None, "prepare_constraints receives only constraints with a rule"
        if plan.intended.get(entry.id) in encoded:
            status, detail = "applied", "選択モデルに反映済み。"
            if isinstance(rule, CandidateDependency) and rule.required_candidate_id not in checked_ids:
                detail = f"前提の {rule.required_candidate_id} を使えないため、{rule.candidate_id} を選べません。"
        elif isinstance(rule, CandidateDependency) and rule.candidate_id not in checked_ids:
            status, detail = "not_applicable", f"{rule.candidate_id} が選択対象にありません。"
        elif isinstance(rule, CandidateExclusion) and not set(rule.candidate_ids) <= checked_ids:
            status, detail = "not_applicable", "同時に選べる候補がそろっていません。"
        elif isinstance(rule, AcceptedAssumption):
            if rule.question_id not in question_ids:
                status, detail = "not_applicable", f"{rule.question_id} を前提にする候補は選択対象にありません。"
            elif rule.question_id in active_questions:
                status, detail = "recorded_assumption", f"{rule.question_id} を確認するまで部分案として扱います。"
            else:
                detail = f"{rule.question_id} は更新されています。候補と仮定の根拠を確認してください。"
        ledger.append({"id": entry.id, "kind": rule.type, "statement": entry.statement, "status": status, "detail": detail})

    return {"model": modeled, "ledger": ledger}
