import importlib
import json
import os
from pathlib import Path
import stat
import time
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import pytest


DEMO = Path(__file__).resolve().parents[1] / "examples" / "workload-analysis"
pytestmark = pytest.mark.skipif(os.name != "posix", reason="Local scanner uses POSIX directory handles")


@pytest.fixture
def scanner(monkeypatch):
    monkeypatch.syspath_prepend(str(DEMO))
    return importlib.import_module("scan")


def write(root, name, text):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def test_scan_sample(scanner):
    root = DEMO / "sample"
    before = {file: file.read_bytes() for file in root.rglob("*") if file.is_file()}
    project = scanner.inspect_project(root)
    assert project["default_source"] == "src"
    result = scanner.scan_project(project, "src")
    processes = {process["name"]: process for process in result["processes"]}
    assert result["coverage"]["status"] == "complete"
    assert result["coverage"]["analysed_files"] == 3
    assert result["coverage"]["skipped_files"] == 1
    assert result["coverage"]["excluded_directories"]["excluded"] == 1
    assert result["project"]["source_directories"] == ["src"]
    assert result["coverage"]["outside_directories"] == [
        {"path": "db", "reason": "outside_scope", "analysed_sql_files": 1},
        {"path": "tests", "reason": "excluded"},
    ]
    expanded = scanner.scan_project(project, "src", extra_sources=("db",))
    assert expanded["project"]["source_directories"] == ["src", "db"]
    assert expanded["coverage"]["outside_directories"] == [{"path": "tests", "reason": "excluded"}]
    assert result["api_count"] == 3
    assert result["sql_sites"] == 4
    assert result["project"]["runtime"][0]["version"] == ">=3.11"
    route = processes["list_items"]
    assert route["sql_formula"] == "1 + n"
    assert route["time"]["expression"] == route["space"]["expression"] == "O(n)"
    assert route["inputs"] == {"n": "items"}
    n_plus_one = next(event for event in route["events"] if "N+1候補" in event["tags"])
    assert (route["file"], n_plus_one["line"], n_plus_one["factors"]) == ("src/api.py", 15, ("n",))
    assert {"ORM", "JOIN", "GROUP BY", "ORDER BY", "ページネーション"} <= set(processes["totals"]["events"][0]["tags"])
    assert processes["exchange_rates"]["external_formula"] == "1"
    assert processes["batch_save"]["kind"] == "batch"
    assert any("トランザクション" in event["tags"] for event in processes["batch_save"]["events"])
    assert processes["compare"]["time"]["expression"] == "O(n×m)"
    assert processes["report"]["time"]["expression"] == "O(n log n)"
    assert processes["mystery"]["time"]["category"] == "UNKNOWN"
    assert any(item == {"file": "db/schema.sql", "line": 3, "tag": "JOIN"} for item in result["manifest_evidence"])
    assert before == {file: file.read_bytes() for file in root.rglob("*") if file.is_file()}


def test_directory_scope_exclusions_and_no_execution(scanner, tmp_path):
    root = tmp_path / "project"
    original = write(root, "app/api.py", '''
from pathlib import Path
Path(__file__).with_name("never-created").write_text("credential-canary")
@router.get("/secret-literal")
def linear(items):
    for item in items:
        pass
''')
    saved = original.read_bytes()
    write(root, "other/ignored.py", "never_inspected = True")
    for name in ("test_sample.py", "sample_test.go", "sample.test.ts", "sample.spec.ts", "requests_credentials.py",
                 "tests/check.py", "test/check.py", "node_modules/index.js", ".venv/private.py", ".git/private.py",
                 "build/generated.py", "dist/generated.py", "venv/private.py", "__pycache__/private.py", ".env"):
        write(root, f"app/{name}", "canary = 'credential-canary'")
    write(root, "app/invalid.py", "def broken syntax")
    write(root, "app/unsupported.go", "package placeholder")
    write(root, "app/disguised.py", "\0binary")
    write(root, "app/credentials-project/key.py", "pass")
    external = write(tmp_path, "outside/foreign.py", '@app.get("/outside")\ndef outside(): pass')
    (root / "app" / "linked.py").symlink_to(external)
    (root / "app" / "linked-directory").symlink_to(external.parent, target_is_directory=True)
    os.link(external, root / "app" / "hardlink.py")

    project = scanner.inspect_project(root)
    assert project["default_source"] == "."
    assert "app" in project["sources"]
    result = scanner.scan_project(project, "app")
    assert result["api_count"] == 1
    assert result["coverage"]["status"] == "incomplete"
    assert result["coverage"]["analysed_files"] == 1
    assert result["coverage"]["skipped_reasons"]["link"] == 2
    assert result["coverage"]["skipped_reasons"]["link_or_special"] == 1
    assert result["coverage"]["skipped_reasons"]["binary"] == 1
    outside = {item["path"]: item["reason"] for item in result["coverage"]["outside_directories"]}
    assert outside["other"] == "outside_scope"
    assert outside["app/node_modules"] == "excluded"
    assert result["coverage"]["redacted_directory_count"] == 1
    assert {item["file"]: item["reason"] for item in result["unanalysed"]} == {
        "app/invalid.py": "parse_or_analysis_limit", "app/unsupported.go": "unsupported_language",
    }
    payload = json.dumps(result)
    assert "foreign.py" not in payload and "credential-canary" not in payload and "secret-literal" not in payload
    assert "ignored.py" not in payload and str(root) not in payload
    assert "credentials-project" not in payload
    assert original.read_bytes() == saved
    assert not (root / "app" / "never-created").exists()


def test_directory_list_marks_incomplete_inventory(scanner, tmp_path, monkeypatch):
    write(tmp_path, "src/api.py", "@app.get('/')\ndef main(): pass")
    write(tmp_path, "services/api.py", "@app.get('/')\ndef other(): pass")
    project = scanner.inspect_project(tmp_path)
    monkeypatch.setattr(scanner, "MAX_ENTRIES", 1)
    result = scanner.scan_project(project, "src")
    assert result["coverage"]["inventory_incomplete"] is True
    assert result["coverage"]["status"] == "inventory_limit"
    assert result["coverage"]["outside_directories"] == []


@pytest.mark.parametrize("name", ["../outside.py", "/absolute.py", "C:/outside.py", "src\\outside.py"])
def test_zip_rejects_unsafe_paths(scanner, tmp_path, name):
    archive_path = tmp_path / "project.zip"
    staging = tmp_path / "staging"
    staging.mkdir()
    with ZipFile(archive_path, "w") as archive:
        archive.writestr("src/api.py", "print('never run')")
        archive.writestr(name, "pass")
    with pytest.raises(scanner.ZipProjectError, match="展開できないパス"):
        scanner.inspect_zip(archive_path, staging)
    assert list(staging.iterdir()) == []
    assert not (tmp_path / "outside.py").exists()


def test_zip_rejects_links_and_conflicting_paths(scanner, tmp_path):
    archive_path = tmp_path / "project.zip"
    staging = tmp_path / "staging"
    staging.mkdir()
    link = ZipInfo("src/link.py")
    link.create_system = 3
    link.external_attr = (stat.S_IFLNK | 0o777) << 16
    with ZipFile(archive_path, "w") as archive:
        archive.writestr(link, "../api.py")
    with pytest.raises(scanner.ZipProjectError, match="リンクまたは特殊ファイル"):
        scanner.inspect_zip(archive_path, staging)

    with ZipFile(archive_path, "w") as archive:
        archive.writestr("src", "pass")
        archive.writestr("src/api.py", "pass")
    with pytest.raises(scanner.ZipProjectError, match="ファイルとディレクトリのパスが重複"):
        scanner.inspect_zip(archive_path, staging)
    assert list(staging.iterdir()) == []


def test_zip_applies_compressed_expanded_and_entry_limits(scanner, tmp_path, monkeypatch):
    archive_path = tmp_path / "project.zip"
    staging = tmp_path / "staging"
    staging.mkdir()
    with ZipFile(archive_path, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("src/api.py", " " * 4096)
    limits = importlib.import_module("zip_project")
    for field, limit, message in [("MAX_ARCHIVE_BYTES", 8, "ZIPファイルは"),
                                  ("MAX_EXPANDED_BYTES", 1024, "ZIPの展開サイズ"),
                                  ("MAX_ENTRIES", 1, "ファイルとディレクトリ")]:
        with monkeypatch.context() as config:
            config.setattr(limits, field, limit)
            with pytest.raises(scanner.ZipProjectError, match=message):
                scanner.inspect_zip(archive_path, staging)
    assert list(staging.iterdir()) == []


def test_timeout_returns_already_analysed_file(scanner, tmp_path, monkeypatch):
    write(tmp_path, "src/api.py", "@app.get('/')\ndef list_items(): return []")
    write(tmp_path, "src/misc.py", "def ignored(): pass")
    analyze_file = scanner.analyze_file

    def wait(path, data):
        if path.name == "misc.py":
            time.sleep(5)
        return analyze_file(path, data)

    monkeypatch.setattr(scanner, "analyze_file", wait)
    result = scanner.scan_project(scanner.inspect_project(tmp_path), "src", max_seconds=0.3)
    assert result["coverage"]["status"] == "timeout"
    assert result["coverage"]["analysed_fraction"] == 0.5
    assert result["api_count"] == 1
    assert result["unanalysed"] == [{"file": "src/misc.py", "reason": "timeout"}]
    assert result["scan"]["elapsed_ms"] < 2000


def test_loop_and_sql_edge_cases(scanner):
    processes = {process["name"]: process for process in scanner.analyze_python('''
def constant(cursor):
    for i in range(3):
        cursor.execute("UPDATE samples SET value = 'SELECT' /* JOIN other */")

def square(items):
    for i in items:
        for j in items:
            pass

def log_work(n):
    while n > 1:
        n //= 2

def dependent(groups):
    for group in groups:
        for member in group.members:
            pass

def branch(cursor, match, query):
    if match:
        cursor.execute(query)

def queryset():
    return list(Record.objects.filter(active=True).order_by("name")[:20])
''')}
    assert processes["constant"]["time"]["expression"] == "O(1)"
    assert processes["constant"]["sql_formula"] == "3"
    assert processes["square"]["time"]["expression"] == "O(n²)"
    assert processes["log_work"]["time"]["expression"] == "O(log n)"
    assert processes["dependent"]["time"]["category"] == "UNKNOWN"
    assert processes["branch"]["sql_formula"] == "0 または 1"
    query = next(event for event in processes["queryset"]["events"] if event["kind"] == "read")
    assert {"ORM", "ORDER BY", "ページネーション"} <= set(query["tags"])


def test_sql_cte_and_quoted_literals(scanner):
    statements = list(scanner.sql_statements("-- SELECT ignored\nWITH tmp AS (SELECT ';' FROM one)\n"
                                            "INSERT INTO two SELECT * FROM tmp;\nSELECT 'JOIN COUNT(x)' FROM two;"))
    assert statements == [(2, "write", ["INSERT"]), (4, "read", ["SELECT"])]


def test_sql_exclusive_paths_early_exit_and_helper(scanner):
    parts = {p["name"]: p for p in scanner.analyze_python('''
def load_items(cursor):
    cursor.execute("SELECT id FROM items")
    return cursor.fetchall()

@app.get("/count")
def count(cursor, flag):
    if flag:
        cursor.execute("SELECT 1")
    else:
        cursor.execute("SELECT 0")

@app.get("/load")
def load(cursor):
    return load_items(cursor)

@app.get("/filter")
def filtered():
    qs = Item.objects.filter(active=True)
    return list(qs)

def first(cursor, rows):
    for row in rows:
        cursor.execute("DELETE FROM work WHERE id=?", (row,))
        break
        cursor.execute("SELECT 1")
''')}
    assert parts["count"]["sql_formula"] == "1"
    assert parts["first"]["sql_formula"] == "min(1, n)"
    assert parts["first"]["time"]["expression"] == "O(1)"
    assert parts["load"]["sql_formula"] == "1"
    assert any(event.get("via_line") and event["kind"] == "read" for event in parts["load"]["events"])
    assert parts["filtered"]["sql_formula"] == "1"


def test_gather_records_shared_parallel_group(scanner):
    [process] = scanner.analyze_python('''
import asyncio
import httpx

async def query():
    return await asyncio.gather(httpx.AsyncClient().get("/one"), httpx.AsyncClient().get("/two"))
''')
    first, second = [event["parallel"][0] for event in process["events"] if event["kind"] == "external"]
    assert first[0] == second[0]
    assert (first[1], second[1]) == (0, 1)
