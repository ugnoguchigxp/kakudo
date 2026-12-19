"""Cancellable separate process for test planning, constraint checking, and workload scanning."""

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic

from kakudo.constraint_repair import diagnose
from kakudo.constraint_repair.models import ConstraintProblem
from kakudo.project_files import ScanDeadline, inspect_root
from kakudo.test_optimization.git_snapshot import Git, InvalidBaseline
from kakudo.test_optimization.planning import plan_project
from kakudo.test_optimization.project import planning_basis
from kakudo.workload.scan import inspect_project, scan_project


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


def run_constraint_check(request: dict) -> dict:
    try:
        problem = ConstraintProblem.model_validate(request["problem"])
        report = diagnose(
            problem,
            time_limit_ms=request["timeLimitMs"],
            max_conflicts=request["maxConflicts"],
            alternatives=request["alternatives"],
            hard=tuple(request.get("hardOverrides", ())),
        )
    except ValueError as error:
        return {"error": "invalid_input", "message": str(error), "fields": []}

    stopped = report["limits"].get("stopped")
    unconfirmed = [item.id for item in problem.requirements if item.classification == "unconfirmed"]
    if report["status"] == "unknown" or stopped is not None:
        status = "partial"
    elif report["confirmations"] or unconfirmed:
        status = "conditional"
    else:
        status = "complete"

    assumptions = ["CP-SAT と Z3 の二重検証で整合性・最小矛盾集合・修復案を確認。"]
    if unconfirmed:
        assumptions.append(f"未確認の制約を含む: {', '.join(unconfirmed)}")
    if stopped is not None:
        assumptions.append(f"探索制限により停止: {stopped}")

    return {
        "status": status,
        "data": {
            "title": report["title"],
            "costUnit": report["cost_unit"],
            "hardOverrides": report["hard_overrides"],
            "diagnosisStatus": report["status"],
            "proof": report["proof"],
            "conflictsComplete": report["conflicts_complete"],
            "conflicts": report["conflicts"],
            "repair": report["repair"],
            "alternatives": report["alternatives"],
            "singleChanges": report["single_changes"],
            "confirmations": report["confirmations"],
            "requirements": report["requirements"],
            "limits": report["limits"],
        },
        "assumptions": assumptions,
    }


def run_workload_scan(request: dict) -> dict:
    project = request["project"]
    inspected = inspect_root(project["root"])
    if inspected["identity"] != project["identity"] or inspected["path"] != project["root"]:
        return {"error": "execution_failed", "message": "project identity mismatch", "fields": []}
    project_info = inspect_project(inspected["path"])
    available = project_info["sources"]
    source = request.get("source") or project_info["default_source"]
    extra_sources = list(request.get("extraSources") or ())
    for field_path, candidate in [("source", source), *((f"extraSources.{i}", s) for i, s in enumerate(extra_sources))]:
        if candidate not in available:
            message = f"ソースディレクトリ「{candidate}」がプロジェクト内に見つかりません。"
            return {
                "error": "invalid_input",
                "message": message,
                "fields": [{
                    "path": field_path,
                    "code": "invalid_source",
                    "message": message,
                    "expected": ", ".join(available),
                    "actual": candidate,
                }],
            }
    scan_result = scan_project(
        project_info,
        source,
        extra_sources=tuple(extra_sources),
        max_seconds=request.get("scanSeconds", 60),
    )
    return {"scan": scan_result, "availableSources": available}


def main():
    try:
        request = json.load(sys.stdin)
        operation = request.get("operation", "test_plan")
        if operation == "constraint_check":
            result = run_constraint_check(request)
        elif operation == "workload_scan":
            result = run_workload_scan(request)
        else:
            result = calculate(request)
    except InvalidBaseline:
        result = {"status": "needs_input", "data": None, "missingInputs": [
            {"field": "baseline", "reason": "baseline_unresolved", "choices": []},
        ]}
    except ValueError as error:
        result = {"error": "invalid_input", "message": str(error), "fields": []}
    except (OSError, RuntimeError, ScanDeadline):
        result = {"error": "execution_failed"}
    json.dump(result, sys.stdout, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
