"""Stdio bridge for the existing local demo app."""

import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.project_files import inspect_root


def handle(action, request):
    if action == "inspect":
        return inspect_root(request)
    if action == "cover":
        from kakudo.test_optimization.covering import CoveringSpec, generate
        from kakudo.test_optimization.reports import covering_csv, covering_pytest

        result = generate(CoveringSpec.from_dict(request["model"]), max_rows=request.get("max_rows", 2000))
        return {"report": result, "csv": covering_csv(result), "pytest": covering_pytest(result)}
    if action == "demo":
        from kakudo.test_optimization.synthetic import demo

        result = demo(request["scenario"], mode=request["mode"], budget_seconds=request.get("budget"))
    else:
        from kakudo.test_optimization.planning import plan_project

        result = plan_project(request["project"], mode=request["mode"], baseline=request["baseline"],
                              budget_seconds=request.get("budget"), fallback_seconds=request.get("fallback", 5),
                              evidence_options=request["evidence"], semantic_query=request.get("semantic_query"),
                              cache_dir=request.get("cache_dir"))
    from kakudo.test_optimization.reports import plan_csv, plan_markdown

    return {"report": result, "csv": plan_csv(result), "markdown": plan_markdown(result)}


def main():
    action = sys.argv[1]
    request = json.load(sys.stdin)
    try:
        result = handle(action, request)
        print(json.dumps({"result": result}, separators=(",", ":"), allow_nan=False))
    except ValueError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=True))
    except (OSError, sqlite3.Error, ImportError):
        print(json.dumps({"error": "選択したファイルとKakudoのPython環境を確認してください。"}))


if __name__ == "__main__":
    main()
