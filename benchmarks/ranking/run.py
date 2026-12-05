"""Run the local or Decisions synthetic ranking benchmark."""

from __future__ import annotations

import argparse
import http.client
import json
import sys
from pathlib import Path

from decisions import DecisionsSnapshot, ReviewTimes, capture_decisions, evaluate_decisions, review_sheet
from evaluation import SUITE_PATH, LocalSnapshot, capture_local, evaluate_local, fixed_pool, load_suite


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", type=Path, default=SUITE_PATH)
    commands = parser.add_subparsers(dest="command", required=True)
    local = commands.add_parser("local", help="Replay saved ruri scores offline")
    local.add_argument("--snapshot", type=Path, default=Path(__file__).with_name("ruri-snapshot.json"))
    decisions = commands.add_parser("decisions", help="Replay saved Decisions answers offline")
    decisions.add_argument("--snapshot", type=Path, required=True)
    decisions.add_argument("--review-times", type=Path)
    review = commands.add_parser("review-sheet", help="Prepare a blinded human review from saved answers")
    review.add_argument("--snapshot", type=Path, required=True)
    review.add_argument("--condition", choices=("unaided", "assisted"), required=True)
    local_capture = commands.add_parser("capture-local", help="Score the suite with the locally cached ruri models")
    local_capture.add_argument("--output", type=Path, required=True)
    cloud_capture = commands.add_parser("capture-decisions", help="Send the fixed synthetic field metadata to OpenAI")
    cloud_capture.add_argument("--send-synthetic-metadata", action="store_true", required=True)
    cloud_capture.add_argument("--env-file", type=Path, default=Path(".env"))
    cloud_capture.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        suite = load_suite(args.suite)
        pools = [fixed_pool(case) for case in suite.cases]
        if args.command == "local":
            result = evaluate_local(suite, pools, LocalSnapshot.model_validate_json(args.snapshot.read_bytes()))
        elif args.command == "decisions":
            snapshot = DecisionsSnapshot.model_validate_json(args.snapshot.read_bytes())
            times = ReviewTimes.model_validate_json(args.review_times.read_bytes()) if args.review_times else None
            result = evaluate_decisions(suite, pools, snapshot, times)
        elif args.command == "review-sheet":
            snapshot = DecisionsSnapshot.model_validate_json(args.snapshot.read_bytes())
            result = review_sheet(suite, pools, snapshot, assisted=args.condition == "assisted")
        else:
            if args.output.exists():
                raise ValueError(f"output already exists: {args.output}")
            if args.command == "capture-local":
                snapshot = capture_local(suite, pools)
                evaluate_local(suite, pools, snapshot)
            else:
                known_suites = {SUITE_PATH.resolve(), SUITE_PATH.with_name("holdout.json").resolve()}
                if args.suite.resolve() not in known_suites:
                    raise ValueError("live Decisions capture is limited to the repository's authored synthetic suites")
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
