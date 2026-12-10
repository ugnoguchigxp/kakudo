"""Standalone development planning commands."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from math import ceil
from pathlib import Path
from xml.etree.ElementTree import ParseError

import yaml

from kakudo.mapping.jsonio import decode_json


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


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if not isinstance(key, str) or key in result:
            raise ValueError(f"Invalid or duplicate input key: {key}")
        result[key] = value
    return result


class _Loader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        self.flatten_mapping(node)
        return _unique(self.construct_pairs(node, deep=deep))


def _yaml_decimal(loader, node) -> Decimal:
    try:
        return Decimal(loader.construct_scalar(node).replace("_", ""))
    except InvalidOperation as error:
        raise ValueError("Use a decimal number for a numeric YAML value.") from error


_Loader.add_constructor("tag:yaml.org,2002:float", _yaml_decimal)


def _load(path: Path, contents: bytes):
    raw = contents.decode("utf-8-sig")
    if path.suffix.lower() == ".json":
        return decode_json(raw, path.name, parse_float=Decimal)
    return yaml.load(raw, Loader=_Loader)


def _test_plan_inputs(data, reports, validate_path) -> dict:
    sources = {}
    if not isinstance(data, dict) or not isinstance(data.get("tasks"), list):
        return sources
    for task in data["tasks"]:
        if not isinstance(task, dict) or "test_plan_file" not in task or task["test_plan_file"] is None:
            continue
        path = validate_path(task["test_plan_file"])
        plan = decode_json(reports.read(path).decode("utf-8-sig"), path, parse_float=Decimal)
        if not isinstance(plan, dict) or plan.get("schema_version") not in ("kakudo.test-plan.v1", "kakudo.pytest-plan.v1"):
            raise ValueError(f"{path}: expected a Kakudo test execution plan.")
        selection = plan.get("selection")
        if not isinstance(selection, dict):
            raise ValueError(f"{path}: test selection is missing.")
        fields = ("ordered_tests", "mandatory_tests", "prerequisites", "required_uncovered")
        if any(not isinstance(selection.get(key), list) or not all(isinstance(item, str) for item in selection[key])
               for key in fields):
            raise ValueError(f"{path}: invalid test selection.")
        selected = selection["ordered_tests"]
        if not set(selection["mandatory_tests"] + selection["prerequisites"]) <= set(selected):
            raise ValueError(f"{path}: the test selection omits mandatory tests or prerequisites.")
        seconds = selection.get("serial_seconds")
        if isinstance(seconds, bool) or not isinstance(seconds, (int, Decimal)) or not Decimal(seconds).is_finite() or seconds <= 0:
            raise ValueError(f"{path}: a positive serial execution estimate is required.")
        minutes = ceil(Fraction(seconds) / 60)
        task.setdefault("minutes", minutes)
        if isinstance(task.get("id"), str):
            sources[task["id"]] = {"file": path, "sha256": reports.fingerprints[path], "serial_seconds": seconds,
                                    "estimated_minutes": minutes, **{key: selection[key] for key in fields}}
    return sources


def run(args: argparse.Namespace) -> int:
    from pydantic import TypeAdapter

    from .models import Case, Instant, RelativePath
    from .observations import ObservationLog, snapshot
    from .quality import Reports, verify
    from .report import json_value, render_markdown

    try:
        raw = args.path.read_bytes()
        data = _load(args.path, raw)
        plan_reports = Reports(args.path.parent, args.project_root)
        test_plan_sources = _test_plan_inputs(data, plan_reports, TypeAdapter(RelativePath).validate_python)
        case = Case.model_validate(data)
        as_of = TypeAdapter(Instant).validate_python(args.as_of)
        log = None
        if args.observations:
            log = ObservationLog.model_validate(_load(args.observations, args.observations.read_bytes()))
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
