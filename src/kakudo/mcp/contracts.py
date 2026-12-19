"""The types published by the Kakudo MCP server."""

from datetime import date, datetime
import re
from typing import Annotated, Any, Generic, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from kakudo.constraint_repair.models import ConstraintProblem


class ToolFailure(Exception):
    """An error code safe for the caller."""

    def __init__(self, code: str, detail: dict[str, Any] | None = None):
        super().__init__(code)
        self.code = code
        self.detail = detail


TEST_PLAN = "kakudo_test_plan"
EFFORT = "kakudo_estimate_effort"
SYSTEM_EFFORT = "kakudo_estimate_system_v2"
SLO = "kakudo_evaluate_slo"
FERMI = "kakudo_fermi_estimate"
INFORMATION_VALUE = "kakudo_evaluate_information_value"
CONSTRAINT_CHECK = "kakudo_check_constraints"
SLO_SCENARIOS = "kakudo_evaluate_slo_scenarios"
WORKLOAD = "kakudo_estimate_workload"
DESCRIBE_SCHEMA = "kakudo_describe_schema"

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


class FloatRange(Contract):
    low: float
    base: float
    high: float

    @model_validator(mode="after")
    def ordered(self):
        if not (self.low <= self.base <= self.high):
            raise ValueError("expected low <= base <= high")
        return self


class NonNegativeFloatRange(Contract):
    low: Annotated[float, Field(ge=0)]
    base: Annotated[float, Field(ge=0)]
    high: Annotated[float, Field(ge=0)]

    @model_validator(mode="after")
    def ordered(self):
        if not (self.low <= self.base <= self.high):
            raise ValueError("expected 0 <= low <= base <= high")
        return self


class NonNegativeIntRange(Contract):
    low: Annotated[int, Field(ge=0)]
    base: Annotated[int, Field(ge=0)]
    high: Annotated[int, Field(ge=0)]

    @model_validator(mode="after")
    def ordered(self):
        if not (self.low <= self.base <= self.high):
            raise ValueError("expected 0 <= low <= base <= high")
        return self


SystemStage = Literal["business", "design", "build", "environment", "test", "delivery"]
WorkStage = Literal["business", "design", "build", "environment", "delivery"]


class SystemDraftRoleOverride(Contract):
    rate: Annotated[float, Field(ge=0, le=1e10)] | None = None
    dailyHours: Annotated[float, Field(ge=0.01, le=24)] | None = None
    slots: Annotated[int, Field(ge=1, le=100)] | None = None


class SystemDraftRoleOverrides(Contract):
    analyst: SystemDraftRoleOverride | None = None
    engineer: SystemDraftRoleOverride | None = None
    tester: SystemDraftRoleOverride | None = None


class SystemDraftEnvironmentOverride(Contract):
    label: Annotated[str, Field(min_length=1, max_length=120)]
    rate: Annotated[float, Field(ge=0, le=1e10)] | None = None
    dailyHours: Annotated[float, Field(ge=0.01, le=24)] | None = None
    slots: Annotated[int, Field(ge=1, le=100)] | None = None


class SystemDraftPricing(Contract):
    roles: SystemDraftRoleOverrides | None = None
    environments: Annotated[list[SystemDraftEnvironmentOverride], Field(max_length=20)] = Field(default_factory=list)
    tokenMultiplier: NonNegativeFloatRange | None = None

    @model_validator(mode="after")
    def positive_multiplier(self):
        if self.tokenMultiplier is not None and self.tokenMultiplier.low <= 0:
            raise ValueError("tokenMultiplier.low must be greater than 0")
        return self


class SystemDraftRequirement(Contract):
    label: Annotated[str, Field(min_length=1, max_length=400)]
    acceptance: Annotated[str, Field(min_length=1, max_length=700)]
    quote: Annotated[str, Field(max_length=600)] = ""


class SystemDraftWork(Contract):
    stage: WorkStage
    label: Annotated[str, Field(min_length=1, max_length=240)]
    count: NonNegativeIntRange
    hoursPerItem: NonNegativeFloatRange
    inputTokensPerItem: Annotated[float, Field(ge=0, le=1e12)] = 0
    outputTokensPerItem: Annotated[float, Field(ge=0, le=1e12)] = 0
    agentHours: Annotated[float, Field(ge=0, le=1e6)] = 0
    basis: Annotated[str, Field(min_length=1, max_length=700)] = "暫定の仮定"
    acceptance: Annotated[str, Field(max_length=700)] = ""
    requirementNumbers: Annotated[list[Annotated[int, Field(ge=1)]], Field(max_length=50)] = Field(default_factory=list)
    dependsOn: Annotated[list[Annotated[int, Field(ge=1)]], Field(max_length=50)] = Field(default_factory=list)


class SystemDraftTestMandatory(Contract):
    label: Annotated[str, Field(min_length=1, max_length=240)]
    expected: Annotated[str, Field(min_length=1, max_length=600)]
    requirementNumbers: Annotated[list[Annotated[int, Field(ge=1)]], Field(max_length=50)] = Field(default_factory=list)


class SystemDraftTest(Contract):
    label: Annotated[str, Field(min_length=1, max_length=240)]
    environment: Annotated[str, Field(min_length=1, max_length=120)] = "結合試験環境"
    method: Annotated[str, Field(min_length=1, max_length=1000)]
    basis: Annotated[str, Field(max_length=700)] = ""
    cases: NonNegativeIntRange
    preparationHours: NonNegativeFloatRange
    executionHoursPerCase: NonNegativeFloatRange
    hoursOfEquipmentPerCase: Annotated[float, Field(ge=0, le=1e6)] = 0
    inputTokensPerCase: Annotated[float, Field(ge=0, le=1e12)] = 0
    outputTokensPerCase: Annotated[float, Field(ge=0, le=1e12)] = 0
    agentHoursPerCase: Annotated[float, Field(ge=0, le=1e6)] = 0
    rerunCases: Annotated[int, Field(ge=0, le=10000)] = 0
    recoveryHours: Annotated[float, Field(ge=0, le=1e6)] = 0
    mandatory: Annotated[list[SystemDraftTestMandatory], Field(max_length=100)] = Field(default_factory=list)
    requirementNumbers: Annotated[list[Annotated[int, Field(ge=1)]], Field(max_length=50)] = Field(default_factory=list)


class SystemDraftQuestion(Contract):
    label: Annotated[str, Field(min_length=1, max_length=240)]
    owner: Annotated[str, Field(min_length=1, max_length=120)] = "未定"
    impact: Annotated[str, Field(min_length=1, max_length=700)]
    baseline: Annotated[str, Field(min_length=1, max_length=240)]
    alternative: Annotated[str, Field(min_length=1, max_length=240)]
    stage: SystemStage
    quote: Annotated[str, Field(max_length=600)] = ""
    basis: Annotated[str, Field(max_length=700)] = ""
    extraHours: Annotated[float, Field(ge=0, le=1e6)] = 0
    extraInputTokens: Annotated[float, Field(ge=0, le=1e12)] = 0
    extraOutputTokens: Annotated[float, Field(ge=0, le=1e12)] = 0
    waitDays: Annotated[float, Field(ge=0, le=3650)] = 0
    checkHours: Annotated[float, Field(ge=0, le=1e5)] | None = None
    affectedWorkNumbers: Annotated[list[Annotated[int, Field(ge=1)]], Field(max_length=50)] = Field(default_factory=list)
    affectedTestNumber: Annotated[int, Field(ge=0)] = 0
    cannotProceed: bool = False


class SystemEstimateDraft(Contract):
    projectId: Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{0,47}$")] | None = None
    title: Annotated[str, Field(min_length=1, max_length=150)]
    scope: Annotated[str, Field(min_length=1, max_length=2400)]
    outside: Annotated[str, Field(max_length=2400)] = ""
    sourceName: Annotated[str, Field(min_length=1, max_length=240)] = "agent-draft"
    sourceText: Annotated[str, Field(max_length=100000)] = ""
    startDate: Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
    asOf: str | None = None
    deadline: Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")] | None = None
    budget: Annotated[float, Field(ge=0, le=1e14)] | None = None
    cap: Annotated[float, Field(ge=0, le=1e14)] | None = None
    holidays: Annotated[list[Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]], Field(max_length=400)] = Field(default_factory=list)
    seed: Annotated[int, Field(ge=0, le=0xFFFFFFFF)] = 2026
    trials: Annotated[int, Field(ge=1, le=10000)] = 400
    pricing: SystemDraftPricing | None = None
    requirements: Annotated[list[SystemDraftRequirement], Field(min_length=1, max_length=60)]
    work: Annotated[list[SystemDraftWork], Field(min_length=1, max_length=100)]
    tests: Annotated[list[SystemDraftTest], Field(max_length=30)] = Field(default_factory=list)
    questions: Annotated[list[SystemDraftQuestion], Field(max_length=18)] = Field(default_factory=list)
    answers: dict[str, Literal["baseline", "alternative"]] = Field(default_factory=dict)

    @field_validator("asOf")
    @classmethod
    def check_as_of(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$", value):
            raise ValueError("asOf must be a UTC ISO-8601 timestamp with milliseconds (e.g. '2026-12-21T00:00:00.000Z')")
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return value

    @field_validator("startDate", "deadline")
    @classmethod
    def check_calendar_date(cls, value: str | None) -> str | None:
        if value is not None:
            date.fromisoformat(value)
        return value

    @field_validator("holidays")
    @classmethod
    def check_holidays(cls, values: list[str]) -> list[str]:
        for value in values:
            date.fromisoformat(value)
        return values


class SystemEffortInput(Contract):
    schemaVersion: Literal[2]
    bundle: dict[str, Any] | None = None
    snapshot: dict[str, Any] | None = None
    draft: SystemEstimateDraft | None = None
    scenarioId: str | None = None
    confirmed: bool = False
    validUntil: str | None = None

    @model_validator(mode="after")
    def one_source(self):
        sources = sum(item is not None for item in (self.bundle, self.snapshot, self.draft))
        if sources != 1:
            raise ValueError("supply exactly one of bundle, snapshot, or draft")
        if self.draft is None and (self.bundle or self.snapshot or {}).get("schemaVersion") != 2:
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


FERMI_NODE_ID = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")]
FERMI_SCENARIO_ID = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$")]
IV_ID = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$")]


class FermiAssumption(Contract):
    id: FERMI_NODE_ID
    label: Annotated[str, Field(min_length=1, max_length=80)]
    unit: Annotated[str, Field(min_length=1, max_length=40)]
    low: float
    base: float
    high: float
    kind: Literal["given", "constant", "assumed"] = "assumed"
    note: Annotated[str, Field(min_length=1, max_length=300)] = "仮定"

    @model_validator(mode="after")
    def ordered(self):
        if not (self.low <= self.base <= self.high):
            raise ValueError("expected low <= base <= high")
        return self


class FermiStep(Contract):
    id: FERMI_NODE_ID
    label: Annotated[str, Field(min_length=1, max_length=80)]
    unit: Annotated[str, Field(min_length=1, max_length=40)]
    op: Literal["add", "subtract", "multiply", "divide"]
    inputs: Annotated[list[str], Field(min_length=2, max_length=8)]

    @model_validator(mode="after")
    def arity(self):
        if self.op in ("subtract", "divide") and len(self.inputs) != 2:
            raise ValueError(f"op '{self.op}' requires exactly 2 inputs")
        return self


class FermiMethod(Contract):
    name: Annotated[str, Field(min_length=1, max_length=80)]
    description: Annotated[str, Field(min_length=1, max_length=300)] = "推定モデル"
    assumptions: Annotated[list[FermiAssumption], Field(min_length=1, max_length=12)]
    steps: Annotated[list[FermiStep], Field(min_length=1, max_length=12)]


class FermiScenario(Contract):
    id: FERMI_SCENARIO_ID
    label: Annotated[str, Field(min_length=1, max_length=80)]
    methodIndex: Annotated[int, Field(ge=0, le=1)] = 0
    overrides: Annotated[dict[str, FloatRange], Field(min_length=1, max_length=12)]


class FermiInput(Contract):
    scope: Annotated[str, Field(min_length=1, max_length=300)]
    unit: Annotated[str, Field(min_length=1, max_length=40)]
    methods: Annotated[list[FermiMethod], Field(min_length=1, max_length=2)]
    scenarios: Annotated[list[FermiScenario], Field(max_length=16)] = Field(default_factory=list)
    checks: Annotated[list[Annotated[str, Field(min_length=1, max_length=300)]], Field(max_length=4)] = Field(default_factory=list)
    includeBins: bool = False

    @model_validator(mode="after")
    def valid_scenarios(self):
        seen: set[str] = set()
        for scenario in self.scenarios:
            if scenario.id in seen:
                raise ValueError(f"duplicate scenario id: {scenario.id}")
            seen.add(scenario.id)
            if scenario.methodIndex >= len(self.methods):
                raise ValueError(f"scenario '{scenario.id}' methodIndex out of range")
        return self


class FermiDistributionBin(Contract):
    midpoint: float
    count: int


class FermiDistribution(Contract):
    p10: float
    p50: float
    p90: float
    min: float
    max: float
    bins: list[FermiDistributionBin] | None = None


class FermiSensitivityItem(Contract):
    id: str
    label: str
    atLow: float
    atHigh: float
    span: float


class FermiInputBasis(Contract):
    id: str
    label: str
    kind: Literal["given", "constant", "assumed"]
    unit: str
    low: float
    base: float
    high: float
    note: str


class FermiMethodResult(Contract):
    name: str
    central: float
    distribution: FermiDistribution
    sensitivity: list[FermiSensitivityItem]
    trace: list[dict[str, Any]]
    inputBasis: list[FermiInputBasis]


class FermiMethodComparison(Contract):
    ratio: float | None
    delta: float
    rangesOverlap: bool


class FermiScenarioResult(Contract):
    id: str
    label: str
    methodIndex: int
    central: float
    delta: float
    ratio: float | None
    distribution: FermiDistribution


class FermiData(Contract):
    scope: str
    unit: str
    methods: list[FermiMethodResult]
    methodComparison: FermiMethodComparison | None = None
    scenarios: list[FermiScenarioResult] = Field(default_factory=list)


class IvAction(Contract):
    id: IV_ID
    label: Annotated[str, Field(min_length=1, max_length=120)]


class IvState(Contract):
    id: IV_ID
    label: Annotated[str, Field(min_length=1, max_length=120)]
    probability: FRACTION
    costs: Annotated[list[Annotated[float, Field(ge=0)]], Field(min_length=1, max_length=16)]


class IvOutcome(Contract):
    id: IV_ID
    label: Annotated[str, Field(min_length=1, max_length=120)]


class IvStudy(Contract):
    id: IV_ID
    title: Annotated[str, Field(min_length=1, max_length=120)]
    group: Annotated[str, Field(max_length=80)] = ""
    basis: Annotated[str, Field(min_length=1, max_length=300)] = "仮定"
    cost: Annotated[float, Field(ge=0)]
    waitCost: Annotated[float, Field(ge=0)] = 0
    days: Annotated[float, Field(ge=0)] = 0
    outcomes: Annotated[list[IvOutcome], Field(min_length=2, max_length=12)]
    likelihoods: Annotated[list[Annotated[list[FRACTION], Field(min_length=2, max_length=12)]], Field(min_length=1, max_length=16)]

    @field_validator("id")
    @classmethod
    def not_reserved(cls, value: str) -> str:
        if value == "now":
            raise ValueError("study id 'now' is reserved")
        return value


class InformationValueInput(Contract):
    title: Annotated[str, Field(min_length=1, max_length=120)]
    unit: Annotated[str, Field(min_length=1, max_length=40)]
    scope: Annotated[str, Field(max_length=300)] = ""
    priorBasis: Annotated[str, Field(min_length=1, max_length=300)] = "仮定"
    deadlineDays: Annotated[float, Field(ge=0)] | None = None
    budget: Annotated[float, Field(ge=0)] | None = None
    actions: Annotated[list[IvAction], Field(min_length=1, max_length=16)]
    states: Annotated[list[IvState], Field(min_length=1, max_length=16)]
    studies: Annotated[list[IvStudy], Field(max_length=12)] = Field(default_factory=list)

    @model_validator(mode="after")
    def consistent(self):
        if len({a.id for a in self.actions}) != len(self.actions):
            raise ValueError("action ids must be unique")
        if len({s.id for s in self.states}) != len(self.states):
            raise ValueError("state ids must be unique")
        prior_sum = sum(s.probability for s in self.states)
        if abs(prior_sum - 1.0) > 1e-6:
            raise ValueError(f"state probabilities must sum to 1 (got {prior_sum})")
        for idx, state in enumerate(self.states):
            if len(state.costs) != len(self.actions):
                raise ValueError(f"states.{idx}.costs length must match actions length ({len(self.actions)})")
        if len({st.id for st in self.studies}) != len(self.studies):
            raise ValueError("study ids must be unique")
        for s_idx, study in enumerate(self.studies):
            if len({o.id for o in study.outcomes}) != len(study.outcomes):
                raise ValueError(f"studies.{s_idx}.outcomes ids must be unique")
            if len(study.likelihoods) != len(self.states):
                raise ValueError(f"studies.{s_idx}.likelihoods row count must match states count ({len(self.states)})")
            for r_idx, row in enumerate(study.likelihoods):
                if len(row) != len(study.outcomes):
                    raise ValueError(f"studies.{s_idx}.likelihoods.{r_idx} length must match outcomes length ({len(study.outcomes)})")
                row_sum = sum(row)
                if abs(row_sum - 1.0) > 1e-6:
                    raise ValueError(f"studies.{s_idx}.likelihoods.{r_idx} must sum to 1 (got {row_sum})")
        return self


class IvActionExpectedCost(Contract):
    actionId: str
    label: str
    expectedCost: float


class IvBaseline(Contract):
    recommendedActionId: str
    recommendedActionLabel: str
    expectedCost: float
    perfectInfoCost: float
    evpi: float
    actionExpectedCosts: list[IvActionExpectedCost]


class IvRecommendation(Contract):
    kind: Literal["decision", "study", "uncertain"]
    actionId: str | None = None
    actionLabel: str | None = None
    studyId: str | None = None
    studyTitle: str | None = None
    expectedTotalCost: float
    lowerBound: float
    researchCost: float
    netBenefitVsNow: float
    exhaustive: bool


class IvBranch(Contract):
    outcomeId: str
    outcomeLabel: str
    probability: float
    recommendedActionId: str
    recommendedActionLabel: str
    expectedCost: float | None


class IvStudyEvaluation(Contract):
    id: str
    title: str
    group: str
    status: Literal["ready", "late", "overBudget", "uninformative", "overlap", "observed", "pending"]
    issue: str | None = None
    cost: float
    waitCost: float
    days: float
    evsi: float | None = None
    afterCost: float | None = None
    totalCost: float | None = None
    netBenefit: float | None = None
    maxStudyCost: float | None = None
    branches: list[IvBranch] = Field(default_factory=list)


class IvPolicyOption(Contract):
    kind: Literal["decision", "study", "uncertain"]
    id: str
    label: str
    expectedTotalCost: float
    lowerBound: float
    researchCost: float
    netBenefitVsNow: float


class InformationValueData(Contract):
    title: str
    unit: str
    baseline: IvBaseline
    recommendation: IvRecommendation
    studies: list[IvStudyEvaluation]
    policyRanking: list[IvPolicyOption]


class ConstraintCheckInput(Contract):
    problem: ConstraintProblem
    timeLimitMs: Annotated[int, Field(ge=100, le=30000)] = 5000
    maxConflicts: Annotated[int, Field(ge=1, le=20)] = 5
    alternatives: Annotated[int, Field(ge=0, le=10)] = 3
    hardOverrides: Annotated[list[str], Field(max_length=64)] = Field(default_factory=list)

    @model_validator(mode="after")
    def valid_hard_overrides(self):
        known = {item.id for item in self.problem.requirements}
        unknown = [id_ for id_ in self.hardOverrides if id_ not in known]
        if unknown:
            raise ValueError(f"unknown requirement IDs in hardOverrides: {', '.join(unknown)}")
        return self


class ConstraintCheckData(Contract):
    title: str | None
    costUnit: str
    hardOverrides: list[str]
    diagnosisStatus: Literal["consistent", "conflict", "escalation_required", "unknown"]
    proof: Literal["SAT", "UNSAT", "UNKNOWN"] | None
    conflictsComplete: bool
    conflicts: list[dict[str, Any]]
    repair: dict[str, Any] | None
    alternatives: list[dict[str, Any]]
    singleChanges: list[dict[str, Any]]
    confirmations: list[dict[str, Any]]
    requirements: list[dict[str, Any]]
    limits: dict[str, Any]


class SloBaselineSpec(Contract):
    arrivalRps: Annotated[float, Field(ge=0)] | None = None
    workers: Annotated[int, Field(ge=1, le=256)]
    serviceMs: POSITIVE | None = None
    targetMs: POSITIVE
    serviceMsRange: NonNegativeFloatRange | None = None

    @model_validator(mode="after")
    def positive_service_range(self):
        if self.serviceMsRange is not None and self.serviceMsRange.low <= 0:
            raise ValueError("serviceMsRange.low must be greater than 0")
        return self


class SloNamedScenario(Contract):
    id: FERMI_SCENARIO_ID
    label: Annotated[str, Field(min_length=1, max_length=80)]
    arrivalRps: Annotated[float, Field(ge=0)] | None = None
    workers: Annotated[int, Field(ge=1, le=256)] | None = None
    serviceMs: POSITIVE | None = None
    targetMs: POSITIVE | None = None


class SloScenariosInput(Contract):
    baseline: SloBaselineSpec | None = None
    scenarios: Annotated[list[SloNamedScenario], Field(max_length=32)] = Field(default_factory=list)
    workloadProfile: dict[str, Any] | None = None
    arrivalMode: Literal["measured", "poisson"] = "measured"
    findMinWorkers: bool = True

    @model_validator(mode="after")
    def valid_scenarios(self):
        seen: set[str] = set()
        for scenario in self.scenarios:
            if scenario.id in seen:
                raise ValueError(f"duplicate scenario id: {scenario.id}")
            seen.add(scenario.id)
        if self.workloadProfile is not None:
            if self.baseline is None:
                raise ValueError("baseline (with workers and targetMs) is required when workloadProfile is provided")
            if self.workloadProfile.get("schema_version") != "kakudo.workload-profile.v1":
                raise ValueError("workloadProfile.schema_version must be 'kakudo.workload-profile.v1'")
            return self
        if self.baseline is None and not self.scenarios:
            raise ValueError("supply baseline, scenarios, or workloadProfile")
        if self.baseline is not None and (self.baseline.arrivalRps is None or self.baseline.serviceMs is None):
            raise ValueError("baseline.arrivalRps and baseline.serviceMs are required without workloadProfile")
        for scenario in self.scenarios:
            for field_name in ("arrivalRps", "workers", "serviceMs", "targetMs"):
                val = getattr(scenario, field_name)
                base_val = getattr(self.baseline, field_name) if self.baseline is not None else None
                if val is None and base_val is None:
                    raise ValueError(f"scenario '{scenario.id}' is missing required field '{field_name}' (and baseline is not set)")
        return self


class SloScenarioMetrics(Contract):
    arrivalRps: float
    workers: int
    serviceMs: float
    targetMs: float
    capacityRps: float
    utilization: float
    p95Ms: float | None
    unloadedP95Ms: float
    sloLimitRps: float | None
    serviceLimitMs: float | None
    onTimeRatio: float | None
    status: Literal["within", "exceeds", "saturated", "unattainable"]
    minWorkersForSlo: int | None = None


class SloNamedScenarioResult(Contract):
    id: str
    label: str
    metrics: SloScenarioMetrics
    p95DeltaMs: float | None = None
    sloLimitDeltaRps: float | None = None


class SloServiceRangePoint(Contract):
    id: Literal["low", "base", "high"]
    metrics: SloScenarioMetrics


class SloProfileReview(Contract):
    pending: list[str]
    conditions: list[str]
    arrivalMode: Literal["measured", "poisson"] | None


class SloScenariosData(Contract):
    mode: Literal["analytical", "workload_profile"]
    baseline: SloScenarioMetrics | None
    scenarios: list[SloNamedScenarioResult]
    serviceRange: list[SloServiceRangePoint]
    profileReview: SloProfileReview | None = None


class WorkloadCalibration(Contract):
    cpu_ms: NonNegativeFloatRange | None = None
    memory_kib: NonNegativeFloatRange | None = None
    wait_ms: NonNegativeFloatRange | None = None
    external_calls: NonNegativeFloatRange | None = None
    sql_reads: NonNegativeFloatRange | None = None
    sql_writes: NonNegativeFloatRange | None = None


class WorkloadSyntheticOperation(Contract):
    name: Annotated[str, Field(min_length=1, max_length=120)]
    trigger: Literal["http", "cli", "background"] = "http"
    frequency: NonNegativeFloatRange | None = None
    weight: Annotated[float, Field(ge=0, le=1e9)] = 1
    calibration: WorkloadCalibration | None = None

    @model_validator(mode="after")
    def require_frequency_for_non_http(self):
        if self.trigger != "http" and self.frequency is None:
            raise ValueError(f"operation '{self.name}' with trigger '{self.trigger}' requires frequency")
        return self


class WorkloadSyntheticSpec(Contract):
    name: Annotated[str, Field(min_length=1, max_length=120)] = "synthetic-service"
    deploymentService: Annotated[str, Field(max_length=160)] = ""
    operations: Annotated[list[WorkloadSyntheticOperation], Field(min_length=1, max_length=16)]


class WorkloadDatabaseConfig(Contract):
    mode: Literal["auto", "none", "embedded", "managed"] = "auto"
    engine: Literal["postgres", "mysql", "sqlserver", "sqlite"] | None = None
    iops: Annotated[float, Field(ge=0)] | None = None
    connections: Annotated[float, Field(ge=0)] | None = None
    complexity: Literal["unknown", "observed", "estimated"] = "unknown"

    @model_validator(mode="after")
    def managed_requires_engine(self):
        if self.mode == "managed" and self.engine not in ("postgres", "mysql", "sqlserver"):
            raise ValueError("database.mode 'managed' requires engine in postgres, mysql, sqlserver")
        return self


class WorkloadEstimateInput(Contract):
    projectId: PROJECT_ID | None = None
    source: Annotated[str, Field(min_length=1, max_length=240)] | None = None
    extraSources: Annotated[list[Annotated[str, Field(min_length=1, max_length=240)]], Field(max_length=16)] = Field(default_factory=list)
    scanSeconds: Annotated[float, Field(gt=0, le=120)] = 60
    synthetic: WorkloadSyntheticSpec | None = None
    preset: Literal["low", "standard", "high"] = "standard"
    limits: dict[str, NonNegativeFloatRange] = Field(default_factory=dict)
    database: WorkloadDatabaseConfig | None = None
    trials: Annotated[int, Field(ge=100, le=10000)] = 2000
    seed: Annotated[int, Field(ge=0, le=0xFFFFFFFF)] = 42
    referenceItems: Annotated[int, Field(ge=1, le=10**9)] = 100
    includeProfile: bool = False

    @model_validator(mode="after")
    def exclusive_source(self):
        if self.projectId is not None and self.synthetic is not None:
            raise ValueError("supply either projectId or synthetic, not both")
        return self


class WorkloadMetricSummary(Contract):
    unit: str
    mean: float | None
    p50: float | None
    p80: float | None
    p90: float | None
    min: float | None
    max: float | None


class WorkloadEstimateData(Contract):
    name: str
    source: Literal["project_scan", "synthetic"]
    estimateStatus: str
    apiCount: int
    sqlSites: int
    coverage: dict[str, Any]
    estimates: dict[str, WorkloadMetricSummary | None]
    unverified: list[str]
    workloadProfile: dict[str, Any] | None = None


SchemaTarget = Literal[
    "rfp_update",
    "problem_update",
    "system_v2_draft",
    "constraint_check",
    "fermi",
    "information_value",
    "slo_scenarios",
    "workload",
]


class DescribeSchemaInput(Contract):
    target: SchemaTarget
    definition: Annotated[str, Field(min_length=1, max_length=120)] | None = None


class DescribeSchemaData(Contract):
    target: str
    definition: str | None
    description: str
    availableDefinitions: list[str]
    jsonSchema: dict[str, Any]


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


class FermiResult(Result[FermiData]):
    schemaVersion: Literal["kakudo.mcp.fermi-estimate.v1"]


class InformationValueResult(Result[InformationValueData]):
    schemaVersion: Literal["kakudo.mcp.information-value.v1"]


class ConstraintCheckResult(Result[ConstraintCheckData]):
    schemaVersion: Literal["kakudo.mcp.constraint-check.v1"]


class SloScenariosResult(Result[SloScenariosData]):
    schemaVersion: Literal["kakudo.mcp.slo-scenarios.v1"]


class WorkloadEstimateResult(Result[WorkloadEstimateData]):
    schemaVersion: Literal["kakudo.mcp.workload-estimate.v1"]


class DescribeSchemaResult(Result[DescribeSchemaData]):
    schemaVersion: Literal["kakudo.mcp.schema-describe.v1"]
