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

from analysis import analyze_python, complexity, formula, sql_statements

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from kakudo.project_files import ScanDeadline, SECRET_NAME, deadline_alarm, directory, inspect_root, read_file
from zip_project import ZipProjectError, extract_project_zip


MAX_SECONDS = 585
MAX_FILE_BYTES = 256 * 1024
MAX_BYTES = 16 * 1024 * 1024
MAX_ENTRIES = 30_000
MAX_RECORDS = 10_000
MANIFESTS = {"pyproject.toml", "requirements.txt", "package.json", "Dockerfile", "docker-compose.yml",
             "docker-compose.yaml", "compose.yml", "compose.yaml", "schema.prisma"}
LANGUAGES = {".py": "Python", ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
             ".jsx": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript", ".go": "Go",
             ".java": "Java", ".kt": "Kotlin", ".rb": "Ruby", ".rs": "Rust", ".php": "PHP",
             ".cs": "C#", ".c": "C", ".cpp": "C++", ".swift": "Swift"}
EXCLUDED_DIRS = {"tests", "test", "__tests__", "node_modules", "venv", "__pycache__", "dist", "build",
                 "vendor", "coverage", "testdata", "site-packages", "target"}
TEST_FILE = re.compile(r"^test_|(?:_test|\.test|\.spec)\.[^.]+$")
PRIORITY_PATH = re.compile(r"api|route|view|controller|endpoint|model|db|sql|repo|task|worker|batch", re.I)


def sensitive_name(name):
    return SECRET_NAME.search(name) or any(ord(char) < 32 for char in name)


def excluded(name, is_dir=False):
    name = name.casefold()
    return (name.startswith(".") or sensitive_name(name)
            or (name in EXCLUDED_DIRS if is_dir else TEST_FILE.search(name)))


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
                if entry.name not in sources and not excluded(entry.name, True) and entry.is_dir(follow_symlinks=False):
                    sources.append(entry.name)
    return {**project, "sources": sorted(sources), "default_source": "src" if "src" in sources else "."}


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
        projects.append({"root": root, "sources": project["sources"], "default_source": project["default_source"]})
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


def inventory(root, sources, device, until, files, skipped, directories, outside, progress):
    whole_project = sources == ["."]
    primary = deque([()] if whole_project else [(source,) for source in sources])
    remaining = deque([] if whole_project else [()])
    visited = 0
    while primary or remaining:
        parts = (primary or remaining).popleft()
        try:
            with directory(root, parts) as fd, os.scandir(fd) as entries:
                if os.fstat(fd).st_dev != device:
                    directories["cross_device"] += 1
                    outside[PurePosixPath(*parts)] = "cross_device"
                    continue
                for entry in entries:
                    visited += 1
                    if time.monotonic() >= until or visited > MAX_ENTRIES:
                        return "inventory_limit"
                    path = PurePosixPath(*parts, entry.name)
                    if not whole_project and not parts and entry.name in sources:
                        continue  # The selected subtree was queued before the project root.
                    in_scope = whole_project or path.parts[0] in sources
                    if entry.is_symlink():
                        skipped["link"] += 1
                    elif entry.is_dir(follow_symlinks=False):
                        if excluded(entry.name, True):
                            directories["excluded"] += 1
                            if not sensitive_name(entry.name):
                                outside[path] = "excluded"
                        else:
                            if not parts and not in_scope:
                                outside[path] = "outside_scope"
                            (primary if in_scope else remaining).append(path.parts)
                    elif excluded(entry.name):
                        skipped["excluded"] += 1
                    elif not entry.is_file(follow_symlinks=False):
                        skipped["special"] += 1
                    elif path.suffix.lower() == ".sql" or entry.name in MANIFESTS and (not parts or in_scope):
                        files.append(path)
                    elif in_scope and path.suffix.lower() in LANGUAGES:
                        files.append(path)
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


def analyze_file(path, data):
    text = data.decode("utf-8-sig")
    if path.suffix.lower() == ".py":
        return analyze_python(text), [], []
    if path.suffix.lower() == ".sql":
        return [], [], [(line, tag) for line, _, tags in sql_statements(text) for tag in tags]
    runtime, signals = manifest_signals(path, text)
    return [], runtime, signals


def analyze_typescript(parser, path, data):
    parser.stdin.write(json.dumps({"text": data.decode("utf-8-sig"), "suffix": path.suffix.lower()}) + "\n")
    parser.stdin.flush()
    line = parser.stdout.readline()
    if not line:
        raise OSError("TypeScript parser did not return a result")
    result = json.loads(line)
    if result.get("reason"):
        raise ValueError(result["reason"])
    for process in result["processes"]:
        time = process["time"]
        process["time"] = complexity([tuple(term) for term in time["terms"]], time["category"] == "UNKNOWN")
        process["sql_formula"] = formula(process["events"], "sql")
        process["external_formula"] = formula(process["events"], "external")
    return result["processes"], [], result["signals"]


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
    files, analyzed = [], []
    skipped, directories = Counter(), Counter()
    outside = {}
    outcomes = {}
    partial = None
    inventory_incomplete = False
    scanned_bytes = records = 0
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
        sql_by_directory = Counter(path.parts[0] for path in completed if len(path.parts) > 1 and path.suffix.lower() == ".sql")
        outside_directories = []
        for path, reason in sorted(outside.items()):
            item = {"path": str(path), "reason": reason}
            if reason == "outside_scope":
                item["analysed_sql_files"] = sql_by_directory[str(path)]
            outside_directories.append(item)
        redacted = directories["excluded"] - sum(reason == "excluded" for reason in outside.values())
        project_summary = {"name": project["name"], "source": sources[0], "source_directories": sources,
                           "primary_language": project_languages[0]["name"] if project_languages else None,
                           "languages": project_languages, "runtime": versions}
        if "source_snapshot" in project:
            project_summary["source_snapshot"] = project["source_snapshot"]
        return {
            "project": project_summary,
            "api_count": sum(len(item["routes"]) for item in processes), "sql_sites": len(sql_sites),
            "processes": processes, "manifest_evidence": manifest, "unanalysed": missing,
            "coverage": {"status": status or ("incomplete" if missing else "complete"), "inventory_incomplete": inventory_incomplete,
                         "eligible_files": eligible, "analysed_files": len(analyzed), "skipped_files": sum(skipped_files.values()),
                         "source_files": source_count, "analysed_source_files": source_analysed,
                         "skipped_reasons": dict(skipped_files), "excluded_directories": dict(directories),
                         "outside_directories": outside_directories, "redacted_directory_count": redacted, "bytes_read": scanned_bytes,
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
            with directory(root, [selection]):
                pass
        try:
            with deadline_alarm(max_seconds):
                progress(phase="inventory", found=0, done=0)
                inventory_incomplete = True
                if checkpoint:
                    checkpoint(report("timeout"))
                partial = inventory(root, sources, info.st_dev, started + min(20, max_seconds * 0.25),
                                    files, skipped, directories, outside, progress)
                inventory_incomplete = partial is not None
                files.sort(key=lambda path: (path.name not in MANIFESTS and path.suffix.lower() != ".sql"
                                             and not PRIORITY_PATH.search(str(path)), str(path)))
                if checkpoint:
                    checkpoint(report("timeout"))
                for index, path in enumerate(files):
                    if index % 16 == 0:
                        progress(phase="analysis", found=len(files), done=index)
                    if records >= MAX_RECORDS or scanned_bytes >= MAX_BYTES:
                        partial = "analysis_budget"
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
                        reason, data = read_file(root, path, info.st_dev, MAX_BYTES - scanned_bytes, max_file_bytes=MAX_FILE_BYTES)
                        scanned_bytes += len(data)
                        if reason:
                            outcomes[path] = reason
                            continue
                        found, versions, signals = analyze_typescript(parser, path, data) if is_typescript else analyze_file(path, data)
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
