"""CLI for covering arrays, test runner plans, and retrospective comparisons."""

import json
from pathlib import Path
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
    project.add_argument("--history-cutoff", help="ISO 8601 timestamp. Later or undated observations are excluded")
    for artifact in ("coverage", "history", "junit", "collection"):
        project.add_argument("--" + artifact, action="append", help="Existing report file inside the project")
    project.add_argument("--policy", help="Optional policy JSON inside the project")
    project.add_argument("--format", choices=("json", "csv", "markdown", "command", "pytest-args"), default="json")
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
            report = plan_project(args.path, **options, baseline=args.baseline, seconds=args.scan_seconds,
                                  cache_dir=args.cache_dir, use_cache=not args.no_cache, evidence_options=evidence,
                                  fallback_seconds=args.fallback_seconds, semantic_query=args.semantic_query)
        if args.format == "pytest-args":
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
            pending_ci = sum(not step["collection_in_plan"] for step in ci_scope.get("steps", []))
            if pending_ci or ci_scope.get("status") == "incomplete":
                print(f"CIの実行範囲を確認してください。照合が必要なテスト手順 {pending_ci}件。", file=sys.stderr)
            print("\n".join(command["command"] for command in commands))
            return 0
        renderers = {"csv": plan_csv, "markdown": plan_markdown}
    if args.format == "json":
        print_json(report)
    else:
        sys.stdout.write(renderers[args.format](report))
    return 0
