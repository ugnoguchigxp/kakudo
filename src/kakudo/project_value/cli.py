"""Produce an evaluation artifact from a local directory."""

import asyncio
import json
from pathlib import Path
import sys

from .codex import CodexRunner, select_judge
from .contracts import JudgeSelection, Profile, read_profile
from .service import JudgeError, evaluate
from .source import SourceError


def configure(parser):
    actions = parser.add_subparsers(dest="action", required=True)
    evaluation = actions.add_parser("evaluate", help="Evaluate a local project and emit its contract JSON")
    evaluation.add_argument("--project", type=Path, required=True, help="Project directory to evaluate")
    evaluation.add_argument("--profile", type=Path, help="Profile JSON with goals, intended users and workflow")
    evaluation.add_argument("--model", help="Codex model (default: first available Codex model)")
    evaluation.add_argument("--format", choices=["json"], default="json")


def run(args):
    try:
        profile = read_profile(json.loads(args.profile.read_bytes())) if args.profile else Profile(
            name=args.project.resolve().name)
        judge = select_judge(JudgeSelection(model=args.model))
        result = asyncio.run(evaluate(args.project, profile, judge, CodexRunner()))
    except (JudgeError, SourceError) as error:
        print(f"project-value: {error}", file=sys.stderr)
        return 1
    except OSError:
        print("project-value: プロフィールまたは対象フォルダを開けませんでした。", file=sys.stderr)
        return 1
    except ValueError:
        print("project-value: プロフィール、モデル、対象フォルダを確認してください。", file=sys.stderr)
        return 1
    print(result.model_dump_json())
    return 0
