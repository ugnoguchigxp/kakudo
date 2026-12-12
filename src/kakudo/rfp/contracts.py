"""Typed inputs and versioned records for the RFP workflow."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import (
    AfterValidator, AwareDatetime, BeforeValidator, ConfigDict, Field, FiniteFloat, JsonValue, StringConstraints,
    field_serializer, model_serializer, model_validator,
)

from kakudo.constraint_repair import ConstraintProblem
from kakudo.design import DesignFile
from kakudo.integration.planner import IntegrationFlow
from kakudo.integration.simulator import FaultInjector
from kakudo.integration.synthesis import MappingCandidate
from kakudo.mcp.contracts import PROJECT_ID, SHORT_TEXT, Contract, EffortInput, SloInput, SystemEffortInput, TestPlanInput

RecordId = Annotated[str, Field(pattern=r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$",
                               json_schema_extra={"format": "uuid"})]
LocalId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")]
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
LineNumber = Annotated[int, Field(ge=1)]
PageBytes = Annotated[int, Field(ge=4, le=256 * 1024)]
Seconds = Annotated[float, Field(ge=0, le=365 * 86400)]
Loss = Annotated[float, Field(ge=0, le=10**15)]
Probability = Annotated[float, Field(ge=0, le=1)]
Statement = Annotated[str, Field(min_length=1, max_length=2000)]
Scalar = bool | int | float | str
DataKind = Literal["actual", "synthetic"]
PocEnvironment = Literal["simulation", "test", "production"]
JsonPointer = Annotated[str, Field(pattern=r"^(?:/(?:[^/~]|~[01])*)*$", max_length=512)]


def timestamp(value):
    if isinstance(value, str):
        return datetime.fromisoformat(value)
    if isinstance(value, datetime):
        return value
    raise ValueError("an ISO 8601 timestamp with an offset is required")


Instant = Annotated[AwareDatetime, BeforeValidator(timestamp)]


class RfpContract(Contract):
    model_config = ConfigDict(str_strip_whitespace=False)


class Lines(Contract):
    start_line: LineNumber = 1
    end_line: LineNumber

    @model_validator(mode="after")
    def ordered(self):
        if self.start_line > self.end_line:
            raise ValueError("invalid line range")
        return self


class Citation(Lines):
    document_version_id: RecordId


class SourceClause(Contract):
    document_version_id: RecordId
    line: LineNumber
    part: Annotated[int, Field(ge=1)]


class TextDocument(Contract):
    kind: Literal["text"]
    label: SHORT_TEXT
    text: Annotated[str, StringConstraints(min_length=1, strip_whitespace=False)]


class RegisteredFile(Contract):
    label: SHORT_TEXT
    import_root_id: PROJECT_ID
    relative_path: Annotated[str, StringConstraints(min_length=1, max_length=1024, strip_whitespace=False)]
    sha256: Digest


class FileDocument(RegisteredFile):
    kind: Literal["file"]


DocumentInput = Annotated[TextDocument | FileDocument, Field(discriminator="kind")]


class DocumentChange(Contract):
    document: DocumentInput
    document_id: RecordId | None = None
    requirements_source: bool = False


class DocumentRef(Contract):
    document_id: RecordId
    document_version_id: RecordId
    label: SHORT_TEXT
    sha256: Digest
    line_count: LineNumber
    available_at: Instant
    requirements_source: bool = False


class Requirement(Contract):
    id: LocalId
    statement: Statement
    citations: Annotated[list[Citation], Field(min_length=1)]
    mandatory: bool = True
    option_ids: list[LocalId] = Field(default_factory=list)
    evidence: Literal["constraint", "design", "virtual_if", "slo", "observation"]
    source_clauses: list[SourceClause] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def serialize_requirement(self, handler):
        data = handler(self)
        if not self.source_clauses:
            data.pop("source_clauses", None)
        return data


class ScopeExclusion(Contract):
    source: Citation
    reason: Statement
    source_clauses: list[SourceClause] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def serialize_exclusion(self, handler):
        data = handler(self)
        if not self.source_clauses:
            data.pop("source_clauses", None)
        return data


class ScopeReview(Contract):
    citation: Citation
    exclusions: Annotated[list[ScopeExclusion], Field(min_length=1, max_length=1024)]


class LedgerItem(RfpContract):
    id: LocalId
    kind: Literal["fact", "estimate", "question", "hypothesis", "decision"]
    statement: Statement
    value: Scalar | None = None
    unit: SHORT_TEXT | None = None
    citation: Citation | None = None
    depends_on: list[LocalId] = Field(default_factory=list)
    resolved_by: LocalId | None = None
    observed_at: Instant | None = None

    @model_validator(mode="after")
    def fact_has_basis(self):
        if self.kind == "fact" and self.citation is None:
            raise ValueError("a fact requires a citation")
        if type(self.value) in (float, int) and self.unit is None:
            raise ValueError("a numeric value requires a unit")
        return self


class AnswerFact(RfpContract):
    id: LocalId
    value: Scalar
    unit: SHORT_TEXT | None = None


class Answer(Contract):
    document: DocumentInput
    observed_at: Instant
    resolves: Annotated[list[LocalId], Field(min_length=1)]
    fact: AnswerFact
    citation: Lines


class Deadline(Contract):
    at: Instant
    inclusive: bool
    citation: Citation


class DurationRange(Contract):
    low: Seconds
    high: Seconds

    def contains(self, seconds: float) -> bool:
        return self.low <= seconds <= self.high


class Step(Contract):
    id: LocalId
    label: SHORT_TEXT
    duration_seconds: Seconds
    after: list[LocalId] = Field(default_factory=list)
    approval_ids: list[LocalId] = Field(default_factory=list)
    resource: LocalId | None = None
    window_id: LocalId | None = None
    complete_by: Deadline | None = None
    duration_range: DurationRange | None = None

    @model_validator(mode="after")
    def nominal_duration(self):
        if self.duration_range and not self.duration_range.contains(self.duration_seconds):
            raise ValueError("duration_seconds must be within duration_range")
        return self

    @model_serializer(mode="wrap")
    def serialize_step(self, handler):
        data = handler(self)
        if self.duration_range is None:
            data.pop("duration_range", None)
        return data


class StepProgress(Contract):
    step_id: LocalId
    started_at: Instant
    observed_at: Instant
    completed_at: Instant | None = None
    remaining_seconds: Seconds | None = None
    remaining_range: DurationRange | None = None
    citation: Citation

    @model_validator(mode="after")
    def chronological(self):
        if self.started_at > self.observed_at or self.completed_at is not None and (
            not self.started_at <= self.completed_at <= self.observed_at or self.remaining_seconds is not None
        ):
            raise ValueError("invalid step progress times")
        if self.remaining_range and (self.remaining_seconds is None or not self.remaining_range.contains(self.remaining_seconds)):
            raise ValueError("remaining_seconds must be within remaining_range")
        return self

    @model_serializer(mode="wrap")
    def serialize_progress(self, handler):
        data = handler(self)
        if self.remaining_range is None:
            data.pop("remaining_range", None)
        return data


class RecordedProgress(StepProgress):
    definition_sha256: Digest


class Window(Contract):
    id: LocalId
    label: SHORT_TEXT
    book_by: Deadline
    use_by: Deadline
    booking_seconds: Seconds = 0

    @model_validator(mode="after")
    def ordered(self):
        if self.use_by.at < self.book_by.at:
            raise ValueError("reservation use must end at or after booking closes")
        return self


class Receipt(Contract):
    window_id: LocalId
    secured_at: Instant
    use_by: Deadline
    citation: Citation


class CostBasis(Contract):
    unit: SHORT_TEXT
    per_person_day: Loss
    fixed_cost: Loss = 0
    citation: Citation


class Option(Contract):
    id: LocalId
    label: SHORT_TEXT
    steps: list[LocalId] = Field(default_factory=list)
    approval_ids: list[LocalId] = Field(default_factory=list)
    decide_by: Deadline | None = None
    cost_basis: CostBasis | None = None


class ConstraintCheck(Contract):
    operation: Literal["constraint"]
    problem: ConstraintProblem


class DesignFileRef(Contract):
    name: Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,149}$")]
    document_version_id: RecordId


class DesignCheck(Contract):
    operation: Literal["design"]
    design: DesignFile
    case_id: LocalId | None = None
    files: Annotated[list[DesignFileRef], Field(min_length=1, max_length=32)]
    expectations: list["SampleExpectation"] = Field(default_factory=list)

    @field_serializer("design")
    def serialize_design(self, value: DesignFile):
        # The mapping DSL validates fields by operator, including which ones were supplied.
        return value.model_dump(mode="json", exclude_unset=True)

    @model_validator(mode="after")
    def local_files(self):
        names = {item.name for item in self.files}
        references = {self.design.ledger, self.design.target.file, *(item.file for item in self.design.sources.values())}
        if len(names) != len(self.files) or names != references:
            raise ValueError("design paths must match the provided case files")
        return self


class SampleExpectation(RfpContract):
    sample_index: Annotated[int, Field(ge=0)]
    expected: dict[str, JsonValue]
    citation: Citation
    requirement_ids: list[LocalId] = Field(default_factory=list)
    outcome: Literal["output", "error"] | None = None

    @property
    def expected_rejection(self) -> dict[str, JsonValue] | None:
        if (self.outcome != "output" and self.expected.keys() == {"error", "location"}
                and all(isinstance(value, str) for value in self.expected.values())):
            return self.expected
        return None

    @model_validator(mode="after")
    def rejection_details(self):
        if self.outcome == "error" and self.expected_rejection is None:
            raise ValueError("an error expectation requires an error code and location")
        return self

    @model_serializer(mode="wrap")
    def serialize_expectation(self, handler):
        data = handler(self)
        # Preserve existing case and check fingerprints when the outcome is implicit.
        if self.outcome is None:
            data.pop("outcome", None)
        return data


class ScheduledEffort(EffortInput):
    dependencyStages: list[Annotated[str, Field(pattern=r"^(?:[0-9]+|shared)/[A-Za-z][A-Za-z0-9_-]*$")]] = Field(
        default_factory=list)
    cohort: LocalId | None = None
    dependency_wait_cause: LocalId | None = None

    @model_serializer(mode="wrap")
    def serialize_scheduled_effort(self, handler):
        data = handler(self)
        if self.dependency_wait_cause is None:
            data.pop("dependency_wait_cause", None)
        return data


class EffortCheck(Contract):
    operation: Literal["effort"]
    input: ScheduledEffort


class SystemEffortCheck(Contract):
    operation: Literal["system_effort"]
    input: SystemEffortInput


class SloCheck(Contract):
    operation: Literal["slo"]
    input: SloInput


class TestPlanCheck(Contract):
    operation: Literal["test_plan"]
    input: TestPlanInput


class ObservationCheck(RfpContract):
    operation: Literal["observation"]
    citation: Citation
    observed_at: Instant
    observed: JsonValue
    expected: JsonValue
    expected_source: Citation | None = None
    observed_pointer: JsonPointer = ""
    expected_pointer: JsonPointer = ""


class VirtualCheck(RfpContract):
    operation: Literal["virtual_if"]
    flow: IntegrationFlow
    mappings: dict[str, MappingCandidate]
    order_no: LocalId
    fault: FaultInjector = Field(default_factory=FaultInjector)
    accepted_assumptions: dict[str, JsonValue] = Field(default_factory=dict)
    expect_success: bool
    expect_output: dict[str, JsonValue] | None = None
    expect_error: SHORT_TEXT | None = None
    citation: Citation

    @model_validator(mode="after")
    def expectation_matches_outcome(self):
        if self.expect_success and self.expect_error is not None:
            raise ValueError("a successful result cannot expect an error")
        if not self.expect_success and not self.expect_error:
            raise ValueError("an unsuccessful result must name the expected error")
        return self


Engine = Annotated[ConstraintCheck | DesignCheck | EffortCheck | SystemEffortCheck | SloCheck | TestPlanCheck | ObservationCheck | VirtualCheck,
                   Field(discriminator="operation")]


class Binding(Contract):
    field: Annotated[str, Field(pattern=r"^(?:input|problem)(?:\.[A-Za-z0-9_-]+)+$", max_length=180)]
    ledger_id: LocalId
    unit: SHORT_TEXT | None = None


class PocCondition(Contract):
    name: LocalId
    value: bool | int | FiniteFloat | SHORT_TEXT
    unit: SHORT_TEXT | None = None
    operator: Literal["<=", ">=", "=="] | None = None

    @model_serializer(mode="wrap")
    def serialize_operator(self, handler):
        value = handler(self)
        if self.operator is None:
            value.pop("operator", None)
        return value

    @model_validator(mode="after")
    def numeric_unit(self):
        if type(self.value) in (int, float) and self.unit is None:
            raise ValueError("a numeric condition requires a unit")
        if self.operator is not None and type(self.value) not in (int, float):
            raise ValueError("a bound requires a numeric value")
        return self


def unique_conditions(conditions):
    if len({condition.name for condition in conditions}) != len(conditions):
        raise ValueError("condition names must be unique")
    return conditions


PocConditions = Annotated[list[PocCondition], Field(max_length=32), AfterValidator(unique_conditions)]


class PocCriterion(Contract):
    metric: LocalId
    unit: SHORT_TEXT
    comparison: Literal["le", "ge", "eq"]
    threshold: FiniteFloat
    window_seconds: Annotated[int, Field(gt=0)] | None = None

    def accepts(self, value: float) -> bool:
        if self.comparison == "le":
            return value <= self.threshold
        if self.comparison == "ge":
            return value >= self.threshold
        return value == self.threshold


class PocContext(Contract):
    approach: Statement | None = None
    method: LocalId | None = None
    decision_question: Statement | None = None
    data_kind: DataKind | None = None
    environment: PocEnvironment | None = None
    conditions: PocConditions = Field(default_factory=list)
    criterion: PocCriterion | None = None
    period_start: Instant | None = None
    period_end: Instant | None = None

    @model_validator(mode="after")
    def valid_period(self):
        if self.period_start is None and self.period_end is None:
            return self
        if self.period_start is None or self.period_end is None or self.period_start >= self.period_end:
            raise ValueError("the measurement period needs an ordered start and end")
        if (self.criterion and self.criterion.window_seconds is not None
                and (self.period_end - self.period_start).total_seconds() != self.criterion.window_seconds):
            raise ValueError("measurement period differs from the criterion window")
        return self


class Check(Contract):
    id: LocalId
    hypothesis_id: LocalId
    option_id: LocalId
    requirement_ids: list[LocalId] = Field(default_factory=list)
    depends_on: list[LocalId] = Field(default_factory=list)
    bindings: list[Binding] = Field(default_factory=list)
    engine: Engine
    purpose: Literal["verify", "explore"] = "verify"
    valid_until: Deadline | None = None
    poc: PocContext | None = None

    @model_serializer(mode="wrap")
    def serialize_check(self, handler):
        data = handler(self)
        if self.poc is None:
            data.pop("poc", None)
        return data

    def validate_bindings(self):
        if self.poc and self.poc.environment == "production" and not isinstance(self.engine, ObservationCheck):
            raise ValueError("production evidence must cite an observation")
        if (self.poc and self.poc.period_end is not None and isinstance(self.engine, ObservationCheck)
                and self.poc.period_end > self.engine.observed_at):
            raise ValueError("measurement period must be complete at observation time")
        if len({item.field for item in self.bindings}) != len(self.bindings):
            raise ValueError("each engine field can have only one binding")
        if isinstance(self.engine, ConstraintCheck):
            structural_fields = {"class", "id", "ledger_id", "operator", "unit", "variable", "vars"}
            if any(structural_fields.intersection(item.field.split(".")) for item in self.bindings):
                raise ValueError("constraint model identifiers, operators, classifications, and units belong to the check definition")
        return self


CheckDefinition = Annotated[Check, AfterValidator(Check.validate_bindings)]


class ReservationOutcome(Contract):
    status: Literal["secured", "failed", "pending"]
    confirmation_seconds: Seconds = 0


class Outcome(Contract):
    id: LocalId
    available_after_seconds: Seconds | None = None
    available_at: Instant | None = None
    probability: Probability | None = None
    probability_basis: Citation | None = None
    losses: dict[LocalId, Loss]
    fallback_loss: Loss | None = None
    approvals: dict[LocalId, bool] = Field(default_factory=dict)
    passed_requirements: dict[LocalId, list[LocalId]] = Field(default_factory=dict)
    failed_requirements: dict[LocalId, list[LocalId]] = Field(default_factory=dict)
    reservations: dict[LocalId, ReservationOutcome] = Field(default_factory=dict)
    resolves: list[LocalId] = Field(default_factory=list)

    @model_validator(mode="after")
    def one_availability(self):
        if (self.available_after_seconds is None) == (self.available_at is None):
            raise ValueError("specify a fixed arrival time or elapsed seconds")
        if len(self.resolves) != len(set(self.resolves)):
            raise ValueError("resolves must be unique")
        return self

    @model_serializer(mode="wrap")
    def serialize_outcome(self, handler):
        data = handler(self)
        if not self.resolves:
            data.pop("resolves", None)
        return data


class DecisionPath(Contract):
    id: LocalId
    cost: Loss = 0
    decide_now: LocalId | None = None
    start_steps: list[LocalId] = Field(default_factory=list)
    reserve_windows: list[LocalId] = Field(default_factory=list)
    reservation_costs: dict[LocalId, Loss] = Field(default_factory=dict)
    switch_costs: dict[LocalId, Loss] = Field(default_factory=dict)
    switch_by: Deadline | None = None


class ProbabilityAxis(Contract):
    id: LocalId
    label: SHORT_TEXT
    when_true: dict[LocalId, Probability]
    when_false: dict[LocalId, Probability]
    low: Probability = 0
    high: Probability = 1
    estimate: Probability | None = None
    citation: Citation | None = None
    confirm_with: SHORT_TEXT | None = None

    @model_validator(mode="after")
    def ordered(self):
        if self.low > self.high or self.estimate is not None and not self.low <= self.estimate <= self.high:
            raise ValueError("invalid probability range")
        return self


class DecisionQuestion(Contract):
    id: LocalId
    confirm_with: SHORT_TEXT
    source_group: LocalId
    cost: Loss
    wait_seconds: Seconds
    citation: Citation
    resolves: list[LocalId] = Field(default_factory=list)


class QuestionResponse(RfpContract):
    id: LocalId
    value: Scalar
    unit: SHORT_TEXT | None = None
    available_after_seconds: Seconds | None = None
    available_at: Instant | None = None
    approvals: dict[LocalId, bool] = Field(default_factory=dict)
    passed_requirements: dict[LocalId, list[LocalId]] = Field(default_factory=dict)
    failed_requirements: dict[LocalId, list[LocalId]] = Field(default_factory=dict)

    @model_validator(mode="after")
    def response_time_and_unit(self):
        if (self.available_after_seconds is None) == (self.available_at is None):
            raise ValueError("provide a fixed arrival time or elapsed seconds for a response")
        if type(self.value) in (int, float) and self.unit is None:
            raise ValueError("a numeric response requires a unit")
        return self


class QuestionPlan(Contract):
    questions: Annotated[list[DecisionQuestion], Field(min_length=1, max_length=32)]
    responses: dict[LocalId, dict[LocalId, QuestionResponse | None]]


class Study(Contract):
    loss_unit: SHORT_TEXT
    outcomes: Annotated[list[Outcome], Field(min_length=1, max_length=32)]
    paths: Annotated[list[DecisionPath], Field(min_length=1, max_length=32)]
    probability_axis: ProbabilityAxis | None = None
    max_loss: Loss | None = None
    horizon: Statement | None = None
    loss_basis: Citation | None = None
    question_plan: QuestionPlan | None = None

    @model_serializer(mode="wrap")
    def serialize_study(self, handler):
        data = handler(self)
        if self.question_plan is None:
            data.pop("question_plan", None)
        return data


class Adoption(Contract):
    proposal_id: RecordId
    option_id: LocalId
    estimate_execution_id: RecordId | None = None
    decided_at: Instant
    citation: Citation


class RecordedAdoption(Adoption):
    recorded_at: Instant
    forecast: dict[str, JsonValue] | None = None


class WaitInterval(Contract):
    cause: LocalId
    started_at: Instant
    ended_at: Instant
    citation: Citation

    @model_validator(mode="after")
    def ordered(self):
        if self.started_at > self.ended_at:
            raise ValueError("invalid wait interval")
        return self


class DeliveryActual(Contract):
    proposal_id: RecordId
    kind: Literal["actual", "synthetic"]
    status: Literal["ongoing", "accepted", "cancelled"]
    observed_at: Instant
    started_at: Instant | None = None
    accepted_at: Instant | None = None
    scope_changed: bool = False
    waits: list[WaitInterval] = Field(default_factory=list)
    citation: Citation

    @model_validator(mode="after")
    def chronological(self):
        if (self.status == "accepted") != (self.accepted_at is not None):
            raise ValueError("an accepted delivery requires an acceptance time")
        if (self.started_at and self.started_at > self.observed_at
                or self.accepted_at and (self.started_at is None or not self.started_at <= self.accepted_at <= self.observed_at)):
            raise ValueError("invalid delivery times")
        for wait in self.waits:
            if self.started_at is None or not self.started_at <= wait.started_at <= wait.ended_at <= (self.accepted_at or self.observed_at):
                raise ValueError("wait interval outside delivery timeline")
        return self


class CaseVersionRef(Contract):
    case_id: RecordId
    case_version_id: RecordId


class CalibrationSpec(Contract):
    cohort: LocalId
    kind: Literal["actual", "synthetic"] = "actual"
    sources: Annotated[list[CaseVersionRef], Field(min_length=1, max_length=256)]
    split_at: Instant
    minimum_training: Annotated[int, Field(ge=2)]
    minimum_evaluation: Annotated[int, Field(ge=2)]
    coverage_tolerance: Probability
    p50_max_error_days: Loss


class PocTiming(Contract):
    execution_id: RecordId
    citation: Citation
    pointer: JsonPointer = ""
    work_seconds: Seconds | None = None
    wait_seconds: Seconds | None = None

    @model_validator(mode="after")
    def has_measurement(self):
        if self.work_seconds is None and self.wait_seconds is None:
            raise ValueError("a work or wait duration is required")
        return self


class PocDecision(Contract):
    id: LocalId
    proposal_id: RecordId
    option_id: LocalId
    status: Literal["adopted", "rejected", "deferred"]
    decided_at: Instant
    execution_ids: Annotated[list[RecordId], Field(max_length=100)] = Field(default_factory=list)
    reason: Statement
    change: Statement | None = None
    citation: Citation


class ProductionObservation(Contract):
    id: LocalId
    proposal_id: RecordId
    execution_id: RecordId
    kind: DataKind
    status: Literal["observed", "untracked", "withdrawn"] = "observed"
    observed_at: Instant
    period_start: Instant | None = None
    period_end: Instant | None = None
    criterion: PocCriterion
    conditions: PocConditions = Field(default_factory=list)
    target_revision: SHORT_TEXT | None = None
    value: FiniteFloat | None = None
    reason: Statement | None = None
    citation: Citation
    pointer: JsonPointer = ""

    @model_validator(mode="after")
    def observation_details(self):
        if self.status == "observed":
            if self.value is None or self.period_start is None or self.period_end is None:
                raise ValueError("an observed outcome needs a value and a measurement period")
            if not self.period_start < self.period_end <= self.observed_at:
                raise ValueError("invalid production observation period")
            if (self.criterion.window_seconds is not None
                    and (self.period_end - self.period_start).total_seconds() != self.criterion.window_seconds):
                raise ValueError("measurement period differs from the criterion window")
        elif not self.reason or self.value is not None or self.period_start is not None or self.period_end is not None:
            raise ValueError("record a reason for an untracked or withdrawn outcome")
        return self


class CaseState(Contract):
    rfp_document_id: RecordId
    documents: dict[RecordId, DocumentRef]
    requirements: dict[LocalId, Requirement] = Field(default_factory=dict)
    ledger: dict[LocalId, LedgerItem] = Field(default_factory=dict)
    checks: dict[LocalId, Check] = Field(default_factory=dict)
    options: dict[LocalId, Option] = Field(default_factory=dict)
    steps: dict[LocalId, Step] = Field(default_factory=dict)
    progress: dict[LocalId, RecordedProgress] = Field(default_factory=dict)
    windows: dict[LocalId, Window] = Field(default_factory=dict)
    receipts: dict[LocalId, Receipt] = Field(default_factory=dict)
    study: Study | None = None
    scope_review: ScopeReview | None = None
    scope_review_basis: Digest | None = None
    adoptions: dict[RecordId, RecordedAdoption] = Field(default_factory=dict)
    actuals: dict[RecordId, DeliveryActual] = Field(default_factory=dict)
    calibration: dict[str, JsonValue] | None = None
    poc_timings: dict[RecordId, PocTiming] = Field(default_factory=dict)
    poc_decisions: dict[LocalId, PocDecision] = Field(default_factory=dict)
    production_observations: dict[LocalId, ProductionObservation] = Field(default_factory=dict)


class Request(Contract):
    request_id: RecordId


class CaseRequest(Request):
    case_id: RecordId


class CreateCase(Request):
    name: SHORT_TEXT
    rfp: DocumentInput


class UpdateCase(CaseRequest):
    base_case_version_id: RecordId
    documents: list[DocumentChange] = Field(default_factory=list)
    answer: Answer | None = None
    requirements: list[Requirement] = Field(default_factory=list)
    ledger: list[LedgerItem] = Field(default_factory=list)
    checks: list[CheckDefinition] = Field(default_factory=list)
    options: list[Option] = Field(default_factory=list)
    steps: list[Step] = Field(default_factory=list)
    progress: list[StepProgress] = Field(default_factory=list)
    windows: list[Window] = Field(default_factory=list)
    receipts: list[Receipt] = Field(default_factory=list)
    study: Study | None = None
    scope_review: ScopeReview | None = None
    adoptions: list[Adoption] = Field(default_factory=list)
    actuals: list[DeliveryActual] = Field(default_factory=list)
    calibration: CalibrationSpec | None = None
    decision_preview: bool = False
    poc_timings: Annotated[list[PocTiming], Field(max_length=100)] = Field(default_factory=list)
    poc_decisions: Annotated[list[PocDecision], Field(max_length=100)] = Field(default_factory=list)
    production_observations: Annotated[list[ProductionObservation], Field(max_length=100)] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def serialize_update(self, handler):
        data = handler(self)
        for field in ("poc_timings", "poc_decisions", "production_observations"):
            if not getattr(self, field):
                data.pop(field, None)
        return data


class UpdateEnvelope(CaseRequest):
    base_case_version_id: RecordId
    changes_json: Annotated[str, Field(
        min_length=2,
        description="JSON-encoded object of case changes. Read kakudo://rfp/update-schema or the kakudo-rfp skill for the inner fields.",
    )]


class ReadCase(Contract):
    case_id: RecordId
    case_version_id: RecordId | None = None
    execution_id: RecordId | None = None
    proposal_id: RecordId | None = None
    cursor: Annotated[int, Field(ge=0, description="Read a page of the selected immutable record. Start at 0.")] | None = None
    max_bytes: PageBytes = 64 * 1024

    @model_validator(mode="after")
    def one_record(self):
        selected = sum(item is not None for item in (self.case_version_id, self.execution_id, self.proposal_id))
        if selected > 1 or self.cursor is not None and selected != 1:
            raise ValueError("select one record")
        return self


class ReadDocument(Contract):
    case_id: RecordId
    document_version_id: RecordId
    start_line: LineNumber = 1
    end_line: LineNumber | None = None
    cursor: Annotated[int, Field(ge=0)] | None = None
    max_bytes: PageBytes = 64 * 1024


class CheckCase(CaseRequest):
    case_version_id: RecordId
    check_id: LocalId | None = None
    check_ids: Annotated[list[LocalId], Field(min_length=1, max_length=32)] | None = None

    @model_validator(mode="after")
    def one_selection(self):
        if (self.check_id is None) == (self.check_ids is None):
            raise ValueError("provide either check_id or check_ids")
        if self.check_ids is not None and len(set(self.check_ids)) != len(self.check_ids):
            raise ValueError("check_ids must be unique")
        return self


class ProposeCase(CaseRequest):
    case_version_id: RecordId
    expected_proposal_id: RecordId | None = None
    as_of: Instant | None = None
    summary: bool = False


CaseStatus = Literal["complete", "partial", "conditional", "needs_input", "running", "conflict", "failed"]


class CaseResult(RfpContract):
    schemaVersion: Literal["kakudo.mcp.rfp.v1"] = "kakudo.mcp.rfp.v1"
    status: CaseStatus
    data: dict[str, JsonValue] | None = None
    assumptions: list[str] = Field(default_factory=list)
    missingInputs: list[dict[str, JsonValue]] = Field(default_factory=list)
    provenance: dict[str, JsonValue] = Field(default_factory=dict)
