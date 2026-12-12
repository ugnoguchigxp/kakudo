"""Import reports already produced by pytest and Coverage.py."""

from collections import defaultdict
from datetime import datetime
import json
import os
from pathlib import PurePosixPath
from typing import cast
from xml.etree import ElementTree

from kakudo.project_files import directory, fingerprint, read_file

from .javascript import JS_SUFFIXES, RUNNER_LABELS, safe_relative
from .project import allowed_path
from .pytest_collection import COLLECTION_CONTEXT, SCHEMA as PYTEST_COLLECTION_SCHEMA, collection_digest
from .selection import time_units


MAX_REPORT = 64 * 1024 * 1024


def python_path(value, root):
    path = report_path(value, root)
    return path if path is not None and PurePosixPath(path).suffix == ".py" else None


def report_path(value, root):
    if not isinstance(value, str):
        return None
    path = PurePosixPath(value)
    if path.is_absolute():
        if not path.is_relative_to(root):
            return None
        path = path.relative_to(root)
    return str(path) if allowed_path(path) else None


def case_id(value):
    if not isinstance(value, str) or len(value) > 4096 or any(ord(char) < 32 for char in value):
        return None
    path, separator, selector = value.partition("::")
    if separator and selector and python_path(path, PurePosixPath(".")) is not None:
        return f"{PurePosixPath(path)}::{selector}"
    if not separator and PurePosixPath(path).suffix.lower() in JS_SUFFIXES:
        return report_path(path, PurePosixPath("."))
    return None


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        date = datetime.fromisoformat(value)
    except ValueError:
        return None
    return date if date.tzinfo is not None else None


def coverage_context(context):
    if not isinstance(context, str):
        return None, ""
    nodeid, _, phase = context.rpartition("|")
    if phase not in {"setup", "run", "teardown"}:
        return None, phase
    # Coverage.py can prepend a static context followed by a pipe.
    if "|" in nodeid.partition("::")[0]:
        nodeid = nodeid.partition("|")[2]
    return case_id(nodeid), phase


def load_coverage(data, root):
    report = json.loads(data)
    tests = defaultdict(lambda: defaultdict(set))
    aggregate = {}
    line_evidence = {}
    entries = report.get("files", {})
    for original, info in entries.items():
        path = python_path(original, root)
        if path is None:
            continue
        covered = info.get("executed_lines", [])
        missing = info.get("missing_lines", [])
        if isinstance(covered, list) and isinstance(missing, list):
            aggregate[path] = {"executed": len(covered), "missing": len(missing)}
        attributed = set()
        collection_lines = defaultdict(set)
        for line, contexts in info.get("contexts", {}).items():
            if not isinstance(contexts, list) or not line.isascii() or not line.isdecimal() or len(line) > 8:
                continue
            number = int(line)
            identified = bool(contexts)
            for context in contexts:
                selector, phase = coverage_context(context)
                collection = context.rpartition("|")[2] if isinstance(context, str) else ""
                collected = (python_path(collection[len(COLLECTION_CONTEXT):], root)
                             if collection.startswith(COLLECTION_CONTEXT) else None)
                identified &= selector is not None and phase == "run" or collected is not None
                if selector is not None:
                    tests[selector][path].add(number)
                if collected is not None:
                    collection_lines[collected].add(number)
            if identified:
                attributed.add(number)
        if report.get("meta", {}).get("show_contexts") is True and all(
            isinstance(lines, list) and all(type(line) is int and line > 0 for line in lines) for lines in (covered, missing)
        ):
            line_evidence[path] = {"observed": sorted(set(covered) & attributed), "unreached": missing,
                                   "collection": {module: sorted(lines) for module, lines in collection_lines.items()}}
    return {
        "tests": {test: {path: sorted(lines) for path, lines in files.items()} for test, files in tests.items()},
        "aggregate": aggregate, "line_evidence": line_evidence, "recorded_at": report.get("meta", {}).get("timestamp"),
    }


def load_junit(data, root):
    text = data.decode("utf-8-sig")
    if "<!DOCTYPE" in text or "<!ENTITY" in text:
        raise ValueError("DTD and XML entities are not accepted")
    document = ElementTree.fromstring(text)
    if document.tag == "testsuites" and document.get("name") == "bun test":
        rows = []
        for suite in document.findall("testsuite"):
            path = report_path(suite.get("file"), root)
            nodeid = case_id(path)
            if nodeid is None:
                continue
            try:
                seconds = float(suite.get("time", "nan"))
                time_units(seconds)
            except ValueError:
                seconds = None
            cases = list(suite.iter("testcase"))
            failed = (suite.get("failures", "0") != "0" or suite.get("errors", "0") != "0"
                      or any(case.find("failure") is not None or case.find("error") is not None for case in cases))
            outcome = "failed" if failed else "passed"
            if not failed and cases and all(case.find("skipped") is not None for case in cases):
                outcome = "skipped"
            rows.append({"nodeid": nodeid, "seconds": seconds, "outcome": outcome,
                         "recorded_at": suite.get("timestamp") or document.get("timestamp")})
        return rows
    rows = []
    for suite in document.iter("testsuite"):
        for case in suite.findall("testcase"):
            try:
                seconds = float(case.get("time", "nan"))
                time_units(seconds)
            except ValueError:
                seconds = None
            prop = case.find("./properties/property[@name='nodeid']")
            node = case_id(prop.get("value")) if prop is not None else None
            outcome = ("failed" if case.find("failure") is not None or case.find("error") is not None
                       else "skipped" if case.find("skipped") is not None else "passed")
            name, classname = case.get("name", ""), case.get("classname", "")
            if name and len(name) <= 4096 and len(classname) <= 512:
                rows.append({"nodeid": node, "file": python_path(case.get("file"), root), "classname": classname, "name": name,
                             "seconds": seconds, "outcome": outcome, "recorded_at": suite.get("timestamp")})
    return rows


def history_context(entry, defaults):
    context = {}
    for field in ("revision", "job", "environment", "runner", "cwd"):
        value = entry.get(field, defaults.get(field))
        if value is None:
            continue
        if not isinstance(value, str) or not value or len(value) > 512 or any(ord(char) < 32 for char in value):
            raise ValueError(f"Invalid history {field}")
        if field == "cwd":
            value = safe_relative(value)
            if value is None:
                raise ValueError("History working directory must be relative to the project")
        if field == "runner" and value not in RUNNER_LABELS:
            raise ValueError("Unknown history runner")
        context[field] = value
    return context


def load_history(data, _root):
    document = json.loads(data)
    entries = document.get("runs", [])
    if not isinstance(entries, list):
        raise ValueError("Expected a runs array")
    rows = []
    for entry in entries:
        nodeid = case_id(entry.get("nodeid"))
        seconds = entry.get("seconds")
        outcome = entry.get("outcome")
        if nodeid is None or outcome not in {"passed", "failed", "skipped", "UNKNOWN"}:
            raise ValueError("Invalid test history row")
        if seconds is not None:
            time_units(seconds)
        rows.append({"nodeid": nodeid, "seconds": seconds, "outcome": outcome,
                     "recorded_at": entry.get("recorded_at"), **history_context(entry, document)})
    wall_clock = []
    for entry in document.get("wall_clock", []):
        context = history_context(entry, document)
        workers = entry["workers"]
        recorded_at = entry.get("recorded_at")
        seconds = entry["seconds"]
        time_units(seconds)
        if not {"cwd", "runner", "environment"} <= context.keys() or timestamp(recorded_at) is None:
            raise ValueError("Wall-clock observations need a directory, runner, environment and timestamp")
        if type(workers) is not int or workers < 1:
            raise ValueError("Wall-clock observations need a positive worker count")
        wall_clock.append({**context, "workers": workers, "seconds": seconds, "recorded_at": recorded_at})
    return {"runs": rows, "wall_clock": wall_clock}


def load_collection(data, root):
    contents = data.decode("utf-8-sig")
    if not contents.lstrip().startswith("{"):
        return {"nodeids": sorted({case for line in contents.splitlines() if (case := case_id(line.strip())) is not None})}
    report = json.loads(contents)
    nodeids = report["nodeids"]
    if report["schema_version"] != PYTEST_COLLECTION_SCHEMA or report["directory"] != str(root):
        raise ValueError("Expected a pytest collection report from the selected folder")
    if not isinstance(nodeids, list) or not nodeids or not all(
        case_id(nodeid) == nodeid and isinstance(nodeid, str) and "::" in nodeid for nodeid in nodeids
    ):
        raise ValueError("Expected pytest node IDs")
    if (len(nodeids) != len(set(nodeids)) or report["digest"] != collection_digest(nodeids)
            or timestamp(report["recorded_at"]) is None):
        raise ValueError("Invalid pytest collection report")
    return {"nodeids": nodeids, "digest": report["digest"], "recorded_at": report["recorded_at"]}


def load_policy(data, _root):
    obj = json.loads(data)
    if not isinstance(obj, dict):
        raise ValueError("Expected a policy object")
    return obj


READERS = {
    "coverage": (load_coverage, ("coverage.json",)),
    "junit": (load_junit, ("junit.xml", "pytest-report.xml", "bun.xml")),
    "history": (load_history, ("test-history.json",)),
    "collection": (load_collection, ("pytest-collection.json",)),
    "policy": (load_policy, ("test-optimization.json",)),
}


def files_for(names, defaults):
    if names is None:
        return [(False, name) for name in defaults]
    if isinstance(names, str):
        names = [names]
    if not isinstance(names, list) or len(names) > 24 or not all(isinstance(name, str) for name in names):
        raise ValueError("Specify at most 24 local report paths")
    return [(True, name) for name in names]


def import_artifact(root, device, path, project, key, cache, loader):
    with directory(root, path.parts[:-1]) as parent:
        info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
    stamp = fingerprint(info)
    cached = cache.get(key, repr(stamp))
    if cached is not None:
        return cached
    reason, data = read_file(root, path, device, MAX_REPORT, max_file_bytes=MAX_REPORT, expected=stamp)
    if reason:
        raise ValueError(reason)
    result = loader(data, project)
    cache.save([(key, repr(stamp), result)])
    return result


def read_evidence(root, project, device, cache, *, coverage=None, junit=None, history=None, collection=None,
                  policy=None, cutoff=None, runtime_baseline=None):
    chosen = dict(coverage=coverage, junit=junit, history=history, collection=collection, policy=policy)
    moment = timestamp(cutoff)
    if cutoff is not None and moment is None:
        raise ValueError("Use an ISO 8601 cutoff for historical evidence")
    result = {"policy": {}, "coverage": {}, "aggregate_coverage": {}, "history": [], "wall_clock": [], "collection": [],
              "pytest_collections": [],
              "artifacts": [], "issues": [], "cutoff": cutoff}
    if runtime_baseline is not None:
        result["runtime_baseline"] = {"revision": runtime_baseline, "coverage": [], "junit": []}
    for kind, (loader, defaults) in READERS.items():
        for explicit, name in files_for(chosen[kind], defaults):
            relative = PurePosixPath(name)
            if relative.is_absolute() and relative.is_relative_to(project):
                relative = relative.relative_to(project)
            if not allowed_path(relative):
                raise ValueError("Report paths must be regular, non-secret files inside the project")
            try:
                report = import_artifact(root, device, relative, project, f"report:{kind}:{relative}", cache, loader)
            except FileNotFoundError:
                if explicit:
                    if kind == "policy":
                        raise ValueError("The specified test policy is missing") from None
                    result["issues"].append(f"{relative}: report_missing")
                continue
            except (ValueError, AttributeError, TypeError, KeyError, OSError, ElementTree.ParseError, RecursionError):
                if kind == "policy":
                    raise ValueError("The test policy is invalid or unreadable") from None
                result["issues"].append(f"{relative}: invalid_or_unreadable_report")
                continue
            result["artifacts"].append({"kind": kind, "file": str(relative)})
            if kind == "coverage":
                recorded = timestamp(report["recorded_at"])
                if moment is not None and (recorded is None or recorded > moment):
                    result["issues"].append(f"{relative}: outside_history_cutoff")
                    continue
                if runtime_baseline is not None:
                    result["runtime_baseline"]["coverage"].append(report["line_evidence"])
                for test, files in report["tests"].items():
                    links = result["coverage"].setdefault(test, {})
                    for path, lines in files.items():
                        links[path] = sorted(set(lines) | set(links.get(path, ())))
                result["aggregate_coverage"].update(report["aggregate"])
                if not report["tests"]:
                    result["issues"].append(f"{relative}: no_pytest_test_contexts")
            elif kind in {"history", "junit"}:
                rows = report["runs"] if kind == "history" else report
                wall = report["wall_clock"] if kind == "history" else []
                retained = [entry for entry in rows if moment is None
                            or (recorded := timestamp(entry.get("recorded_at"))) is not None and recorded <= moment]
                retained_wall = [entry for entry in wall if moment is None
                                or cast(datetime, timestamp(entry["recorded_at"])) <= moment]  # history loading drops entries without a parseable timestamp
                if kind == "junit" and runtime_baseline is not None and len(retained) == len(rows):
                    result["runtime_baseline"]["junit"].append(rows)
                result["history"].extend(retained)
                result["wall_clock"].extend(retained_wall)
                if len(retained) != len(rows) or len(retained_wall) != len(wall):
                    result["issues"].append(f"{relative}: outside_history_cutoff")
            elif kind == "collection":
                if "digest" in report:
                    if moment is not None and cast(datetime, timestamp(report["recorded_at"])) > moment:  # report validation requires a parseable timestamp
                        result["issues"].append(f"{relative}: outside_history_cutoff")
                    else:
                        result["pytest_collections"].append({**report, "file": str(relative)})
                elif moment is None:
                    result["collection"].extend(report["nodeids"])
                else:
                    result["issues"].append(f"{relative}: undated_collection_excluded")
            else:
                result["policy"] = report
    return result
