"""Command-line intake and hybrid retrieval for the effort estimator."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .intake import prepare
from .search import RuriProvider, hybrid_search


def read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    intake = actions.add_parser("prepare", help="assemble requirements from local artifacts")
    intake.add_argument("--requirements", action="append", type=Path, default=[])
    intake.add_argument("--openapi", action="append", type=Path, default=[])
    intake.add_argument("--source", action="append", type=Path, default=[])
    intake.add_argument("--design", type=Path)
    intake.add_argument("--case")
    search = actions.add_parser("search", help="rank previous estimates and accepted work")
    search.add_argument("queries", type=Path)
    search.add_argument("history", type=Path)
    search.add_argument("--mode", choices=["ruri", "lexical"], default="ruri")
    search.add_argument("--allow-download", action="store_true")
    search.add_argument("--cache", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "prepare":
            result = prepare(requirements=args.requirements, openapi=args.openapi, design=args.design,
                             case_id=args.case, sources=args.source)
        else:
            provider = RuriProvider(cache_dir=args.cache, local_files_only=not args.allow_download) if args.mode == "ruri" else None
            result = hybrid_search(read(args.queries), read(args.history), provider)
        print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    except (OSError, ValueError, RuntimeError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
