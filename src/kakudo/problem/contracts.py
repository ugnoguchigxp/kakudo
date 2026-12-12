"""Inputs for problem cases and their registered checks."""

from typing import Annotated, Literal

from pydantic import Field, StringConstraints, model_validator

from kakudo.mcp.contracts import SHORT_TEXT, Contract
from kakudo.rfp.contracts import (
    CaseRequest, CaseResult, Citation, Digest, DocumentInput, DocumentRef, FileDocument, LocalId, RecordId,
    ReadDocument, RegisteredFile, Request, Statement, TextDocument,
)
from kakudo.tabular_prediction.contracts import PredictionSettings

Metric = Literal["late_cases", "elapsed_seconds"]
Unit = Literal["seconds", "cases", "boolean"]
Seconds = Annotated[int, Field(ge=0, le=365 * 86400)]
CheckIds = Annotated[list[LocalId], Field(max_length=32)]
SourceCitations = Annotated[list[Citation], Field(max_length=32)]
OptionIds = Annotated[list[LocalId], Field(min_length=1, max_length=16)]


class Goal(Contract):
    id: LocalId
    question: Statement
    metric: Metric
    required_checks: CheckIds = Field(default_factory=list)
    confirmation: Citation | None = None


class Hypothesis(Contract):
    id: LocalId
    statement: Statement
    refuted_if: Statement | None = None
    citations: SourceCitations = Field(default_factory=list)
    unknown_other: bool = False


class Question(Contract):
    id: LocalId
    question: Statement
    confirm_with: SHORT_TEXT | None = None
    answer: Citation | None = None


class Reduction(Contract):
    stage: SHORT_TEXT
    interval: Literal["waiting", "processing"]
    low_seconds: Seconds
    high_seconds: Seconds
    basis: Statement
    citations: SourceCitations = Field(default_factory=list)
    question_id: LocalId | None = None

    @model_validator(mode="after")
    def ordered(self):
        if self.low_seconds > self.high_seconds:
            raise ValueError("low_seconds must be at most high_seconds")
        return self


class Option(Contract):
    id: LocalId
    statement: Statement
    hypothesis_ids: CheckIds = Field(default_factory=list)
    required_checks: CheckIds = Field(default_factory=list)
    reduction: Reduction | None = None
    trial_acceptance: Statement | None = None
    withdrawn: bool = False


class WorkflowColumns(Contract):
    item_id: SHORT_TEXT = "item_id"
    stage: SHORT_TEXT = "stage"
    ready_at: SHORT_TEXT = "ready_at"
    started_at: SHORT_TEXT = "started_at"
    completed_at: SHORT_TEXT = "completed_at"
    deadline_at: SHORT_TEXT | None = "deadline_at"

    @model_validator(mode="after")
    def distinct_columns(self):
        names = [name for name in self.model_dump().values() if name is not None]
        if len(set(names)) != len(names):
            raise ValueError("columns must be distinct")
        return self


class WorkflowCheck(Contract):
    operation: Literal["workflow"]
    id: LocalId
    document_id: RecordId
    stages: Annotated[list[SHORT_TEXT], Field(min_length=1, max_length=32)]
    columns: WorkflowColumns = Field(default_factory=WorkflowColumns)
    inclusive_deadline: bool = True
    hypothesis_id: LocalId | None = None

    @model_validator(mode="after")
    def distinct_stages(self):
        if len(set(self.stages)) != len(self.stages):
            raise ValueError("stages must be distinct and ordered")
        return self


class ObservationCheck(Contract):
    operation: Literal["observation"]
    id: LocalId
    source: Citation
    pointer: Annotated[str, Field(pattern=r"^(?:/(?:[^/~]|~[01])*)*$", max_length=512)] = ""
    method: Statement
    inputs: SourceCitations = Field(default_factory=list)
    unit: Unit
    relation: Literal["eq", "lt", "le", "gt", "ge"]
    target: bool | int | float
    hypothesis_id: LocalId | None = None
    option_id: LocalId | None = None

    @model_validator(mode="after")
    def target_matches_unit(self):
        if self.unit == "boolean":
            if type(self.target) is not bool or self.relation != "eq":
                raise ValueError("boolean observations use eq and a boolean target")
        elif type(self.target) not in (int, float) or self.target < 0 or self.target > 10**15:
            raise ValueError("numeric observations use a nonnegative target up to 10^15")
        elif self.unit == "cases" and type(self.target) is not int:
            raise ValueError("case counts use an integer target")
        return self


class PredictionCheck(PredictionSettings):
    operation: Literal["prediction"]
    id: LocalId
    document_id: RecordId
    confirmation: Citation
    inputs: SourceCitations = Field(default_factory=list)
    hypothesis_id: LocalId | None = None
    option_id: LocalId | None = None


Check = Annotated[WorkflowCheck | ObservationCheck | PredictionCheck, Field(discriminator="operation")]


class Decision(Contract):
    id: LocalId
    statement: Statement
    comparison_id: RecordId
    option_id: LocalId | None = None
    citation: Citation
    supersedes: LocalId | None = None


class ProblemState(Contract):
    concern_id: RecordId
    documents: dict[RecordId, DocumentRef]
    previous_comparison_id: RecordId | None = None
    goal_id: LocalId | None = None
    goals: dict[LocalId, Goal] = Field(default_factory=dict)
    hypotheses: dict[LocalId, Hypothesis] = Field(default_factory=dict)
    questions: dict[LocalId, Question] = Field(default_factory=dict)
    options: dict[LocalId, Option] = Field(default_factory=dict)
    checks: dict[LocalId, Check] = Field(default_factory=dict)
    decisions: dict[LocalId, Decision] = Field(default_factory=dict)


class CreateProblem(Request):
    name: SHORT_TEXT
    concern: DocumentInput


class SpreadsheetDocument(RegisteredFile):
    kind: Literal["spreadsheet"]
    sheet_name: Annotated[str, StringConstraints(min_length=1, max_length=160, strip_whitespace=False)]
    utc_offset: Annotated[str, Field(pattern=r"^[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00)$")] | None = None


class DocumentChange(Contract):
    document: Annotated[TextDocument | FileDocument | SpreadsheetDocument, Field(discriminator="kind")]
    document_id: RecordId | None = None


class UpdateProblem(CaseRequest):
    base_case_version_id: RecordId
    documents: Annotated[list[DocumentChange], Field(max_length=32)] = Field(default_factory=list)
    goal_id: LocalId | None = None
    goals: Annotated[list[Goal], Field(max_length=32)] = Field(default_factory=list)
    hypotheses: Annotated[list[Hypothesis], Field(max_length=32)] = Field(default_factory=list)
    questions: Annotated[list[Question], Field(max_length=32)] = Field(default_factory=list)
    options: Annotated[list[Option], Field(max_length=32)] = Field(default_factory=list)
    checks: Annotated[list[Check], Field(max_length=32)] = Field(default_factory=list)
    decisions: Annotated[list[Decision], Field(max_length=32)] = Field(default_factory=list)


class UpdateProblemEnvelope(CaseRequest):
    base_case_version_id: RecordId
    changes_json: Annotated[str, Field(min_length=2, description=(
        "JSON object of problem changes. Read kakudo://problem/update-schema for the typed fields."
    ))]


class ReadProblem(Contract):
    case_id: RecordId
    case_version_id: RecordId | None = None
    execution_id: RecordId | None = None
    comparison_id: RecordId | None = None
    cursor: Annotated[int, Field(ge=0)] | None = None
    max_bytes: Annotated[int, Field(ge=4, le=256 * 1024)] = 64 * 1024

    @model_validator(mode="after")
    def select_one_record(self):
        count = sum(value is not None for value in (self.case_version_id, self.execution_id, self.comparison_id))
        if count > 1 or (self.cursor is not None and count == 0):
            raise ValueError("select one immutable record when paging")
        return self


class ReadProblemSource(ReadDocument):
    pass


class CheckProblem(CaseRequest):
    case_version_id: RecordId
    check_id: LocalId


class CheckEditedPrediction(CheckProblem):
    document_version_id: RecordId
    snapshot_sha256: Digest


class CompareProblem(CaseRequest):
    case_version_id: RecordId
    workflow_check_id: LocalId
    goal_id: LocalId | None = None
    option_ids: OptionIds | None = None


class ProblemResult(CaseResult):
    schemaVersion: Literal["kakudo.mcp.problem.v1"] = "kakudo.mcp.problem.v1"  # pyright: ignore[reportIncompatibleVariableOverride]
