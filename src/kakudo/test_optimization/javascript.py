"""Read-only JavaScript/TypeScript metadata for Bun and Node's built-in test runners."""

from contextlib import contextmanager, suppress
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shlex
import subprocess
import tomllib

from kakudo.project_files import read_file

from .cache import dependency_graph

JS_SUFFIXES = frozenset({".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"})
TEST_NAME = re.compile(r"[._](test|spec)$", re.I)
RUNNER_LABELS = {"bun": "Bun", "node": "Node.js", "pytest": "pytest"}
WORKER = Path(__file__).with_name("javascript_worker.cjs")
MAX_CONFIG_BYTES = 512 * 1024


@dataclass(frozen=True)
class JavaScriptSettings:
    present: bool = False
    runner: str | None = None
    declared_in: str | None = None
    package_name: str = ""
    dependencies: tuple = ()
    exports: tuple = ()
    scopes: tuple = ()
    aliases: tuple = ()
    base_url: str | None = None
    preloads: tuple = ()
    uncertain_config: bool = False
    additional_flags: bool = False
    parser_version: str | None = None

    def in_scope(self, path):
        return not self.scopes or any(path.is_relative_to(root) for root in self.scopes)


def read_config(root, device, path):
    try:
        reason, data = read_file(root, PurePosixPath(path), device, MAX_CONFIG_BYTES, max_file_bytes=MAX_CONFIG_BYTES)
    except FileNotFoundError:
        return None
    if reason:
        raise ValueError(reason)
    return data


def safe_relative(path):
    if not isinstance(path, str) or not path or len(path) > 512 or any(ord(char) < 32 for char in path):
        return None
    relative = PurePosixPath(path)
    if relative.is_absolute() or ".." in relative.parts or any(part.startswith(".") for part in relative.parts):
        return None
    return str(relative)


def export_targets(value):
    if isinstance(value, str):
        path = safe_relative(value) if value.startswith("./") else None
        return [path] if path else []
    if isinstance(value, dict):
        return [path for key, item in value.items() if key in {"import", "require", "default", "bun", "node"}
                for path in export_targets(item)]
    if isinstance(value, list):
        return [path for item in value for path in export_targets(item)]
    return []


def script_runner(script):
    if not isinstance(script, str):
        return None
    try:
        lexer = shlex.shlex(script, posix=True, punctuation_chars=";&|")
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = [*lexer, ";"]
    except ValueError:
        return None
    clause = []
    for token in tokens:
        if not token or set(token) - set(";&|"):
            clause.append(token)
            continue
        if clause[:2] == ["bun", "test"]:
            return "bun", clause[2:]
        if clause[:1] == ["node"] and "--test" in clause[1:]:
            index = clause.index("--test")
            return "node", [*clause[1:index], *clause[index + 1:]]
        clause = []
    return None


def javascript_settings(root, device, folder="."):
    try:
        raw = read_config(root, device, PurePosixPath(folder, "package.json"))
    except (ValueError, OSError):
        return JavaScriptSettings(present=True, uncertain_config=True)
    if raw is None:
        return JavaScriptSettings()
    try:
        package = json.loads(raw)
        if not isinstance(package, dict):
            raise ValueError("package.json")
        scripts = package.get("scripts", {})
        script_order = ["test", "verify", *sorted(key for key in scripts if key.startswith("test:"))]
        declaration = next(((key, result) for key in script_order if (result := script_runner(scripts.get(key)))), None)
        declared_in = declaration[0] if declaration else None
        runner, arguments = declaration[1] if declaration else (None, ())
        # Only preserve positional path scopes when the script has no flags; flag
        # operands can resemble selectors. The generated runner command is explicit.
        scopes = tuple(safe_relative(arg) for arg in arguments)
        additional = any(arg.startswith("-") or not scope or any(char in arg for char in "*?[]$")
                         for arg, scope in zip(arguments, scopes, strict=True))
        if additional:
            scopes = ()
        package_name = package.get("name", "")
        declared_exports = package.get("exports")
        if isinstance(declared_exports, dict) and any(key.startswith(".") for key in declared_exports):
            exports = {key: tuple(export_targets(value)) for key, value in declared_exports.items()}
        else:
            exports = {".": tuple(export_targets(declared_exports))}
        entries = [value for key in ("module", "main")
                   if (value := safe_relative(package.get(key))) is not None and value != "."]
        if not exports.get("."):
            exports["."] = tuple(dict.fromkeys([*entries, "index"]))
        dependencies = {
            name for field in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")
            if isinstance(package.get(field), dict) for name in package[field]
        }
        return JavaScriptSettings(
            present=True, runner=runner, declared_in=declared_in, package_name=package_name if isinstance(package_name, str) else "",
            dependencies=tuple(sorted(dependencies)), exports=tuple(sorted(exports.items())), scopes=scopes, additional_flags=additional,
        )
    except (ValueError, AttributeError, TypeError, RecursionError):
        return JavaScriptSettings(present=True, uncertain_config=True)


@contextmanager
def open_parser(enabled):
    if not enabled:
        yield None
        return
    env = {key: value for key, value in os.environ.items()
           if key not in {"NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_V8_COVERAGE"}}
    try:
        process = subprocess.Popen(["node", str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
                                   cwd=WORKER.parent, env=env)
    except OSError:
        yield None
        return
    assert process.stdin is not None and process.stdout is not None  # stdin/stdout=PIPE above
    try:
        header = process.stdout.readline()
        yield JavaScriptParser(process, json.loads(header)["parser"]) if header else None
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        with suppress(BrokenPipeError):
            process.stdin.close()
        process.stdout.close()


@dataclass
class JavaScriptParser:
    process: subprocess.Popen
    version: str

    def request(self, data, **options):
        assert self.process.stdin is not None and self.process.stdout is not None  # opened with PIPE
        self.process.stdin.write(json.dumps({**options, "text": data.decode("utf-8-sig")}) + "\n")
        self.process.stdin.flush()
        result = self.process.stdout.readline()
        if not result:
            raise OSError("TypeScript parser stopped")
        row = json.loads(result)
        if "error" in row:
            raise ValueError(row["error"])
        return row

    def structure(self, data, path):
        return self.request(data, suffix=path.suffix.lower())


def configure_resolution(settings, parser, root, device, folder="."):
    version = parser.version if parser else None
    settings = replace(settings, parser_version=version)
    if not settings.present:
        return settings
    try:
        raw_bun = read_config(root, device, PurePosixPath(folder, "bunfig.toml"))
        if raw_bun:
            options = tomllib.loads(raw_bun.decode("utf-8-sig")).get("test", {})
            preloads = options.get("preload", [])
            if isinstance(preloads, str):
                preloads = [preloads]
            if not isinstance(preloads, list) or not all(isinstance(item, str) for item in preloads):
                raise ValueError("test.preload")
            root_scope = safe_relative(options.get("root"))
            scopes = settings.scopes or ((root_scope,) if root_scope else ())
            custom = any(key in options for key in ("include", "exclude", "pathIgnorePatterns", "globalSetup", "globalTeardown"))
            settings = replace(settings, preloads=tuple(preloads), scopes=scopes, uncertain_config=custom or settings.uncertain_config)
        raw_ts = read_config(root, device, PurePosixPath(folder, "tsconfig.json"))
        if raw_ts and parser is not None:
            config = parser.request(raw_ts, config=True)["config"]
            options = config.get("compilerOptions", {})
            base_url = safe_relative(options.get("baseUrl"))
            aliases = []
            for pattern, raw in options.get("paths", {}).items():
                if pattern.count("*") > 1 or not isinstance(raw, list):
                    continue
                choices = tuple(path for value in raw if (path := safe_relative(value)))
                if choices:
                    aliases.append((pattern, choices))
            settings = replace(settings, aliases=tuple(aliases), base_url=base_url,
                               uncertain_config=settings.uncertain_config or bool(config.get("extends")))
    except (AttributeError, OSError, TypeError, ValueError, RecursionError):
        settings = replace(settings, uncertain_config=True)
    return settings


def candidate_file(path):
    return path.suffix.lower() in JS_SUFFIXES and bool(TEST_NAME.search(path.stem) or path.stem.startswith("test-"))


def root_test_candidate(name, discovered):
    path = PurePosixPath(name)
    return candidate_file(path) and (len(path.parts) == 1 or (len(path.parts) == 2
           and path.parts[0] in {"test", "tests", "__tests__"} and f"{path.parts[0]}/package.json" not in discovered))


def javascript_tests(records, structures, packages, owners):
    found = {}
    for name in records:
        path = PurePosixPath(name)
        folder = owners[name]
        settings = packages[folder]
        relative = path.relative_to(folder)
        if not settings.present or path.suffix.lower() not in JS_SUFFIXES or not settings.in_scope(relative):
            continue
        row = structures.get(name, {})
        imports = row.get("javascript_imports", ())
        if not candidate_file(path) and str(relative) not in settings.scopes and "node:test" not in imports:
            continue
        runner = settings.runner
        if runner is None and "bun:test" in imports:
            runner = "bun"
        if runner is None and "node:test" in imports:
            runner = "node"
        if runner is None:
            continue
        if runner == "bun" and not TEST_NAME.search(path.stem) and str(relative) not in settings.scopes:
            continue
        declarations = row.get("test_declarations", [])
        found[name] = {
            "id": name, "file": name, "selector": name, "name": path.name, "runner": runner, "cwd": folder, "identity": "test_file",
            "line": declarations[0]["line"] if declarations else None, "type": "UNKNOWN", "fixtures": [], "markers": [],
            "calls": row.get("calls", []), "assertions": row.get("assertions", []),
            "test_declarations": declarations, "dynamic": not row or row["dynamic_import"], "parameter_id": None,
        }
    return found


def path_variants(path):
    direct = PurePosixPath(path)
    suffix = direct.suffix.lower()
    yield str(direct)
    if suffix in {".js", ".jsx", ".cjs", ".mjs"}:
        adjacent = {".js": (".ts", ".tsx"), ".jsx": (".tsx",), ".cjs": (".cts",), ".mjs": (".mts",)}
        for extension in adjacent[suffix]:
            yield str(direct.with_suffix(extension))
    elif not suffix:
        for ext in sorted(JS_SUFFIXES):
            yield str(direct) + ext
            yield str(direct / ("index" + ext))


def scan_dependencies(structures, packages, owners, records, paths, cache):
    known = {path for path in paths if PurePosixPath(path).suffix.lower() in JS_SUFFIXES}
    exports = {folder: dict(settings.exports) for folder, settings in packages.items()}
    by_name = {}
    for folder, settings in packages.items():
        if settings.package_name:
            by_name.setdefault(settings.package_name, []).append(folder)

    def resolve(from_path, spec, folder):
        settings = packages[folder]
        choices = []
        local = True
        full_name = "/".join(spec.split("/")[:2]) if spec.startswith("@") else spec.partition("/")[0]
        if spec.startswith("."):
            choices.append(posixpath.normpath(str(PurePosixPath(from_path).parent / spec)))
        elif full_name in by_name:
            key = "." + spec[len(full_name):]
            for target_folder in by_name[full_name]:
                choices.extend(str(PurePosixPath(target_folder, entry))
                               for entry in exports[target_folder].get(key, ()))
        else:
            alias_matched = False
            for pattern, targets in settings.aliases:
                prefix, star, suffix = pattern.partition("*")
                if not star and spec == pattern:
                    match = ""
                elif star and spec.startswith(prefix) and spec.endswith(suffix) and len(spec) >= len(prefix) + len(suffix):
                    match = spec[len(prefix):len(spec) - len(suffix)]
                else:
                    continue
                alias_matched = True
                choices.extend(str(PurePosixPath(folder, settings.base_url or ".", target.replace("*", match))) for target in targets)
            if not choices and settings.base_url and not spec.startswith(("node:", "bun:")):
                choices.append(str(PurePosixPath(folder, settings.base_url, spec)))
            local = alias_matched or spec.startswith(("@/", "#", "~", "/"))
        matches = {name for choice in choices if safe_relative(choice) for name in path_variants(choice) if name in known}
        return matches, not matches and local

    preloads = {}
    for folder, settings in packages.items():
        origin = str(PurePosixPath(folder, "__project_root__.ts"))
        paths, unknown = set(), False
        for preload in settings.preloads:
            files, unresolved = resolve(origin, preload, folder)
            paths.update(files)
            unknown |= unresolved
        preloads[folder] = paths, unknown

    def dependencies(path):
        row = structures[path]
        folder = owners[path]
        edges = set()
        unresolved = row["dynamic_import"]
        for spec in row["javascript_imports"]:
            neighbours, missing = resolve(path, spec, folder)
            edges.update(neighbours)
            unresolved |= missing
        if candidate_file(PurePosixPath(path)):
            preload_paths, preload_unknown = preloads[folder]
            edges.update(preload_paths)
            unresolved |= preload_unknown
        return edges - {path}, unresolved

    return dependency_graph(cache, "javascript", records, known, known & structures.keys(), packages, dependencies)
