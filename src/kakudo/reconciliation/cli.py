"""Kakudo CLI entry point for production reconciliation."""

from argparse import ArgumentParser, Namespace
import json
from pathlib import Path
import sys

from kakudo.mapping.jsonio import load_json

from .models import InputFile


def configure(parser: ArgumentParser) -> None:
    parser.add_argument("--profile", type=Path, required=True, help="Interface profile (YAML)")
    parser.add_argument("--erp", type=Path, required=True, help="ERP postings (UTF-8 CSV)")
    parser.add_argument("--mes", type=Path, required=True, help="MES postings (UTF-8 CSV)")
    parser.add_argument("--trace", type=Path, help="Send and registration history (UTF-8 CSV)")
    parser.add_argument("--previous", type=Path, help="Previous reconciliation result (JSON)")
    parser.add_argument("--preflight", action="store_true", help="Validate inputs before reconciliation")
    parser.add_argument("--format", choices=("json", "csv"), default="json", help="Result or exceptions format")


def input_file(path: Path) -> InputFile:
    return InputFile(path.name, path.read_bytes().decode("utf-8"))


def run(args: Namespace) -> int:
    from .intake import prepare
    from .report import exceptions_csv, preflight, reconcile

    try:
        if args.preflight and (args.format == "csv" or args.previous):
            raise ValueError("--preflight はJSONの取込確認に使います。")
        data = prepare(input_file(args.profile), input_file(args.erp), input_file(args.mes),
                       input_file(args.trace) if args.trace else None)
        if args.preflight:
            result = preflight(data)
        else:
            previous = load_json(args.previous) if args.previous else None
            if args.previous and not isinstance(previous, dict):
                raise ValueError("前回の照合結果JSONを確認してください。")
            result = reconcile(data, previous)
        if args.format == "csv":
            sys.stdout.write(exceptions_csv(result))
        else:
            print(json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2))
        return 0
    except (OSError, ValueError, OverflowError) as error:
        print(f"reconcile: {error}", file=sys.stderr)
        return 1

