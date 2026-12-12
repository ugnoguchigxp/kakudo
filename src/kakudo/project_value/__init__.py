"""Evaluate software projects and record the results in the shared project store."""

EVALUATION_KIND = "project_value_evaluation"
IMPROVEMENTS_KIND = "project_value_improvements"
LEGACY_EVALUATION_VERSION = "kakudo.project-value-evaluation.v1"
LEGACY_IMPROVEMENTS_VERSION = "kakudo.project-value-improvements.v1"
PREVIOUS_EVALUATION_VERSION = "kakudo.project-value-evaluation.v2"
EVALUATION_VERSION = "kakudo.project-value-evaluation.v3"
IMPROVEMENTS_VERSION = "kakudo.project-value-improvements.v2"
KINDS = {
    EVALUATION_KIND: (LEGACY_EVALUATION_VERSION, PREVIOUS_EVALUATION_VERSION, EVALUATION_VERSION),
    IMPROVEMENTS_KIND: (LEGACY_IMPROVEMENTS_VERSION, IMPROVEMENTS_VERSION),
}
