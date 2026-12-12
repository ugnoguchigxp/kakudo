"""Validate assumption ledgers and trace decisions affected by new evidence."""

from __future__ import annotations

from collections import defaultdict, deque
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from graphlib import CycleError, TopologicalSorter
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Literal, Self

import yaml
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator, model_validator
from yaml.constructor import ConstructorError
from yaml.nodes import MappingNode

Text = Annotated[str, Field(min_length=1)]
EntryId = Annotated[str, Field(pattern=r"^[FEQCOHTDM]-[0-9]{3,}$")]
CandidateId = Annotated[str, Field(pattern=r"^M-[0-9]{3,}$")]
QuestionId = Annotated[str, Field(pattern=r"^Q-[0-9]{3,}$")]
Number = Annotated[Decimal, Field(allow_inf_nan=False)]
Status = Literal["active", "replaced", "withdrawn"]


def _date_from_text(value: object) -> object:
    if not isinstance(value, str):
        return value
    try:
        return date.fromisoformat(value)
    except ValueError as error:
        raise ValueError("expected a valid ISO calendar date") from error


RecordedDate = Annotated[date, Field(strict=True), BeforeValidator(_date_from_text)]


class LedgerModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True, hide_input_in_errors=True)


class Evidence(LedgerModel):
    document: Text
    location: Text
    version: Text | None = None


class Measurement(LedgerModel):
    value: Number
    unit: Text


class Entry(LedgerModel):
    id: EntryId
    author: Text
    recorded_on: RecordedDate
    statement: Text
    status: Status = "active"
    depends_on: tuple[EntryId, ...] = ()
    replaces: tuple[EntryId, ...] = ()
    supports: tuple[EntryId, ...] = ()

    @field_validator("depends_on", "replaces", "supports")
    @classmethod
    def unique_references(cls, ids: tuple[str, ...]) -> tuple[str, ...]:
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate entry references")
        return ids


class Fact(Entry):
    kind: Literal["fact"]
    evidence: Annotated[tuple[Evidence, ...], Field(min_length=1)]
    measurement: Measurement | None = None


class Estimate(Entry):
    kind: Literal["estimate"]
    basis: Text
    low: Number
    typical: Number
    high: Number
    unit: Text

    @model_validator(mode="after")
    def ordered_range(self) -> Self:
        if not self.low <= self.typical <= self.high:
            raise ValueError("expected low <= typical <= high")
        return self


class Question(Entry):
    kind: Literal["question"]
    contact: Text
    question: Text
    fallback: Text
    generated_by: Text | None = None


class RequiredOutput(LedgerModel):
    type: Literal["required_output"]
    output_field: Text


class InputCapacity(LedgerModel):
    type: Literal["input_capacity"]
    input_field: Text
    capacity: Annotated[int, Field(strict=True, ge=0)]


class CandidateDependency(LedgerModel):
    type: Literal["dependency"]
    candidate_id: CandidateId
    required_candidate_id: CandidateId


class CandidateExclusion(LedgerModel):
    type: Literal["exclusion"]
    candidate_ids: tuple[CandidateId, CandidateId]


class AcceptedAssumption(LedgerModel):
    type: Literal["accepted_assumption"]
    question_id: QuestionId


ConstraintRule = Annotated[
    RequiredOutput | InputCapacity | CandidateDependency | CandidateExclusion | AcceptedAssumption,
    Field(discriminator="type"),
]


class Constraint(Entry):
    kind: Literal["constraint"]
    rule: ConstraintRule | None = None

    def rule_references(self) -> tuple[str, ...]:
        match self.rule:
            case CandidateDependency(candidate_id=candidate, required_candidate_id=required):
                return candidate, required
            case CandidateExclusion(candidate_ids=ids):
                return ids
            case AcceptedAssumption(question_id=question):
                return (question,)
            case _:
                return ()


class Objective(Entry):
    kind: Literal["objective"]


class Hypothesis(Entry):
    kind: Literal["hypothesis"]
    unknown_other: Annotated[bool, Field(strict=True)] = False


class Trial(Entry):
    kind: Literal["trial"]
    method: Text
    result: Text


class Decision(Entry):
    kind: Literal["decision"]


class Candidate(Entry):
    kind: Literal["candidate"]
    input_fields: tuple[Text, ...]
    output_fields: Annotated[tuple[Text, ...], Field(min_length=1)]


LedgerEntry = Annotated[
    Fact | Estimate | Question | Constraint | Objective | Hypothesis | Trial | Decision | Candidate,
    Field(discriminator="kind"),
]

def replacement_index(entries: Iterable[LedgerEntry]) -> dict[str, LedgerEntry]:
    return {target: entry for entry in entries for target in entry.replaces}


def latest_revision(entry: LedgerEntry, successors: Mapping[str, LedgerEntry]) -> LedgerEntry:
    while entry.status == "replaced":
        entry = successors[entry.id]
    return entry


def estimate_limits(estimate: Estimate, successors: Mapping[str, LedgerEntry]) -> tuple[LedgerEntry, tuple[Decimal, Decimal, Decimal]]:
    """Use a measurement as the usual value and retain the scenario's original range."""
    current = latest_revision(estimate, successors)
    if current.status == "active":
        if isinstance(current, Estimate) and current.unit == estimate.unit:
            return current, (current.low, current.typical, current.high)
        if isinstance(current, Fact) and current.measurement and current.measurement.unit == estimate.unit:
            usual = current.measurement.value
            return current, (min(estimate.low, usual), usual, max(estimate.high, usual))
    raise ValueError(f"{estimate.id}: 同じ単位 {estimate.unit} の有効な推定または実測値が必要です。")


@dataclass(frozen=True)
class EffectiveEstimate:
    original: Estimate
    source: LedgerEntry
    low: Decimal
    typical: Decimal
    high: Decimal


def effective_estimates(entries: Iterable[LedgerEntry], *, skip_withdrawn: bool = True) -> Iterator[EffectiveEstimate]:
    """Resolve the ranges in ledger order and retain the original and current evidence."""
    entries = tuple(entries)
    successors = replacement_index(entries)
    for entry in entries:
        if isinstance(entry, Estimate) and (not skip_withdrawn or entry.status != "withdrawn"):
            source, values = estimate_limits(entry, successors)
            yield EffectiveEstimate(entry, source, *values)


PREFIXES = {
    "fact": "F",
    "estimate": "E",
    "question": "Q",
    "constraint": "C",
    "objective": "O",
    "hypothesis": "H",
    "trial": "T",
    "decision": "D",
    "candidate": "M",
}


class ReassessmentReason(LedgerModel):
    estimate_id: EntryId
    replacement_id: EntryId
    dependency_path: tuple[EntryId, ...]


class FactReassessmentReason(LedgerModel):
    fact_id: EntryId
    replacement_id: EntryId
    dependency_path: tuple[EntryId, ...]


class Reassessment(LedgerModel):
    decision_id: EntryId
    statement: Text
    status: Status
    reasons: tuple[ReassessmentReason | FactReassessmentReason, ...]


def _check_cycles(graph: dict[str, tuple[str, ...]], relation: str) -> None:
    try:
        TopologicalSorter(graph).prepare()
    except CycleError as error:
        cycle = " -> ".join(error.args[1])
        raise ValueError(f"{relation} cycle: {cycle}") from error


class Ledger(LedgerModel):
    entries: tuple[LedgerEntry, ...]

    @model_validator(mode="after")
    def validate_relationships(self) -> Self:
        entries_by_id: dict[str, LedgerEntry] = {}
        for entry in self.entries:
            if entry.id in entries_by_id:
                raise ValueError(f"duplicate entry ID: {entry.id}")
            expected_prefix = PREFIXES[entry.kind]
            if not entry.id.startswith(f"{expected_prefix}-"):
                raise ValueError(f"{entry.id}: {entry.kind} IDs must start with {expected_prefix}-")
            entries_by_id[entry.id] = entry

        replacements: dict[str, str] = {}
        for entry in self.entries:
            rule_refs = entry.rule_references() if isinstance(entry, Constraint) else ()
            if len(rule_refs) != len(set(rule_refs)):
                raise ValueError(f"{entry.id}: the constraint requires distinct candidate IDs")
            for target in (*entry.depends_on, *entry.replaces, *entry.supports, *rule_refs):
                if target not in entries_by_id:
                    raise ValueError(f"{entry.id}: unknown entry ID {target}")
                if target == entry.id:
                    raise ValueError(f"{entry.id}: an entry cannot refer to itself")

            for target_id in entry.replaces:
                target_entry = entries_by_id[target_id]
                if isinstance(target_entry, Decision) and not isinstance(entry, Decision):
                    raise ValueError(f"{entry.id}: only a decision can replace decision {target_id}")
                if isinstance(target_entry, Estimate) and not isinstance(entry, Fact | Estimate):
                    raise ValueError(f"{entry.id}: only a fact or estimate can replace estimate {target_id}")
                if target_id in replacements:
                    raise ValueError(f"{target_id}: multiple replacements ({replacements[target_id]}, {entry.id})")
                replacements[target_id] = entry.id

        for entry in self.entries:
            if (entry.status == "replaced") != (entry.id in replacements):
                raise ValueError(f"{entry.id}: replaced status and incoming replaces reference must agree")

        _check_cycles({entry.id: entry.depends_on for entry in self.entries}, "dependency")
        _check_cycles({entry.id: entry.replaces for entry in self.entries}, "replacement")

        active_hypotheses = [
            entry for entry in self.entries if isinstance(entry, Hypothesis) and entry.status == "active"
        ]
        if active_hypotheses and not any(entry.unknown_other for entry in active_hypotheses):
            raise ValueError("active hypotheses must include an entry with unknown_other: true")
        return self

    def reassessments(self) -> tuple[Reassessment, ...]:
        """Return unresolved decisions with a shortest path to each replaced fact or estimate."""
        dependents: dict[str, list[str]] = defaultdict(list)
        decisions: dict[str, Decision] = {}
        replacements = replacement_index(self.entries)
        replaced_bases: list[Fact | Estimate] = []
        for entry in sorted(self.entries, key=lambda entry: entry.id):
            for target in entry.depends_on:
                dependents[target].append(entry.id)
            if isinstance(entry, Decision) and entry.status != "replaced":
                decisions[entry.id] = entry
            if isinstance(entry, Fact | Estimate) and entry.status == "replaced":
                replaced_bases.append(entry)

        reasons: dict[str, list[ReassessmentReason | FactReassessmentReason]] = defaultdict(list)
        for basis in replaced_bases:
            queue = deque([basis.id])
            predecessor: dict[str, str] = {}
            while queue:
                current = queue.popleft()
                for dependent in dependents.get(current, ()):
                    if dependent not in predecessor:
                        predecessor[dependent] = current
                        queue.append(dependent)

                if current in decisions:
                    path = [current]
                    while path[-1] != basis.id:
                        path.append(predecessor[path[-1]])
                    replacement_id = replacements[basis.id].id
                    reason = (
                        ReassessmentReason(estimate_id=basis.id, replacement_id=replacement_id, dependency_path=tuple(path))
                        if isinstance(basis, Estimate)
                        else FactReassessmentReason(fact_id=basis.id, replacement_id=replacement_id, dependency_path=tuple(path))
                    )
                    reasons[current].append(reason)

        return tuple(
            Reassessment(
                decision_id=decision_id,
                statement=decision.statement,
                status=decision.status,
                reasons=tuple(reasons[decision_id]),
            )
            for decision_id, decision in decisions.items()
            if decision_id in reasons
        )


if TYPE_CHECKING:
    _SafeLoader = yaml.SafeLoader
else:
    _SafeLoader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


class _LedgerLoader(_SafeLoader):
    def construct_mapping(  # pyright: ignore[reportIncompatibleMethodOverride]
        self, node: MappingNode, deep: bool = False,
    ) -> dict[str, object]:
        self.flatten_mapping(node)
        mapping = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if not isinstance(key, str):
                raise ConstructorError(None, None, "ledger mapping keys must be strings", key_node.start_mark)
            if key in mapping:
                raise ConstructorError(None, None, f"duplicate YAML key: {key}", key_node.start_mark)
            mapping[key] = self.construct_object(value_node, deep=deep)
        return mapping


# Keep date scalars as text so invalid dates are reported at the ledger field.
_LedgerLoader.add_constructor("tag:yaml.org,2002:timestamp", _LedgerLoader.construct_scalar)


def load_ledger(path: str | Path) -> Ledger:
    """Load and validate a UTF-8 YAML assumption ledger."""
    return parse_ledger(Path(path).read_text(encoding="utf-8"))


def parse_ledger(text: str) -> Ledger:
    return Ledger.model_validate(yaml.load(text, Loader=_LedgerLoader))
