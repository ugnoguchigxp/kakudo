import argparse
import json
import sys
from importlib.metadata import version
from pathlib import Path

import yaml

from kakudo.ledger import Reassessment, load_ledger


def _print_markdown(reassessments: tuple[Reassessment, ...]) -> None:
    print("# 再評価が必要な判断\n")
    if not reassessments:
        print("再評価が必要な判断はありません。")
        return
    for decision in reassessments:
        status = "（取り下げ）" if decision.status == "withdrawn" else ""
        print(f"- **{decision.decision_id}**{status} {decision.statement}")
        for reason in decision.reasons:
            path = " → ".join(reason.dependency_path)
            print(f"  - {path}。{reason.estimate_id} は {reason.replacement_id} で置換済み。")


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="kakudo",
        description="Design and compare interface mappings with traceable assumptions.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {version('kakudo')}")
    commands = parser.add_subparsers(dest="command")
    init = commands.add_parser("init", help="Prepare a draft design and ledger from local JSON Schemas")
    init.add_argument("path", type=Path, help="New directory for the draft files")
    init.add_argument("--source", required=True, type=Path, help="Source JSON Schema file")
    init.add_argument("--target", required=True, type=Path, help="Target JSON Schema file")
    ledger_parser = commands.add_parser("ledger", help="Work with an assumption ledger")
    ledger_commands = ledger_parser.add_subparsers(dest="action", required=True)
    validate = ledger_commands.add_parser("validate", help="Validate the ledger and its references")
    validate.add_argument("path", type=Path, help="Assumption ledger YAML file")
    reassess = ledger_commands.add_parser("reassess", help="List decisions affected by replaced estimates")
    reassess.add_argument("path", type=Path, help="Assumption ledger YAML file")
    reassess.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format")
    design = commands.add_parser("design", help="Check and solve a connection design")
    design.add_argument("path", type=Path, help="Connection design JSON file")
    design.add_argument("--case", help="Case to run instead of the default")
    design.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format")
    design.add_argument("--compare", action="store_true", help="Compare disputed mappings and estimate ranges")
    design.add_argument("--suggest", action="store_true", help="Suggest reference mappings using locally cached ruri models")
    args = parser.parse_args()

    if args.command is None:
        parser.print_help()
        return 0

    try:
        if args.command == "init":
            from kakudo.design_init import initialize_design

            initialize_design(args.path, args.source, args.target)
            print(f"{args.path / 'design.json'} と {args.path / 'ledger.yaml'} を作成しました。")
            return 0
        if args.command == "design":
            from kakudo.design import run_design
            from kakudo.design_markdown import render_markdown
            from kakudo.design_report import build_report

            run = run_design(args.path, args.case)
            report = build_report(run)
            if args.compare:
                from kakudo.comparison import compare

                report["comparison"] = compare(run, report)
                report.pop("cost")
            if args.suggest:
                from kakudo.mapping.ranking import suggest_references

                report["ranking"] = suggest_references(run.problem.spec)
            if args.format == "json":
                print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False))
            else:
                print(render_markdown(report), end="")
            return 0
        ledger = load_ledger(args.path)
    except (OSError, ValueError, yaml.YAMLError) as error:
        print(f"{args.path}: {error}", file=sys.stderr)
        return 1

    if args.action == "validate":
        print(f"台帳を検証しました（{len(ledger.entries)} 件）。")
        return 0

    reassessments = ledger.reassessments()
    if args.format == "json":
        data = {"reassessments": [item.model_dump(mode="json") for item in reassessments]}
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        _print_markdown(reassessments)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
