import argparse
import json
import sys
from importlib.metadata import version
from pathlib import Path

import yaml

from kakudo import demo_server, doctor
from kakudo.ledger import Reassessment, ReassessmentReason
from kakudo.sdk import evaluate_design, load_design, load_ledger, reassess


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
            basis_id = reason.estimate_id if isinstance(reason, ReassessmentReason) else reason.fact_id
            print(f"  - {path}。{basis_id} は {reason.replacement_id} で置換済み。")


def _init_operation(args: argparse.Namespace, side: str):
    from kakudo.mapping.intake import OperationSelector

    operation = getattr(args, f"{side}_operation")
    status = getattr(args, f"{side}_status")
    media_type = getattr(args, f"{side}_media_type")
    if operation is None:
        if status is not None or media_type is not None:
            raise ValueError(f"--{side}-status and --{side}-media-type require --{side}-operation")
        return None
    method, path, message = operation
    if message not in {"request", "response"}:
        raise ValueError(f"--{side}-operation MESSAGE must be request or response")
    return OperationSelector(method, path, message, status, media_type or "application/json")


COMMAND_GROUPS = """\
command groups:
  decision core      init, ledger, design, constraint-repair, benefit
  domain workflows   test-optimization, project-value, poc, reconcile, manufacturing-logistics
  shared records     projects
  access             doctor (local checks), serve (browser demos), mcp (agents over MCP stdio)
"""


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="kakudo",
        description="Record the assumptions behind a decision, compare options, "
                    "and recheck decisions when estimates change.",
        epilog=COMMAND_GROUPS,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {version('kakudo')}")
    commands = parser.add_subparsers(dest="command")
    init = commands.add_parser("init", help="Prepare a draft design and ledger from local schemas")
    init.add_argument("path", type=Path, help="New directory for the draft files")
    for side in ("source", "target"):
        init.add_argument(f"--{side}", required=True, type=Path, help=f"{side.capitalize()} schema file")
        init.add_argument(f"--{side}-operation", nargs=3, metavar=("METHOD", "PATH", "MESSAGE"),
                          help="Select an OpenAPI operation and its request or response")
        init.add_argument(f"--{side}-status", help="HTTP status for the selected response")
        init.add_argument(f"--{side}-media-type", help="OpenAPI content type (default: application/json)")
    ledger_parser = commands.add_parser("ledger", help="Work with an assumption ledger")
    ledger_commands = ledger_parser.add_subparsers(dest="action", required=True)
    validate = ledger_commands.add_parser("validate", help="Validate the ledger and its references")
    validate.add_argument("path", type=Path, help="Assumption ledger YAML file")
    reassess_parser = ledger_commands.add_parser("reassess", help="List decisions affected by replaced facts or estimates")
    reassess_parser.add_argument("path", type=Path, help="Assumption ledger YAML file")
    reassess_parser.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format")
    record_measurement = ledger_commands.add_parser("record-measurement", help="Output a ledger with a reviewed measurement")
    record_measurement.add_argument("path", type=Path, help="Assumption ledger YAML file")
    record_measurement.add_argument("measurement", type=Path, help="Measurement JSON from the investigation plan")
    design = commands.add_parser("design", help="Check and solve a connection design")
    design.add_argument("path", type=Path, help="Connection design JSON file")
    design.add_argument("--case", help="Case to run instead of the default")
    design.add_argument("--format", choices=("markdown", "json", "shared-json"), default="markdown",
                        help="Output format (shared-json reports sample check counts only)")
    design.add_argument("--compare", action="store_true", help="Compare disputed mappings and estimate ranges")
    design.add_argument("--suggest", action="store_true", help="Suggest reference mappings using locally cached ruri models")
    benefit = commands.add_parser("benefit", help="Compare alternative costs and the cost of deciding")
    benefit.add_argument("path", type=Path, help="Design comparison report (JSON or shared JSON)")
    benefit.add_argument("--assumptions", type=Path, required=True, help="Baseline, selected plan, period, and additional costs (JSON)")
    benefit.add_argument("--format", choices=("markdown", "json"), default="markdown")
    demo_server.configure(commands.add_parser("serve", help="Start the local browser demos"))
    doctor.configure(commands.add_parser("doctor", help="Check local dependencies and models"))
    mcp = commands.add_parser("mcp", help="Serve the Kakudo development tools over MCP stdio")
    mcp.add_argument("--config", type=Path, required=True, help="Host-owned Kakudo MCP configuration")
    optimization = commands.add_parser("test-optimization", help="Generate and compare test execution plans")
    from kakudo.test_optimization.cli import configure, run

    configure(optimization)
    from kakudo import project_cli
    from kakudo.project_value import cli as project_value_cli
    from kakudo.poc import cli as poc_cli
    from kakudo.reconciliation import cli as reconciliation_cli

    project_cli.configure(commands.add_parser("projects", help="List and maintain the local project records"))
    project_value_cli.configure(commands.add_parser("project-value", help="Evaluate and compare software projects"))
    poc_cli.configure(commands.add_parser("poc", help="Search recorded PoC verifications and calculate statistics"))
    reconciliation_cli.configure(commands.add_parser("reconcile", help="Reconcile ERP and MES production postings"))
    from kakudo.constraint_repair import cli as constraint_repair_cli

    constraint_repair_cli.configure(commands.add_parser(
        "constraint-repair", help="Find conflicting requirements and the cheapest permitted changes"))
    from kakudo.manufacturing_logistics import cli as manufacturing_logistics_cli

    manufacturing_logistics_cli.configure(commands.add_parser(
        "manufacturing-logistics", help="Plan and verify factory transfers and empty container returns"))
    args = parser.parse_args()

    if args.command is None:
        parser.print_help()
        return 0

    if args.command == "serve":
        return demo_server.run(args)

    if args.command == "doctor":
        return doctor.run(args)

    if args.command == "projects":
        return project_cli.run(args)

    if args.command == "project-value":
        return project_value_cli.run(args)

    if args.command == "poc":
        return poc_cli.run(args)

    if args.command == "reconcile":
        return reconciliation_cli.run(args)

    if args.command == "manufacturing-logistics":
        return manufacturing_logistics_cli.run(args)

    if args.command == "mcp":
        try:
            from kakudo.mcp.server import run_stdio
        except ModuleNotFoundError as error:
            if error.name != "mcp":
                raise
            print("Prepare the MCP extra with uv sync --locked --extra mcp.", file=sys.stderr)
            return 1
        return run_stdio(args.config)

    try:
        if args.command == "constraint-repair":
            return constraint_repair_cli.run(args)
        if args.command == "test-optimization":
            return run(args)
        if args.command == "init":
            from kakudo.design_init import initialize_design

            initialize_design(args.path, args.source, args.target,
                              source_operation=_init_operation(args, "source"), target_operation=_init_operation(args, "target"))
            print(f"{args.path / 'design.json'} と {args.path / 'ledger.yaml'} を作成しました。")
            return 0
        if args.command == "design":
            from kakudo.design_markdown import render_markdown

            result = evaluate_design(load_design(args.path, args.case), compare=args.compare)
            report = result.to_dict(shared=args.format == "shared-json")
            if args.suggest:
                from kakudo.mapping.ranking import suggest_references

                report["ranking"] = suggest_references(result.spec)
            if args.format in {"json", "shared-json"}:
                print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False))
            else:
                print(render_markdown(report), end="")
            return 0
        if args.command == "benefit":
            from decimal import Decimal
            from kakudo.benefit import render_benefit
            from kakudo.mapping.jsonio import load_json
            from kakudo.sdk import BenefitAssumptions, calculate_benefit

            assumptions = BenefitAssumptions.model_validate(load_json(args.assumptions, parse_float=Decimal))
            result = calculate_benefit(load_json(args.path, parse_float=Decimal), assumptions)
            if args.format == "json":
                print(result.model_dump_json(indent=2))
            else:
                print(render_benefit(result), end="")
            return 0
        ledger = load_ledger(args.path)
        if args.action == "record-measurement":
            from kakudo.ledger_measurement import apply_measurement

            updated = apply_measurement(ledger, args.measurement)
            print(yaml.safe_dump(updated.model_dump(mode="json", exclude_defaults=True), sort_keys=False, allow_unicode=True), end="")
            return 0
    except (OSError, ValueError, yaml.YAMLError) as error:
        print(f"{args.path}: {error}", file=sys.stderr)
        return 1

    if args.action == "validate":
        print(f"台帳を検証しました（{len(ledger.entries)} 件）。")
        return 0

    reassessments = reassess(ledger)
    if args.format == "json":
        data = {"reassessments": [item.model_dump(mode="json") for item in reassessments]}
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        _print_markdown(reassessments)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
