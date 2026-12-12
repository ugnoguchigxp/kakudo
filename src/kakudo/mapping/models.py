"""Versioned input contracts for normalized interface specifications."""

from __future__ import annotations

import re
from fractions import Fraction
from typing import Annotated, Any, Literal, cast

from pydantic import BaseModel, ConfigDict, Field as Constraint, model_validator

from kakudo.ledger import CandidateId, EntryId


Atom = str | int | bool | None
Number = str | int
Kind = Literal["string", "integer", "decimal", "boolean"]
Unit = Annotated[str, Constraint(min_length=1, pattern=r"\S")]
Name = Annotated[str, Constraint(pattern=r"^[a-zA-Z_][a-zA-Z_0-9.-]*$")]
Nonnegative = Annotated[int, Constraint(ge=0)]
Positive = Annotated[int, Constraint(gt=0)]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def number(value: object) -> Fraction:
    if type(value) is int:
        return Fraction(value)
    if type(value) is str and re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", value):
        return Fraction(value)
    raise ValueError("expected an integer or a fixed-point decimal string")


def conversion_factor(value: object) -> Fraction:
    if isinstance(value, str) and re.fullmatch(r"-?[0-9]+/[1-9][0-9]*", value):
        return Fraction(value)
    return number(value)


def unique(values: list[str], label: str) -> set[str]:
    result = set(values)
    if len(result) != len(values):
        raise ValueError(f"duplicate {label}")
    return result


class Evidence(Contract):
    document: str
    location: str
    version: str = "1"
    certainty: Literal["confirmed", "inferred", "unknown"] = "confirmed"
    ledger_id: EntryId | None = None


class Field(Contract):
    id: Name
    kind: Kind
    description: str = ""
    aliases: list[str] = Constraint(default_factory=list)
    evidence: Evidence | None = None
    group: Name | None = None
    property_name: Name | None = None
    branch: Name | None = None
    required: bool = True
    nullable: bool = False
    unit: Unit | None = None
    excluded: bool = False
    minimum: Number | None = None
    maximum: Number | None = None
    multiple_of: Number | None = None
    min_length: Nonnegative | None = None
    max_length: Nonnegative | None = None
    scale: Annotated[int, Constraint(ge=0, le=18)] = 0
    enum: Annotated[list[Atom], Constraint(min_length=1)] | None = None
    default: Atom = None

    @property
    def key(self) -> str:
        return self.property_name or self.id

    def accepts(self, value: object) -> bool:
        if value is None:
            return self.nullable
        if self.kind == "string":
            valid = (
                type(value) is str
                and (self.min_length is None or len(value) >= self.min_length)
                and (self.max_length is None or len(value) <= self.max_length)
            )
        elif self.kind == "boolean":
            valid = type(value) is bool
        else:
            if type(value) is not (int if self.kind == "integer" else str):
                return False
            try:
                numeric = number(value)
            except ValueError:
                return False
            valid = (
                numeric * 10**self.scale == int(numeric * 10**self.scale)
                and (self.minimum is None or numeric >= number(self.minimum))
                and (self.maximum is None or numeric <= number(self.maximum))
                and (self.multiple_of is None or (numeric / number(self.multiple_of)).denominator == 1)
            )
        return valid and (
            self.enum is None or any(
                type(value) is type(item) and (number(value) == number(item) if self.kind == "decimal" else value == item)
                for item in self.enum
            )
        )

    @model_validator(mode="after")
    def validate_domain(self) -> Field:
        if self.excluded and self.required:
            raise ValueError("an excluded field must be optional")
        if self.kind != "string" and (self.min_length is not None or self.max_length is not None):
            raise ValueError("length bounds require a string field")
        if self.min_length is not None and self.max_length is not None and self.min_length > self.max_length:
            raise ValueError("inverted length range")
        if self.kind not in {"integer", "decimal"} and any(
            value is not None for value in (self.minimum, self.maximum, self.multiple_of, self.unit)
        ):
            raise ValueError("numeric bounds and units require a numeric field")
        if self.kind != "decimal" and self.scale:
            raise ValueError("scale requires a decimal field")
        lower = None if self.minimum is None else number(self.minimum)
        upper = None if self.maximum is None else number(self.maximum)
        if lower is not None and upper is not None and lower > upper:
            raise ValueError("inverted numeric range")
        if self.multiple_of is not None and number(self.multiple_of) <= 0:
            raise ValueError("multiple_of must be positive")
        if self.enum is not None and any(not self.accepts(value) for value in self.enum):
            raise ValueError("enum member conflicts with the field domain")
        if "default" in self.model_fields_set and not self.accepts(self.default):
            raise ValueError("default conflicts with the field domain")
        return self


class RecordGroup(Contract):
    id: Name
    parent: Name | None = None
    source_keys: list[Name] = Constraint(default_factory=list)
    target_keys: list[Name] = Constraint(default_factory=list)
    minimum: Nonnegative = 0
    maximum: Nonnegative | None = None
    presence_required: bool = False
    check_cardinality_when_missing: bool = True
    emit_if_missing: bool = True
    allow_additional_fields: bool = False
    direction: Literal["both", "source", "target"] = "both"
    repeat_from: Name | None = None
    evidence: Evidence | None = None
    target_evidence: Evidence | None = None

    @model_validator(mode="after")
    def validate_count(self) -> RecordGroup:
        if self.maximum is not None and self.maximum < self.minimum:
            raise ValueError("inverted group cardinality")
        if self.direction == "target":
            if self.repeat_from is None or self.maximum is None or self.source_keys or len(self.target_keys) > 1:
                raise ValueError("a target-only group requires a bounded repeat source and at most one target key")
        elif self.repeat_from is not None or (self.direction == "source" and self.target_keys):
            raise ValueError("repeat sources and group keys must match the group direction")
        return self


class Expression(Contract):
    op: Literal[
        "ref", "literal", "concat", "split", "lookup", "scale", "cast", "default",
        "add", "sub", "gt", "eq", "if", "count", "sum", "position",
    ]
    args: list[Expression] = Constraint(default_factory=list)
    field: Name | None = None
    group: Name | None = None
    value: Atom = None
    separator: str | None = None
    index: Nonnegative | None = None
    table: dict[str, Atom] | None = None
    factor: Number | None = None
    kind: Kind | None = None
    unit: Unit | None = None
    scale: Annotated[int, Constraint(ge=0, le=18)] = 0
    rounding: Literal["exact", "floor", "half_even", "toward_zero"] = "exact"

    @model_validator(mode="after")
    def validate_signature(self) -> Expression:
        signatures = {
            "ref": (0, 0, {"field"}), "literal": (0, 0, {"value", "unit"}),
            "concat": (1, None, {"separator"}), "split": (1, 1, {"separator", "index"}),
            "lookup": (1, 1, {"table"}), "scale": (1, 1, {"factor", "kind", "scale", "rounding", "unit"}),
            "cast": (1, 1, {"kind", "scale", "rounding"}), "default": (2, 2, set()),
            "add": (2, 2, set()), "sub": (2, 2, set()), "gt": (2, 2, set()),
            "eq": (2, 2, set()), "if": (3, 3, set()),
            "count": (0, 0, {"group"}), "sum": (1, 1, {"group", "kind", "scale"}),
            "position": (0, 0, set()),
        }
        lower, upper, parameters = signatures[self.op]
        if len(self.args) < lower or (upper is not None and len(self.args) > upper):
            raise ValueError(f"wrong number of arguments for {self.op}")
        unexpected = self.model_fields_set - {"op", "args"} - parameters
        if unexpected:
            raise ValueError(f"unexpected parameters for {self.op}: {sorted(unexpected)}")
        for name in parameters - {"scale", "rounding", "unit"}:
            if getattr(self, name) is None and name not in {"value", "separator"}:
                raise ValueError(f"{self.op} requires {name}")
        if self.op == "split" and not self.separator:
            raise ValueError("split requires a nonempty separator")
        if self.op in {"cast", "scale", "sum"} and self.scale and self.kind != "decimal":
            raise ValueError("scale requires a decimal result")
        if self.op == "sum" and self.kind not in {"integer", "decimal"}:
            raise ValueError("sum requires an integer or decimal result")
        if self.op == "scale":
            conversion_factor(self.factor)
        if self.unit is not None and not (
            (self.op == "literal" and type(self.value) is int)
            or (self.op == "scale" and self.kind in {"integer", "decimal"})
        ):
            raise ValueError("units require a numeric literal or scale result")
        return self


class Template(Contract):
    id: Name
    outputs: Annotated[dict[Name, Expression], Constraint(min_length=1)]
    evidence: Evidence
    loss: Nonnegative = 0
    ledger_id: CandidateId | None = None


class InputRelation(Contract):
    left: Name
    right: Name
    operator: Literal["le", "lt", "eq"]


class Operation(Contract):
    method: str
    path: str
    message: Literal["request", "response"]
    status: str | None = None
    media_type: str
    operation_id: str | None = None
    evidence: Evidence


class SpecPair(Contract):
    schema_version: Literal[1] = 1
    id: Name
    evidence: Evidence
    source: list[Field]
    target: list[Field]
    groups: list[RecordGroup] = Constraint(default_factory=list)
    templates: list[Template] = Constraint(default_factory=list)
    relations: list[InputRelation] = Constraint(default_factory=list)
    branch_selector: Name | None = None
    branches: dict[str, Name] = Constraint(default_factory=dict)
    samples: list[dict[str, Any]] = Constraint(default_factory=list)
    source_operation: Operation | None = None
    target_operation: Operation | None = None
    source_operations: dict[Name, Operation] = Constraint(default_factory=dict)
    target_operations: dict[Name, Operation] = Constraint(default_factory=dict)
    source_keys: list[Name] = Constraint(default_factory=list)
    target_keys: list[Name] = Constraint(default_factory=list)
    source_allows_additional_fields: bool = False

    @model_validator(mode="after")
    def validate_references(self) -> SpecPair:
        sources = {field.id: field for field in self.source}
        targets = {field.id: field for field in self.target}
        unique([f.id for f in self.source], "source field ID")
        unique([f.id for f in self.target], "target field ID")
        unique([t.id for t in self.templates], "template ID")
        unique([t.ledger_id for t in self.templates if t.ledger_id is not None], "candidate ledger ID")
        unique([g.id for g in self.groups], "group ID")
        for keys, fields in ((self.source_keys, sources), (self.target_keys, targets)):
            unique(keys, "root record key")
            if any(key not in fields or fields[key].group is not None or not fields[key].required
                   or fields[key].nullable or fields[key].branch for key in keys):
                raise ValueError("root record keys must be required nonnullable root fields")
        groups = {group.id: group for group in self.groups}
        seen: set[str | None] = {None}
        for group in self.groups:
            if group.parent not in seen:
                raise ValueError(f"{group.id}: parent group must appear first")
            if group.parent is not None:
                parent = groups[group.parent]
                if parent.direction != "both" and parent.direction != group.direction:
                    raise ValueError(f"{group.id}: child direction is incompatible with its parent")
            if group.repeat_from is not None:
                repeat = sources.get(group.repeat_from)
                ancestors: set[str | None] = {None}
                parent_id = group.parent
                while parent_id is not None:
                    ancestors.add(parent_id)
                    parent_id = groups[parent_id].parent
                if (repeat is None or repeat.group not in ancestors or repeat.kind != "integer"
                        or not repeat.required or repeat.nullable):
                    raise ValueError(f"{group.id}: repeat source must be a required integer in an ancestor record")
                # an integer field's enum members are ints (checked by Field.accepts)
                lower = min(cast("list[int]", repeat.enum)) if repeat.enum else repeat.minimum
                upper = max(cast("list[int]", repeat.enum)) if repeat.enum else repeat.maximum
                if (lower is None or upper is None or number(lower) < group.minimum
                        or number(upper) > cast(int, group.maximum)):  # maximum=None raises TypeError, as before
                    raise ValueError(f"{group.id}: repeat source falls outside the group cardinality")
            seen.add(group.id)
            for keys, fields in ((group.source_keys, sources), (group.target_keys, targets)):
                unique(keys, "group key")
                for key in keys:
                    field = fields.get(key)
                    if field is None or field.group != group.id or field.nullable or not field.required or field.branch:
                        raise ValueError(f"{group.id}: invalid group key {key}")
        if bool(self.branches) != (self.branch_selector is not None):
            raise ValueError("branch_selector and branches are required together")
        if self.branch_selector is not None:
            selector = sources.get(self.branch_selector)
            if (
                selector is None or selector.group or not selector.required or selector.nullable
                or selector.kind != "string" or selector.enum is None or set(selector.enum) != set(self.branches)
            ):
                raise ValueError("branch selector must be a required root string whose enum matches branches")
        for field in [*self.source, *self.target]:
            if field.group not in seen or field.id in seen:
                raise ValueError(f"{field.id}: invalid group or field ID collides with a group")
        for side, fields in (("source", self.source), ("target", self.target)):
            if any(field.group is not None and groups[field.group].direction not in {"both", side}
                   for field in fields):
                raise ValueError(f"{side} field is declared in a group for the other side")
        group_keys = {(group.parent, group.id) for group in self.groups}
        for records in (self.source, self.target):
            branches_by_key: dict[tuple[str | None, str], set[str | None]] = {}
            for field in records:
                key = (field.group, field.key)
                branches = branches_by_key.setdefault(key, set())
                if key in group_keys or field.branch in branches or None in branches or (field.branch is None and branches):
                    raise ValueError("a record cannot contain duplicate property names in one branch")
                branches.add(field.branch)
        for field in self.source:
            if field.branch is not None or field.excluded:
                raise ValueError(f"{field.id}: source field has target-only properties")
        for field in self.target:
            if field.branch is not None and field.branch not in self.branches.values():
                raise ValueError(f"{field.id}: undefined branch")
        for relation in self.relations:
            lhs, rhs = sources.get(relation.left), sources.get(relation.right)
            if (
                lhs is None or rhs is None or lhs.group != rhs.group
                or lhs.kind != rhs.kind or lhs.kind not in {"integer", "decimal"}
                or lhs.unit != rhs.unit
                or lhs.nullable or rhs.nullable or not lhs.required or not rhs.required
            ):
                raise ValueError(f"invalid numeric input relation {relation.left} {relation.operator} {relation.right}")
        valid_operations = set(self.branches.values()) if self.branches else {self.id}
        if (self.source_operations.keys() | self.target_operations.keys()) - valid_operations:
            raise ValueError("operation binding refers to an undefined branch")
        return self


class Weights(Contract):
    coverage: Nonnegative = 100
    similarity: Nonnegative = 0
    complexity: Nonnegative = 1
    loss: Nonnegative = 1


class Experiment(Contract):
    schema_version: Literal[1] = 1
    weights: Weights = Constraint(default_factory=Weights)
    search_ms: Nonnegative = 2000
    verify_ms: Nonnegative = 1000
    seed: Annotated[int, Constraint(ge=0, le=2**31 - 1)] = 0
    assume_fields: list[str] = Constraint(default_factory=list)
    assume_templates: list[Name] = Constraint(default_factory=list)
    candidate_limit_per_output: Positive | None = None
    reference_pool: Literal["lexical", "compatible"] = "lexical"
    capacities: dict[Name, Nonnegative] = Constraint(default_factory=dict)
    requires: dict[str, list[str]] = Constraint(default_factory=dict)
    excludes: list[tuple[str, str]] = Constraint(default_factory=list)
