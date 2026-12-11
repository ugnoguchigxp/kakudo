"""Standalone development planning commands."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from xml.etree.ElementTree import ParseError

import yaml


def configure(parser: argparse.ArgumentParser) -> None:
    commands = parser.add_subparsers(dest="action", required=True)
    for name, help_text in (
        ("forecast", "Compare plans and update forecasts from observations"),
        ("verify", "Verify acceptance against test evidence and approval"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("path", type=Path, help="Versioned case JSON or YAML file")
        command.add_argument("--as-of", required=True, help="Timezone-aware timestamp")
        command.add_argument("--observations", type=Path, help="Versioned observation log")
        command.add_argument("--project-root", type=Path, default=Path.cwd(), help="Root used in coverage and JUnit paths")
        command.add_argument("--format", choices=("markdown", "json"), default="markdown")


def run(args: argparse.Namespace) -> int:
    from pydantic import TypeAdapter

    from .inputs import load_case, load_document
    from .models import Instant
    from .observations import ObservationLog, snapshot
    from .quality import Reports, verify
    from .report import json_value, render_markdown

    try:
        raw = args.path.read_bytes()
        plan_reports = Reports(args.path.parent, args.project_root)
        case, test_plan_sources = load_case(args.path, raw, plan_reports)
        as_of = TypeAdapter(Instant).validate_python(args.as_of)
        log = None
        if args.observations:
            log = ObservationLog.model_validate(load_document(args.observations, args.observations.read_bytes()))
        known = snapshot(case, log, as_of)
        reports = Reports((args.observations or args.path).parent, args.project_root)
        if args.action == "forecast":
            from .forecast import forecast

            result = forecast(case, known, as_of, reports)
        else:
            result = verify(case, known, reports)
        events = [event.model_dump(mode="json") for event in known.events]
        events_bytes = json.dumps(events, sort_keys=True, ensure_ascii=False).encode()
        report = {"schema_version": 1, "model_version": "development-planning.v1.1", "operation": args.action,
                  "case": case.id, "case_revision": case.revision, "quality_revision": case.quality.catalog_revision,
                  "as_of": as_of, "case_sha256": hashlib.sha256(raw).hexdigest(),
                  "observations_sha256": hashlib.sha256(events_bytes).hexdigest(),
                  "observation_ids": [event.id for event in known.events], "report_sha256": reports.fingerprints,
                  "test_plan_sources": test_plan_sources, **result}
        if args.format == "json":
            print(json.dumps(report, default=json_value, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False))
        else:
            print(render_markdown(report, case.start_at), end="")
    except (OSError, OverflowError, ValueError, ParseError, yaml.YAMLError) as error:
        print(f"{args.path}: {error}", file=sys.stderr)
        return 1
    return 0
