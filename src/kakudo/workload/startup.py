"""Resolve declared JavaScript startup paths by reading project metadata."""

import json
import os
import posixpath
from pathlib import PurePosixPath
import re
import shlex

from kakudo.project_files import directory, read_file


SERVER_DIRECTORIES = {"api", "backend", "server"}
JS_SUFFIXES = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"}
SCRIPT_NAME = re.compile(r"[A-Za-z0-9_:-]+")
TSUP_CONFIG_FILES = [f"tsup.config.{suffix}" for suffix in ("ts", "cts", "mts", "js", "cjs", "mjs", "json")]
TSUP_VALUE_OPTIONS = {"--out-dir": "out_dir", "--format": "format", "--target": "target",
                      "--external": "external", "--platform": "platform"}
WORKSPACE_OPTIONS = {"-w": "workspace", "--workspace": "workspace"}


def relative_path(value, *, glob=False):
    if (not isinstance(value, str) or not value or value.startswith("~")
            or any(ord(char) < 32 or char in "\\$`;&|()<>?[]{}" for char in value)):
        return None
    path = PurePosixPath(value)
    if path.is_absolute() or not path.parts or ".." in path.parts:
        return None
    if any("*" in part and (not glob or part != "*") for part in path.parts):
        return None
    return path


def command_tokens(command):
    if not isinstance(command, str) or any(char in command.strip() for char in "\n\r$`\\"):
        return []
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        return list(lexer)
    except ValueError:
        return []


def arguments(tokens, names):
    positional = []
    options = {}
    iterator = iter(tokens)
    for token in iterator:
        if not token.startswith("-"):
            positional.append(token)
            continue
        option, equals, value = token.partition("=")
        if option not in names:
            return None
        if not equals:
            value = next(iterator, "")
        if not value or value.startswith("-"):
            return None
        options.setdefault(names[option], []).append(value)
    return positional, options


def script_invocation(tokens):
    if tokens[:1] == ["npm"] and (parsed := arguments(tokens[1:], WORKSPACE_OPTIONS)):
        positional, options = parsed
        selectors = options.get("workspace", [])
        if len(selectors) <= 1:
            workspace = selectors[0] if selectors else None
            if positional == ["start"]:
                return "start", workspace
            if len(positional) == 2 and positional[0] in {"run", "run-script"} and SCRIPT_NAME.fullmatch(positional[1]):
                return positional[1], workspace
    if len(tokens) == 3 and tokens[:2] == ["bun", "run"] and SCRIPT_NAME.fullmatch(tokens[2]):
        return tokens[2], None
    return None


def startup_file(tokens):
    if (len(tokens) == 2 and tokens[0] in {"node", "bun"}) or (len(tokens) == 3 and tokens[:2] == ["bun", "run"]):
        path = relative_path(tokens[-1])
        if path and path.suffix.lower() in JS_SUFFIXES:
            return path
    return None


def workspace_paths(root, device, workspaces, excluded, max_entries):
    patterns = workspaces.get("packages") if isinstance(workspaces, dict) else workspaces
    if not isinstance(patterns, list):
        return ()
    result, visited = set(), 0
    for value in patterns:
        pattern = relative_path(value, glob=True)
        if not pattern or any(part != "*" and excluded(part, is_dir=True) for part in pattern.parts):
            return ()
        parents = [PurePosixPath(".")]
        for part in pattern.parts:
            if part != "*":
                parents = [parent / part for parent in parents]
                continue
            children = []
            for parent in parents:
                try:
                    with directory(root, parent.parts) as fd, os.scandir(fd) as entries:
                        if os.fstat(fd).st_dev != device:
                            continue
                        for entry in entries:
                            visited += 1
                            if visited > max_entries:
                                return ()
                            if not excluded(entry.name, is_dir=True) and entry.is_dir(follow_symlinks=False):
                                children.append(parent / entry.name)
                except FileNotFoundError:
                    continue
                except OSError:
                    return ()
            parents = children
        result.update(parents)
        if len(result) > max_entries:
            return ()
    return sorted(result)


def tsup_inputs(tokens, output, package_type):
    if tokens[:1] != ["tsup"] or not (parsed := arguments(tokens[1:], TSUP_VALUE_OPTIONS)):
        return None
    paths, options = parsed
    entries = []
    for value in paths:
        path = relative_path(value)
        if not path or path.suffix.lower() not in JS_SUFFIXES:
            return None
        entries.append(path)
    destinations = options.get("out_dir", ["dist"])
    formats = options.get("format", ["cjs"])
    if not entries or len(destinations) != 1 or len(formats) != 1:
        return None
    destination = relative_path(destinations[0])
    extensions = {"cjs": ".cjs" if package_type == "module" else ".js",
                  "esm": ".js" if package_type == "module" else ".mjs", "iife": ".global.js"}
    output_formats = formats[0].split(",")
    if not destination or any(fmt not in extensions for fmt in output_formats):
        return None
    base = PurePosixPath(posixpath.commonpath([str(path.parent) for path in entries]))
    return {path for path in entries for fmt in output_formats
            if destination / path.relative_to(base).with_suffix(extensions[fmt]) == output}


def built_source(output, package, scripts):
    tokens = command_tokens(scripts.get("build"))
    if not tokens or tokens[0] != "tsup":
        return None
    inputs, begin = set(), 0
    for index, token in enumerate([*tokens, "&&"]):
        if token != "&&":
            continue
        candidates = tsup_inputs(tokens[begin:index], output, package.get("type"))
        if candidates is None:
            return None
        inputs.update(candidates)
        begin = index + 1
    return next(iter(inputs)) if len(inputs) == 1 else None


def has_tsup_configuration(root, workdir, manifests):
    for parent in (workdir, *workdir.parents):
        if "tsup" in manifests(parent):
            return True
        try:
            with directory(root, parent.parts) as fd:
                for name in TSUP_CONFIG_FILES:
                    try:
                        os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    return True
        except OSError:
            return True
    return False


def resolve_server_start(root, device, excluded, *, max_file_bytes, max_entries):
    packages = {}

    def manifest(workdir):
        if workdir not in packages:
            try:
                reason, data = read_file(root, workdir / "package.json", device, max_file_bytes, max_file_bytes=max_file_bytes)
                package = json.loads(data) if reason is None else None
                packages[workdir] = package if isinstance(package, dict) else {}
            except (OSError, ValueError, RecursionError):
                packages[workdir] = {}
        return packages[workdir]

    project = PurePosixPath(".")
    workdir, script = project, "start"
    workspace_dirs = None
    visited = set()
    for _ in range(16):
        if (workdir, script) in visited:
            return None
        visited.add((workdir, script))
        package = manifest(workdir)
        scripts = package.get("scripts")
        tokens = command_tokens(scripts.get(script)) if isinstance(scripts, dict) else []
        if invocation := script_invocation(tokens):
            script, selector = invocation
            if selector is not None:
                selected_path = relative_path(selector)
                if selected_path is None:
                    return None
                if workspace_dirs is None:
                    workspace_dirs = workspace_paths(root, device, manifest(project).get("workspaces"), excluded, max_entries)
                matches = [path for path in workspace_dirs if manifest(path) and
                           (path == selected_path or manifest(path).get("name") == selector)]
                if len(matches) != 1:
                    return None
                workdir = matches[0]
            continue
        if not (output := startup_file(tokens)):
            return None
        source = built_source(output, package, scripts)
        if source and has_tsup_configuration(root, workdir, manifest):
            source = None
        target = source or output
        entry = workdir / target
        scope = workdir / target.parts[0] if len(target.parts) > 1 else workdir
        if not workdir.parts and (scope == project or scope.name.casefold() not in SERVER_DIRECTORIES and not source):
            return None
        if any(excluded(part, is_dir=True) for part in entry.parts[:-1]) or excluded(entry.name):
            return None
        try:
            reason, _ = read_file(root, entry, device, 1, prefix_only=True)
        except OSError:
            return None
        return (entry, scope) if reason is None else None
    return None
