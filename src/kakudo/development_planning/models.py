"""Input contracts for the development planning CLI."""

from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from fractions import Fraction
from graphlib import CycleError, TopologicalSorter
from pathlib import PurePosixPath
from typing import Annotated, Iterable, Literal, TypeVar

from pydantic import (
    AfterValidator, AwareDatetime, BaseModel, BeforeValidator, ConfigDict, Field,
    StringConstraints, model_validator,
)


Id = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Count = Annotated[int, Field(strict=True, ge=0)]
Positive = Annotated[int, Field(strict=True, gt=0)]
Amount = Annotated[Decimal, Field(allow_inf_nan=False, ge=0)]
Probability = Annotated[Decimal, Field(allow_inf_nan=False, ge=0, le=1)]
OptionalLayer = Literal["external", "e2e"]
Layer = Literal["internal", "external", "e2e"]
TestResult = Literal["passed", "failed", "skipped"]
OrdinaryOutcome = Literal["passed", "failed"]


def _date_input(value):
    if not isinstance(value, (str, datetime)):
        raise ValueError("Use a timezone-aware ISO 8601 timestamp.")
    return value


def _relative_path(value: str) -> str:
    path = PurePosixPath(value)
    if not path.parts or path.is_absolute() or ".." in path.parts or "\\" in value or path.as_posix() != value:
        raise ValueError("Use a canonical relative path without parent segments.")
    return value


Instant = Annotated[AwareDatetime, BeforeValidator(_date_input)]
RelativePath = Annotated[Text, AfterValidator(_relative_path)]


def utc(value: datetime) -> datetime:
    return value.astimezone(timezone.utc)


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


T = TypeVar("T", bound=Model)


def by_id(items: Iterable[T], label: str) -> dict[str, T]:
    index = {}
    for item in items:
        if item.id in index:
            raise ValueError(f"Duplicate {label} ID: {item.id}")
        index[item.id] = item
    return index


def references(keys, entries, label: str) -> None:
    if missing := sorted(set(keys) - set(entries)):
        raise ValueError(f"Unknown {label}: {', '.join(missing)}")


class Window(Model):
    start: Instant
    end: Instant

    @model_validator(mode="after")
    def ordered(self):
        if self.start >= self.end:
            raise ValueError("A window must end after it starts.")
        return self


class Resource(Model):
    id: Id
    label: Text
    kind: Literal["human", "agent", "ci", "environment"]
    capacity: Count
    windows: tuple[Window, ...]
    yen_per_hour: Amount
    source: Text
    qualifications: frozenset[Id] = frozenset()


class Reservation(Model):
    id: Id
    resource: Id
    window: Window
    book_by: Instant
    units: Positive = 1
    fee_yen: Amount = Decimal(0)
    source: Text

    @model_validator(mode="after")
    def ordered(self):
        if self.book_by > self.window.start:
            raise ValueError("A reservation cutoff must be at or before the start of its window.")
        return self


class Lines(Model):
    covered: Count
    total: Count

    @model_validator(mode="after")
    def valid_counts(self):
        if self.covered > self.total:
            raise ValueError("Covered count exceeds total count.")
        return self


class Applicability(Model):
    applies: bool
    basis: Text


class Check(Model):
    id: Id
    layer: Layer
    expected: Text
    assertions: Annotated[frozenset[Id], Field(min_length=1)]
    environment: Id
    required: bool = False
    source: Text


class QualityPolicy(Model):
    catalog_revision: Id
    target_commit: Text
    owner: Id
    unit_environment: Id
    unit_files: dict[RelativePath, Positive]
    optional_layers: dict[OptionalLayer, Applicability]
    checks: tuple[Check, ...]

    @model_validator(mode="after")
    def catalog(self):
        by_id(self.checks, "quality check")
        for check in self.checks:
            layer = self.optional_layers.get(check.layer)
            if layer is not None and not layer.applies:
                raise ValueError(f"{check.id} belongs to a layer declared inapplicable.")
        return self


class QualityEstimate(Model):
    unit: Lines | None = None
    unit_result: TestResult | None = None
    checks: dict[Id, TestResult] = Field(default_factory=dict)


class Task(Model):
    id: Id
    label: Text
    kind: Literal["work", "wait", "study", "acceptance"] = "work"
    minutes: Positive
    limit_minutes: Positive | None = None
    demands: dict[Id, Positive] = Field(default_factory=dict)
    qualification: Id | None = None
    reservation: Id | None = None
    earliest_start: Instant | None = None
    latest_start: Instant | None = None
    retries: Count = 0
    fixed_yen: Amount = Decimal(0)
    source: Text
    results: tuple[Id, ...] = ()
    test_plan_file: RelativePath | None = None
    test_checks: frozenset[Id] = frozenset()
    tests_unit: bool = False

    @property
    def time_limit(self) -> int:
        return self.limit_minutes or self.minutes

    @model_validator(mode="after")
    def execution(self):
        if self.minutes > self.time_limit:
            raise ValueError(f"{self.id}: default duration exceeds its time limit.")
        if self.earliest_start and self.latest_start and self.earliest_start > self.latest_start:
            raise ValueError(f"{self.id}: earliest start is after latest start.")
        if self.kind == "wait" and (self.demands or self.reservation):
            raise ValueError(f"{self.id}: a wait does not occupy a resource.")
        if self.kind in {"work", "acceptance"} and not self.demands:
            raise ValueError(f"{self.id}: designate the resources that perform the work.")
        if self.kind == "study":
            if len(self.results) < 2 or len(set(self.results)) != len(self.results):
                raise ValueError(f"{self.id}: specify distinct study results.")
            if {"passed", "failed", "skipped", "blocked"} & set(self.results) or self.retries:
                raise ValueError(f"{self.id}: use named study results and a separate task for follow-up.")
        elif self.results:
            raise ValueError(f"{self.id}: named results are for study tasks.")
        if (self.test_checks or self.tests_unit) and self.kind != "work":
            raise ValueError(f"{self.id}: designate testing as a work task.")
        return self


class Node(Model):
    task: Id
    after: frozenset[Id] = frozenset()
    after_any: frozenset[Id] = frozenset()
    when: dict[Id, Id] = Field(default_factory=dict)

    @property
    def dependencies(self) -> frozenset[str]:
        return self.after | self.after_any | self.when.keys()


class Plan(Model):
    id: Id
    label: Text
    nodes: Annotated[tuple[Node, ...], Field(min_length=1)]

    def check_graph(self, tasks: dict[str, Task]) -> None:
        graph = {node.task: node.dependencies for node in self.nodes}
        if len(graph) != len(self.nodes):
            raise ValueError(f"{self.id}: duplicate task in plan.")
        references(graph, tasks, f"{self.id} tasks")
        for node in self.nodes:
            references(node.dependencies, graph, f"{self.id}/{node.task} prerequisites")
            for dependency, outcome in node.when.items():
                preceding = tasks[dependency]
                choices = {"failed", *preceding.results} if preceding.kind == "study" else {"passed", "failed"}
                if outcome not in choices:
                    raise ValueError(f"{self.id}/{node.task}: unknown result {dependency}/{outcome}.")
        try:
            ordered = tuple(TopologicalSorter(graph).static_order())
        except CycleError as error:
            raise ValueError(f"{self.id}: cyclic dependencies.") from error
        gates = [task for task in ordered if tasks[task].kind == "acceptance"]
        if len(gates) != 1:
            raise ValueError(f"{self.id}: exactly one acceptance task is required.")
        ancestors = {gates[0]}
        for task in reversed(ordered):
            if task in ancestors:
                ancestors.update(graph[task])
        if ancestors != graph.keys():
            raise ValueError(f"{self.id}: every task must lead to acceptance or a conditional branch.")


class AttemptEstimate(Model):
    minutes: Positive | None = None
    result: OrdinaryOutcome = "passed"
    fixed_yen: Amount | None = None


class Scenario(Model):
    id: Id
    label: Text
    probability: Probability | None = None
    source: Text
    attempts: dict[Id, Annotated[tuple[AttemptEstimate, ...], Field(min_length=1)]] = Field(default_factory=dict)
    reservations: dict[Id, bool] = Field(default_factory=dict)
    study_results: dict[Id, Probability] = Field(default_factory=dict)
    quality: QualityEstimate | None = None
    plan_quality: dict[Id, QualityEstimate] = Field(default_factory=dict)


class DurationValue(Model):
    minutes: Positive
    source: Text


class SensitivityAxis(Model):
    task: Id
    values: Annotated[tuple[DurationValue, ...], Field(min_length=2, max_length=3)]

    @model_validator(mode="after")
    def distinct_values(self):
        if len({value.minutes for value in self.values}) != len(self.values):
            raise ValueError("Sensitivity values must be distinct.")
        return self


class Sensitivity(Model):
    scenario: Id
    axes: tuple[SensitivityAxis, SensitivityAxis]
    combinations: Annotated[tuple[tuple[Positive, Positive], ...], Field(min_length=1, max_length=9)] | None = None

    @model_validator(mode="after")
    def valid_combinations(self):
        first, second = self.axes
        if first.task == second.task:
            raise ValueError("Sensitivity axes must use different tasks.")
        if self.combinations is not None:
            allowed = [{value.minutes for value in axis.values} for axis in self.axes]
            if (len(set(self.combinations)) != len(self.combinations)
                    or any(x not in allowed[0] or y not in allowed[1] for x, y in self.combinations)):
                raise ValueError("Each sensitivity combination must use a distinct pair of axis values.")
        return self


class EffectPlan(Model):
    deployment_at: Instant
    metric: Text
    comparison: Text
    decision_rule: Text
    observation_days: Positive | None = None
    samples: Positive | None = None
    expected_samples_at: Instant | None = None

    @model_validator(mode="after")
    def timing(self):
        if self.observation_days is None and self.samples is None:
            raise ValueError("Specify an observation period or required sample size.")
        if self.expected_samples_at and (not self.samples or self.expected_samples_at < self.deployment_at):
            raise ValueError("The expected sample date requires a sample target and must follow deployment.")
        return self


class Case(Model):
    schema_version: Literal[1]
    id: Id
    revision: Id
    scope: Text
    acceptance: Text
    start_at: Instant
    deadline: Instant
    horizon: Instant | None = None
    budget_yen: Amount
    required_probability: Annotated[Probability, Field(gt=0)]
    quality: QualityPolicy
    resources: tuple[Resource, ...]
    reservations: tuple[Reservation, ...] = ()
    tasks: tuple[Task, ...]
    plans: Annotated[tuple[Plan, ...], Field(min_length=1)]
    scenarios: Annotated[tuple[Scenario, ...], Field(min_length=1)]
    effect: EffectPlan | None = None
    sensitivity: Sensitivity | None = None

    @property
    def end(self) -> datetime:
        return self.horizon or self.deadline

    @property
    def study(self) -> Task | None:
        return next((task for task in self.tasks if task.kind == "study"), None)

    @model_validator(mode="after")
    def consistent(self):
        if not self.start_at <= self.deadline <= self.end:
            raise ValueError("Expected start <= deadline <= horizon.")
        resources = by_id(self.resources, "resource")
        reservations = by_id(self.reservations, "reservation")
        tasks = by_id(self.tasks, "task")
        plans = by_id(self.plans, "plan")
        scenarios = by_id(self.scenarios, "scenario")
        self._check_resources(resources, reservations)
        check_ids = {check.id for check in self.quality.checks}
        for task in self.tasks:
            references(task.test_checks, check_ids, f"{task.id} test checks")
        for plan in self.plans:
            plan.check_graph(tasks)
        self._check_scenarios(tasks, plans, reservations)
        if self.sensitivity:
            references((self.sensitivity.scenario,), scenarios, "sensitivity scenario")
            references((axis.task for axis in self.sensitivity.axes), tasks, "sensitivity tasks")
            for axis in self.sensitivity.axes:
                if any(value.minutes > tasks[axis.task].time_limit for value in axis.values):
                    raise ValueError(f"{axis.task}: sensitivity duration exceeds the time limit.")
        return self

    def _check_resources(self, resources, reservations) -> None:
        for booking in reservations.values():
            references((booking.resource,), resources, "reservation resource")
        for task in self.tasks:
            references(task.demands, resources, f"{task.id} resources")
            human = [resources[resource] for resource in task.demands if resources[resource].kind == "human"]
            if task.kind == "acceptance" and not human:
                raise ValueError(f"{task.id}: acceptance needs a human resource for approval.")
            if task.qualification and not any(
                task.qualification in resource.qualifications for resource in human
            ):
                raise ValueError(f"{task.id}: a qualified human resource must be assigned.")
            if task.reservation:
                references((task.reservation,), reservations, f"{task.id} reservation")
                booking = reservations[task.reservation]
                if not 0 < task.demands.get(booking.resource, 0) <= booking.units:
                    raise ValueError(f"{task.id}: the reservation must cover a resource demand.")

    def _check_scenarios(self, tasks, plans, reservations) -> None:
        if sum(task.kind == "study" for task in self.tasks) > 1:
            raise ValueError("Version 1 supports one study per case.")
        study = self.study
        checks = {check.id: check for check in self.quality.checks}
        weights = [Fraction(item.probability) for item in self.scenarios if item.probability is not None]
        if len(weights) == len(self.scenarios) and sum(weights) != 1:
            raise ValueError("Scenario probabilities must sum to 1.")
        if sum(weights) > 1:
            raise ValueError("Known scenario probabilities exceed 1.")
        for scenario in self.scenarios:
            references(scenario.attempts, tasks, f"{scenario.id} tasks")
            references(scenario.reservations, reservations, f"{scenario.id} reservations")
            references(scenario.plan_quality, plans, f"{scenario.id} plans")
            for task_id, attempts in scenario.attempts.items():
                if len(attempts) > tasks[task_id].retries + 1:
                    raise ValueError(f"{scenario.id}/{task_id}: attempt estimates exceed the retry limit.")
            if study:
                if (scenario.study_results.keys() != set(study.results)
                        or sum(map(Fraction, scenario.study_results.values())) != 1):
                    raise ValueError(f"{scenario.id}: study result probabilities must cover all results and sum to 1.")
            elif scenario.study_results:
                raise ValueError(f"{scenario.id}: study probabilities require a study task.")
            quality = (*scenario.plan_quality.values(), scenario.quality)
            for estimate in quality:
                if estimate is not None:
                    references(estimate.checks, checks, f"{scenario.id} quality checks")
                    if estimate.unit and estimate.unit.total != sum(self.quality.unit_files.values()):
                        raise ValueError(f"{scenario.id}: estimated line denominator differs from the quality policy.")
