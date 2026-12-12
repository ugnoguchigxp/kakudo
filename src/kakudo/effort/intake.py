"""Convert supplied source artifacts into traceable estimation requirements."""

from __future__ import annotations

import ast
import hashlib
import json
from collections import Counter
from pathlib import Path
from typing import Any, cast

import yaml

from kakudo.design import DesignRun, run_design
from kakudo.design_report import build_report
from kakudo.integration.schema import load_openapi_system
from kakudo.mapping.dsl import complexity
from kakudo.mapping.models import Expression

DEFAULT_STAGES = ["detail", "implementation", "review", "unit", "integration"]


def _requirement(label: str, path: Path, location: str, kind: str, metrics: dict,
                 stages: list[str] | None = None) -> dict:
    return {
        "label": label,
        "stages": stages if stages is not None else DEFAULT_STAGES,
        "metrics": metrics,
        "source": {"kind": kind, "document": path.name, "location": location, "certainty": "source"},
    }


def _yaml_requirements(path: Path, data: Any) -> list[dict]:
    rows = data.get("requirements") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise ValueError(f"{path.name}: requirements must be a list")
    result = []
    for index, row in enumerate(rows):
        item: object = {"label": row} if isinstance(row, str) else row
        if not isinstance(item, dict) or not isinstance(item.get("label"), str) or not item["label"].strip():
            raise ValueError(f"{path.name}: requirements/{index}/label is required")
        metrics = item.get("metrics", {})
        if not isinstance(metrics, dict) or any(
            value is not None and (type(value) is not int or value < 0) for value in metrics.values()
        ):
            raise ValueError(f"{path.name}: requirements/{index}/metrics must be nonnegative counts or null")
        result.append({
            **_requirement(item["label"], path, f"/requirements/{index}", "structured-requirements",
                           metrics, cast("list[str] | None", item.get("stages"))),
            **({"subject": item["subject"]} if "subject" in item else {}),
        })
    return result


def _text_requirements(path: Path) -> list[dict]:
    result = []
    for index, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        label = line.removeprefix("- ").removeprefix("* ")
        result.append(_requirement(label, path, f"line {index}", "requirements-text", {}))
    return result


def requirement_rows(path: Path) -> list[dict]:
    if path.suffix.lower() in {".yaml", ".yml", ".json"}:
        return _yaml_requirements(path, yaml.safe_load(path.read_text(encoding="utf-8")))
    return _text_requirements(path)


def _openapi_rows(path: Path) -> list[dict]:
    system = load_openapi_system(path)
    result = []
    for api in system.apis:
        fields = api.all_fields
        entities = {field.entity for field in fields if field.entity}
        result.append({
            **_requirement(f"{api.method} {api.path} {api.business_purpose}".strip(), path,
                           f"{api.method} {api.path}", "openapi", {
                "units": 1, "operations": 1, "fields": len(fields), "entities": len(entities) or None,
                "stateTransitions": len(api.state_effects) or None,
                "lookups": len(api.lookup_keys) or None,
            }),
            "subject": system.system_id,
        })
    return result


def _operators(expression: Expression) -> Counter:
    result = Counter({expression.op: 1})
    for arg in expression.args:
        result.update(_operators(arg))
    return result


def design_metrics(run: DesignRun, report: dict) -> dict:
    expressions = tuple(run.solution.mapping.values())
    operators = sum((_operators(expression) for expression in expressions), Counter())
    return {
        "units": len(expressions), "mappings": len(expressions),
        "fields": len(run.problem.spec.source) + len(run.problem.spec.target),
        "transformations": sum(complexity(expression) for expression in expressions),
        "branches": operators["if"], "lookups": operators["lookup"],
        "gaps": len(report["confirmations"]) + len(report["unmapped"]),
        "sampleScenarios": len(run.case.samples),
    }


def _design_row(path: Path, case_id: str | None) -> tuple[dict, dict]:
    design = run_design(path, case_id)
    report = build_report(design)
    metrics = design_metrics(design, report)
    if not metrics["units"]:
        metrics["units"] = None
    row = _requirement(
        f"{report['title']} – マッピングと例外処理", path, f"/cases/{report['case_id']}", "kakudo-design", metrics,
    )
    evidence = {key: report[key] for key in
                ("design_id", "case_id", "adoption", "mapping", "unmapped", "confirmations", "schema_versions") if key in report}
    return row, evidence


def _source_row(path: Path) -> tuple[dict, set[str]]:
    text = path.read_text(encoding="utf-8")
    metrics = {"files": 1, "nonBlankLines": sum(bool(line.strip()) for line in text.splitlines())}
    imports: set[str] = set()
    if path.suffix == ".py":
        tree = ast.parse(text, filename=path.name)
        metrics["definitions"] = sum(isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                                     for node in ast.walk(tree))
        metrics["branches"] = sum(isinstance(node, (ast.If, ast.IfExp, ast.Match)) for node in ast.walk(tree))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.update(alias.name.rsplit(".", 1)[-1] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imports.add(node.module.rsplit(".", 1)[-1])
                elif node.level:
                    imports.update(alias.name for alias in node.names)
    return _requirement(f"{path.name} の変更影響を調査", path, "file", "source-code", metrics,
                        ["detail", "review", "regression"]), imports


def _source_dependencies(paths: list[Path]) -> list[dict]:
    files = [_source_row(path) for path in paths]
    stems = Counter(path.stem for path in paths if path.suffix == ".py")
    unique = {path.stem: i for i, path in enumerate(paths) if path.suffix == ".py" and stems[path.stem] == 1}
    dependents: dict[int, set[int]] = {i: set() for i in range(len(paths))}
    for index, (_, imports) in enumerate(files):
        for module in imports:
            if module in unique and unique[module] != index:
                dependents[unique[module]].add(index)

    for index, (row, _) in enumerate(files):
        affected: set[int] = set()
        pending = list(dependents[index])
        while pending:
            item = pending.pop()
            if item != index and item not in affected:
                affected.add(item)
                pending.extend(dependents[item] - affected)
        if affected:
            row["metrics"]["dependentFiles"] = len(affected)
            row["changeImpact"] = [paths[item].name for item in sorted(affected)]
    return [row for row, _ in files]


def prepare(*, requirements: list[Path], openapi: list[Path], design: Path | None = None,
            case_id: str | None = None, sources: list[Path] | None = None) -> dict:
    rows = [row for path in requirements for row in requirement_rows(path)]
    rows.extend(row for path in openapi for row in _openapi_rows(path))
    rows.extend(_source_dependencies(sources or []))
    report = None
    if design is not None:
        row, report = _design_row(design, case_id)
        rows.append(row)
    if not 1 <= len(rows) <= 28:
        raise ValueError("Select artifacts that produce 1–28 requirements")
    for index, row in enumerate(rows, 1):
        row["id"] = f"INPUT-{index:02d}"
    counts = {}
    if report is not None:
        counts["gaps"] = rows[-1]["metrics"]["gaps"]
    subjects = dict.fromkeys(row["subject"] for row in rows if row.get("subject"))
    digest = hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()
    return {
        "importMode": "new", "project": {"id": f"input-{digest[:16]}", "title": rows[0]["label"]},
        "schemaVersion": 1, "requirements": rows, "counts": counts,
        "external": [{"id": key, "label": key, "ledger": "Q-001"} for key in subjects],
        "designEvidence": report,
    }
