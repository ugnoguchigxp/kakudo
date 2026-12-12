"""Public operations for investigating and comparing business improvements."""

from mcp import types

from kakudo.problem.contracts import (
    CheckProblem, CompareProblem, CreateProblem, ProblemResult, ReadProblem, ReadProblemSource,
    UpdateProblemEnvelope,
)

PROBLEM_UPDATE_SCHEMA_URI = "kakudo://problem/update-schema"

PROBLEM_TOOLS = {
    "kakudo_problem_create": (CreateProblem, ProblemResult,
                              "Record an unstructured business concern in a durable local case."),
    "kakudo_problem_read": (ReadProblem, ProblemResult,
                            "Read a problem case, its rechecks and decisions, or a saved version, run or comparison."),
    "kakudo_problem_read_source": (ReadProblemSource, ProblemResult,
                                   "Read exact lines from a saved business problem source version."),
    "kakudo_problem_update": (UpdateProblemEnvelope, ProblemResult,
                              "Record evidence, goals, hypotheses, questions, checks, trials or decisions in a case. "
                              "Read kakudo://problem/update-schema for the fields inside changes_json."),
    "kakudo_problem_check": (CheckProblem, ProblemResult,
                             "Run a registered workflow, observation, or prediction check and save its evidence. "
                             "Prediction compares the current rule and a model on reserved rows of a registered table."),
    "kakudo_problem_compare": (CompareProblem, ProblemResult,
                               "Compare proposed interval reductions on the same observed workflow. "
                               "Return trial conditions, data gaps, and thresholds that change the comparison."),
}

PROBLEM_ANNOTATIONS = {
    name: types.ToolAnnotations(readOnlyHint=entry[0] in (ReadProblem, ReadProblemSource),
                                destructiveHint=False, idempotentHint=True, openWorldHint=False)
    for name, entry in PROBLEM_TOOLS.items()
}
