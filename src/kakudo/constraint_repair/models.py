"""Constraint files: integer variables, requirements and their permitted changes."""

from __future__ import annotations

from math import prod
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Literal, Self, cast

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

if TYPE_CHECKING:
    from kakudo.ledger import Ledger

# CP-SAT works in int64 and also checks that linear expressions and the objective cannot
# overflow. Values stay well inside that range: variables and costs up to 10^15, each side of
# a relation and the largest possible total cost up to 2^53.
VALUE_LIMIT = 10**15
MAGNITUDE_LIMIT = 2**53

Id = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")]
Text = Annotated[str, Field(min_length=1, max_length=1000)]
Integer = Annotated[int, Field(strict=True, ge=-VALUE_LIMIT, le=VALUE_LIMIT)]
Cost = Annotated[int, Field(strict=True, ge=0, le=VALUE_LIMIT)]
Operator = Literal["<=", ">=", "=="]
Classification = Literal["hard", "soft", "relaxable", "unconfirmed"]


class RepairModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)


class Variable(RepairModel):
    id: Id
    label: Text | None = None
    unit: Text
    min: Integer
    max: Integer

    @model_validator(mode="after")
    def ordered(self) -> Self:
        if self.min > self.max:
            raise ValueError(f"{self.id}: min must not exceed max")
        return self

    @property
    def magnitude(self) -> int:
        return max(abs(self.min), abs(self.max))


class Source(RepairModel):
    document: Text
    location: Text | None = None


class Bound(RepairModel):
    variable: Id
    operator: Operator
    value: Integer


class Term(RepairModel):
    coef: Integer
    vars: tuple[Id, ...] = ()


class Relation(RepairModel):
    left: Annotated[tuple[Term, ...], Field(min_length=1)]
    operator: Operator
    right: Annotated[tuple[Term, ...], Field(min_length=1)]


class Relax(RepairModel):
    limit: Integer
    fixed_cost: Cost = 0
    cost_per_unit: Cost = 0


class Requirement(RepairModel):
    id: Id
    statement: Text
    classification: Classification = Field(alias="class")
    source: Source | None = None
    ledger_id: Id | None = None
    bound: Bound | None = None
    relation: Relation | None = None
    relax: Relax | None = None
    remove_cost: Cost | None = None

    @model_validator(mode="after")
    def consistent(self) -> Self:
        if (self.bound is None) == (self.relation is None):
            raise ValueError(f"{self.id}: give exactly one of bound or relation")
        if self.classification == "hard":
            if self.relax is not None or self.remove_cost is not None:
                raise ValueError(f"{self.id}: a hard requirement has no relax or remove_cost")
            return self
        if self.classification == "relaxable" and self.relax is None:
            raise ValueError(f"{self.id}: a relaxable requirement needs relax")
        if self.classification == "soft" and (self.remove_cost is None or self.relax is not None):
            raise ValueError(f"{self.id}: a soft requirement needs remove_cost and no relax")
        if self.classification == "unconfirmed":
            if self.ledger_id is None:
                raise ValueError(f"{self.id}: an unconfirmed requirement needs ledger_id")
            if self.relax is None and self.remove_cost is None:
                raise ValueError(f"{self.id}: an unconfirmed requirement needs relax or remove_cost")
        if self.relax is not None:
            if self.bound is None or self.bound.operator == "==":
                raise ValueError(f"{self.id}: relax applies only to a <= or >= bound")
            if self.bound.operator == "<=" and self.relax.limit <= self.bound.value:
                raise ValueError(f"{self.id}: relax.limit must be greater than the value of a <= bound")
            if self.bound.operator == ">=" and self.relax.limit >= self.bound.value:
                raise ValueError(f"{self.id}: relax.limit must be less than the value of a >= bound")
        return self

    @property
    def variable_ids(self) -> tuple[str, ...]:
        if self.bound is not None:
            return (self.bound.variable,)
        assert self.relation is not None  # consistent() requires a bound or a relation
        return tuple(name for side in (self.relation.left, self.relation.right) for term in side for name in term.vars)

    @property
    def changeable(self) -> bool:
        return self.classification != "hard"

    @property
    def max_slack(self) -> int:
        if self.relax is None:
            return 0
        assert self.bound is not None  # consistent() allows relax only on a bound
        return abs(self.relax.limit - self.bound.value)

    @property
    def max_cost(self) -> int:
        return 0 if self.relax is None else self.relax.fixed_cost + self.relax.cost_per_unit * self.max_slack

    def change_value(self, slack: int) -> int:
        assert self.bound is not None  # only bound requirements carry a changeable value
        return self.bound.value + slack if self.bound.operator == "<=" else self.bound.value - slack

    def unit_weight(self) -> int:
        """Smallest price of touching this requirement, used to steer the conflict search."""
        options = []
        if self.relax is not None:
            options.append(self.relax.fixed_cost + self.relax.cost_per_unit)
        if self.remove_cost is not None:
            options.append(self.remove_cost)
        return min(options)


class ConstraintProblem(RepairModel):
    version: Literal[1]
    title: Text | None = None
    cost_unit: Text
    variables: Annotated[tuple[Variable, ...], Field(min_length=1)]
    requirements: Annotated[tuple[Requirement, ...], Field(min_length=1)]

    @model_validator(mode="after")
    def references(self) -> Self:
        variables: dict[str, Variable] = {}
        for variable in self.variables:
            if variable.id in variables:
                raise ValueError(f"duplicate variable ID: {variable.id}")
            variables[variable.id] = variable
        seen: set[str] = set()
        for requirement in self.requirements:
            if requirement.id in seen:
                raise ValueError(f"duplicate requirement ID: {requirement.id}")
            seen.add(requirement.id)
            if requirement.bound is not None:
                bound = requirement.bound
                if bound.variable not in variables:
                    raise ValueError(f"{requirement.id}: unknown variable {bound.variable}")
                domain = variables[bound.variable]
                if not domain.min <= bound.value <= domain.max:
                    raise ValueError(f"{requirement.id}: value {bound.value} is outside {domain.id} [{domain.min}, {domain.max}]")
                if requirement.relax is not None and not domain.min <= requirement.relax.limit <= domain.max:
                    raise ValueError(f"{requirement.id}: relax.limit {requirement.relax.limit} is outside {domain.id}")
            else:
                assert requirement.relation is not None  # consistent() requires a bound or a relation
                for side in (requirement.relation.left, requirement.relation.right):
                    total = 0
                    for term in side:
                        unknown = [name for name in term.vars if name not in variables]
                        if unknown:
                            raise ValueError(f"{requirement.id}: unknown variable {unknown[0]}")
                        total += abs(term.coef) * prod(variables[name].magnitude for name in term.vars)
                    if total > MAGNITUDE_LIMIT:
                        raise ValueError(f"{requirement.id}: the expression can exceed 2^53")
        worst = sum(max(item.max_cost, item.remove_cost or 0) for item in self.requirements if item.changeable)
        if worst > MAGNITUDE_LIMIT:
            raise ValueError("the total cost of all permitted changes can exceed 2^53")
        return self

    def variable(self, id_: str) -> Variable:
        return next(item for item in self.variables if item.id == id_)

    def requirement(self, id_: str) -> Requirement:
        return next(item for item in self.requirements if item.id == id_)

    def with_hard(self, ids: tuple[str, ...]) -> ConstraintProblem:
        """Return a copy in which the given requirements may not change."""
        known = {item.id for item in self.requirements}
        unknown = [id_ for id_ in ids if id_ not in known]
        if unknown:
            raise ValueError(f"--hard names an unknown requirement: {unknown[0]}")
        chosen = set(ids)
        requirements = tuple(
            item.model_copy(update={"classification": "hard", "relax": None, "remove_cost": None}) if item.id in chosen else item
            for item in self.requirements
        )
        return self.model_copy(update={"requirements": requirements})


_LoaderBase = cast("type[yaml.SafeLoader]", getattr(yaml, "CSafeLoader", yaml.SafeLoader))


class _Loader(_LoaderBase):
    pass


def load_problem(path: str | Path) -> ConstraintProblem:
    with Path(path).open(encoding="utf-8") as stream:
        document = yaml.load(stream, Loader=_Loader)
    if not isinstance(document, dict):
        raise ValueError("the constraint file must be a YAML mapping")
    return ConstraintProblem.model_validate(document)


def check_ledger(problem: ConstraintProblem, path: str | Path) -> None:
    from kakudo.ledger import load_ledger

    validate_ledger_references(problem, load_ledger(path))


def validate_ledger_references(problem: ConstraintProblem, ledger: Ledger) -> None:
    """Require ledger references to exist and unconfirmed requirements to point at open questions."""
    from kakudo.ledger import Hypothesis, Question

    entries = {entry.id: entry for entry in ledger.entries}
    for requirement in problem.requirements:
        if requirement.ledger_id is None:
            continue
        entry = entries.get(requirement.ledger_id)
        if entry is None:
            raise ValueError(f"{requirement.id}: ledger entry {requirement.ledger_id} does not exist")
        if requirement.classification == "unconfirmed" and (
            not isinstance(entry, Hypothesis | Question) or entry.status != "active"
        ):
            raise ValueError(f"{requirement.id}: an unconfirmed requirement must point at an active hypothesis or question")
