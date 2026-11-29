"""Run the local or Decisions synthetic ranking benchmark."""

from __future__ import annotations

import argparse
import http.client
import json
import sys
from pathlib import Path

from decisions import DecisionsSnapshot, ReviewTimes, capture_decisions, evaluate_decisions
from evaluation import LocalSnapshot, capture_local, evaluate_local, fixed_pool, load_suite


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    local = commands.add_parser("local", help="Replay saved ruri scores offline")
    local.add_argument("--snapshot", type=Path, default=Path(__file__).with_name("ruri-snapshot.json"))
    decisions = commands.add_parser("decisions", help="Replay saved Decisions answers offline")
    decisions.add_argument("--snapshot", type=Path, required=True)
    decisions.add_argument("--review-times", type=Path)
    local_capture = commands.add_parser("capture-local", help="Score the suite with the locally cached ruri models")
    local_capture.add_argument("--output", type=Path, required=True)
    cloud_capture = commands.add_parser("capture-decisions", help="Send the fixed synthetic field metadata to OpenAI")
    cloud_capture.add_argument("--send-synthetic-metadata", action="store_true", required=True)
    cloud_capture.add_argument("--env-file", type=Path, default=Path(".env"))
    cloud_capture.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        suite = load_suite()
        pools = [fixed_pool(case) for case in suite.cases]
        if args.command == "local":
            result = evaluate_local(suite, pools, LocalSnapshot.model_validate_json(args.snapshot.read_bytes()))
        elif args.command == "decisions":
            snapshot = DecisionsSnapshot.model_validate_json(args.snapshot.read_bytes())
            times = ReviewTimes.model_validate_json(args.review_times.read_bytes()) if args.review_times else None
            result = evaluate_decisions(suite, pools, snapshot, times)
        else:
            if args.output.exists():
                raise ValueError(f"output already exists: {args.output}")
            if args.command == "capture-local":
                snapshot = capture_local(suite, pools)
                evaluate_local(suite, pools, snapshot)
            else:
                snapshot = capture_decisions(suite, pools, args.env_file)
            with args.output.open("x", encoding="utf-8") as file:
                file.write(snapshot.model_dump_json(indent=2) + "\n")
            result = {"snapshot": str(args.output), "recorded_on": snapshot.recorded_on.isoformat()}
    except (OSError, ValueError, RuntimeError, http.client.HTTPException) as error:
        print(str(error), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
