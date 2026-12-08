from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import get_args

from .models import PlanPriority, Scenario
from .samples import CASE_NAMES, sample


def configure(parser: argparse.ArgumentParser) -> None:
    commands = parser.add_subparsers(dest="action", required=True)
    generate = commands.add_parser("sample", help="Print a reproducible synthetic scenario")
    generate.add_argument("case", choices=(*CASE_NAMES, "benchmark"), default="delayed", nargs="?")
    generate.add_argument("--seed", type=int, default=1508)
    plan = commands.add_parser("plan", help="Compare the current and proposed plans")
    plan.add_argument("path", type=Path)
    plan.add_argument("--change", help="Test one registered change")
    plan.add_argument("--priority", choices=get_args(PlanPriority), default="cost",
                      help="Minimize cost or maximize the total time margin to deadlines")
    plan.add_argument("--time-limit", type=float, default=4, help="Search budget in seconds")
    verify = commands.add_parser("verify", help="Reconstruct the saved assignments and check their evidence")
    verify.add_argument("path", type=Path)
    verify.add_argument("result", type=Path)


def run(args: argparse.Namespace) -> int:
    try:
        if args.action == "sample":
            data = sample(args.case, args.seed).model_dump(mode="json")
        else:
            scenario = Scenario.model_validate_json(args.path.read_text(encoding="utf-8"))
            if args.action == "plan":
                from .planner import plan

                data = plan(scenario, requested_change=args.change, priority=args.priority, time_limit=args.time_limit)
            else:
                from .verification import verify_result

                data = verify_result(scenario, json.loads(args.result.read_text(encoding="utf-8")))
        print(json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False))
        return 2 if args.action == "verify" and data["status"] != "PASS" else 0
    except (OSError, OverflowError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
