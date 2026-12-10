"""A cancellable, separate process for the existing test planner."""

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic

from kakudo.project_files import ScanDeadline, inspect_root
from kakudo.test_optimization.git_snapshot import Git, InvalidBaseline
from kakudo.test_optimization.planning import plan_project
from kakudo.test_optimization.project import planning_basis


def calculate(request: dict) -> dict:
    project = request["project"]
    inspected = inspect_root(project["root"])
    if inspected["identity"] != project["identity"] or inspected["path"] != project["root"]:
        return {"error": "execution_failed"}
    inputs = request["input"]
    root = Path(inspected["path"])
    probe = Git(root, monotonic() + 3).read("rev-parse", "--show-toplevel")
    if probe is not None and Path(os.fsdecode(probe.removesuffix(b"\n"))).resolve() != root:
        return {"error": "invalid_input"}
    observed = datetime.now(timezone.utc).isoformat()
    before = None
    if request.get("track_target"):
        try:
            before = planning_basis(root, inspected["identity"], inputs["baseline"])
        except InvalidBaseline:
            raise
        except (OSError, ValueError, ScanDeadline):
            return {"status": "needs_input", "data": None,
                    "missingInputs": [{"field": "projectId", "reason": "test_plan_target_unavailable"}]}
    plan = plan_project(inspected, baseline=inputs["baseline"], mode=inputs["mode"],
                        budget_seconds=inputs["budgetSeconds"], seconds=inputs["scanSeconds"])
    if before is not None:
        try:
            after = planning_basis(root, inspected["identity"], inputs["baseline"])
        except (OSError, ValueError, ScanDeadline):
            after = None
        if after != before or any(plan["git"][key] != before[key] for key in ("baseline", "head")):
            return {"status": "needs_input", "data": None,
                    "missingInputs": [{"field": "projectId", "reason": "test_plan_target_changed"}]}
    unconfirmed_collection = "collection_uncertain" in plan["impact"]["expanded_for"]
    missing_parser = plan["execution"]["missing_javascript_parser"]
    partial = (plan["scan"]["status"] != "complete" or plan["git"]["status"] != "ok"
               or plan["git"]["outside_scope"] or unconfirmed_collection or missing_parser)
    prediction = plan["prediction"]
    planned_time = None
    if plan["execution"]["commands"] and not prediction.get("collection_incomplete") and not (plan["full_runner_scope"] and
                                                (partial or not plan["selection"]["ordered_tests"])):
        planned_time = {
            "p50": prediction["serial"]["p50"], "p80": prediction["serial"]["p80"],
            "withinBudgetProbability": prediction["within_budget"],
            "testsWithHistory": prediction["selected_with_history"],
            "testsWithExplicitDuration": prediction["selected_with_explicit_duration"],
            "testsWithAssumedDuration": prediction["selected_with_assumed_duration"],
        }
    keys = ("schema_version", "git", "scan", "changes", "impact", "selection", "prediction", "full_runner_scope",
            "execution", "unverified_files", "coverage", "evidence", "tests", "omitted", "combinations", "assumptions")
    detail = {key: plan[key] for key in keys}
    detail["pytestArgs"] = plan["pytest"]["args_file"]
    return {
        "status": "partial" if partial else "complete",
        "data": {"projectId": project["id"], "projectName": project["name"], "plan": detail, "plannedTime": planned_time},
        "observedAt": observed, "seed": prediction["seed"], "trials": prediction["trials"],
        "assumptions": list(plan["assumptions"].values()),
        "target_basis": before,
    }


def main():
    try:
        result = calculate(json.load(sys.stdin))
    except InvalidBaseline:
        result = {"status": "needs_input", "data": None, "missingInputs": [
            {"field": "baseline", "reason": "baseline_unresolved", "choices": []},
        ]}
    except ValueError:
        result = {"error": "invalid_input"}
    except (OSError, RuntimeError, ScanDeadline):
        result = {"error": "execution_failed"}
    json.dump(result, sys.stdout, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
