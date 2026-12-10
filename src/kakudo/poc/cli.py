"""Expose PoC search and statistics without starting an MCP server."""

import json
import sqlite3
import sys

from kakudo.mapping.jsonio import decode_json

from .contracts import PocStats, SearchPoc
from .service import PocService


def configure(parser):
    commands = parser.add_subparsers(dest="poc_action", required=True)
    search = commands.add_parser("search", help="Find historical PoC verifications and their judgment records")
    search.add_argument("query")
    search.add_argument("--limit", type=int, default=5)
    search.add_argument("--mode", choices=("lexical", "hybrid"), default="lexical")
    search.add_argument("--compare-conditions", default="[]", help="JSON array of current conditions to compare")
    stats = commands.add_parser("stats", help="Calculate statistics across comparable PoC cases")
    stats.add_argument("metric", choices=("verification_time", "delivery_time", "production_pass"))
    stats.add_argument("--from-at", help="Inclusive reporting-period start (ISO 8601 with offset)")
    stats.add_argument("--until-at", help="Exclusive reporting-period end (ISO 8601 with offset)")
    for command in (search, stats):
        command.add_argument("--as-of", help="Use records available by this time (ISO 8601 with offset)")
        command.add_argument("--filters", default="{}", help="JSON object specifying required filters")


def run(args):
    service = PocService()
    try:
        options = {"filters": decode_json(args.filters, "--filters"), "as_of": args.as_of}
        if args.poc_action == "search":
            request = SearchPoc.model_validate({
                **options, "query": args.query, "limit": args.limit, "mode": args.mode,
                "compare_conditions": decode_json(args.compare_conditions, "--compare-conditions"),
            })
            response = service.search(request)
        else:
            request = PocStats.model_validate({**options, "metric": args.metric, "from_at": args.from_at,
                                               "until_at": args.until_at})
            response = service.stats(request)
    except (ValueError, OSError, sqlite3.Error) as error:
        print(f"PoC: {error}", file=sys.stderr)
        return 1
    print(json.dumps(response.model_dump(mode="json"), ensure_ascii=False, indent=2))
    return 0 if response.status == "complete" else 1
