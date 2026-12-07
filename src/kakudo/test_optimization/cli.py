"""CLI for covering arrays, test runner plans, and retrospective comparisons."""

import json
from pathlib import Path
import subprocess
import sys

from .selection import MODES


def configure(parser):
    actions = parser.add_subparsers(dest="optimization_action", required=True)
    cover = actions.add_parser("cover", help="Generate and independently verify a covering array")
    cover.add_argument("path", type=Path, help="Combinatorial model JSON")
    cover.add_argument("--seconds", type=float, default=20)
    cover.add_argument("--seed", type=int, default=2026)
    cover.add_argument("--max-cases", type=int, default=2000)
    cover.add_argument("--format", choices=("json", "csv", "markdown", "pytest"), default="json")
    verify = actions.add_parser("verify", help="Independently check submitted cases")
    verify.add_argument("path", type=Path, help="Combinatorial model JSON")
    verify.add_argument("cases", type=Path, help="Case array or covering report JSON")
    verify.add_argument("--seconds", type=float, default=20)
    project = actions.add_parser("plan", help="Analyze a local project and export a test execution plan")
    project.add_argument("path", type=Path)
    project.add_argument("--baseline", default="HEAD")
    project.add_argument("--cache-dir", type=Path)
    project.add_argument("--no-cache", action="store_true")
    project.add_argument("--scan-seconds", type=float, default=585)
    project.add_argument("--fallback-seconds", type=float, default=5)
    project.add_argument("--semantic-query", help="Rank candidate tests using locally cached Ruri models")
    project.add_argument("--static-impact", action="store_true", help="Allow indirect uncertainty to be deferred after pytest collection is verified")
    project.add_argument("--runtime-baseline", metavar="COMMIT",
                         help="Full Git commit ID of the clean full pytest run that produced the coverage and JUnit reports")
    project.add_argument("--history-cutoff", help="ISO 8601 timestamp. Later or undated observations are excluded")
    for artifact in ("coverage", "history", "junit", "collection"):
        project.add_argument("--" + artifact, action="append", help="Existing report file inside the project")
    project.add_argument("--policy", help="Optional policy JSON inside the project")
    project.add_argument("--format", choices=("json", "csv", "markdown", "command", "pytest-args"), default="json")
    collect = actions.add_parser("collect", help="Run pytest collection with your project's Python and save its test IDs")
    collect.add_argument("--output", type=Path, default=Path("pytest-collection.json"))
    record = actions.add_parser("record-baseline", help="Run pytest with collection contexts when using pytest-cov")
    for command in (collect, record):
        command.add_argument("path", type=Path)
        command.add_argument("--python", type=Path, help="Python interpreter with the target project's pytest dependencies")
        command.add_argument("--pytest-arg", action="append", default=[], help="Pytest argument, e.g. --pytest-arg=-m")
    synthetic = actions.add_parser("demo", help="Compare a synthetic test suite")
    synthetic.add_argument("path", metavar="SCENARIO", help="set-cover, overlap, module, shared, slow, assertions, missed")
    synthetic.add_argument("--format", choices=("json", "csv", "markdown"), default="json")
    for command, mode in ((project, "standard"), (synthetic, "optimized")):
        command.add_argument("--mode", choices=MODES, default=mode)
        command.add_argument("--budget", type=float, help="Serial runtime budget in seconds")
        command.add_argument("--seed", type=int, default=2026)
    evaluate = actions.add_parser("replay", help="Score saved plans against held-out full-run results")
    evaluate.add_argument("path", type=Path, help="Replay experiment JSON")
    evaluate.add_argument("--plan", action="append", type=Path, default=[])


def read_json(path):
    with path.open("rb") as file:
        return json.load(file)


def print_json(value):
    print(json.dumps(value, ensure_ascii=True, indent=2, allow_nan=False))


def run(args):
    from .reports import covering_csv, covering_markdown, covering_pytest, plan_csv, plan_markdown

    action = args.optimization_action
    if action in {"collect", "record-baseline"}:
        directory = args.path.resolve(strict=True)
        local_python = directory / ".venv/bin/python"
        python = (args.python.expanduser().absolute() if args.python is not None else
                  local_python if local_python.is_file() else sys.executable)
        launcher = Path(__file__).with_name("pytest_collection.py").resolve()
        launcher_args = ["collect", args.output] if action == "collect" else ["record"]
        return subprocess.run([python, launcher, *launcher_args, "--", *args.pytest_arg], cwd=directory).returncode
    if action == "replay":
        from .evaluation import replay

        print_json(replay(read_json(args.path), {str(plan): read_json(plan) for plan in args.plan}))
        return 0
    if action in {"cover", "verify"}:
        from .covering import CoveringSpec, generate, verify_rows

        model = CoveringSpec.from_dict(read_json(args.path))
        if action == "verify":
            cases = read_json(args.cases)
            cases = cases["cases"] if isinstance(cases, dict) else cases
            if not isinstance(cases, list) or not 0 < args.seconds <= 120:
                raise ValueError("Specify a case array and a verification limit in (0, 120] seconds")
            report = verify_rows(model, cases, seconds=args.seconds)
            print_json(report)
            return 0 if report["status"] == "complete" else 2
        report = generate(model, seed=args.seed, seconds=args.seconds, max_rows=args.max_cases)
        renderers = {"csv": covering_csv, "markdown": covering_markdown, "pytest": covering_pytest}
    else:
        options = {"mode": args.mode, "budget_seconds": args.budget, "seed": args.seed}
        if action == "demo":
            from .synthetic import demo

            report = demo(args.path, **options)
        else:
            from .planning import plan_project

            evidence = {key: getattr(args, key) for key in ("coverage", "history", "junit", "collection", "policy")}
            evidence["cutoff"] = args.history_cutoff
            evidence["runtime_baseline"] = args.runtime_baseline
            report = plan_project(args.path, **options, baseline=args.baseline, seconds=args.scan_seconds,
                                  cache_dir=args.cache_dir, use_cache=not args.no_cache, evidence_options=evidence,
                                  fallback_seconds=args.fallback_seconds, semantic_query=args.semantic_query,
                                  static_impact=args.static_impact)
        if args.format == "pytest-args":
            pytest_commands = [command for command in report["execution"]["commands"] if command["runner"] == "pytest"]
            if len(pytest_commands) > 1:
                raise ValueError("Multiple pytest working directories are selected. Export JSON for each command's arguments.")
            if pytest_commands and pytest_commands[0]["cwd"] != ".":
                print(f"pytest 作業ディレクトリ {pytest_commands[0]['cwd']}", file=sys.stderr)
            pytest = report["pytest"]
            if not pytest["argv"]:
                raise ValueError("The plan selects zero tests. An empty pytest argument file would collect the full suite.")
            sys.stdout.write(pytest["args_file"] or "\n".join(pytest["argv"][3:] or ["--"]) + "\n")
            return 0
        if args.format == "command":
            commands = report["execution"]["commands"]
            if not commands:
                raise ValueError("No execution command was selected. Check the baseline and test mode.")
            ci_scope = report["execution"].get("ci_scope", {})
            pending_ci = sum(step.get("needs_confirmation", not step["collection_in_plan"]) for step in ci_scope.get("steps", []))
            if pending_ci or ci_scope.get("status") == "incomplete":
                print(f"CIの実行範囲を確認してください。照合が必要なテスト手順 {pending_ci}件。", file=sys.stderr)
            if any(command.get("collection_guard") for command in commands):
                print("収集照合に使う pytest-args.txt を --format pytest-args で保存してください。", file=sys.stderr)
            if (runtime := report.get("evidence", {}).get("runtime_baseline")) and runtime["status"] != "applied":
                print("基準実行の記録を照合できなかったため、実行履歴による絞り込みは適用していません。", file=sys.stderr)
            print("\n".join(command.get("shell_command", command["command"]) for command in commands))
            return 0
        renderers = {"csv": plan_csv, "markdown": plan_markdown}
    if args.format == "json":
        print_json(report)
    else:
        sys.stdout.write(renderers[args.format](report))
    return 0
