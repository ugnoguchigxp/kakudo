"""Command line entry for ``kakudo constraint-repair``."""

from __future__ import annotations

import json
from argparse import ArgumentParser, Namespace
from pathlib import Path

from .report import render_markdown


def configure(parser: ArgumentParser) -> None:
    actions = parser.add_subparsers(dest="action", required=True)
    check = actions.add_parser("check", help="Find conflicting requirements and the cheapest permitted repair")
    check.add_argument("path", type=Path, help="Constraint YAML file")
    check.add_argument("--format", choices=("markdown", "json"), default="markdown", help="Output format")
    check.add_argument("--time-limit-ms", type=int, default=10_000, help="Time limit for the whole diagnosis (default: 10000)")
    check.add_argument("--max-conflicts", type=int, default=20, help="Stop after this many conflicting sets (default: 20)")
    check.add_argument("--alternatives", type=int, default=3, help="Number of alternative repairs (default: 3)")
    check.add_argument("--hard", action="append", default=[], metavar="ID",
                       help="Treat this requirement as unchangeable for this run (repeatable)")
    check.add_argument("--ledger", type=Path, help="Assumption ledger to check ledger_id references against")


def run(args: Namespace) -> int:
    from kakudo.sdk import diagnose_constraints, load_constraint_problem, load_ledger

    problem = load_constraint_problem(args.path)
    report = diagnose_constraints(problem, ledger=load_ledger(args.ledger) if args.ledger else None,
                                  time_limit_ms=args.time_limit_ms, max_conflicts=args.max_conflicts,
                                  alternatives=args.alternatives, hard=args.hard)
    if args.format == "json":
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False))
    else:
        print(render_markdown(report), end="")
    return 0
