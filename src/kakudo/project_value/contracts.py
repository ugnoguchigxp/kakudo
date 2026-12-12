"""Structured results for project-specific assessments and their improvement ideas."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, model_validator

from . import EVALUATION_KIND, EVALUATION_VERSION, IMPROVEMENTS_KIND, IMPROVEMENTS_VERSION, KINDS


Mode = Literal["review-only", "improvement-request", "reevaluation"]
ModelName = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
Score = Annotated[float, Field(strict=True, ge=0, le=100)]
ScoreDelta = Annotated[float, Field(ge=-100, le=100)]
Notes = Annotated[list[Text], Field(max_length=24)]
AxisKeys = Annotated[list[Name], Field(min_length=1, max_length=24)]
Revision = Annotated[str, StringConstraints(pattern=r"^git:([0-9a-f]{40}|[0-9a-f]{64})$")]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Profile(Contract):
    name: Name
    ideal: Text = "利用者が対象業務を完了でき、根拠をもとに継続して改善できる。"
    primary_audience: Text = "このソフトウェアの利用者と開発者"
    target_workflow: Text = "対象業務を完了し、次の改善を判断する。"
    non_goals: Notes = Field(default_factory=list)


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


class CollectedEvidence(Evidence):
    truncated: bool


class Activity(Contract):
    seq: Annotated[int, Field(ge=1)]
    phase: Literal["source", "judge", "comparison", "complete"]
    message: Text
    created_at: AwareDatetime


class FileSelection(Contract):
    files: Annotated[list[Text], Field(max_length=24, description="追加で読むファイルの相対パス。必要な順。")]


class Metric(Contract):
    name: Name
    value: Annotated[float, Field(strict=True)] | Text | None
    unit: Name | None
    basis: Text = Field(description="指標の意味と、値の根拠または測定方法。")


class Dimension(Contract):
    label: Name
    criterion: Text = Field(description="この観点で価値を判断する基準。")
    score: Score | None = Field(description="100点満点。評点を判断できない場合は null。")
    rationale: Text
    evidence: Notes = Field(description="根拠に使った資料の相対パス。資料一覧のパスをそのまま参照。")
    concerns: Notes
    metrics: Annotated[list[Metric], Field(max_length=24, description="この観点の判断に役立つ任意の指標。")]


class StoredDimension(Dimension):
    key: Name


class ReportContent(Contract):
    overall_score: Score | None = Field(description="100点満点の総評点。判断できない場合は null。")
    summary: Text
    not_verified: Notes
    next_evidence: Notes


class Judgment(ReportContent):
    dimensions: Annotated[list[Dimension], Field(min_length=1, max_length=24)]
    changes: Notes = Field(description="比較元がある場合に、資料から確認した変化。なければ空配列。")


class Report(ReportContent):
    dimensions: Annotated[list[StoredDimension], Field(min_length=1, max_length=24)]


class ComparisonBase(Contract):
    previous_run_id: UUID
    previous_source_revision: Revision | None
    changed_conditions: Notes
    overall_delta: ScoreDelta | None


class Comparison(ComparisonBase):
    dimension_deltas: dict[Name, ScoreDelta]
    observations: Notes


class EvaluationRecord(Contract):
    name: Name
    run_id: UUID
    created_at: AwareDatetime
    source_revision: Revision | None
    evidence_scope: Text
    rubric_version: Text
    prompt_version: Text
    judge: Judge
    activity: Annotated[list[Activity], Field(max_length=100)]


class Evaluation(EvaluationRecord):
    schema_version: Literal[EVALUATION_VERSION]
    profile: Profile
    evidence: Annotated[list[CollectedEvidence], Field(max_length=48)]
    report: Report
    comparison: Comparison | None

    @model_validator(mode="after")
    def consistent_evaluation(self):
        keys = {dimension.key for dimension in self.report.dimensions}
        if len(keys) != len(self.report.dimensions):
            raise ValueError("評価軸 ID が重複しています。")
        if self.comparison and (self.comparison.previous_run_id == self.run_id or
                                not self.comparison.dimension_deltas.keys() <= keys):
            raise ValueError("比較元または評価軸が一致しません。")
        return self


class Idea(Contract):
    title: Text
    target_dimensions: AxisKeys
    summary: Text
    agent_prompt: Text
    implementation_focus: Annotated[list[Text], Field(min_length=1, max_length=4)]
    expected_outcome: Text
    evidence: Notes
    acceptance_criteria: Annotated[list[Text], Field(min_length=1, max_length=12)]


class IdeaReport(Contract):
    ideas: Annotated[list[Idea], Field(min_length=1, max_length=12)]


class SavedIdea(Idea):
    id: UUID


class ImprovementsRecord(Contract):
    name: Name
    run_id: UUID
    created_at: AwareDatetime
    evaluation_run_id: UUID
    source_revision: Revision | None
    prompt_version: Text
    judge: Judge


class Improvements(ImprovementsRecord):
    schema_version: Literal[IMPROVEMENTS_VERSION]
    dimension_labels: dict[Name, Name]
    dimension_keys: AxisKeys
    ideas: Annotated[list[SavedIdea], Field(min_length=1, max_length=12)]

    @model_validator(mode="after")
    def consistent_ideas(self):
        selected = set(self.dimension_keys)
        if (len(selected) != len(self.dimension_keys) or selected != self.dimension_labels.keys() or
                len({idea.id for idea in self.ideas}) != len(self.ideas)):
            raise ValueError("改善案の ID または評価軸が一致しません。")
        for idea in self.ideas:
            targets = set(idea.target_dimensions)
            if len(targets) != len(idea.target_dimensions) or not targets <= selected:
                raise ValueError("改善案は選択した評価軸を対象にしてください。")
        return self


def read_profile(payload) -> Profile:
    if isinstance(payload, dict) and "dimensions" in payload:
        from .legacy import LegacyProfile

        payload = LegacyProfile.model_validate(payload).model_dump(exclude={"dimensions"})
    return Profile.model_validate(payload)


def read_artifact(payload, kind=None):
    if not isinstance(payload, dict):
        raise ValueError("評価記録の形式を確認してください。")
    version = payload.get("schema_version")
    if kind is not None and version not in KINDS[kind]:
        raise ValueError("評価記録の種類を確認してください。")
    if version == EVALUATION_VERSION:
        return Evaluation.model_validate(payload)
    if version == IMPROVEMENTS_VERSION:
        return Improvements.model_validate(payload)
    from .legacy import LEGACY_CONTRACTS

    if not isinstance(version, str) or version not in LEGACY_CONTRACTS:
        raise ValueError("評価記録の版を確認してください。")
    return LEGACY_CONTRACTS[version].model_validate(payload)


def validated_artifact(kind: str, payload: dict) -> tuple[dict, str | None]:
    """Validate both generations and extract the run ID for the Project Store."""
    result = read_artifact(payload, kind)
    if kind == EVALUATION_KIND:
        reference = result.comparison.previous_run_id if result.comparison else None
    else:
        reference = result.evaluation_run_id
    return result.model_dump(mode="json"), str(reference) if reference else None
