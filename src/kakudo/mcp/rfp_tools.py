"""The MCP catalog for the RFP case workflow."""

from hashlib import sha256
from importlib.metadata import version
from pathlib import Path

from mcp import types

from kakudo.rfp.contracts import CaseResult, CheckCase, CreateCase, ProposeCase, ReadCase, ReadDocument, UpdateEnvelope

UPDATE_SCHEMA_URI = "kakudo://rfp/update-schema"

RFP_TOOLS = {
    "kakudo_rfp_create": (CreateCase, CaseResult, "Save the original RFP and open a durable local case."),
    "kakudo_rfp_read": (ReadCase, CaseResult, "Read a case, its current proposal state, or a specific recorded result."),
    "kakudo_rfp_read_document": (ReadDocument, CaseResult, "Quote exact lines from a saved document version."),
    "kakudo_rfp_update": (UpdateEnvelope, CaseResult,
                          "Add documents, answers, hypotheses, checks, options, or sourced PoC outcomes. "
                          "Send the patch as changes_json. The typed schema is kakudo://rfp/update-schema. "
                          "Set decision_preview in the patch for deadlines, ready work, and important inputs before checks."),
    "kakudo_rfp_check": (CheckCase, CaseResult,
                         "Run one check by check_id, or a batch by check_ids. The batch reuses current executions."),
    "kakudo_rfp_propose": (ProposeCase, CaseResult,
                           "Save a proposal, including the priority of timed confirmations when a question plan is supplied. "
                           "Use summary for a compact response or as_of for historical evaluation."),
}

RFP_ANNOTATIONS = {
    name: types.ToolAnnotations(readOnlyHint=entry[0] in (ReadCase, ReadDocument), destructiveHint=False,
                                idempotentHint=True, openWorldHint=False)
    for name, entry in RFP_TOOLS.items()
}


def engine_revision(checkout: Path, package_version: str) -> str:
    """Distinguish checkout changes even when the installed package version is unchanged."""
    source = Path(__file__).resolve().parents[1]
    digest = sha256()
    for distribution in ("ortools", "z3-solver", "pydantic"):
        digest.update(f"{distribution}={version(distribution)}\n".encode())
    groups = [(source, [*source.rglob("*.py"), source / "mcp" / "calculations.cjs",
                        source / "mcp" / "legacy-effort-settings.json", source / "project_typescript.cjs",
                        source / "test_optimization" / "javascript_worker.cjs"])]
    javascript = checkout / "src" / "kakudo" / "js"
    domains = ("effort", "estimation", "information-value", "performance", "statistics", "workload")
    groups.append((javascript, [javascript / "package-lock.json",
                                *(path for domain in domains for path in (javascript / domain).glob("*.js"))]))
    for root, paths in groups:
        for path in sorted(paths):
            digest.update(str(path.relative_to(root)).encode("utf-8") + b"\0")
            digest.update(sha256(path.read_bytes()).digest())
    return f"{package_version}+{digest.hexdigest()}"
