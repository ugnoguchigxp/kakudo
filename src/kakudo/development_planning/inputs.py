"""Read versioned development planning documents and linked test plans."""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
from fractions import Fraction
from math import ceil
from pathlib import Path

import yaml
from pydantic import TypeAdapter

from kakudo.mapping.jsonio import decode_json

from .models import Case, RelativePath
from .quality import Reports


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


def load_document(path: Path, contents: bytes):
    raw = contents.decode("utf-8-sig")
    if path.suffix.lower() == ".json":
        return decode_json(raw, path.name, parse_float=Decimal)
    return yaml.load(raw, Loader=_Loader)


def _test_plan_inputs(data, reports: Reports) -> dict:
    sources = {}
    if not isinstance(data, dict) or not isinstance(data.get("tasks"), list):
        return sources
    for task in data["tasks"]:
        if not isinstance(task, dict) or "test_plan_file" not in task or task["test_plan_file"] is None:
            continue
        path = TypeAdapter(RelativePath).validate_python(task["test_plan_file"])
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


def load_case(path: Path, contents: bytes, reports: Reports) -> tuple[Case, dict]:
    data = load_document(path, contents)
    sources = _test_plan_inputs(data, reports)
    return Case.model_validate(data), sources
