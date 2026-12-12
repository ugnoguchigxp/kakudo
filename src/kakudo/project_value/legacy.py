"""Readers for the saved v1 evaluation and improvement contracts."""

from typing import Annotated, Literal

from pydantic import Field, model_validator

from . import LEGACY_EVALUATION_VERSION, LEGACY_IMPROVEMENTS_VERSION, LegacyEvaluationVersion, LegacyImprovementsVersion
from .contracts import (ComparisonBase, Contract, EvaluationRecord, Evidence, ImprovementsRecord,
                        Notes, Profile, ReportContent, SavedIdea, Score, ScoreDelta, Text)


DimensionKey = Literal[
    "conceptValue", "implementationCompleteness", "architectureQuality", "uiUx", "testability",
    "operability", "security", "maintainability", "extensibility", "marketCompetitiveness",
    "ossProductValue", "strategicFit", "documentation", "agentUsability", "reliability",
]
DEFAULT_DIMENSIONS = (
    "conceptValue", "implementationCompleteness", "architectureQuality", "uiUx", "testability",
    "operability", "security", "maintainability", "extensibility", "marketCompetitiveness",
)
Axes = Annotated[list[DimensionKey], Field(min_length=1, max_length=15)]
Confidence = Annotated[float, Field(strict=True, ge=0, le=1)]


class LegacyProfile(Profile):
    dimensions: Axes = Field(default_factory=lambda: list(DEFAULT_DIMENSIONS))

    @model_validator(mode="after")
    def unique_dimensions(self):
        if len(set(self.dimensions)) != len(self.dimensions):
            raise ValueError("評価軸を重複して指定できません。")
        return self


class LegacyDimension(Contract):
    key: DimensionKey
    score: Score
    confidence: Confidence
    rationale: Text
    evidence: Notes
    concerns: Notes


class LegacyReport(ReportContent):
    # v1 always had a score; pydantic validates the narrower field.
    overall_score: Score  # pyright: ignore[reportIncompatibleVariableOverride]
    confidence: Confidence
    dimensions: Annotated[list[LegacyDimension], Field(min_length=1, max_length=15)]
    strengths: Notes
    weaknesses: Notes


class LegacyComparison(ComparisonBase):
    dimension_deltas: dict[DimensionKey, ScoreDelta]

    @model_validator(mode="after")
    def consistent_delta(self):
        if self.changed_conditions and (self.overall_delta is not None or self.dimension_deltas):
            raise ValueError("評価条件が異なる場合は点差を記録できません。")
        if not self.changed_conditions and self.overall_delta is None:
            raise ValueError("比較できる評価には点差が必要です。")
        return self


class LegacyEvaluation(EvaluationRecord):
    schema_version: LegacyEvaluationVersion
    profile: LegacyProfile
    evidence: Annotated[list[Evidence], Field(max_length=24)]
    report: LegacyReport
    comparison: LegacyComparison | None

    @model_validator(mode="after")
    def consistent_evaluation(self):
        if sorted(dimension.key for dimension in self.report.dimensions) != sorted(self.profile.dimensions):
            raise ValueError("評価結果は指定した各評価軸を一度ずつ含む必要があります。")
        if self.comparison and self.comparison.previous_run_id == self.run_id:
            raise ValueError("同じ評価を比較元にできません。")
        return self


class LegacyScoreImpact(Contract):
    dimension_key: DimensionKey
    current_score: Score
    expected_score_gain: Score
    expected_score_after: Score
    rationale: Text


class LegacyIdea(SavedIdea):
    # v1 named its axes with the fixed DimensionKey set.
    target_dimensions: Axes  # pyright: ignore[reportIncompatibleVariableOverride]
    score_impacts: Annotated[list[LegacyScoreImpact], Field(max_length=15)]


class LegacyImprovements(ImprovementsRecord):
    schema_version: LegacyImprovementsVersion
    dimension_keys: Axes
    ideas: Annotated[list[LegacyIdea], Field(min_length=1, max_length=12)]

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


LEGACY_CONTRACTS = {
    LEGACY_EVALUATION_VERSION: LegacyEvaluation,
    LEGACY_IMPROVEMENTS_VERSION: LegacyImprovements,
}
