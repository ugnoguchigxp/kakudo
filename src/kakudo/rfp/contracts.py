"""Typed inputs and versioned records for the RFP workflow."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import (
    AfterValidator, AwareDatetime, BeforeValidator, ConfigDict, Field, JsonValue, StringConstraints, field_serializer,
    model_serializer, model_validator,
)

from kakudo.constraint_repair import ConstraintProblem
from kakudo.design import DesignFile
from kakudo.integration.planner import IntegrationFlow
from kakudo.integration.simulator import FaultInjector
from kakudo.integration.synthesis import MappingCandidate
from kakudo.mcp.contracts import PROJECT_ID, SHORT_TEXT, Contract, EffortInput, SloInput, TestPlanInput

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


class TextDocument(Contract):
    kind: Literal["text"]
    label: SHORT_TEXT
    text: Annotated[str, StringConstraints(min_length=1, strip_whitespace=False)]


class FileDocument(Contract):
    kind: Literal["file"]
    label: SHORT_TEXT
    import_root_id: PROJECT_ID
    relative_path: Annotated[str, StringConstraints(min_length=1, max_length=1024, strip_whitespace=False)]
    sha256: Digest


DocumentInput = Annotated[TextDocument | FileDocument, Field(discriminator="kind")]


class DocumentChange(Contract):
    document: DocumentInput
    document_id: RecordId | None = None


class DocumentRef(Contract):
    document_id: RecordId
    document_version_id: RecordId
    label: SHORT_TEXT
    sha256: Digest
    line_count: LineNumber
    available_at: Instant


class Requirement(Contract):
    id: LocalId
    statement: Statement
    citations: Annotated[list[Citation], Field(min_length=1)]
    mandatory: bool = True
    option_ids: list[LocalId] = Field(default_factory=list)
    evidence: Literal["constraint", "design", "virtual_if", "slo", "observation"]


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


class Step(Contract):
    id: LocalId
    label: SHORT_TEXT
    duration_seconds: Seconds
    after: list[LocalId] = Field(default_factory=list)
    approval_ids: list[LocalId] = Field(default_factory=list)
    resource: LocalId | None = None
    window_id: LocalId | None = None
    complete_by: Deadline | None = None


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


class EffortCheck(Contract):
    operation: Literal["effort"]
    input: ScheduledEffort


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


Engine = Annotated[ConstraintCheck | DesignCheck | EffortCheck | SloCheck | TestPlanCheck | ObservationCheck | VirtualCheck,
                   Field(discriminator="operation")]


class Binding(Contract):
    field: Annotated[str, Field(pattern=r"^(?:input|problem)(?:\.[A-Za-z0-9_-]+)+$", max_length=180)]
    ledger_id: LocalId
    unit: SHORT_TEXT | None = None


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

    def validate_bindings(self):
        if len({item.field for item in self.bindings}) != len(self.bindings):
            raise ValueError("each engine field can have only one binding")
        if isinstance(self.engine, ConstraintCheck):
            structural_fields = {"class", "id", "ledger_id", "operator", "unit", "variable", "vars"}
            if any(structural_fields.intersection(item.field.split(".")) for item in self.bindings):
                raise ValueError("constraint model identifiers, operators, classifications, and units belong to the check definition")
        return self


CheckDefinition = Annotated[Check, AfterValidator(Check.validate_bindings)]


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

    @model_validator(mode="after")
    def one_availability(self):
        if (self.available_after_seconds is None) == (self.available_at is None):
            raise ValueError("specify a fixed arrival time or elapsed seconds")
        return self


class DecisionPath(Contract):
    id: LocalId
    cost: Loss = 0
    decide_now: LocalId | None = None
    start_steps: list[LocalId] = Field(default_factory=list)
    reserve_windows: list[LocalId] = Field(default_factory=list)


class Study(Contract):
    loss_unit: SHORT_TEXT
    outcomes: Annotated[list[Outcome], Field(min_length=1, max_length=32)]
    paths: Annotated[list[DecisionPath], Field(min_length=1, max_length=32)]


class CaseState(Contract):
    rfp_document_id: RecordId
    documents: dict[RecordId, DocumentRef]
    requirements: dict[LocalId, Requirement] = Field(default_factory=dict)
    ledger: dict[LocalId, LedgerItem] = Field(default_factory=dict)
    checks: dict[LocalId, Check] = Field(default_factory=dict)
    options: dict[LocalId, Option] = Field(default_factory=dict)
    steps: dict[LocalId, Step] = Field(default_factory=dict)
    windows: dict[LocalId, Window] = Field(default_factory=dict)
    receipts: dict[LocalId, Receipt] = Field(default_factory=dict)
    study: Study | None = None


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
    windows: list[Window] = Field(default_factory=list)
    receipts: list[Receipt] = Field(default_factory=list)
    study: Study | None = None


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
    check_id: LocalId


class ProposeCase(CaseRequest):
    case_version_id: RecordId
    expected_proposal_id: RecordId | None = None
    as_of: Instant | None = None


class CaseResult(RfpContract):
    schemaVersion: Literal["kakudo.mcp.rfp.v1"] = "kakudo.mcp.rfp.v1"
    status: Literal["complete", "partial", "conditional", "needs_input", "running", "conflict", "failed"]
    data: dict[str, JsonValue] | None = None
    assumptions: list[str] = Field(default_factory=list)
    missingInputs: list[dict[str, JsonValue]] = Field(default_factory=list)
    provenance: dict[str, JsonValue] = Field(default_factory=dict)
