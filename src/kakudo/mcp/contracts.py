"""The types published by the Kakudo MCP server."""

from datetime import date
from typing import Annotated, Any, Generic, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class ToolFailure(Exception):
    """An error code safe for the caller."""

TEST_PLAN = "kakudo_test_plan"
EFFORT = "kakudo_estimate_effort"
SYSTEM_EFFORT = "kakudo_estimate_system_v2"
SLO = "kakudo_evaluate_slo"

SECONDS = Annotated[float, Field(ge=0, le=10**9)]
POSITIVE = Annotated[float, Field(gt=0)]
FRACTION = Annotated[float, Field(ge=0, le=1)]
SHORT_TEXT = Annotated[str, Field(min_length=1, max_length=160)]
PROJECT_ID = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$")]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False, str_strip_whitespace=True)


class TestPlanInput(Contract):
    projectId: PROJECT_ID | None = None
    baseline: Annotated[str, Field(min_length=1, max_length=120)] = "HEAD"
    mode: Literal["quick", "standard", "optimized", "deep", "full"] = "standard"
    budgetSeconds: SECONDS | None = None
    scanSeconds: Annotated[float, Field(gt=0, le=585)] = 585

    @field_validator("baseline")
    @classmethod
    def baseline_is_text(cls, value: str) -> str:
        if any(ord(char) < 32 for char in value):
            raise ValueError("invalid baseline")
        return value


class EffortItem(Contract):
    label: SHORT_TEXT
    type: Literal["feature", "change", "api", "migration", "infrastructure"]
    count: Annotated[int, Field(ge=1, le=100)] | None = None
    complexity: Literal["unknown", "standard", "complex"] = "unknown"
    complexityDetail: Annotated[str, Field(max_length=160)] = ""


class WaitDays(Contract):
    base: Annotated[float, Field(ge=0, le=365)]
    low: Annotated[float, Field(ge=0, le=365)] | None = None
    high: Annotated[float, Field(ge=0, le=365)] | None = None

    @model_validator(mode="after")
    def ordered(self):
        if (self.low is not None and self.low > self.base) or (self.high is not None and self.high < self.base):
            raise ValueError("invalid wait range")
        return self


class EffortInput(Contract):
    problem: Annotated[str, Field(min_length=1, max_length=1200)]
    items: Annotated[list[EffortItem], Field(min_length=1, max_length=28)]
    teamSize: Annotated[int, Field(ge=1, le=8)]
    startDate: Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
    acceptance: Annotated[str, Field(min_length=1, max_length=600)]
    outside: Annotated[str, Field(max_length=600)] = ""
    acceptanceCount: Annotated[int, Field(ge=1, le=400)] | None = None
    dependency: Literal["none", "required", "unknown"] = "unknown"
    dependencyDetail: Annotated[str, Field(max_length=160)] = ""
    dependencyWait: WaitDays | None = None
    allowAssumptions: bool = False

    @field_validator("startDate")
    @classmethod
    def calendar_date(cls, value: str) -> str:
        date.fromisoformat(value)
        return value


class SystemEffortInput(Contract):
    schemaVersion: Literal[2]
    bundle: dict[str, Any] | None = None
    snapshot: dict[str, Any] | None = None
    scenarioId: str | None = None
    confirmed: bool = False
    validUntil: str | None = None

    @model_validator(mode="after")
    def one_source(self):
        if (self.bundle is None) == (self.snapshot is None):
            raise ValueError("supply a single v2 input or snapshot")
        if (self.bundle or self.snapshot or {}).get("schemaVersion") != 2:
            raise ValueError("expected v2")
        if self.validUntil:
            date.fromisoformat(self.validUntil)
        return self


class SystemEffortData(Contract):
    projectId: str
    versionId: str
    engine: str
    scenarioId: str
    detailRef: str
    asOf: str
    start: str
    validUntil: str | None
    currency: Literal["JPY"]
    effortUnit: Literal["人時"]
    durationUnit: Literal["暦日"]
    cost: float
    totalCost: float | None
    spent: float
    hours: float
    inputTokens: float
    cachedTokens: float
    outputTokens: float
    totalTokens: float
    aiCost: float
    agentHours: float | None
    tokenMode: Literal["legacy", "base", "detail", "scale"]
    tokenFactor: Literal[3, 10, 20, 30] | None
    tokenIssues: list[str]
    days: float | None
    finish: str | None
    feasible: bool
    acceptance: str
    reasons: list[str]
    requirements: list[str]


class SloInput(Contract):
    arrivalRps: Annotated[float, Field(ge=0)]
    workers: Annotated[int, Field(ge=1, le=256)]
    serviceMs: POSITIVE
    targetMs: POSITIVE


class MissingInput(Contract):
    field: str
    reason: str
    choices: list[dict[str, str]] = Field(default_factory=list)


class Quantiles(Contract):
    p50: float | None
    p80: float | None


class PlannedTime(Quantiles):
    withinBudgetProbability: FRACTION | None
    testsWithHistory: int
    testsWithExplicitDuration: int
    testsWithAssumedDuration: int


class TestPlanData(Contract):
    projectId: PROJECT_ID
    projectName: str
    plan: dict[str, Any]
    plannedTime: PlannedTime | None
    # The plan's ID in the local project records; null when the records could not be written.
    artifactId: Annotated[str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")] | None = None


class EffortData(Contract):
    wbs: list[dict[str, Any]]
    acceptedPersonDays: Quantiles
    completionCalendarDays: Quantiles
    acceptanceRate: FRACTION


class SloData(Contract):
    p95Ms: float | None
    sloLimitRps: float | None
    serviceLimitMs: float
    status: Literal["within", "exceeds", "saturated", "unattainable"]


Data = TypeVar("Data")


class Result(Contract, Generic[Data]):
    status: Literal["complete", "conditional", "partial", "needs_input"]
    data: Data | None
    assumptions: list[str]
    missingInputs: list[MissingInput]
    provenance: dict[str, Any]

    @model_validator(mode="after")
    def data_matches_status(self):
        if self.status == "needs_input" and (self.data is not None or not self.missingInputs):
            raise ValueError("missing inputs must be identified")
        if self.status != "needs_input" and self.data is None:
            raise ValueError("calculated data is required")
        return self


class TestPlanResult(Result[TestPlanData]):
    schemaVersion: Literal["kakudo.mcp.test-plan.v1"]


class EffortResult(Result[EffortData]):
    schemaVersion: Literal["kakudo.mcp.effort-estimate.v1"]


class SystemEffortResult(Result[SystemEffortData]):
    schemaVersion: Literal["kakudo.mcp.system-estimate.v2"]


class SloResult(Result[SloData]):
    schemaVersion: Literal["kakudo.mcp.slo-evaluate.v1"]
