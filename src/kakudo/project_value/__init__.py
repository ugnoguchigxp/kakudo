"""Evaluate software projects and record the results in the shared project store."""

from typing import Literal

EVALUATION_KIND = "project_value_evaluation"
IMPROVEMENTS_KIND = "project_value_improvements"
# Each version has a Literal type for the contract's schema_version field; the annotation keeps the two equal.
LegacyEvaluationVersion = Literal["kakudo.project-value-evaluation.v1"]
LegacyImprovementsVersion = Literal["kakudo.project-value-improvements.v1"]
PreviousEvaluationVersion = Literal["kakudo.project-value-evaluation.v2"]
EvaluationVersion = Literal["kakudo.project-value-evaluation.v3"]
ImprovementsVersion = Literal["kakudo.project-value-improvements.v2"]
LEGACY_EVALUATION_VERSION: LegacyEvaluationVersion = "kakudo.project-value-evaluation.v1"
LEGACY_IMPROVEMENTS_VERSION: LegacyImprovementsVersion = "kakudo.project-value-improvements.v1"
PREVIOUS_EVALUATION_VERSION: PreviousEvaluationVersion = "kakudo.project-value-evaluation.v2"
EVALUATION_VERSION: EvaluationVersion = "kakudo.project-value-evaluation.v3"
IMPROVEMENTS_VERSION: ImprovementsVersion = "kakudo.project-value-improvements.v2"
KINDS = {
    EVALUATION_KIND: (LEGACY_EVALUATION_VERSION, PREVIOUS_EVALUATION_VERSION, EVALUATION_VERSION),
    IMPROVEMENTS_KIND: (LEGACY_IMPROVEMENTS_VERSION, IMPROVEMENTS_VERSION),
}
