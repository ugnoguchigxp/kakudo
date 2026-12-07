"""Inventory, content fingerprints and Git-aware incremental source analysis."""

from collections import Counter, defaultdict
from configparser import ConfigParser, Error as ConfigError
from contextlib import ExitStack
from dataclasses import dataclass
from fnmatch import fnmatchcase
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import stat
import time
import tomllib

from kakudo.project_files import ScanDeadline, SECRET_NAME, deadline_alarm, directory, fingerprint, inspect_root, read_file

from .cache import open_cache
from .ci_scope import read_ci_scope
from .git_snapshot import Git, blob_id
from .javascript import JS_SUFFIXES, JavaScriptSettings, configure_resolution, javascript_settings, open_parser, root_test_candidate
from .python_ast import python_structure


COLLECTION_FILES = ("pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg")
DEPENDENCY_FILES = {"requirements.txt", "constraints.txt", "poetry.lock", "uv.lock", "pipfile", "pipfile.lock",
                    "setup.py", "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"}
CONFIG_FILES = set(COLLECTION_FILES) | DEPENDENCY_FILES | {
    "conftest.py", ".coveragerc", ".gitignore", ".gitattributes", "dockerfile", "schema.prisma",
    "tsconfig.json", "jsconfig.json", "bunfig.toml",
}
EXCLUDED_DIRS = {"venv", "node_modules", "__pycache__", "build", "dist", "vendor", "site-packages", "target", "coverage"}
OTHER_SOURCES = frozenset(".pyi .go .java .kt .rb .rs .php .cs .c .cpp .swift".split())
FIXTURE_SUFFIXES = {".json", ".yaml", ".yml", ".toml", ".ini", ".csv", ".xml", ".sql", ".txt"}
SECRET_SUFFIXES = {".key", ".pem", ".p12", ".pfx", ".jks", ".der", ".kdbx"}
COMMON = re.compile(r"^(?:auth(?:entication|orization)?|permissions?|migrations?|schemas?|settings|config|openapi|swagger)(?:[._-]|$)", re.I)
MAX_FILE = 2 * 1024 * 1024
MAX_BYTES = 256 * 1024 * 1024
MAX_ENTRIES = 180_000


def excluded_part(part):
    return (part.startswith(".") and part not in CONFIG_FILES or SECRET_NAME.search(part)
            or any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in part)
            or PurePosixPath(part).suffix.casefold() in SECRET_SUFFIXES)


def allowed_path(path):
    return (not path.is_absolute() and bool(path.parts)
            and not any(excluded_part(part) or part == ".." for part in path.parts)
            and not EXCLUDED_DIRS.intersection(part.casefold() for part in path.parts[:-1]))


def classify(path):
    name = path.name.casefold()
    suffix = path.suffix.casefold()
    if name in CONFIG_FILES or re.fullmatch(r"(?:requirements|constraints)[-._][a-z0-9._-]+\.(?:txt|in)", name):
        return "configuration"
    if suffix == ".py":
        return "python"
    if suffix in JS_SUFFIXES:
        return "javascript"
    if suffix in OTHER_SOURCES:
        return "unsupported_source"
    if {"fixtures", "fixture", "testdata", "test_data"}.intersection(path.parts[:-1]) and suffix in FIXTURE_SUFFIXES:
        return "fixture_data"
    if suffix in {".sql", ".proto", ".graphql", ".graphqls", ".avsc"} or COMMON.match(name) and suffix in FIXTURE_SUFFIXES:
        return "contract_or_schema"
    return None


@dataclass(frozen=True)
class Collection:
    files: tuple = ("test_*.py", "*_test.py")
    functions: tuple = ("test",)
    classes: tuple = ("Test",)
    paths: tuple = ()
    config: str | None = None
    custom: bool = False

    def is_test_file(self, path):
        if not any(fnmatchcase(path.name, pattern) for pattern in self.files):
            return False
        return not self.paths or any(path.is_relative_to(root) or path.match(root) or path.match(root + "/**")
                                     for root in self.paths)


def collection_settings(root, device):
    for name in COLLECTION_FILES:
        path = PurePosixPath(name)
        try:
            reason, data = read_file(root, path, device, 512 * 1024, max_file_bytes=512 * 1024)
        except FileNotFoundError:
            continue
        except OSError:
            return Collection(config=name, custom=True)
        if reason:
            return Collection(config=name, custom=True)
        try:
            if path.suffix == ".toml":
                document = tomllib.loads(data.decode("utf-8-sig"))
                tool = document.get("tool", {}).get("pytest", {})
                options = (document.get("pytest", {}) if name in {"pytest.toml", ".pytest.toml"}
                           else tool.get("ini_options", tool))
                if not options and name == "pyproject.toml":
                    continue
            else:
                document = ConfigParser(interpolation=None)
                document.read_string(data.decode("utf-8-sig"))
                section = "tool:pytest" if name == "setup.cfg" else "pytest"
                if section not in document and name not in {"pytest.ini", ".pytest.ini"}:
                    continue
                options = dict(document[section]) if section in document else {}
            defaults = Collection()
            def patterns(key, default):
                raw = options.get(key, default)
                result = shlex.split(raw) if isinstance(raw, str) else tuple(raw)
                if not all(isinstance(value, str) and value for value in result):
                    raise ValueError("Expected pytest pattern strings")
                return tuple(result)
            addopts = options.get("addopts", ())
            opts = shlex.split(addopts) if isinstance(addopts, str) else tuple(addopts)
            paths = tuple(str(PurePosixPath(item)) for item in patterns("testpaths", ()))
            custom = (any(flag in {"-p", "-k", "-m", "--pyargs", "--doctest-modules"} or
                          flag.startswith(("--ignore", "--deselect", "--doctest", "--pyargs", "-p", "-k", "-m"))
                          for flag in opts)
                      or any(not allowed_path(PurePosixPath(path)) and path != "." for path in paths))
            return Collection(patterns("python_files", defaults.files), patterns("python_functions", defaults.functions),
                              patterns("python_classes", defaults.classes), paths, name, custom)
        except (ValueError, TypeError, AttributeError, ConfigError):
            return Collection(config=name, custom=True)
    return Collection()


def file_inventory(root, device, snapshot, until, discovered, skipped, unavailable):
    """Enumerate metadata. Source contents are opened only after the cache lookup."""
    folders = [()]
    seen = 0
    tracked = snapshot.index.keys() | snapshot.base_tree.keys() if snapshot else set()
    limit_to_git = snapshot.untracked | tracked if snapshot else None
    visible_directories = None if limit_to_git is None else {
        parent.parts for name in limit_to_git if classify(PurePosixPath(name))
        for parent in PurePosixPath(name).parents
    }
    while folders:
        parent = folders.pop()
        try:
            with directory(root, parent) as handle, os.scandir(handle) as entries:
                if os.fstat(handle).st_dev != device:
                    skipped["cross_device_directory"] += 1
                    unavailable.append({"file": str(PurePosixPath(*parent)), "reason": "cross_device_directory"})
                    continue
                for entry in entries:
                    seen += 1
                    if seen > MAX_ENTRIES or time.monotonic() >= until:
                        return False
                    if excluded_part(entry.name):
                        skipped["excluded"] += 1
                        continue
                    path = PurePosixPath(*parent, entry.name)
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name.casefold() not in EXCLUDED_DIRS and (
                            visible_directories is None or path.parts in visible_directories
                        ):
                            folders.append(path.parts)
                        else:
                            skipped["excluded_directory"] += 1
                        continue
                    kind = classify(path)
                    if kind is None:
                        continue
                    if limit_to_git is not None and str(path) not in limit_to_git:
                        skipped["git_ignored"] += 1
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_dev != device:
                            unavailable.append({"file": str(path), "reason": "link_or_special"})
                        else:
                            discovered[str(path)] = (kind, fingerprint(info))
                    except OSError:
                        unavailable.append({"file": str(path), "reason": "unreadable"})
        except OSError:
            unavailable.append({"file": str(PurePosixPath(*parent)), "reason": "directory_unreadable"})
    return not any(item["reason"].endswith("directory") or item["reason"] == "directory_unreadable" for item in unavailable)


def changed_symbols(before, after):
    old = {symbol["name"]: symbol for symbol in before}
    new = {symbol["name"]: symbol for symbol in after}
    changes = []
    for name in sorted(old.keys() | new.keys()):
        left, right = old.get(name), new.get(name)
        if left is not None and right is not None and left["hash"] == right["hash"]:
            continue
        symbol = right or left
        changes.append({"symbol": name, "kind": symbol["kind"], "line": symbol["line"], "end": symbol["end"],
                        "status": "modified" if left and right else "added" if right else "deleted"})
    return changes


def git_changes(snapshot, records, *, incomplete, excluded):
    if snapshot is None:
        return []
    output = {}
    unavailable = {item["file"] for item in excluded}
    for path in sorted(snapshot.base_tree.keys() | snapshot.head_tree.keys() | snapshot.index.keys() | records.keys()):
        relative = PurePosixPath(path)
        kind = classify(relative)
        if kind is None or not allowed_path(relative):
            continue
        base = snapshot.base_tree.get(path)
        head = snapshot.head_tree.get(path)
        index = snapshot.index.get(path)
        row = records.get(path)
        working = (row["mode"], row["oid"]) if row is not None else None
        unknown = row is None and (incomplete or path in unavailable)
        if unknown:
            working = index
        staged, committed = index != head, head != base
        worktree = working != index or unknown and index is not None
        if not (staged or committed or worktree):
            continue
        output[path] = {
            "file": path, "status": "deleted" if working is None else "added" if base is None else "modified",
            "kind": kind, "committed": committed, "staged": staged, "working_tree": worktree,
            "working_tree_unknown": unknown, "symbols": [],
            "before_oid": base[1] if base else None, "after_oid": working[1] if working else None,
        }

    deleted_by_oid = defaultdict(list)
    for path, change in output.items():
        if change["status"] == "deleted" and change["before_oid"]:
            deleted_by_oid[change["before_oid"]].append(path)
    detected = []
    for path, change in output.items():
        originals = deleted_by_oid.get(change["after_oid"], [])
        if change["status"] == "added" and originals:
            detected.append((originals.pop(0), path))
    for old, new in (*snapshot.staged_renames, *detected):
        if old in output and new in output and output[old]["status"] == "deleted" and output[new]["status"] == "added":
            change = output[new]
            change.update(status="renamed", old_file=old, before_oid=output[old]["before_oid"])
            del output[old]
    return list(output.values())


def apply_symbol_changes(git, changes, records, cache, deadline, parser):
    for change in changes:
        if time.monotonic() >= deadline:
            return False
        path = change["file"]
        relative = PurePosixPath(path)
        is_python = relative.suffix == ".py"
        is_javascript = relative.suffix.lower() in JS_SUFFIXES and parser is not None
        left, right = change["before_oid"], change["after_oid"]
        if left == right or not (is_python or is_javascript):
            continue
        before = []
        change["symbol_analysis"] = "complete"
        if left:
            original = PurePosixPath(change.get("old_file", path))
            parser_key = "python" if is_python else f"typescript:{parser.version}:{original.suffix}"
            key = f"baseline:{parser_key}:{left}"
            before = cache.get(key, "")
            if before is None:
                try:
                    source = git.blob(left, MAX_FILE)
                    if source is None:
                        raise ValueError("Cannot read the Git blob")
                    structure = (python_structure(source, original, Collection(files=())) if is_python
                                 else parser.structure(source, original))
                    before = structure["symbols"]
                    cache.save([(key, "", before)])
                except (ValueError, SyntaxError, RecursionError, UnicodeError, OSError):
                    change["symbol_analysis"] = "UNKNOWN"
                    continue
        if right and "structure" not in records.get(path, {}):
            change["symbol_analysis"] = "UNKNOWN"
            continue
        after = records.get(path, {}).get("structure", {}).get("symbols", [])
        change["symbols"] = changed_symbols(before, after)
    return True


def analyze(project_path, *, baseline="HEAD", cache_dir=None, use_cache=True, seconds=585, evidence_options=None):
    from .evidence import read_evidence
    if os.name != "posix":
        raise ValueError("Local directory analysis requires a POSIX filesystem")
    if type(seconds) not in (int, float) or not 0 < seconds <= 585:
        raise ValueError("Analysis limit must be in (0, 585] seconds")
    if not isinstance(baseline, str) or not baseline.strip() or len(baseline) > 120 or "\0" in baseline:
        raise ValueError("Invalid Git baseline")
    started = time.monotonic()
    deadline = started + seconds
    project = inspect_root(project_path) if not isinstance(project_path, dict) else project_path
    path = Path(project["path"])
    git = Git(path, deadline)
    skipped, discovered, unavailable, records = Counter(), {}, [], {}
    evidence = None
    ci = {"status": "incomplete", "steps": []}
    snapshot = None
    changes = []
    collection = Collection()
    javascript = JavaScriptSettings()
    inventory_complete = False
    partial = None
    seen = []
    saved = {}
    prefix = "file:"
    cache_hits = hash_hits = bytes_read = parsed = js_parsed = 0

    with (directory(None, path.parts[1:]) as root, open_cache(path, project["identity"], cache_dir, use_cache) as cache,
          ExitStack() as stack):
        device = os.fstat(root)
        if [device.st_dev, device.st_ino] != project["identity"]:
            raise ValueError("Selected directory changed")
        device = device.st_dev
        try:
            with deadline_alarm(deadline - time.monotonic()):
                snapshot = git.snapshot(baseline)
                collection = collection_settings(root, device)
                javascript = javascript_settings(root, device)
                # Changes to collection settings invalidate candidate identities, not just source content.
                collection_stamp = repr(collection)
                inventory_complete = file_inventory(root, device, snapshot, deadline, discovered, skipped, unavailable)
                if not javascript.present and any(root_test_candidate(name, discovered) for name in discovered):
                    javascript = JavaScriptSettings(present=True)
                has_javascript = any(PurePosixPath(name).suffix.lower() in JS_SUFFIXES for name in discovered)
                parser = stack.enter_context(open_parser(javascript.present and has_javascript))
                javascript = configure_resolution(javascript, parser, root, device)
                saved = cache.load(prefix)
                known_oid = next((v[1] for v in snapshot.index.values()), "") if snapshot else ""
                hash_name = "sha256" if snapshot and len(snapshot.baseline or snapshot.head or known_oid) == 64 else "sha1"
                paths = sorted(discovered, key=lambda name: (not collection.is_test_file(PurePosixPath(name)), name))
                for name in paths:
                    if time.monotonic() >= deadline:
                        raise ScanDeadline
                    kind, stamp = discovered[name]
                    relative = PurePosixPath(name)
                    previous = saved.get(name)
                    is_python = relative.suffix == ".py"
                    is_js = relative.suffix.lower() in JS_SUFFIXES and javascript.present
                    analysis_stamp = f"typescript:{javascript.parser_version}" if is_js else collection_stamp
                    analyze_source = is_python or is_js and parser is not None
                    state = repr((stamp, hash_name, analysis_stamp))
                    if previous is not None and previous[0] == state:
                        records[name] = json.loads(previous[1])
                        cache_hits += 1
                        continue
                    try:
                        problem, data = read_file(root, relative, device, MAX_BYTES - bytes_read,
                                                  max_file_bytes=MAX_FILE, expected=stamp)
                    except OSError:
                        problem, data = "unreadable", b""
                    bytes_read += len(data)
                    if problem and not (problem == "skip_binary" and relative.name == "bun.lockb"):
                        unavailable.append({"file": name, "reason": problem})
                        continue
                    oid = blob_id(data, hash_name)
                    row = {"oid": oid, "mode": "100755" if stamp[5] & stat.S_IXUSR else "100644", "kind": kind}
                    if analyze_source and previous is not None:
                        old = json.loads(previous[1])
                        if old["oid"] == oid and old.get("collection") == analysis_stamp and "structure" in old:
                            row["structure"] = old["structure"]
                            hash_hits += 1
                    if analyze_source and "structure" not in row:
                        try:
                            if is_python:
                                row["structure"] = python_structure(data, relative, collection)
                                parsed += 1
                            else:
                                row["structure"] = parser.structure(data, relative)
                                js_parsed += 1
                        except (SyntaxError, ValueError, RecursionError, UnicodeError, OverflowError, OSError):
                            unavailable.append({"file": name, "reason": "parse_error"})
                    if analyze_source:
                        row["collection"] = analysis_stamp
                    records[name] = row
                    if not analyze_source or "structure" in row:
                        seen.append((prefix + name, state, row))

                changes = git_changes(snapshot, records, incomplete=not inventory_complete, excluded=unavailable)
                if not apply_symbol_changes(git, changes, records, cache, deadline, parser):
                    partial = "time_limit"
                evidence = read_evidence(root, path, device, cache, **(evidence_options or {}))
                ci = read_ci_scope(root, device)
        except ScanDeadline:
            partial = "time_limit"
        if seen or inventory_complete:
            removed = (prefix + name for name in saved.keys() - discovered.keys()) if inventory_complete else ()
            cache.save(seen, removed)
        if snapshot is not None:
            cache.save([("last_git", "", {"baseline": snapshot.baseline, "head": snapshot.head})])

    if len(records) < len(discovered):
        reported = {item["file"] for item in unavailable}
        unavailable.extend({"file": name, "reason": "time_limit"} for name in discovered.keys() - records.keys() - reported)
    if not changes and partial:
        changes = git_changes(snapshot, records, incomplete=True, excluded=unavailable)
    pending = sorted(unavailable, key=lambda item: item["file"])
    structures = {name: row["structure"] for name, row in records.items() if "structure" in row}
    python_files = sum(PurePosixPath(name).suffix == ".py" for name in discovered)
    eligible = len(discovered)
    unavailable_python = sum(PurePosixPath(item["file"]).suffix == ".py" and item["file"] not in discovered for item in pending)
    python_files += unavailable_python
    js_files = sum(PurePosixPath(name).suffix.lower() in JS_SUFFIXES for name in discovered) if javascript.present else 0
    js_files += sum(javascript.present and PurePosixPath(item["file"]).suffix.lower() in JS_SUFFIXES
                    and item["file"] not in discovered for item in pending)
    parsed_files = len(structures)
    return {
        "project": {"name": project["name"]}, "records": records, "structures": structures, "collection": collection,
        "javascript": javascript,
        "changes": changes, "git": {"baseline": snapshot.baseline if snapshot else None, "head": snapshot.head if snapshot else None,
                                   "status": snapshot.status if snapshot else "unavailable",
                                   "outside_scope": snapshot.outside_scope if snapshot else False},
        "scan": {"status": partial or ("incomplete" if pending or not inventory_complete else "complete"),
                 "inventory_complete": inventory_complete, "eligible_files": eligible,
                 "analyzed_files": len(records) - sum(item["reason"] == "parse_error" for item in pending),
                 "python_files": python_files, "python_parsed": parsed, "javascript_files": js_files, "javascript_parsed": js_parsed,
                 "javascript_parser": javascript.parser_version, "metadata_only_files": len(records) - parsed_files,
                 "cache_hits": cache_hits, "hash_hits": hash_hits,
                 "bytes_read": bytes_read, "lines": sum(item["lines"] for item in structures.values()),
                 "excluded": dict(skipped), "unanalysed": pending,
                 "coverage_fraction": parsed_files / (python_files + js_files) if python_files + js_files and inventory_complete else None,
                 "seconds": time.monotonic() - started, "limit_seconds": seconds},
        "evidence": evidence, "ci": ci,
    }
