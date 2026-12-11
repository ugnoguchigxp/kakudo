"""Contracts for evaluations, their comparisons, and focused improvement ideas."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, model_validator

from . import EVALUATION_KIND, EVALUATION_VERSION, IMPROVEMENTS_VERSION


Dimension = Literal[
    "conceptValue", "implementationCompleteness", "architectureQuality", "uiUx", "testability",
    "operability", "security", "maintainability", "extensibility", "marketCompetitiveness",
    "ossProductValue", "strategicFit", "documentation", "agentUsability", "reliability",
]
DEFAULT_DIMENSIONS = (
    "conceptValue", "implementationCompleteness", "architectureQuality", "uiUx", "testability",
    "operability", "security", "maintainability", "extensibility", "marketCompetitiveness",
)
Mode = Literal["review-only", "improvement-request", "reevaluation"]
ModelName = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
Score = Annotated[float, Field(strict=True, ge=0, le=100)]
Confidence = Annotated[float, Field(strict=True, ge=0, le=1)]
Notes = Annotated[list[Text], Field(max_length=24)]
Axes = Annotated[list[Dimension], Field(min_length=1, max_length=15)]
Revision = Annotated[str, StringConstraints(pattern=r"^git:([0-9a-f]{40}|[0-9a-f]{64})$")]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Profile(Contract):
    name: Name
    ideal: Text = "利用者が対象業務を完了でき、根拠をもとに継続して改善できる。"
    primary_audience: Text = "このソフトウェアの利用者と開発者"
    target_workflow: Text = "対象業務を完了し、次の改善を判断する。"
    non_goals: Notes = Field(default_factory=list)
    dimensions: Axes = Field(default_factory=lambda: list(DEFAULT_DIMENSIONS))

    @model_validator(mode="after")
    def unique_dimensions(self):
        if len(set(self.dimensions)) != len(self.dimensions):
            raise ValueError("評価軸を重複して指定できません。")
        return self


class JudgeSelection(Contract):
    model: ModelName | None = None
    mode: Mode = "review-only"


class Judge(Contract):
    model: ModelName
    mode: Mode = "review-only"


class Evidence(Contract):
    path: Text
    sha256: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
    kind: Literal["document", "file_list"]


class DimensionScore(Contract):
    key: Dimension
    score: Score
    confidence: Confidence
    rationale: Text
    evidence: Notes
    concerns: Notes


class Report(Contract):
    overall_score: Score
    confidence: Confidence
    summary: Text
    dimensions: Annotated[list[DimensionScore], Field(min_length=1, max_length=15)]
    strengths: Notes
    weaknesses: Notes
    not_verified: Notes
    next_evidence: Notes


class Activity(Contract):
    seq: Annotated[int, Field(ge=1)]
    phase: Literal["source", "judge", "comparison", "complete"]
    message: Text
    created_at: AwareDatetime


class Comparison(Contract):
    previous_run_id: UUID
    previous_source_revision: Revision | None
    changed_conditions: Notes
    overall_delta: Annotated[float, Field(ge=-100, le=100)] | None
    dimension_deltas: dict[Dimension, Annotated[float, Field(ge=-100, le=100)]]

    @model_validator(mode="after")
    def consistent_delta(self):
        if self.changed_conditions and (self.overall_delta is not None or self.dimension_deltas):
            raise ValueError("評価条件が異なる場合は点差を記録できません。")
        if not self.changed_conditions and self.overall_delta is None:
            raise ValueError("比較できる評価には点差が必要です。")
        return self


class Evaluation(Contract):
    schema_version: Literal[EVALUATION_VERSION]
    name: Name
    run_id: UUID
    created_at: AwareDatetime
    profile: Profile
    source_revision: Revision | None
    evidence: Annotated[list[Evidence], Field(max_length=24)]
    evidence_scope: Text
    rubric_version: Text
    prompt_version: Text
    judge: Judge
    report: Report
    comparison: Comparison | None
    activity: Annotated[list[Activity], Field(max_length=100)]

    @model_validator(mode="after")
    def consistent_evaluation(self):
        keys = [dimension.key for dimension in self.report.dimensions]
        if sorted(keys) != sorted(self.profile.dimensions):
            raise ValueError("評価結果は指定した各評価軸を一度ずつ含む必要があります。")
        if self.comparison and self.comparison.previous_run_id == self.run_id:
            raise ValueError("同じ評価を比較元にできません。")
        return self


class ScoreImpact(Contract):
    dimension_key: Dimension
    current_score: Score
    expected_score_gain: Score
    expected_score_after: Score
    rationale: Text


class Idea(Contract):
    title: Text
    target_dimensions: Axes
    summary: Text
    agent_prompt: Text
    implementation_focus: Annotated[list[Text], Field(min_length=1, max_length=4)]
    expected_outcome: Text
    score_impacts: Annotated[list[ScoreImpact], Field(max_length=15)]
    evidence: Notes
    acceptance_criteria: Annotated[list[Text], Field(min_length=1, max_length=12)]


class IdeaReport(Contract):
    ideas: Annotated[list[Idea], Field(min_length=1, max_length=12)]


class SavedIdea(Idea):
    id: UUID


class Improvements(Contract):
    schema_version: Literal[IMPROVEMENTS_VERSION]
    name: Name
    run_id: UUID
    created_at: AwareDatetime
    evaluation_run_id: UUID
    source_revision: Revision | None
    dimension_keys: Axes
    prompt_version: Text
    judge: Judge
    ideas: Annotated[list[SavedIdea], Field(min_length=1, max_length=12)]

    @model_validator(mode="after")
    def consistent_ideas(self):
        selected = set(self.dimension_keys)
        if len(selected) != len(self.dimension_keys) or len({idea.id for idea in self.ideas}) != len(self.ideas):
            raise ValueError("改善案に重複した ID または評価軸が含まれています。")
        for idea in self.ideas:
            targets = set(idea.target_dimensions)
            impacts = [impact.dimension_key for impact in idea.score_impacts]
            if (len(targets) != len(idea.target_dimensions) or not targets <= selected
                    or not set(impacts) <= targets or len(set(impacts)) != len(impacts)):
                raise ValueError("改善案は指定された評価軸を対象にしてください。")
        return self


def validated_artifact(kind: str, payload: dict) -> tuple[dict, str | None]:
    """Validate the contract and extract the stable run ID for any input."""
    if kind == EVALUATION_KIND:
        result = Evaluation.model_validate(payload)
        return result.model_dump(mode="json"), str(result.comparison.previous_run_id) if result.comparison else None
    ideas = Improvements.model_validate(payload)
    return ideas.model_dump(mode="json"), str(ideas.evaluation_run_id)
