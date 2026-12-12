"""Normalize candidate mappings and evaluate fixed selections."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from typing import cast

from pydantic import Field as Constraint

from kakudo.ledger import CandidateId, EntryId

from .dsl import FieldLookup, aggregate_domain, check_output, complexity, infer, references
from .models import Contract, Evidence, Experiment, Expression, Field, RecordGroup, SpecPair, number

VERSION = 1


def canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def digest(value: object) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def document(model: Contract) -> dict:
    return model.model_dump(mode="json", exclude_unset=True)


class Candidate(Contract):
    id: str
    inputs: list[str]
    outputs: dict[str, Expression]
    evidence: Evidence
    similarity: int
    complexity: int
    loss: int = 0
    score: int
    ledger_id: CandidateId | None = None
    ledger_ids: tuple[EntryId, ...] = ()
    unconfirmed_evidence: tuple[Evidence, ...] = ()


class Diagnostic(Contract):
    code: str
    subject: str
    detail: str = ""
    ledger_ids: tuple[EntryId, ...] = ()


class Problem(Contract):
    schema_version: int = VERSION
    id: str
    spec: SpecPair
    experiment: Experiment
    assumptions: list[str]
    candidates: list[Candidate]
    diagnostics: list[Diagnostic]
    pruned: list[str] = Constraint(default_factory=list)
    include_unconfirmed: bool
    fixed_candidates: tuple[str, ...] = ()


def problem_identity(problem: Problem) -> str:
    payload = document(problem)
    del payload["id"]
    return digest(payload)


def require_candidate(problem: Problem, candidate_id: str) -> Problem:
    """Compare an alternative while retaining the original score and constraints."""
    if not any(candidate.id == candidate_id for candidate in problem.candidates):
        raise ValueError(f"cannot fix an unchecked candidate: {candidate_id}")
    fixed = tuple(sorted({*problem.fixed_candidates, candidate_id}))
    constrained = problem.model_copy(update={"fixed_candidates": fixed})
    return constrained.model_copy(update={"id": problem_identity(constrained)})


def _terms(field: Field) -> set[str]:
    text = " ".join([field.id, *field.aliases])
    return set(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", text).casefold()))


def _eligible(field: Field, fallback: Evidence, assumptions: set[str], side: str) -> bool:
    return (field.evidence or fallback).certainty == "confirmed" or f"{side}:{field.id}" in assumptions


@dataclass(frozen=True, slots=True)
class _ScopedSources:
    fields: dict[str, Field]
    groups: dict[str, RecordGroup]
    group_id: str | None

    def get(self, field_id: str, /) -> Field | None:
        field = self.fields.get(field_id)
        if field is None or field.group is None:
            return field
        ancestor = self.group_id
        while ancestor is not None:
            if ancestor == field.group:
                return field
            ancestor = self.groups[ancestor].parent
        return None


class _MappingIndex:
    """Field lookups for one validation pass over a normalized specification."""

    def __init__(self, spec: SpecPair, experiment: Experiment, include_unconfirmed: bool) -> None:
        self.spec = spec
        self.experiment = experiment
        self.include_unconfirmed = include_unconfirmed
        self.source = {field.id: field for field in spec.source}
        self.target = {field.id: field for field in spec.target}
        self.groups = {group.id: group for group in spec.groups}
        self.assumptions = set(experiment.assume_fields)
        self.eligible_sources = self.source if include_unconfirmed else {
            key: field for key, field in self.source.items()
            if _eligible(field, spec.evidence, self.assumptions, "source")
        }
        self._scopes: dict[str | None, _ScopedSources] = {}

    def available_sources(self, group_id: str | None) -> FieldLookup:
        scope = self._scopes.get(group_id)
        if scope is None:
            scope = _ScopedSources(self.eligible_sources, self.groups, group_id)
            self._scopes[group_id] = scope
        return scope


def _check_repeat_evidence(index: _MappingIndex) -> None:
    if index.include_unconfirmed:
        return
    for group in index.spec.groups:
        if group.repeat_from is not None and (
            group.repeat_from not in index.eligible_sources
            or (group.target_evidence or group.evidence or index.spec.evidence).certainty != "confirmed"
        ):
            raise ValueError(f"{group.id}: repeat rule or repeat source is unconfirmed")


def check_mapping(spec: SpecPair, experiment: Experiment, outputs: dict[str, Expression], *,
                  include_unconfirmed: bool = True) -> tuple[list[str], tuple[Evidence, ...]]:
    """Check all outputs in a bundle against the normalized contract."""
    return _check_mapping(_MappingIndex(spec, experiment, include_unconfirmed), outputs)


def _check_mapping(index: _MappingIndex, outputs: dict[str, Expression]) -> tuple[list[str], tuple[Evidence, ...]]:
    spec, include_unconfirmed = index.spec, index.include_unconfirmed
    source, target, groups = index.source, index.target, index.groups
    assumptions = index.assumptions
    inputs: set[str] = set()
    evidence: list[Evidence] = []

    def group_of(group_id: str | None) -> RecordGroup | None:
        return None if group_id is None else groups.get(group_id)

    def collect(*items: Evidence) -> None:
        for item in items:
            if item not in evidence:
                evidence.append(item)

    def collect_scope(group_id: str | None, *, target_side: bool) -> None:
        while group_id is not None:
            group = groups[group_id]
            side_evidence = group.target_evidence if target_side else None
            collect(side_evidence or group.evidence or spec.evidence)
            if target_side and group.repeat_from is not None:
                collect(source[group.repeat_from].evidence or spec.evidence)
            group_id = group.parent

    def domain(expression: Expression, group_id: str | None):
        def structural(expr: Expression):
            if expr.op == "position":
                current = group_of(group_id)
                if current is None or current.direction != "target":
                    raise ValueError("position requires an expanded output record")
                assert current.repeat_from is not None  # RecordGroup requires a repeat source for target groups
                repeat = source[current.repeat_from]
                maximum = max(cast("list[int]", repeat.enum)) if repeat.enum else int(number(repeat.maximum))
                return aggregate_domain(expr, 1, max(1, maximum))
            group = group_of(expr.group)
            if group is None or group.parent != group_id or group.direction == "target":
                raise ValueError(f"{expr.group}: aggregation requires a direct source child group")
            group_evidence = group.evidence or spec.evidence
            if not include_unconfirmed and group_evidence.certainty != "confirmed":
                raise ValueError(f"{expr.group}: aggregate group cardinality is unconfirmed")
            collect_scope(group.id, target_side=False)
            minimum = group.minimum if group.presence_required or group.check_cardinality_when_missing else 0
            member = domain(expr.args[0], group.id) if expr.args else None
            return aggregate_domain(expr, minimum, group.maximum, member)

        return infer(expression, index.available_sources(group_id), spec.relations, structural)

    for field_id, expr in sorted(outputs.items()):
        field = target.get(field_id)
        if field is None or field.excluded:
            raise ValueError(f"{field_id}: target_unavailable")
        if not include_unconfirmed and not _eligible(field, spec.evidence, assumptions, "target"):
            raise ValueError(f"{field_id}: target_meaning_unconfirmed")
        try:
            check_output(domain(expr, field.group), field)
            group = group_of(field.group)
            source_keys = spec.source_keys if group is None else group.source_keys
            target_keys = spec.target_keys if group is None else group.target_keys
            if field.id in target_keys:
                if group is not None and group.direction == "target":
                    if expr.op != "position":
                        raise ValueError("expanded_record_key_requires_position")
                else:
                    position = target_keys.index(field.id)
                    if (
                        len(target_keys) != len(source_keys)
                        or expr.op != "ref" or expr.field != source_keys[position]
                    ):
                        raise ValueError("record_key_preservation_not_guaranteed")
        except ValueError as error:
            raise ValueError(f"{field_id}: {error}") from error
        inputs.update(references(expr))
        collect(field.evidence or spec.evidence)
        collect_scope(field.group, target_side=True)
    for key in sorted(inputs):
        collect(source[key].evidence or spec.evidence)
        collect_scope(source[key].group, target_side=False)
    return sorted(inputs), tuple(evidence)


def _score(experiment: Experiment, outputs: int, similarity: int, operations: int, loss: int) -> int:
    weights = experiment.weights
    return (weights.coverage * outputs + weights.similarity * similarity
            - weights.complexity * operations - weights.loss * loss)


def compile_candidate(spec: SpecPair, experiment: Experiment, candidate_id: str,
                      outputs: dict[str, Expression], evidence: Evidence,
                      similarity: int = 0, loss: int = 0, *,
                      ledger_id: str | None = None, include_unconfirmed: bool = True) -> Candidate:
    index = _MappingIndex(spec, experiment, include_unconfirmed)
    return _compile_candidate(index, candidate_id, outputs, evidence, similarity, loss, ledger_id=ledger_id)


def _compile_candidate(index: _MappingIndex, candidate_id: str, outputs: dict[str, Expression], evidence: Evidence,
                       similarity: int, loss: int, *, ledger_id: str | None) -> Candidate:
    if not outputs:
        raise ValueError("a candidate must produce at least one output")
    inputs, basis = _check_mapping(index, outputs)
    basis = (evidence, *(item for item in basis if item != evidence))
    operations = sum(complexity(expr) for expr in outputs.values())
    return Candidate(
        id=candidate_id, inputs=inputs, outputs=outputs, evidence=evidence,
        similarity=similarity, complexity=operations, loss=loss,
        score=_score(index.experiment, len(outputs), similarity, operations, loss),
        ledger_id=ledger_id, ledger_ids=_ledger_ids(basis, ledger_id),
        unconfirmed_evidence=tuple(item for item in basis if item.certainty != "confirmed"),
    )


def _ledger_ids(evidence: tuple[Evidence, ...], candidate: str | None = None) -> tuple[str, ...]:
    ids = {item.ledger_id for item in evidence if item.ledger_id is not None}
    if candidate is not None:
        ids.add(candidate)
    return tuple(sorted(ids))


def check_frozen_candidates(problem: Problem) -> None:
    index = _MappingIndex(problem.spec, problem.experiment, problem.include_unconfirmed)
    _check_repeat_evidence(index)
    if len({item.id for item in problem.candidates}) != len(problem.candidates):
        raise ValueError("saved problem contains duplicate candidate IDs")
    for item in problem.candidates:
        compiled = _compile_candidate(
            index, item.id, item.outputs, item.evidence, item.similarity, item.loss, ledger_id=item.ledger_id,
        )
        if compiled != item:
            raise ValueError(f"{item.id}: saved candidate metadata does not match its expressions")


def build_problem(spec: SpecPair, experiment: Experiment, *, generate_references: bool = False,
                  include_unconfirmed: bool = True, unavailable_prerequisites: frozenset[str] = frozenset()) -> Problem:
    """Check templates, including dependencies on known prerequisites outside the case."""
    index = _MappingIndex(spec, experiment, include_unconfirmed)
    _check_repeat_evidence(index)
    candidates: list[Candidate] = []
    diagnostics: list[Diagnostic] = []
    sources, targets = index.source, index.target
    field_ids = {f"source:{key}" for key in sources} | {f"target:{key}" for key in targets}
    if experiment.capacities.keys() - sources.keys():
        raise ValueError("capacity refers to an unknown source")
    if index.assumptions - field_ids or set(experiment.assume_templates) - {t.id for t in spec.templates}:
        raise ValueError("assumption refers to an unknown field or template")
    known_ids: set[str] = set()

    def offer(candidate_id, outputs, evidence, similarity=0, loss=0, ledger_id=None):
        known_ids.add(candidate_id)
        fields = [targets[key] for key in sorted(outputs) if key in targets]
        refs = set().union(*(references(expression) for expression in outputs.values()))
        fields.extend(sources[key] for key in sorted(refs) if key in sources)
        related_ids = _ledger_ids((evidence, *(field.evidence or spec.evidence for field in fields)), ledger_id)
        if (not include_unconfirmed and candidate_id.startswith("template:") and evidence.certainty != "confirmed"
                and candidate_id.removeprefix("template:") not in experiment.assume_templates):
            diagnostics.append(Diagnostic(code="basis_unconfirmed", subject=candidate_id, ledger_ids=related_ids))
            return
        try:
            candidate = _compile_candidate(index, candidate_id, outputs, evidence, similarity, loss, ledger_id=ledger_id)
        except ValueError as error:
            diagnostics.append(Diagnostic(
                code="candidate_rejected", subject=candidate_id, detail=str(error), ledger_ids=related_ids,
            ))
            return
        candidates.append(candidate)

    if generate_references:
        for target in sorted(spec.target, key=lambda field: field.id):
            if target.excluded:
                continue
            terms = _terms(target)
            for source in sorted(spec.source, key=lambda field: field.id):
                overlap = terms & _terms(source)
                if overlap or experiment.reference_pool == "compatible":
                    offer(f"ref:{target.id}:{source.id}", {target.id: Expression(op="ref", field=source.id)},
                          target.evidence or spec.evidence, 2 if target.id == source.id else int(bool(overlap)))
            if "default" in target.model_fields_set:
                offer(f"default:{target.id}", {target.id: Expression(op="literal", value=target.default)},
                      target.evidence or spec.evidence)
    for template in sorted(spec.templates, key=lambda template: template.id):
        offer(f"template:{template.id}", template.outputs, template.evidence,
              loss=template.loss, ledger_id=template.ledger_id)

    constraint_ids = set(experiment.requires) | {candidate for pair in experiment.excludes for candidate in pair}
    prerequisite_ids = {dependency for values in experiment.requires.values() for dependency in values}
    unknown = (constraint_ids | (prerequisite_ids - unavailable_prerequisites)) - known_ids
    if unknown:
        raise ValueError(f"selection constraint references unknown candidates: {sorted(unknown)}")

    pruned: list[str] = []
    limit = experiment.candidate_limit_per_output
    if limit is not None:
        counts: dict[str, int] = {}
        retained = []
        def rank_key(item: Candidate) -> tuple:
            if experiment.reference_pool == "lexical":
                return (-item.score, item.id)
            if not item.id.startswith("ref:"):
                return (0, 0, -item.score, item.id)
            return (1, -item.similarity, -item.score, item.id)

        for candidate in sorted(candidates, key=rank_key):
            if any(counts.get(output, 0) >= limit for output in candidate.outputs):
                pruned.append(candidate.id)
                continue
            retained.append(candidate)
            for output in candidate.outputs:
                counts[output] = counts.get(output, 0) + 1
        candidates = retained

    covered = {output for candidate in candidates for output in candidate.outputs}
    if include_unconfirmed:
        for candidate in sorted(candidates, key=lambda item: item.id):
            if candidate.unconfirmed_evidence:
                diagnostics.append(Diagnostic(
                    code="meaning_unconfirmed", subject=candidate.id, ledger_ids=candidate.ledger_ids,
                ))
    for field in sorted(spec.target, key=lambda item: item.id):
        if field.id in covered or field.excluded:
            continue
        code = "specification_gap" if not _eligible(field, spec.evidence, index.assumptions, "target") else (
            "required_without_candidate" if field.required else "optional_without_candidate"
        )
        diagnostics.append(Diagnostic(
            code=code, subject=field.id, ledger_ids=_ledger_ids((field.evidence or spec.evidence,)),
        ))
    problem = Problem(
        id="", schema_version=VERSION, spec=spec, experiment=experiment,
        candidates=sorted(candidates, key=lambda c: c.id),
        assumptions=sorted({
            *experiment.assume_fields, *(f"template:{key}" for key in experiment.assume_templates),
        }), diagnostics=diagnostics, pruned=sorted(pruned), include_unconfirmed=include_unconfirmed,
    )
    return problem.model_copy(update={"id": problem_identity(problem)})


def validate_selection(problem: Problem, selection: list[str]) -> tuple[int, dict[str, Expression]]:
    candidates = {candidate.id: candidate for candidate in problem.candidates}
    chosen = set(selection)
    if len(chosen) != len(selection) or chosen - candidates.keys():
        raise ValueError("selection contains duplicated or unknown candidate IDs")
    if not chosen.issuperset(problem.fixed_candidates):
        raise ValueError("selection is missing a fixed candidate")
    outputs: dict[str, Expression] = {}
    usage: dict[str, int] = {}
    score = 0
    index = _MappingIndex(problem.spec, problem.experiment, problem.include_unconfirmed)
    for candidate_id in selection:
        item = candidates[candidate_id]
        if outputs.keys() & item.outputs.keys():
            raise ValueError("multiple producers for an output")
        outputs.update(item.outputs)
        inputs, _ = _check_mapping(index, item.outputs)
        for field in inputs:
            usage[field] = usage.get(field, 0) + 1
        operations = sum(complexity(expr) for expr in item.outputs.values())
        score += _score(problem.experiment, len(item.outputs), item.similarity, operations, item.loss)
    for field in problem.spec.target:
        if field.required and field.id not in outputs:
            raise ValueError(f"missing required output: {field.id}")
    for field, capacity in problem.experiment.capacities.items():
        if usage.get(field, 0) > capacity:
            raise ValueError(f"capacity exceeded: {field}")
    for candidate, dependencies in problem.experiment.requires.items():
        if candidate in chosen and not chosen.issuperset(dependencies):
            raise ValueError(f"missing dependencies: {candidate}")
    for left, right in problem.experiment.excludes:
        if left in chosen and right in chosen:
            raise ValueError(f"mutually exclusive candidates: {left}, {right}")
    return score, outputs
