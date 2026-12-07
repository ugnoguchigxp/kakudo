"""Measure static scans, incremental scans and selection without running target tests."""

import argparse
import json
from pathlib import Path
import platform
import subprocess
from tempfile import TemporaryDirectory

from kakudo.test_optimization.covering import CoveringSpec, generate
from kakudo.test_optimization.planning import plan_project
from kakudo.test_optimization.synthetic import demo


def make_scale_project(path):
    (path / "src").mkdir(parents=True)
    (path / "tests").mkdir()
    statements = "    value += 1\n" * 1_397
    for i in range(1_000):
        (path / "src" / f"module_{i:04}.py").write_text(
            "def total(quantity):\n    value = quantity\n" + statements + "    return value\n"
        )
    for i in range(200):
        tests = "\n".join(f"def test_case_{j:03}():\n    assert total({j}) == {j + 1397}\n" for j in range(100))
        (path / "tests" / f"test_module_{i:04}.py").write_text(f"from module_{i:04} import total\n\n{tests}")
    (path / "pyproject.toml").write_text("[tool.pytest.ini_options]\npythonpath = ['src']\ntestpaths = ['tests']\n")
    for args in (("init", "-q"), ("add", "--", "."),
                 ("-c", "user.name=Benchmark", "-c", "user.email=benchmark@example.invalid",
                  "-c", "commit.gpgsign=false", "commit", "-qm", "Synthetic baseline")):
        subprocess.run(["git", "-C", str(path), *args], check=True)


def metrics(plan):
    scan = plan["scan"]
    selected = plan["selection"]
    return {
        "baseline": plan["git"]["baseline"], "git_status": plan["git"]["status"],
        "analysis_status": scan["status"], "python_files": scan["python_files"], "lines": scan["lines"],
        "analysis_seconds": round(plan["analysis_seconds"], 4), "selection_seconds": round(plan["selection_seconds"], 4),
        "parsed": scan["python_parsed"] + scan["javascript_parsed"], "cache_hits": scan["cache_hits"], "bytes_read": scan["bytes_read"],
        "dependency_files": scan["dependency_files"], "dependency_cache_hits": scan["dependency_cache_hits"],
        "runner_scopes": len(plan["execution"]["targets"]), "full_runner_scope": plan["full_runner_scope"],
        "changed_files": len(plan["changes"]), "all_tests": selected["all_count"],
        "selected_tests": selected["selected_count"], "unanalysed_files": len(scan["unanalysed"]),
        "ast_file_fraction": scan["coverage_fraction"], "predicted_serial_seconds": selected["serial_seconds"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, help="Existing read-only project to measure")
    parser.add_argument("--baseline", default="HEAD")
    parser.add_argument("--scale", action="store_true", help="Generate a 1.4M-line synthetic codebase and 20,000 tests")
    args = parser.parse_args()
    results = {"environment": platform.platform(), "python": platform.python_version()}
    with TemporaryDirectory(prefix="kakudo-test-optimization-benchmark-") as temporary:
        scratch = Path(temporary)
        if args.project:
            options = {"baseline": args.baseline, "cache_dir": scratch / "real-cache"}
            results["project"] = {
                "cold": metrics(plan_project(args.project, **options)),
                "warm": metrics(plan_project(args.project, **options)),
            }
        if args.scale:
            root = scratch / "scale-project"
            make_scale_project(root)
            options = {"cache_dir": scratch / "scale-cache"}
            cold = metrics(plan_project(root, **options))
            changed = root / "src/module_0000.py"
            changed.write_text(changed.read_text().replace("return value", "return value + 1"))
            results["synthetic_scale"] = {"cold": cold, "one_changed_module": metrics(plan_project(root, **options))}
    binary = {f"P{i}": [0, 1] for i in range(20)}
    results["synthetic_covering"] = []
    for degree in (2, 3, 4):
        result = generate(CoveringSpec.from_dict({"parameters": binary, "strength": degree}))
        results["synthetic_covering"].append({"strength": degree, "cases": len(result["cases"]),
                                              "fraction": result["verification"]["fraction"],
                                              "seconds": result["elapsed_seconds"]})
    plan = demo("overlap", budget_seconds=600)
    selection = plan["selection"]
    results["synthetic_budget"] = {"all_tests": selection["all_count"], "selected_tests": selection["selected_count"],
                                   "predicted_seconds": selection["serial_seconds"], "budget_seconds": 600,
                                   "selection_seconds": round(plan["selection_seconds"], 4),
                                   "covered_weight": selection["covered_weight"],
                                   "available_weight": selection["available_weight"]}
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
