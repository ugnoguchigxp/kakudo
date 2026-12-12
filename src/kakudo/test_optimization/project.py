"""Inventory, content fingerprints and Git-aware incremental source analysis."""

from collections import Counter, defaultdict
from collections.abc import Iterable
from configparser import ConfigParser, Error as ConfigError
from contextlib import ExitStack
from dataclasses import dataclass
from fnmatch import fnmatchcase
import json
from hashlib import sha256
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import stat
import time
import tomllib
from typing import Any, cast

from kakudo.project_files import ScanDeadline, SECRET_NAME, deadline_alarm, directory, fingerprint, inspect_root, read_file

from .cache import open_cache
from .ci_scope import WORKFLOWS, read_ci_scope, workflow_paths
from .git_snapshot import Git, GitMetadataLimit, blob_id, read_blob_id
from .javascript import JS_SUFFIXES, JavaScriptSettings, configure_resolution, javascript_settings, open_parser, root_test_candidate
from .python_ast import python_structure
from .runtime_impact import callable_edits
from .workspace import COLLECTION_FILES, PYTHON_MANIFESTS, package_dependents, package_owner, package_roots, python_package


DEPENDENCY_FILES = {"requirements.txt", "constraints.txt", "poetry.lock", "uv.lock", "pipfile", "pipfile.lock",
                    "setup.py", "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"}
CONFIG_FILES = set(COLLECTION_FILES) | DEPENDENCY_FILES | {
    "conftest.py", ".coveragerc", ".gitignore", ".gitattributes", "dockerfile", "schema.prisma",
    "tsconfig.json", "jsconfig.json", "bunfig.toml",
    "pnpm-workspace.yaml", "nx.json", "turbo.json",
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
    parts = path.parts[2:] if path.parent == WORKFLOWS else path.parts
    return (not path.is_absolute() and bool(path.parts)
            and not any(excluded_part(part) or part == ".." for part in parts)
            and not EXCLUDED_DIRS.intersection(part.casefold() for part in path.parts[:-1]))


def classify(path):
    name = path.name.casefold()
    suffix = path.suffix.casefold()
    if (name in CONFIG_FILES or path.parent == WORKFLOWS and suffix in {".yml", ".yaml"}
            or re.fullmatch(r"(?:requirements|constraints)[-._][a-z0-9._-]+\.(?:txt|in)", name)):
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


def collection_settings(root, device, folder):
    for name in COLLECTION_FILES:
        path = PurePosixPath(folder, name)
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
            def patterns(key, default, options=options):
                raw = options.get(key, default)
                result = shlex.split(raw) if isinstance(raw, str) else tuple(cast("Iterable[Any]", raw))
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
    folders: list[tuple[str, ...]] = [()]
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
                    path = PurePosixPath(*parent, entry.name)
                    if (excluded_part(entry.name) and path != WORKFLOWS.parent
                            or path.parent == WORKFLOWS.parent and path != WORKFLOWS):
                        skipped["excluded"] += 1
                        continue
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


def _add_direct_inputs(root, files, unavailable, until):
    """Track configuration and evidence read independently of Git's file inventory."""
    from .evidence import READERS

    config = {PurePosixPath(folder, name) for folder in package_roots(files, PYTHON_MANIFESTS) for name in COLLECTION_FILES}
    config.update(PurePosixPath(folder, name) for folder in package_roots(files, {"package.json"})
                  for name in ("package.json", "tsconfig.json", "bunfig.toml"))
    try:
        config.update(workflow_paths(root))
    except FileNotFoundError:
        pass
    except OSError:
        unavailable.append({"file": str(WORKFLOWS), "reason": "directory_unreadable"})
    direct = {name: "configuration" for name in config}
    direct.update({PurePosixPath(name): "configuration" if kind == "policy" else "planner_evidence"
                   for kind, (_, names) in READERS.items() for name in names})
    for relative, kind in direct.items():
        if time.monotonic() >= until:
            raise ScanDeadline
        try:
            with directory(root, relative.parts[:-1]) as parent:
                observed = os.stat(relative.name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            continue
        except OSError:
            unavailable.append({"file": str(relative), "reason": "unreadable"})
            continue
        files[str(relative)] = (kind, fingerprint(observed))


def planning_basis(path, identity, baseline: str, *, seconds=4) -> dict:
    """Fingerprint the files and Git revisions visible to the local test planner."""
    path = Path(path)
    inspected = inspect_root(path)
    if inspected["path"] != str(path) or tuple(inspected["identity"]) != tuple(identity):
        raise ValueError("Selected directory changed")
    until = time.monotonic() + seconds
    git = Git(path, until)
    root = git.root()
    if root is not None and root != path:
        raise ValueError("The registered project is not the Git root")
    snapshot = git.snapshot(baseline)
    files, unavailable = {}, []
    with directory(None, path.parts[1:]) as fd:
        info = os.fstat(fd)
        if (info.st_dev, info.st_ino) != tuple(identity):
            raise ValueError("Selected directory changed")
        if not file_inventory(fd, info.st_dev, snapshot, until, files, Counter(), unavailable):
            raise ScanDeadline
        _add_direct_inputs(fd, files, unavailable, until)
    revision = {"baseline": snapshot.baseline if snapshot else None, "head": snapshot.head if snapshot else None}
    trees = {}
    if snapshot:
        for name, entries in (("base", snapshot.base_tree), ("head", snapshot.head_tree), ("index", snapshot.index)):
            trees[name] = {file: value for file, value in entries.items()
                           if allowed_path(PurePosixPath(file)) and classify(PurePosixPath(file))}
    inputs = {"root": str(path), "identity": list(identity), "trees": trees, "files": files,
              "git_status": snapshot.status if snapshot else None, "outside_scope": snapshot.outside_scope if snapshot else False,
              "renames": [row for row in snapshot.staged_renames if any(name in trees["index"] for name in row)] if snapshot else [],
              "unavailable": sorted((row["file"], row["reason"]) for row in unavailable)}
    file_names = set(files)
    for tree in trees.values():
        file_names.update(tree)
    revision_sensitive = (not snapshot or snapshot.status != "ok" or snapshot.outside_scope
                          or bool(unavailable) or any(kind == "planner_evidence" for kind, _ in files.values()))
    categories, file_digests = {}, {}
    detailed = len(file_names) <= 96
    for name in sorted(file_names):
        kind = files[name][0] if name in files else classify(PurePosixPath(name))
        category_by_kind: dict[str | None, str] = {"planner_evidence": "test_evidence", "configuration": "test_configuration"}
        category = category_by_kind.get(kind, "code_and_tests")
        fingerprint_parts = [files.get(name), *(tree.get(name) for tree in trees.values())]
        categories.setdefault(category, {})[name] = fingerprint_parts
        if detailed:
            file_digests[name] = _basis_digest(fingerprint_parts)
    parts = {category: _basis_digest(values) for category, values in sorted(categories.items())}
    payload = {**inputs, **revision}
    return {**revision, "sha256": _basis_digest(payload), "inputs_sha256": _basis_digest(inputs),
            "revision_sensitive": revision_sensitive, "parts": parts,
            "files": file_digests if detailed else None}


def _basis_digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def same_plan_inputs(saved: dict, current: dict) -> bool:
    if saved.get("project_id") != current.get("project_id"):
        return False
    if saved["sha256"] == current["sha256"]:
        return True
    return bool(saved.get("inputs_sha256") and saved["inputs_sha256"] == current.get("inputs_sha256")
                and saved.get("revision_sensitive") is False and current.get("revision_sensitive") is False)


def changed_plan_inputs(saved: dict | None, current: dict | None) -> dict:
    if not saved or not current:
        return {"categories": ["previous_basis_missing" if not saved else "target_unavailable"]}
    old_parts, new_parts = saved.get("parts", {}), current.get("parts", {})
    categories = sorted(key for key in old_parts.keys() | new_parts.keys() if old_parts.get(key) != new_parts.get(key))
    if any(saved.get(key) != current.get(key) for key in ("head", "baseline")):
        categories.append("git_revision")
    output = {"categories": categories or ["planning_context"]}
    if saved.get("files") is not None and current.get("files") is not None:
        old_files, new_files = saved["files"], current["files"]
        output["paths"] = sorted(path for path in old_files.keys() | new_files.keys()
                                 if old_files.get(path) != new_files.get(path))[:32]
    return output


def changed_symbols(before, after):
    old = {symbol["name"]: symbol for symbol in before}
    new = {symbol["name"]: symbol for symbol in after}
    changes = []
    for name in sorted(old.keys() | new.keys()):
        left, right = old.get(name), new.get(name)
        if left is not None and right is not None and left["hash"] == right["hash"]:
            continue
        symbol = right or left
        assert symbol is not None  # name comes from old.keys() | new.keys(), so one side exists
        changes.append({"symbol": name, "kind": symbol["kind"], "line": symbol["line"], "end": symbol["end"],
                        "status": "modified" if left and right else "added" if right else "deleted"})
    return changes


def git_changes(snapshot, records, *, incomplete, excluded):
    if snapshot is None:
        return []
    output = {}
    unavailable = {item["file"]: item["reason"] for item in excluded}
    paths = snapshot.base_tree.keys() | snapshot.head_tree.keys() | snapshot.index.keys() | records.keys()
    for path in sorted(paths | (snapshot.untracked & unavailable.keys())):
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
        worktree = working != index
        if not (staged or committed or worktree or unknown):
            continue
        status = "deleted" if working is None else "added" if base is None else "modified"
        if unknown and not (staged or committed):
            status = "unknown"
        output[path] = {
            "file": path, "status": status,
            "kind": kind, "committed": committed, "staged": staged, "working_tree": worktree,
            "working_tree_unknown": unknown, "symbols": [],
            "before_oid": base[1] if base else None, "after_oid": working[1] if working else None,
        }
        if unknown:
            output[path]["working_tree_unknown_reason"] = unavailable.get(path, "inventory_incomplete")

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
        if change["working_tree_unknown"]:
            change["symbol_analysis"] = "UNKNOWN"
            continue
        if left == right or not (is_python or is_javascript):
            continue
        before = []
        change["symbol_analysis"] = "complete"
        if left:
            original = PurePosixPath(change.get("old_file", path))
            if is_python:
                parser_key = "python"
            else:
                assert parser is not None  # not Python here means is_javascript, which requires a parser
                parser_key = f"typescript:{parser.version}:{original.suffix}"
            key = f"baseline:{parser_key}:{left}"
            before = cache.get(key, "")
            if before is None:
                try:
                    source = git.blob(left, MAX_FILE)
                    if source is None:
                        raise ValueError("Cannot read the Git blob")
                    if is_python:
                        structure = python_structure(source, original, Collection(files=()))
                    else:
                        assert parser is not None  # checked above for the non-Python path
                        structure = parser.structure(source, original)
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


def read_runtime_edits(git, root, device, changes, discovered, hash_name):
    edits = {}
    for change in changes:
        name = change["file"]
        if (change["kind"] != "python" or change["status"] != "modified" or change["working_tree_unknown"]
                or name not in discovered):
            return {}
        try:
            before = git.blob(change["before_oid"], MAX_FILE)
            problem, after = read_file(root, PurePosixPath(name), device, MAX_FILE,
                                       max_file_bytes=MAX_FILE, expected=discovered[name][1])
            if before is None or problem or blob_id(after, hash_name) != change["after_oid"]:
                return {}
            lines = callable_edits(before, after)
        except (ValueError, SyntaxError, RecursionError, UnicodeError, OSError):
            return {}
        if not lines:
            return {}
        edits[name] = lines
    return edits


def analyze(project_path, *, baseline="HEAD", cache_dir=None, use_cache=True, seconds=585, evidence_options=None):
    from .evidence import read_evidence
    from .impact import resolve_dependency_graphs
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
    git_failure = None
    changes = []
    runtime_edits = {}
    collections = {".": Collection()}
    javascript = {".": JavaScriptSettings()}
    python_packages = {}
    python_owners, javascript_owners = {}, {}
    package_paths = {"."}
    inventory_complete = False
    partial = None
    seen = []
    saved = {}
    prefix = "file:"
    structures = graph = None
    cache_hits = hash_hits = bytes_read = parsed = js_parsed = 0

    with (directory(None, path.parts[1:]) as root, open_cache(path, project["identity"], cache_dir, use_cache) as cache,
          ExitStack() as stack):
        device = os.fstat(root)
        if [device.st_dev, device.st_ino] != project["identity"]:
            raise ValueError("Selected directory changed")
        device = device.st_dev
        try:
            with deadline_alarm(deadline - time.monotonic()):
                try:
                    snapshot = git.snapshot(baseline)
                except GitMetadataLimit:
                    git_failure = "metadata_limit"
                inventory_complete = file_inventory(root, device, snapshot, deadline, discovered, skipped, unavailable)
                typing_paths = discovered.keys() | {item["file"] for item in unavailable}
                typing_names = {"typing", "typing_extensions"}
                shadowed_typing = set()
                for relative in map(PurePosixPath, typing_paths):
                    module = relative.parent.name if relative.name == "__init__.py" else relative.stem
                    if relative.suffix == ".py" and module in typing_names:
                        shadowed_typing.add(module)
                typing_stamp = tuple(sorted(shadowed_typing))
                python_roots = package_roots(discovered, PYTHON_MANIFESTS)
                js_roots = package_roots(discovered, {"package.json"})
                package_paths = python_roots | js_roots
                if snapshot:
                    package_paths |= package_roots(snapshot.base_tree, PYTHON_MANIFESTS | {"package.json"})
                for folder in sorted(python_roots):
                    collections[folder] = collection_settings(root, device, folder)
                    python_packages[folder] = python_package(root, device, folder)
                javascript = {folder: javascript_settings(root, device, folder) for folder in sorted(js_roots)}
                if not javascript["."].present and any(root_test_candidate(name, discovered) for name in discovered):
                    javascript["."] = JavaScriptSettings(present=True)
                python_owners = {name: package_owner(name, python_roots) for name in discovered}
                javascript_owners = {name: package_owner(name, js_roots) for name in discovered}
                has_javascript = any(kind == "javascript" and javascript[javascript_owners[name]].present
                                     for name, (kind, _) in discovered.items())
                parser = stack.enter_context(open_parser(has_javascript))
                javascript = {folder: configure_resolution(settings, parser, root, device, folder)
                              for folder, settings in javascript.items()}
                saved = cache.load(prefix)
                known_oid = next((v[1] for v in snapshot.index.values()), "") if snapshot else ""
                hash_name = "sha256" if snapshot and len(snapshot.baseline or snapshot.head or known_oid) == 64 else "sha1"
                def is_python_test(name):
                    owner = python_owners[name]
                    return collections[owner].is_test_file(PurePosixPath(name).relative_to(owner))

                paths = sorted(discovered, key=lambda name: (discovered[name][1][2] > MAX_FILE, not is_python_test(name), name))
                for name in paths:
                    if time.monotonic() >= deadline:
                        raise ScanDeadline
                    kind, stamp = discovered[name]
                    relative = PurePosixPath(name)
                    previous = saved.get(name)
                    is_python = relative.suffix == ".py"
                    owner = python_owners[name]
                    js = javascript[javascript_owners[name]]
                    is_js = relative.suffix.lower() in JS_SUFFIXES and js.present
                    analysis_stamp = f"typescript:{js.parser_version}" if is_js else ""
                    if is_python:
                        analysis_stamp = repr((owner, collections[owner], typing_stamp))
                    analyze_source = is_python or is_js and parser is not None
                    state = repr((stamp, hash_name, analysis_stamp))
                    if previous is not None and previous[0] == state:
                        row = json.loads(previous[1])
                        records[name] = row
                        if "parse_issue" in row:
                            unavailable.append({"file": name, "reason": row["parse_issue"]})
                        cache_hits += 1
                        continue
                    try:
                        if stamp[2] > MAX_FILE and snapshot is not None:
                            problem, oid, size_read = read_blob_id(
                                root, relative, device, MAX_BYTES - bytes_read, hash_name, stamp, deadline,
                            )
                            data = b""
                            bytes_read += size_read
                            problem = problem or "file_size_limit"
                        else:
                            problem, data = read_file(root, relative, device, MAX_BYTES - bytes_read,
                                                      max_file_bytes=MAX_FILE, expected=stamp)
                            bytes_read += len(data)
                            oid = blob_id(data, hash_name) if problem in (None, "skip_binary") else None
                    except OSError:
                        problem, oid = "unreadable", None
                        data = b""  # unused: oid is None skips this file below
                    if problem == "skip_binary" and relative.name == "bun.lockb":
                        problem = None
                    if problem:
                        unavailable.append({"file": name, "reason": problem})
                    if oid is None:
                        continue
                    row = {"oid": oid, "mode": "100755" if stamp[5] & stat.S_IXUSR else "100644", "kind": kind}
                    if problem:
                        row["parse_issue"] = problem
                        records[name] = row
                        seen.append((prefix + name, state, row))
                        continue
                    if analyze_source and previous is not None:
                        old = json.loads(previous[1])
                        if old["oid"] == oid and old.get("collection") == analysis_stamp and "structure" in old:
                            row["structure"] = old["structure"]
                            hash_hits += 1
                    if analyze_source and "structure" not in row:
                        try:
                            if is_python:
                                row["structure"] = python_structure(data, relative.relative_to(owner), collections[owner],
                                                                    shadowed_typing=shadowed_typing)
                                parsed += 1
                            else:
                                assert parser is not None  # analyze_source without Python means a JavaScript parser exists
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
                if snapshot is not None and evidence.get("runtime_baseline", {}).get("revision") == snapshot.baseline:
                    runtime_edits = read_runtime_edits(git, root, device, changes, discovered, hash_name)
                ci = read_ci_scope(root, device)
                structures = {name: row["structure"] for name, row in records.items() if "structure" in row}
                graph = resolve_dependency_graphs({
                    "structures": structures, "records": records, "javascript": javascript, "changes": changes,
                    "collections": collections,
                    "python_owners": python_owners, "javascript_owners": javascript_owners,
                }, cache if use_cache and inventory_complete else None)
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
        changes = git_changes(snapshot, records, incomplete=not inventory_complete, excluded=unavailable)
    pending = sorted(unavailable, key=lambda item: item["file"])
    if structures is None:
        structures = {name: row["structure"] for name, row in records.items() if "structure" in row}
    python_files = sum(PurePosixPath(name).suffix == ".py" for name in discovered)
    eligible = len(discovered)
    unavailable_python = sum(PurePosixPath(item["file"]).suffix == ".py" and item["file"] not in discovered for item in pending)
    python_files += unavailable_python
    scanned_js = {name for name, (kind, _) in discovered.items()
                  if kind == "javascript" and javascript[javascript_owners.get(name, ".")].present}
    js_files = len(scanned_js | {item["file"] for item in pending
                               if PurePosixPath(item["file"]).suffix.lower() in JS_SUFFIXES
                               and javascript[package_owner(item["file"], javascript)].present})
    parsed_files = len(structures)
    return {
        "project": {"name": project["name"]}, "records": records, "structures": structures, "collections": collections,
        "javascript": javascript, "package_paths": package_paths, "package_dependents": package_dependents(javascript, python_packages),
        "python_owners": python_owners, "javascript_owners": javascript_owners, "dependency_graph": graph,
        "changes": changes, "git": {"baseline": snapshot.baseline if snapshot else None, "head": snapshot.head if snapshot else None,
                                   "status": snapshot.status if snapshot else git_failure or "unavailable",
                                   "outside_scope": snapshot.outside_scope if snapshot else False},
        "scan": {"status": partial or ("incomplete" if pending or not inventory_complete else "complete"),
                 "inventory_complete": inventory_complete, "eligible_files": eligible,
                 "analyzed_files": len(records) - sum(item["file"] in records for item in pending),
                 "python_files": python_files, "python_parsed": parsed, "javascript_files": js_files, "javascript_parsed": js_parsed,
                 "javascript_parser": next((settings.parser_version for settings in javascript.values()
                                            if settings.parser_version), None),
                 "metadata_only_files": len(records) - parsed_files,
                 "cache_hits": cache_hits, "hash_hits": hash_hits,
                 "dependency_cache_hits": graph[2] if graph is not None else 0,
                 "dependency_files": len(graph[0]) if graph is not None else 0,
                 "bytes_read": bytes_read, "lines": sum(item["lines"] for item in structures.values()),
                 "excluded": dict(skipped), "unanalysed": pending,
                 "coverage_fraction": parsed_files / (python_files + js_files) if python_files + js_files and inventory_complete else None,
                 "seconds": time.monotonic() - started, "limit_seconds": seconds},
        "evidence": evidence, "ci": ci, "runtime_edits": runtime_edits,
    }
