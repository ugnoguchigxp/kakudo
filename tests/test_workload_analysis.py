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


def test_declared_start_selects_server_scope_for_folder_and_zip(scanner, tmp_path):
    entry = "api/application/server.ts"
    root = tmp_path / "service"
    write(root, "package.json", json.dumps({"scripts": {"start": f"node ./{entry}"}}))
    write(root, entry, 'app.get("/health", () => "ok");')
    write(root, "api/render.tsx", 'app.get("/page", () => <p>Server-rendered page</p>);')
    write(root, "src/browser.min.js", 'app.get("/client-route", () => 0);')
    write(root, "shared/render.ts", 'export function renderLabel() { return "label"; }')

    project = scanner.inspect_project(root)
    assert project["default_source"] == "api"
    assert project["server_entry"] == entry
    scan = scanner.scan_project(project, project["default_source"], extra_sources=("shared",))
    assert scan["project"]["source_directories"] == ["api", "shared"]
    assert scan["project"]["server_entry"] == entry
    assert scan["coverage"]["analysed_source_files"] == 3
    assert scan["api_count"] == 2
    assert {item["file"] for item in scan["processes"] if item["routes"]} == {entry, "api/render.tsx"}
    assert {"path": "src", "reason": "outside_scope", "analysed_sql_files": 0} in scan["coverage"]["outside_directories"]
    assert scanner.scan_project(project, ".")["api_count"] == 3

    archive = tmp_path / "service.zip"
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as handle:
        for path in root.rglob("*"):
            if path.is_file():
                handle.write(path, path.relative_to(tmp_path))
    staging = tmp_path / "staged"
    staging.mkdir()
    layout = scanner.inspect_zip(archive, staging)
    expanded = next(item for item in layout["roots"] if item["root"] == layout["default_root"])
    assert expanded["default_source"] == "api"
    assert expanded["server_entry"] == entry


def write_workspace_startup(root):
    write(root, "package.json", json.dumps({"workspaces": ["apps/*"], "scripts": {
        "start": "npm run start:api", "start:api": "npm run start --workspace=@fixture/api",
    }}))
    write(root, "apps/api/package.json", json.dumps({"name": "@fixture/api", "type": "module", "scripts": {
        "start": "node dist/index.cjs",
        "build": "tsup src/server/index.ts --out-dir dist --format cjs --target node24 --external dependency && "
                 "tsup src/operations/refresh.ts src/operations/reset.ts --out-dir dist --format cjs",
    }}))
    write(root, "apps/api/src/server/index.ts", 'app.get("/health", () => "ok");')
    write(root, "apps/api/src/operations/refresh.ts", "export function refresh() { return true; }")
    write(root, "apps/api/src/operations/reset.ts", "export function reset() { return true; }")
    write(root, "src/browser.js", 'app.get("/client-route", () => 0);')


def test_indirect_workspace_start_selects_source_scope_and_skips_runtime_execution(scanner, tmp_path):
    root = tmp_path / "workspace"
    write_workspace_startup(root)
    write(root, "apps/api/dist/index.cjs", 'require("node:fs").writeFileSync("started", "unexpected");')
    write(root, "apps/api/schema/seed.sql", "SELECT 1;")
    write(root, "apps/frontend/package.json", '{"name":"@fixture/frontend"}')
    write(root, "apps/frontend/src/browser.js", 'app.get("/frontend-route", () => 0);')

    project = scanner.inspect_project(root)
    source = "apps/api/src"
    entry = f"{source}/server/index.ts"
    assert project["default_source"] == source
    assert project["server_entry"] == entry
    scan = scanner.scan_project(project, source)
    assert scan["project"]["source_directories"] == [source]
    assert scan["project"]["server_entry"] == entry
    assert scan["coverage"]["analysed_source_files"] == 3
    assert scan["api_count"] == 1
    outside = scan["coverage"]["outside_directories"]
    assert {"path": "apps/frontend", "reason": "outside_scope", "analysed_sql_files": 0} in outside
    assert {"path": "apps/api/schema", "reason": "outside_scope", "analysed_sql_files": 1} in outside
    assert {"path": "apps/api/dist", "reason": "build_output"} in outside
    assert all(item["path"] not in {"apps", "apps/api"} for item in outside)
    assert {item["file"] for item in scan["processes"] if item["routes"]} == {entry}
    assert scanner.scan_project(project, source, extra_sources=("apps",))["api_count"] == 2
    assert not list(root.rglob("started"))

    archive = tmp_path / "workspace.zip"
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as handle:
        for path in root.rglob("*"):
            if path.is_file():
                handle.write(path, path.relative_to(tmp_path))
    staging = tmp_path / "staged"
    staging.mkdir()
    layout = scanner.inspect_zip(archive, staging)
    expanded = next(item for item in layout["roots"] if item["root"] == layout["default_root"])
    assert expanded["default_source"] == source
    assert expanded["server_entry"] == entry


@pytest.mark.parametrize("start", ["npm run repeat", "npm run start --workspace=@fixture/missing",
                                  "npm run start --workspace=../outside", "npm run start:api && npm run start:api"])
def test_unresolved_workspace_start_keeps_existing_scope(scanner, tmp_path, start):
    write_workspace_startup(tmp_path)
    package = tmp_path / "package.json"
    manifest = json.loads(package.read_text())
    manifest["scripts"].update(start=start, repeat="npm run start")
    package.write_text(json.dumps(manifest))
    project = scanner.inspect_project(tmp_path)
    assert project["default_source"] == "src"
    assert "server_entry" not in project


def test_workspace_output_must_resolve_to_one_source(scanner, tmp_path):
    write_workspace_startup(tmp_path)
    write(tmp_path, "apps/api/src/other/index.ts", 'app.get("/other", () => "other");')
    package = tmp_path / "apps/api/package.json"
    manifest = json.loads(package.read_text())
    manifest["scripts"]["build"] += " && tsup src/other/index.ts --out-dir dist --format cjs"
    package.write_text(json.dumps(manifest))
    project = scanner.inspect_project(tmp_path)
    assert project["default_source"] == "src"
    assert "server_entry" not in project


def test_nested_scope_does_not_follow_a_workspace_symlink(scanner, tmp_path):
    write_workspace_startup(tmp_path)
    project = scanner.inspect_project(tmp_path)
    assert project["default_source"] == "apps/api/src"
    original = tmp_path / "apps/api"
    original.rename(tmp_path / "moved")
    original.symlink_to(tmp_path / "moved", target_is_directory=True)
    with pytest.raises(OSError):
        scanner.scan_project(project, project["default_source"])


@pytest.mark.parametrize("command", ["vite", "node web/server.js", "bun api/missing.ts", "node api/../src/client.js",
                                     "node api/server.js && node src/client.js"])
def test_uncertain_start_keeps_existing_scope_selection(scanner, tmp_path, command):
    write(tmp_path, "package.json", json.dumps({"scripts": {"start": command}}))
    for name in ("src/client.js", "api/server.js", "web/server.js"):
        write(tmp_path, name, "export const marker = true;")
    project = scanner.inspect_project(tmp_path)
    assert project["default_source"] == "src"
    assert "server_entry" not in project


def test_browser_mounts_are_excluded_but_server_rendering_and_shared_exports_are_analysed(scanner, tmp_path):
    import_client = 'import { createRoot } from "react-dom/client";\n'
    mount = 'createRoot(document.getElementById("app")!).render(<main />);'
    write(tmp_path, "package.json", '{"scripts":{"start":"bun api/server.ts"}}')
    write(tmp_path, "api/server.ts", 'app.get("/health", () => "ok");')
    write(tmp_path, "api/browser.tsx", 'import ReactDOM from "react-dom/client";\n'
          'const container = document.querySelector("#app");\n'
          'if (!container) throw new Error("missing");\nReactDOM.createRoot(container).render(<main />);')
    write(tmp_path, "api/embed.tsx", import_client + 'export type Mode = "browser";\n'
          f'export function mount() {{ {mount} setInterval(refresh, 1000); }}')
    write(tmp_path, "api/render.tsx", import_client + 'import { renderToString } from "react-dom/server";\n'
          f'export function mount() {{ {mount} }}\napp.get("/page", () => renderToString(<main />));')
    write(tmp_path, "api/shared.tsx", import_client + f'export function mount() {{ {mount} }}\n'
          'export function format(value: string) { return value.trim(); }')
    write(tmp_path, "api/guarded.tsx", import_client + f'export function mount() {{\n'
          f'if (typeof document === "undefined") return "server";\n{mount}\n}}')
    write(tmp_path, "api/route-and-mount.tsx", import_client + f'{mount}\n'
          'function handler() { return "ok"; }\napp.get("/another", handler);')

    result = scanner.scan_project(scanner.inspect_project(tmp_path), "api")
    coverage = result["coverage"]
    assert coverage["status"] == "complete"
    assert coverage["source_files"] == coverage["analysed_source_files"] == 5
    assert coverage["skipped_reasons"] == {"browser_runtime": 2}
    assert coverage["excluded_files"] == [{"path": path, "reason": "browser_runtime", "evidence": "react-dom/client のDOMマウント"}
                                          for path in ("api/browser.tsx", "api/embed.tsx")]
    assert {item["file"] for item in result["processes"]} == {
        "api/server.ts", "api/render.tsx", "api/shared.tsx", "api/guarded.tsx", "api/route-and-mount.tsx",
    }
    assert result["api_count"] == 2
    assert result["unanalysed"] == []


def test_hono_chained_handlers_are_detected_as_http(scanner, tmp_path):
    write(tmp_path, "api/routes.ts", '''
import { Hono as RouteGroup } from "hono";
export function createRoutes() {
    return new RouteGroup()
        .use("*", async (context, next) => await next())
        .get("/items", () => db.query("SELECT 1").get())
        .post("/items", auth, (context) => context.json({ok: true}));
}
new BrowserClient().get("/local", () => "client");
''')
    result = scanner.scan_project(scanner.inspect_project(tmp_path), "api")
    endpoints = {route["method"]: item for item in result["processes"] for route in item["routes"]}
    assert result["api_count"] == 2
    assert set(endpoints) == {"GET", "POST"}
    assert endpoints["GET"]["sql_formula"] == "1"
    assert result["unanalysed"] == []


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


def test_default_artifact_exclusion_prunes_subtrees_and_records_reasons(scanner, tmp_path):
    outputs = {
        "artifacts": "artifact_output",
        "dist-web": "build_output",
        "playwright-report": "verification_output",
        "src/BUILD": "build_output",
        "src/verification-reports": "verification_output",
        "test-results": "verification_output",
    }
    route = '@app.get("/items")\ndef items(): pass\n'
    write(tmp_path, "src/api.py", route)
    write(tmp_path, "src/artifacts-client/api.py", route)
    for path in outputs:
        write(tmp_path, f"{path}/nested/api.py", route)
        write(tmp_path, f"{path}/nested/schema.sql", "SELECT * FROM items JOIN types ON items.type = types.id;")

    project = scanner.inspect_project(tmp_path)
    assert project["sources"] == [".", "src"]
    for source in (".", "src"):
        result = scanner.scan_project(project, source)
        coverage = result["coverage"]
        assert coverage["status"] == "complete"
        assert coverage["analysed_files"] == coverage["source_files"] == 2
        assert coverage["excluded_directories"] == {"artifact_output": 1, "build_output": 2, "verification_output": 3}
        assert coverage["outside_directories"] == [{"path": path, "reason": reason} for path, reason in sorted(outputs.items())]
        assert coverage["redacted_directory_count"] == 0
        assert result["api_count"] == 2
        assert result["manifest_evidence"] == []
        assert result["unanalysed"] == []

    output_project = scanner.inspect_project(tmp_path / "dist-web")
    assert scanner.scan_project(output_project, ".")["api_count"] == 1


def test_only_verified_minified_distribution_is_excluded(scanner, tmp_path, monkeypatch):
    filename = "live2dcubismcore.min.js"
    banner = '/*! Live2D Cubism Core | Live2D Inc. | "Redistributable Code" | https://www.live2d.com/eula/example */\n'
    route = 'app.get("/items", () => 1);\n'
    ordinary = {
        "web/public/local.min.js": '/*! @license Copyright User Project */\n' + route,
        f"web/public/custom/{filename}": banner.replace('"Redistributable Code"', 'Development Build') + route,
        f"web/static/extended/{filename}": route + banner,
        f"src/{filename}": banner + route,
    }
    for path, content in ordinary.items():
        write(tmp_path, path, content)
    distribution = f"web/public/live2d/{filename}"
    write(tmp_path, distribution, banner + " " * scanner.MAX_FILE_BYTES + route)
    monkeypatch.setattr(scanner, "FOCUSED_SOURCE_FILES", len(ordinary) + 1)

    result = scanner.scan_project(scanner.inspect_project(tmp_path), ".")
    coverage = result["coverage"]
    assert coverage["status"] == "complete"
    assert coverage["analysis_detail"] == "full"
    assert coverage["analysed_source_files"] == coverage["source_files"] == len(ordinary)
    assert coverage["skipped_reasons"] == {"third_party_minified": 1}
    assert coverage["excluded_files"] == [{"path": distribution, "reason": "third_party_minified",
                                           "distribution": "Live2D Cubism Core"}]
    assert coverage["bytes_read"] < scanner.MAX_FILE_BYTES
    assert {item["file"] for item in result["processes"] if item["routes"]} == set(ordinary)
    assert result["unanalysed"] == []


def test_jsdelivr_header_identifies_different_distributions_and_preserves_app_scripts(scanner, tmp_path):
    def banner(origin, generator="Minified by jsDelivr using Terser v5.39.0."):
        return f"/**\n * {generator}\n * Original file: {origin}\n * https://www.jsdelivr.com/using-sri-with-dynamic-files\n */\n"

    route = 'app.get("/items", () => 1);\n'
    lodash = "/npm/lodash-es@4.17.21/flatten.js"
    vue = "/npm/vue@3.5.13/dist/vue.global.prod.js"
    commit = "a" * 40
    github = f"/gh/example/library@{commit}/dist/module.js"
    distributions = {
        "web/public/flatten.min.js": (banner(lodash), "lodash-es@4.17.21", "/npm/lodash-es@4.17.21/flatten.min.js"),
        "web/public/module.min.js": (banner(github).replace("/**\n * ", "/*! ", 1),
                                     f"example/library@{commit}", f"/gh/example/library@{commit}/dist/module.min.js"),
        "web/static/vue.global.prod.min.js": (
            banner(vue, "Skipped minification because the original files appears to be already minified."),
            "vue@3.5.13", "/npm/vue@3.5.13/dist/vue.global.prod.min.js",
        ),
    }
    ordinary = {
        "web/public/app.min.js": "/*! @license Example App v1.2.3 | Copyright App Team | MIT */\n" + route,
        "web/public/combined.min.js": banner(lodash) + route,
        "web/public/manual/flatten.min.js": ('/*! Copyright App Team. Original library https://cdn.jsdelivr.net' +
                                             lodash + ' */\n' + route),
        "web/public/latest/flatten.min.js": banner(lodash.replace("4.17.21", "latest")) + route,
        "web/public/ambiguous/flatten.min.js": banner(lodash + "\n * Original file: " + vue) + route,
        "src/flatten.min.js": banner(lodash) + route,
    }
    for file, (header, _, _) in distributions.items():
        write(tmp_path, file, header + route)
    for file, content in ordinary.items():
        write(tmp_path, file, content)

    result = scanner.scan_project(scanner.inspect_project(tmp_path), ".")
    coverage = result["coverage"]
    assert coverage["status"] == "complete"
    assert coverage["analysed_source_files"] == coverage["source_files"] == len(ordinary)
    assert coverage["skipped_reasons"] == {"third_party_minified": len(distributions)}
    assert coverage["excluded_files"] == [
        {"path": file, "reason": "third_party_minified", "distribution": name, "source": f"https://cdn.jsdelivr.net{source}"}
        for file, (_, name, source) in sorted(distributions.items())
    ]
    assert {item["file"] for item in result["processes"] if item["routes"]} == set(ordinary)
    assert result["unanalysed"] == []


def test_large_scope_keeps_late_entry_points_and_file_local_helpers(scanner, tmp_path, monkeypatch):
    monkeypatch.setattr(scanner, "FOCUSED_SOURCE_FILES", 2)
    write(tmp_path, "src/a_library.py", "def helper(): return sorted([])\n")
    write(tmp_path, "src/z_catalog.py", '''
def lookup(cursor, ids):
    for item in ids:
        cursor.execute("SELECT id FROM products")

@app.get("/products")
def products(cursor, ids):
    lookup(cursor, ids)

def batch_refresh():
    pass

def consume():
    server.serve_forever()
''')
    result = scanner.scan_project(scanner.inspect_project(tmp_path), "src")
    coverage = result["coverage"]
    processes = {item["name"]: item for item in result["processes"]}
    assert coverage["status"] == "complete"
    assert coverage["analysis_detail"] == "entry_points"
    assert coverage["analysed_source_files"] == coverage["source_files"] == 2
    assert coverage["omitted_processes"] == 2
    assert set(processes) == {"products", "batch_refresh", "consume"}
    assert processes["products"]["sql_formula"] == "n"
    assert processes["batch_refresh"]["kind"] == "batch"
    assert processes["consume"]["kind"] == "worker"


def test_one_large_handler_does_not_discard_the_other_routes(scanner, tmp_path, monkeypatch):
    monkeypatch.setattr(importlib.import_module("analysis"), "MAX_PROCESS_EVENTS", 4)
    write(tmp_path, "src/catalog.py", '@app.get("/large")\ndef large():\n' + "    unknown_call()\n" * 5 + '''
@app.get("/small")
def small(cursor):
    return cursor.execute("SELECT id FROM products").fetchall()
''')
    result = scanner.scan_project(scanner.inspect_project(tmp_path), "src")
    processes = {item["name"]: item for item in result["processes"]}
    assert result["api_count"] == 2
    assert result["coverage"]["status"] == "incomplete"
    assert result["coverage"]["limited_processes"] == 1
    assert processes["large"]["detail_limited"] is True
    assert processes["large"]["sql_formula"] == "UNKNOWN"
    assert processes["small"]["sql_formula"] == "1"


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

    def wait(path, data, *, focused=False):
        if path.name == "misc.py":
            time.sleep(5)
        return analyze_file(path, data, focused=focused)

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
