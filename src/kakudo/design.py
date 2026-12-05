"""Load a connection design, resolve ledger references, and run a case."""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from decimal import Decimal
from pathlib import Path
from typing import Annotated, TypeVar

from pydantic import Field

from .design_constraints import ConstraintPlan, prepare_constraints
from .ledger import Candidate, CandidateId, Constraint, EntryId, Estimate, Fact, LedgerEntry, Question, QuestionId, Text, load_ledger
from .mapping.dsl import references
from .mapping.intake import Intake, OperationSelector, SourceFormat, intake, normalized_pair
from .mapping.jsonio import decode_json
from .mapping.models import Contract, Evidence, Expression, Name, Nonnegative, SpecPair, Template
from .mapping.problem import Problem, build_problem
from .mapping.solver import Solution, solve

EntryT = TypeVar("EntryT", bound=LedgerEntry)


class SchemaInput(Contract):
    file: Text
    format: SourceFormat = "json-schema"
    operation: OperationSelector | None = None
    field_basis: dict[Name, EntryId]


class ProposedMapping(Contract):
    basis: EntryId
    outputs: Annotated[dict[Name, Expression], Field(min_length=1)]
    cost_estimate_ids: list[EntryId] = Field(default_factory=list)


class ChangeCondition(Contract):
    statement: Text
    ledger_ids: Annotated[list[EntryId], Field(min_length=1)]


class DesignCase(Contract):
    source: Name
    scope: Text
    decision: Text
    candidates: list[CandidateId]
    samples: list[dict] = Field(default_factory=list)
    search_ms: Nonnegative = 2000
    verify_ms: Nonnegative = 1000


class QuestionCosts(Contract):
    confirmation_estimate_ids: Annotated[list[EntryId], Field(min_length=1)]
    rework_estimate_ids: Annotated[list[EntryId], Field(min_length=1)]


class DesignFile(Contract):
    id: Name
    title: Text
    basis: EntryId
    ledger: Text
    sources: dict[Name, SchemaInput]
    target: SchemaInput
    candidates: dict[CandidateId, ProposedMapping]
    conditions: list[ChangeCondition]
    default_case: Name
    cases: dict[Name, DesignCase]
    question_costs: dict[QuestionId, QuestionCosts] = Field(default_factory=dict)


@dataclass(frozen=True)
class SchemaVersion:
    fact_id: str
    document: str
    expected: str
    actual: str

    @property
    def changed(self) -> bool:
        return self.expected != self.actual


@dataclass(frozen=True)
class DesignRun:
    design: DesignFile
    case_id: str
    case: DesignCase
    entries: dict[str, LedgerEntry]
    problem: Problem
    constraint_plan: ConstraintPlan
    solution: Solution
    schema_versions: tuple[SchemaVersion, ...] = ()


def dependencies(entries: dict[str, LedgerEntry], entry_ids: list[str] | tuple[str, ...]) -> list[LedgerEntry]:
    pending = list(entry_ids)
    seen: set[str] = set()
    while pending:
        entry_id = pending.pop()
        if entry_id not in entries:
            raise ValueError(f"unknown ledger entry {entry_id}")
        if entry_id not in seen:
            seen.add(entry_id)
            pending.extend(entries[entry_id].depends_on)
    return [entries[id_] for id_ in sorted(seen)]


def typed_entry(entries: dict[str, LedgerEntry], id_: str, type_: type[EntryT]) -> EntryT:
    entry = entries.get(id_)
    if not isinstance(entry, type_):
        raise ValueError(f"{id_}: expected a {type_.__name__.lower()} entry in the ledger")
    return entry


def _basis(entries: dict[str, LedgerEntry], id_: str, original: Evidence | None = None) -> Evidence:
    entry = entries.get(id_)
    if not isinstance(entry, Fact | Estimate | Question):
        raise ValueError(f"{id_}: a fact, estimate, or question is required as evidence")
    if original is None:
        if isinstance(entry, Fact):
            record = entry.evidence[0]
            original = Evidence(document=record.document, location=record.location, version=record.version or "1")
        else:
            original = Evidence(document="仮定台帳", location=entry.id)
    certainty = "unknown"
    if entry.status == "active":
        if isinstance(entry, Fact):
            certainty = "confirmed"
        elif isinstance(entry, Estimate):
            certainty = "inferred"
    return original.model_copy(update={"ledger_id": id_, "certainty": certainty})


def _read_schema(root: Path, descriptor: SchemaInput, entries: dict[str, LedgerEntry]) -> Intake:
    parsed = intake(root / descriptor.file, descriptor.format, descriptor.operation)
    missing = descriptor.field_basis.keys() - {field.id for field in parsed.fields}
    if missing:
        raise ValueError(f"{descriptor.file}: evidence refers to unknown fields {sorted(missing)}")
    return replace(parsed, fields=[
        field.model_copy(update={"evidence": _basis(entries, descriptor.field_basis[field.id], field.evidence)})
        if field.id in descriptor.field_basis else field
        for field in parsed.fields
    ])


def _templates(design: DesignFile, case: DesignCase, entries: dict[str, LedgerEntry]) -> list[Template]:
    if len(set(case.candidates)) != len(case.candidates):
        raise ValueError("case contains duplicate candidate IDs")
    missing = set(case.candidates) - design.candidates.keys()
    if missing:
        raise ValueError(f"case refers to undeclared candidates {sorted(missing)}")

    templates = []
    for id_, proposed in sorted(design.candidates.items()):
        candidate = typed_entry(entries, id_, Candidate)
        refs = set().union(*(references(expression) for expression in proposed.outputs.values()))
        if refs != set(candidate.input_fields) or proposed.outputs.keys() != set(candidate.output_fields):
            raise ValueError(f"{id_}: expression inputs and outputs must match the ledger candidate")
        if proposed.basis not in {entry.id for entry in dependencies(entries, candidate.depends_on)}:
            raise ValueError(f"{id_}: evidence {proposed.basis} is outside the ledger candidate's dependencies")
        for estimate_id in proposed.cost_estimate_ids:
            typed_entry(entries, estimate_id, Estimate)
        if id_ in case.candidates:
            if candidate.status != "active":
                raise ValueError(f"{id_}: only active candidates can be submitted")
            templates.append(Template(
                id=id_, ledger_id=id_, outputs=proposed.outputs, evidence=_basis(entries, proposed.basis),
            ))
    return templates


def load_design(path: Path) -> DesignFile:
    raw = path.read_text(encoding="utf-8")
    exact = decode_json(raw, path.name, parse_float=Decimal)
    design = DesignFile.model_validate_json(raw)
    # Keep the original decimal digits after validating the design's JSON structure.
    for id_, case in design.cases.items():
        case.samples = exact["cases"][id_].get("samples", [])
    return design


def _schema_versions(root: Path, entries: dict[str, LedgerEntry], versions: dict[Path, str]) -> tuple[SchemaVersion, ...]:
    checks = []
    for entry in sorted(entries.values(), key=lambda item: item.id):
        if not isinstance(entry, Fact) or entry.status != "active":
            continue
        for record in entry.evidence:
            if record.version is None or not re.fullmatch(r"sha256:[0-9a-f]{64}", record.version):
                continue
            actual = versions.get((root / record.document).resolve())
            if actual is not None:
                checks.append(SchemaVersion(entry.id, record.document, record.version, actual))
    return tuple(checks)


def run_design(path: Path, case_id: str | None = None) -> DesignRun:
    design = load_design(path)
    case_id = design.default_case if case_id is None else case_id
    case = design.cases.get(case_id)
    if case is None:
        raise ValueError(f"unknown case {case_id!r}. Available cases: {', '.join(sorted(design.cases))}")
    source = design.sources.get(case.source)
    if source is None:
        raise ValueError(f"{case_id}: unknown source {case.source!r}")

    entries = {entry.id: entry for entry in load_ledger(path.parent / design.ledger).entries}
    for condition in design.conditions:
        dependencies(entries, condition.ledger_ids)
    source_schema = _read_schema(path.parent, source, entries)
    target_schema = _read_schema(path.parent, design.target, entries)
    schema_versions = _schema_versions(path.parent, entries, {
        (path.parent / descriptor.file).resolve(): schema.file_version
        for descriptor, schema in ((source, source_schema), (design.target, target_schema))
        if schema.file_version is not None
    })
    spec = normalized_pair(design.id, source_schema, target_schema)
    spec = SpecPair.model_validate({
        **spec.model_dump(exclude_unset=True),
        "templates": _templates(design, case, entries),
        "evidence": _basis(entries, design.basis),
        "samples": case.samples,
    })
    rules = tuple(entry for _, entry in sorted(entries.items())
                  if isinstance(entry, Constraint) and entry.status == "active" and entry.rule is not None)
    constraint_plan = prepare_constraints(spec, rules, case.search_ms, case.verify_ms)
    problem = build_problem(spec, constraint_plan.experiment,
                            unavailable_prerequisites=constraint_plan.unavailable_prerequisites)
    return DesignRun(design, case_id, case, entries, problem, constraint_plan, solve(problem), schema_versions)
