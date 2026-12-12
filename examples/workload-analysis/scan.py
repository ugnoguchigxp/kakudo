"""Read-only project selection and bounded AST scan for the Kakudo local app."""

from collections import Counter, deque
from contextlib import ExitStack
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import subprocess
import sys
import time

from analysis import analyze_python, complexity, formula, inspect_python, sql_statements  # noqa: F401  (tests use scan.analyze_python)

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from kakudo.project_files import ScanDeadline, SECRET_NAME, deadline_alarm, directory, fingerprint, inspect_root, read_file
from kakudo.project_store import directory_revision, snapshot_revision
from startup import resolve_server_start
from zip_project import ZipProjectError, extract_project_zip


MAX_SECONDS = 585
MAX_FILE_BYTES = 256 * 1024
MAX_BYTES = 64 * 1024 * 1024
MAX_ENTRIES = 30_000
MAX_RECORDS = 100_000
FOCUSED_SOURCE_FILES = 200
FOCUSED_SOURCE_BYTES = 4 * 1024 * 1024
MANIFESTS = {"pyproject.toml", "requirements.txt", "package.json", "Dockerfile", "docker-compose.yml",
             "docker-compose.yaml", "compose.yml", "compose.yaml", "schema.prisma"}
LANGUAGES = {".py": "Python", ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
             ".jsx": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript", ".go": "Go",
             ".java": "Java", ".kt": "Kotlin", ".rb": "Ruby", ".rs": "Rust", ".php": "PHP",
             ".cs": "C#", ".c": "C", ".cpp": "C++", ".swift": "Swift"}
EXCLUDED_DIRS = {"tests", "test", "__tests__", "node_modules", "venv", "__pycache__", "vendor", "testdata", "site-packages"}
OUTPUT_DIRECTORIES = {
    **dict.fromkeys(("build", "dist", "dist-web", "target"), "build_output"),
    **dict.fromkeys(("coverage", "playwright-report", "test-results", "verification-reports"), "verification_output"),
    "artifacts": "artifact_output",
}
PUBLIC_ASSET_DIRECTORIES = {"public", "static"}
DISTRIBUTION_HEADER_BYTES = 2048
MINIFIED_SUFFIXES = (".min.js", ".min.mjs", ".min.cjs")
MINIFIED_DISTRIBUTIONS = {
    "live2dcubismcore.min.js": ("Live2D Cubism Core", (
        b"Live2D Cubism Core", b"Live2D Inc.", b'"Redistributable Code"', b"www.live2d.com/eula/",
    )),
}
JSDELIVR_ORIGINAL = re.compile(
    rb"/(?:npm/(?P<npm>(?:@[A-Za-z0-9_.-]+/)?[A-Za-z0-9_.-]+)"
    rb"|gh/(?P<repo>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+))"
    rb"@(?P<version>[^/\s]+)/(?P<file>[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)"
)
EXACT_RELEASE = re.compile(rb"v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?")
COMMIT_SHA = re.compile(rb"[a-fA-F0-9]{40}")
TEST_FILE = re.compile(r"^test_|(?:_test|\.test|\.spec)\.[^.]+$")
PRIORITY_PATH = re.compile(r"api|route|view|controller|endpoint|model|db|sql|repo|task|worker|batch", re.I)


def sensitive_name(name):
    return SECRET_NAME.search(name) or any(ord(char) < 32 for char in name)


def exclusion_reason(name, is_dir=False):
    name = name.casefold()
    if name.startswith(".") or sensitive_name(name) or (name in EXCLUDED_DIRS if is_dir else TEST_FILE.search(name)):
        return "excluded"
    return OUTPUT_DIRECTORIES.get(name) if is_dir else None


def inspect_project(path):
    project = inspect_root(path)
    root = Path(project["path"])
    with directory(None, root.parts[1:]) as fd:
        info = os.fstat(fd)
        if project["identity"] != [info.st_dev, info.st_ino]:
            raise ValueError("Selected directory changed")
        sources = ["."]
        try:
            with directory(fd, ["src"]) as src:
                if os.fstat(src).st_dev == info.st_dev:
                    sources.append("src")
        except OSError:
            pass
        with os.scandir(fd) as entries:
            for index, entry in enumerate(entries):
                if index >= MAX_ENTRIES or len(sources) >= 256:
                    break
                if entry.name not in sources and not exclusion_reason(entry.name, is_dir=True) and entry.is_dir(follow_symlinks=False):
                    sources.append(entry.name)
        startup = resolve_server_start(fd, info.st_dev, exclusion_reason, max_file_bytes=MAX_FILE_BYTES, max_entries=MAX_ENTRIES)
    default_source = "src" if "src" in sources else "."
    if startup:
        server_entry, scope = startup
        default_source = str(scope)
        if default_source not in sources:
            sources.append(default_source)
        project["server_entry"] = str(server_entry)
    return {**project, "sources": sorted(sources), "default_source": default_source}


def stage_zip(archive, staging, expected_sha256=None):
    try:
        with deadline_alarm(25):
            return extract_project_zip(archive, staging, expected_sha256)
    except ScanDeadline as error:
        raise ZipProjectError("ZIPの展開が時間内に完了しませんでした。") from error


def inspect_zip(archive, staging):
    digest, identity = stage_zip(archive, staging)
    entries = [path for path in staging.iterdir()
               if path.name not in {"__MACOSX", ".DS_Store"} and not path.name.startswith("._")]
    roots = ["."]
    if len(entries) == 1 and entries[0].is_dir():
        roots.append(entries[0].name)
    projects = []
    for root in roots:
        project = inspect_project(staging / root)
        selection = {"root": root, "sources": project["sources"], "default_source": project["default_source"]}
        if "server_entry" in project:
            selection["server_entry"] = project["server_entry"]
        projects.append(selection)
    return {"name": archive.name, "sha256": digest, "identity": identity, "roots": projects,
            "default_root": archive.stem if archive.stem in roots else "."}


def pick_path(zip_file=False):
    from tkinter import Tk, filedialog

    window = Tk()
    window.withdraw()
    try:
        if zip_file:
            return filedialog.askopenfilename(parent=window, title="Kakudoで解析するZIPを選択",
                                              filetypes=[("ZIP", "*.zip")]) or None
        return filedialog.askdirectory(parent=window, mustexist=True, title="Kakudoで解析するプロジェクトを選択") or None
    finally:
        window.destroy()


def jsdelivr_distribution(filename, banner):
    lines = [line.strip(b" *\t") for line in banner.splitlines()]
    generated = any(line.startswith(b"Minified by jsDelivr using ") or
                    line == b"Skipped minification because the original files appears to be already minified."
                    for line in lines)
    if not generated or b"https://www.jsdelivr.com/using-sri-with-dynamic-files" not in banner:
        return None
    originals = [line.removeprefix(b"Original file: ") for line in lines if line.startswith(b"Original file: ")]
    if len(originals) != 1 or not (match := JSDELIVR_ORIGINAL.fullmatch(originals[0])):
        return None
    version = match["version"]
    if not (EXACT_RELEASE.fullmatch(version) or match["repo"] and COMMIT_SHA.fullmatch(version)):
        return None
    if {b".", b".."} & set(originals[0].split(b"/")):
        return None
    original_name = match["file"].rsplit(b"/", 1)[-1].decode("ascii")
    stem, _, suffix = original_name.rpartition(".")
    if not stem or suffix not in {"js", "mjs", "cjs"} or filename != f"{stem}.min.{suffix}":
        return None
    package = (match["npm"] or match["repo"]).decode("ascii")
    origin_directory = originals[0].rsplit(b"/", 1)[0].decode("ascii")
    return {"distribution": f"{package}@{version.decode('ascii')}",
            "source": f"https://cdn.jsdelivr.net{origin_directory}/{filename}"}


def minified_distribution(root, path, device, metadata, source_stats):
    filename = path.name.casefold()
    if not filename.endswith(MINIFIED_SUFFIXES) or not any(part.casefold() in PUBLIC_ASSET_DIRECTORIES for part in path.parts[:-1]):
        return None
    available = min(DISTRIBUTION_HEADER_BYTES, MAX_BYTES - source_stats["probe_bytes"])
    if available <= 0:
        return None
    try:
        reason, prefix = read_file(root, path, device, available, max_file_bytes=DISTRIBUTION_HEADER_BYTES,
                                   expected=fingerprint(metadata), prefix_only=True)
    except OSError:
        return None  # The regular scan reports a file that cannot be read.
    source_stats["probe_bytes"] += len(prefix)
    prefix = prefix.removeprefix(b"\xef\xbb\xbf").lstrip()
    if reason or not prefix.startswith(b"/*"):
        return None
    banner, end, _ = prefix[2:].partition(b"*/")
    if not end:
        return None
    if distribution := jsdelivr_distribution(path.name, banner.removeprefix(b"!")):
        return distribution
    if candidate := MINIFIED_DISTRIBUTIONS.get(filename):
        name, markers = candidate
        if all(marker in banner for marker in markers):
            return {"distribution": name}
    return None


def inventory(root, sources, device, until, files, source_stats, skipped, directories, outside, excluded_files, progress):
    requested = [PurePosixPath(source).parts for source in sources]
    selected = set(requested)
    primary = deque(parts for parts in requested if not any(parts[:index] in selected for index in range(len(parts))))
    scopes = set(primary)
    ancestors = {parts[:index] for parts in scopes for index in range(len(parts))}
    remaining = deque([()] if () not in scopes else [])
    visited = 0
    while primary or remaining:
        parts = (primary or remaining).popleft()
        try:
            with directory(root, parts) as fd, os.scandir(fd) as entries:
                if os.fstat(fd).st_dev != device:
                    directories["cross_device"] += 1
                    outside[PurePosixPath(*parts)] = "cross_device"
                    continue
                in_scope = any(parts[:len(scope)] == scope for scope in scopes)
                for entry in entries:
                    visited += 1
                    if time.monotonic() >= until or visited > MAX_ENTRIES:
                        return "inventory_limit"
                    path = PurePosixPath(*parts, entry.name)
                    if path.parts in scopes:
                        continue  # The selected subtree was queued before the project root.
                    if entry.is_symlink():
                        skipped["link"] += 1
                    elif entry.is_dir(follow_symlinks=False):
                        if reason := exclusion_reason(entry.name, is_dir=True):
                            directories[reason] += 1
                            if not sensitive_name(entry.name):
                                outside[path] = reason
                        else:
                            if not in_scope and parts in ancestors and path.parts not in ancestors:
                                outside[path] = "outside_scope"
                            (primary if in_scope else remaining).append(path.parts)
                    elif exclusion_reason(entry.name):
                        skipped["excluded"] += 1
                    elif not entry.is_file(follow_symlinks=False):
                        skipped["special"] += 1
                    elif path.suffix.lower() == ".sql" or entry.name in MANIFESTS and (in_scope or parts in ancestors):
                        files.append(path)
                    elif in_scope and path.suffix.lower() in LANGUAGES:
                        try:
                            metadata = entry.stat(follow_symlinks=False)
                        except OSError:
                            metadata = None  # The later read verifies the file and records failures.
                        if metadata is not None and (distribution := minified_distribution(root, path, device, metadata, source_stats)):
                            excluded_files[path] = {"reason": "third_party_minified", **distribution}
                            skipped["third_party_minified"] += 1
                            continue
                        files.append(path)
                        source_stats["files"] += 1
                        size = metadata.st_size if metadata is not None else 0
                        source_stats["bytes"] += min(size, MAX_FILE_BYTES)
                    else:
                        skipped["outside_scope" if path.suffix.lower() in LANGUAGES else "unsupported_file"] += 1
                    if visited % 256 == 0:
                        progress(phase="inventory", found=len(files), done=0)
        except OSError:
            directories["unreadable"] += 1
            outside[PurePosixPath(*parts)] = "directory_unreadable"
    return "directory_unreadable" if directories["unreadable"] else None


def manifest_signals(path, text):
    runtime, signals = [], []
    for line, value in enumerate(text.splitlines(), 1):
        if value.lstrip().startswith("#"):
            continue
        if path.name == "pyproject.toml":
            match = re.match(r'''\s*requires-python\s*=\s*["']([\d.<>=!~, *]+)["']''', value)
            if match:
                runtime.append({"name": "Python", "version": match[1].strip(), "line": line})
        elif path.name == "package.json":
            match = re.search(r'"node"\s*:\s*"([\d.v<>=~^|&* -]+)"', value)
            if match:
                runtime.append({"name": "Node.js", "version": match[1].strip(), "line": line})
            bun = re.search(r'"(?:packageManager|bun)"\s*:\s*"(?:bun@)?([v\d.<>=~^|&* -]+)"', value)
            if bun:
                runtime.append({"name": "Bun", "version": bun[1].strip(), "line": line})
        elif path.name == "Dockerfile":
            if re.match(r"\s*FROM\s+\S+", value, re.I):
                signals.append((line, "コンテナ定義"))
            match = re.match(r"\s*FROM\s+(python|node)(?::([0-9.]+)[\w.-]*)?(?=\s|$)", value, re.I)
            if match:
                runtime.append({"name": "Python" if match[1].lower() == "python" else "Node.js",
                                "version": match[2], "line": line})
        elif path.name == "requirements.txt":
            match = re.match(r"\s*(fastapi|flask|django|celery|sqlalchemy|uvicorn|gunicorn|psycopg|asyncpg)(?=\s|[<>=!~;\[]|$)", value, re.I)
            if match:
                signals.append((line, f"依存ライブラリ {match[1].lower()}"))
        if path.name in {"Dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"}:
            if re.match(r"\s*(?:CMD\b|ENTRYPOINT\b|command:).*\b(?:gunicorn|uvicorn|celery|hypercorn)\b", value, re.I):
                signals.append((line, "常駐処理"))
            if re.match(r"\s*(?:runtime:\s*nvidia|driver:\s*nvidia|gpus:\s*all)\b", value):
                signals.append((line, "GPU候補"))
        if path.name == "schema.prisma" and re.match(r"\s*model\s+\w+\s*\{", value):
            signals.append((line, "スキーマ"))
    return runtime, signals


def analyze_file(path, data, *, focused=False):
    text = data.decode("utf-8-sig")
    if path.suffix.lower() == ".py":
        processes, omitted = inspect_python(text, focused=focused)
        return processes, [], [], omitted
    if path.suffix.lower() == ".sql":
        return [], [], [(line, tag) for line, _, tags in sql_statements(text) for tag in tags], 0
    runtime, signals = manifest_signals(path, text)
    return [], runtime, signals, 0


def analyze_typescript(parser, path, data, *, focused=False, exclude_browser=True):
    parser.stdin.write(json.dumps({"text": data.decode("utf-8-sig"), "suffix": path.suffix.lower(), "focused": focused,
                                   "exclude_browser": exclude_browser}) + "\n")
    parser.stdin.flush()
    line = parser.stdout.readline()
    if not line:
        raise OSError("TypeScript parser did not return a result")
    result = json.loads(line)
    if result.get("reason"):
        raise ValueError(result["reason"])
    if evidence := result.get("excluded_browser"):
        return [], [], [], 0, evidence
    for process in result["processes"]:
        time = process["time"]
        process["time"] = complexity([tuple(term) for term in time["terms"]], time["category"] == "UNKNOWN")
        process["sql_formula"] = formula(process["events"], "sql")
        process["external_formula"] = formula(process["events"], "external")
    return result["processes"], [], result["signals"], result["omitted"], None


def close_parser(parser):
    if parser.poll() is None:
        parser.kill()
    parser.wait()
    parser.stdin.close()
    parser.stdout.close()


def scan_project(project, source, *, extra_sources=(), max_seconds=MAX_SECONDS, progress=lambda **_values: None, checkpoint=None):
    sources = list(dict.fromkeys([source, *extra_sources]))
    if any(item not in project["sources"] for item in sources):
        raise ValueError("Invalid source directory")
    if "." in sources:
        sources = ["."]
    started = time.monotonic()
    # Record the commit before reading files, so later edits show up as a different revision.
    revision = (snapshot_revision(project["source_snapshot"]) if "source_snapshot" in project
                else directory_revision(project["path"]))
    files, analyzed = [], []
    source_stats, skipped, directories = Counter(), Counter(), Counter()
    outside, excluded_files = {}, {}
    outcomes = {}
    partial = None
    inventory_incomplete = False
    scanned_bytes = records = 0
    focused = False
    omitted_processes = limited_processes = unresolved_registrations = 0
    parser = None
    parser_version = None
    parser_checked = False
    next_checkpoint = started

    def report(status):
        processes, versions, manifest = [], [], []
        languages, skipped_files = Counter(), skipped.copy()
        completed = set()
        for path, found, detected_versions, signals in analyzed:
            completed.add(path)
            processes.extend(found)
            versions.extend(detected_versions)
            manifest.extend(signals)
        processes = [{**item, "id": f"p{index}"} for index, item in enumerate(processes, 1)]
        missing = []
        source_count = source_analysed = 0
        for path in files:
            reason = None if path in completed else outcomes.get(path, status or "analysis_budget")
            if reason and reason.startswith("skip_"):
                skipped_files[reason.removeprefix("skip_")] += 1
                continue
            language = LANGUAGES.get(path.suffix.lower())
            if language:
                languages[language] += 1
                source_count += 1
                source_analysed += not reason
            if reason:
                missing.append({"file": str(path), "reason": reason})
        project_languages = [{"name": name, "files": count} for name, count in sorted(languages.items(), key=lambda item: (-item[1], item[0]))]
        if languages["Python"] and not any(item["name"] == "Python" for item in versions):
            versions.append({"name": "Python", "version": None, "file": next(str(path) for path in files if path.suffix.lower() == ".py"), "line": 1})
        eligible = len(analyzed) + len(missing)
        sql_sites = {(item["file"], event["line"], event.get("column", 0)) for item in processes for event in item["events"]
                     if event["kind"] in {"read", "write", "other"}}
        sql_by_directory = Counter(parent for path in completed if path.suffix.lower() == ".sql"
                                   for parent in path.parents if outside.get(parent) == "outside_scope")
        outside_directories = []
        for path, reason in sorted(outside.items()):
            item = {"path": str(path), "reason": reason}
            if reason == "outside_scope":
                item["analysed_sql_files"] = sql_by_directory[path]
            outside_directories.append(item)
        redacted = directories["excluded"] - sum(reason == "excluded" for reason in outside.values())
        project_summary = {"name": project["name"], "source": sources[0], "source_directories": sources,
                           "primary_language": project_languages[0]["name"] if project_languages else None,
                           "languages": project_languages, "runtime": versions}
        if "source_snapshot" in project:
            project_summary["source_snapshot"] = project["source_snapshot"]
        if revision:
            project_summary["source_revision"] = revision
        if (server_entry := project.get("server_entry")) and any(PurePosixPath(server_entry).is_relative_to(source) for source in sources):
            project_summary["server_entry"] = server_entry
        return {
            "project": project_summary,
            "api_count": sum(len(item["routes"]) for item in processes), "sql_sites": len(sql_sites),
            "processes": processes, "manifest_evidence": manifest, "unanalysed": missing,
            "coverage": {"status": status or ("incomplete" if missing or limited_processes or unresolved_registrations else "complete"),
                         "inventory_incomplete": inventory_incomplete, "analysis_detail": "entry_points" if focused else "full",
                         "omitted_processes": omitted_processes, "limited_processes": limited_processes,
                         "unresolved_http_registrations": unresolved_registrations,
                         "eligible_files": eligible, "analysed_files": len(analyzed), "skipped_files": sum(skipped_files.values()),
                         "source_files": source_count, "analysed_source_files": source_analysed,
                         "skipped_reasons": dict(skipped_files), "excluded_directories": dict(directories),
                         "outside_directories": outside_directories, "redacted_directory_count": redacted,
                         "excluded_files": [{"path": str(path), **evidence}
                                            for path, evidence in sorted(excluded_files.items())],
                         "bytes_read": scanned_bytes + source_stats["probe_bytes"],
                         "analysed_fraction": len(analyzed) / eligible if eligible else None},
            "scan": {"elapsed_ms": round((time.monotonic() - started) * 1000, 2), "budget_seconds": max_seconds,
                     "engine": "Python AST" + (f" / TypeScript {parser_version} AST" if parser_version else ""),
                     "python_version": platform.python_version(),
                     "platform": f"{platform.system()} {platform.release()} {platform.machine()}"},
        }

    root_path = Path(project["path"])
    with directory(None, root_path.parts[1:]) as root, ExitStack() as stack:
        info = os.fstat(root)
        if [info.st_dev, info.st_ino] != project["identity"]:
            raise ValueError("Selected directory changed")
        for selection in sources:
            if selection == ".":
                continue
            relative = PurePosixPath(selection)
            if relative.is_absolute() or any(exclusion_reason(part, is_dir=True) for part in relative.parts):
                raise ValueError("Invalid source directory")
            with directory(root, relative.parts):
                pass
        try:
            with deadline_alarm(max_seconds):
                progress(phase="inventory", found=0, done=0)
                inventory_incomplete = True
                if checkpoint:
                    checkpoint(report("timeout"))
                partial = inventory(root, sources, info.st_dev, started + min(20, max_seconds * 0.25),
                                    files, source_stats, skipped, directories, outside, excluded_files, progress)
                inventory_incomplete = partial is not None
                focused = source_stats["files"] >= FOCUSED_SOURCE_FILES or source_stats["bytes"] >= FOCUSED_SOURCE_BYTES
                byte_budget = MAX_BYTES - source_stats["probe_bytes"]
                files.sort(key=lambda path: (path.name not in MANIFESTS and path.suffix.lower() != ".sql"
                                             and not PRIORITY_PATH.search(str(path)), str(path)))
                if checkpoint:
                    checkpoint(report("timeout"))
                for index, path in enumerate(files):
                    if index % 16 == 0:
                        progress(phase="analysis", found=len(files), done=index)
                    if scanned_bytes >= byte_budget or records >= MAX_RECORDS:
                        partial = "byte_budget" if scanned_bytes >= byte_budget else "analysis_budget"
                        break
                    language = LANGUAGES.get(path.suffix.lower())
                    is_typescript = language in {"TypeScript", "JavaScript"}
                    if language and language != "Python" and not is_typescript:
                        outcomes[path] = "unsupported_language"
                        continue
                    try:
                        if is_typescript and not parser_checked:
                            parser_checked = True
                            try:
                                parser = subprocess.Popen(["node", str(Path(__file__).with_name("typescript.cjs"))],
                                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                                          cwd=Path(__file__).parent, text=True, encoding="utf-8")
                                stack.callback(close_parser, parser)
                                parser_version = json.loads(parser.stdout.readline() or "{}").get("parser")
                            except (OSError, ValueError):
                                parser_version = None
                        if is_typescript and not parser_version:
                            outcomes[path] = "parser_unavailable"
                            continue
                        reason, data = read_file(root, path, info.st_dev, byte_budget - scanned_bytes, max_file_bytes=MAX_FILE_BYTES)
                        scanned_bytes += len(data)
                        if reason:
                            outcomes[path] = reason
                            if reason == "byte_budget":
                                partial = reason
                            continue
                        if is_typescript:
                            found, versions, signals, omitted, browser = analyze_typescript(
                                parser, path, data, focused=focused, exclude_browser=str(path) != project.get("server_entry"))
                            if browser:
                                excluded_files[path] = {"reason": "browser_runtime", "evidence": browser}
                                outcomes[path] = "skip_browser_runtime"
                                continue
                        else:
                            found, versions, signals, omitted = analyze_file(path, data, focused=focused)
                    except OSError:
                        outcomes[path] = "unreadable"
                        continue
                    except (SyntaxError, UnicodeError, ValueError, RecursionError, OverflowError):
                        outcomes[path] = "parse_or_analysis_limit"
                        continue
                    count = len(found) + sum(len(item["events"]) for item in found) + len(signals) + len(versions)
                    if records + count > MAX_RECORDS:
                        outcomes[path] = "analysis_budget"
                        partial = "analysis_budget"
                        continue
                    records += count
                    omitted_processes += omitted
                    limited_processes += sum(item.get("detail_limited", False) for item in found)
                    unresolved_registrations += sum(item.get("unresolved_registration", False) for item in found)
                    file = str(path)
                    # Commit each file as a unit so the timeout report can retain its predecessors.
                    analyzed.append((path, [{**item, "file": file} for item in found],
                                     [{**item, "file": file} for item in versions],
                                     [{"file": file, "line": line, "tag": tag} for line, tag in signals]))
                    if checkpoint and time.monotonic() >= next_checkpoint:
                        checkpoint(report("timeout"))
                        next_checkpoint = time.monotonic() + 1
        except ScanDeadline:
            partial = "timeout"
    return report(partial)


def emit(payload):
    print(json.dumps(payload, separators=(",", ":")), flush=True)


def main():
    command = sys.argv[1]
    try:
        if command in {"pick", "pick-zip"}:
            emit(pick_path(zip_file=command == "pick-zip"))
        elif command == "inspect":
            emit(inspect_project(json.load(sys.stdin)))
        elif command == "inspect-zip":
            body = json.load(sys.stdin)
            emit(inspect_zip(Path(body["archive"]), Path(body["staging"])))
        elif command == "scan":
            body = json.load(sys.stdin)
            project = body["project"]
            if "archive" in body:
                archive = Path(body["archive"])
                staging = Path(body["staging"])
                root = project["root"]  # Selected from the roots validated during import.
                digest, _ = stage_zip(archive, staging, body["sha256"])
                project = inspect_project(staging / root)
                project["name"] = body.get("name") or (archive.stem if root == "." else root)
                project["source_snapshot"] = {**body.get("snapshot", {"kind": "zip"}), "sha256": digest, "root": root}
            result = scan_project(project, body["source"], extra_sources=body.get("extra_sources", []),
                                  progress=lambda **values: emit({"progress": values}),
                                  checkpoint=lambda result: emit({"checkpoint": result}))
            emit({"result": result})
    except ZipProjectError as error:
        emit({"error": str(error)})
    except Exception:
        # Syntax errors and filesystem failures may contain source text or absolute paths.
        sys.exit(1)


if __name__ == "__main__":
    main()
