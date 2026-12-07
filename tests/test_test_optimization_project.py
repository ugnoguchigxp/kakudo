import json
import os
from pathlib import Path
import subprocess
import sys
import textwrap

import pytest

from kakudo.project_files import ScanDeadline
from kakudo.test_optimization.evaluation import replay
from kakudo.test_optimization.planning import plan_project
from kakudo.test_optimization.project import analyze
from kakudo.test_optimization import project as project_module


pytestmark = pytest.mark.skipif(os.name != "posix", reason="Local scanning uses POSIX directory handles")


def put(root, path, source):
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(textwrap.dedent(source).lstrip("\n"), encoding="utf-8")
    return file


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True, stderr=subprocess.DEVNULL).strip()


def snapshot(root):
    return {str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*")
            if path.is_file() and not path.is_symlink()}


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.email", "fixture@example.invalid")
    git(root, "config", "user.name", "Fixture")
    git(root, "config", "commit.gpgsign", "false")
    put(root, "pyproject.toml", "[tool.pytest.ini_options]\npythonpath = ['src']\ntestpaths = ['tests']\n")
    put(root, "src/prices.py", '''
        def total(quantity):
            return quantity * 10
    ''')
    put(root, "src/orders.py", '''
        from prices import total
        def place(quantity):
            return total(quantity)
    ''')
    put(root, "src/account.py", '''
        def label():
            return "account"
    ''')
    put(root, "src/removed.py", "def previously_supported(): return 10\n")
    put(root, "src/reporting.py", "def ready(): return True\n")
    put(root, "tests/test_order.py", '''
        import pytest
        from orders import place

        @pytest.mark.parametrize("qty", [1, 3], ids=["one", "three"])
        def test_total(qty):
            assert place(qty) == 10 * qty
    ''')
    put(root, "tests/test_account.py", '''
        from account import label
        def test_account():
            assert label() == "account"
    ''')
    put(root, "tests/test_unknown.py", '''
        def test_unknown():
            assert True
    ''')
    git(root, "add", "--", ".")
    git(root, "commit", "-qm", "Baseline")
    return root


def test_full_plan_reports_ci_steps_that_need_separate_coverage(repo):
    from kakudo.test_optimization.reports import plan_markdown

    put(repo, ".github/workflows/ci.yml", """
        jobs:
          python:
            steps:
              - run: uv run --locked pytest
          demos:
            steps:
              - run: |
                  npm ci --prefix tests/browser
                  node --test examples/*/*.test.cjs
                  npm test --prefix tests/browser
          other:
            steps:
              - working-directory: other
                run: python -m pytest
    """)
    result = plan_project(repo, mode="full", use_cache=False)
    assert [item["id"] for item in result["execution"]["runners"]] == ["pytest"]
    assert result["execution"]["commands"][0]["argv"] == ["python", "-m", "pytest"]
    scope = result["execution"]["ci_scope"]
    assert scope["status"] == "inspected"
    assert [(item["job"], item["command"], item["collection_in_plan"]) for item in scope["steps"]] == [
        ("python", "pytest", True), ("demos", "node --test", False), ("demos", "npm test", False), ("other", "pytest", False),
    ]
    assert "計画との照合が必要なCIのテスト手順 3件" in plan_markdown(result)


def test_full_plan_does_not_claim_ci_collection_after_shell_changes_directory(repo):
    put(repo, "integration/test_release.py", "def test_release():\n    assert True\n")
    put(repo, ".github/workflows/ci.yml", """
        jobs:
          tests:
            steps:
              - run: pytest
              - run: |
                  cd integration
                  pytest
              - run: cd integration && python -m pytest
    """)
    result = plan_project(repo, mode="full", use_cache=False)
    scope = result["execution"]["ci_scope"]
    assert [(step["step"], step["collection_in_plan"]) for step in scope["steps"]] == [(1, True), (2, False), (3, False)]
    command = [sys.executable, *result["execution"]["commands"][0]["argv"][1:], "--collect-only", "-q"]
    full = subprocess.check_output(command, cwd=repo, text=True)
    integration = subprocess.check_output(command, cwd=repo / "integration", text=True)
    assert "integration/test_release.py::test_release" in integration
    assert "test_release.py" not in full


def test_staged_unstaged_new_deleted_rename_and_cache(repo, tmp_path):
    cache = tmp_path / "cache"
    baseline = git(repo, "rev-parse", "HEAD")
    first = analyze(repo, cache_dir=cache)
    warm = analyze(repo, cache_dir=cache)
    assert first["scan"]["python_parsed"] == 8
    assert warm["scan"]["python_parsed"] == 0
    assert warm["scan"]["cache_hits"] == first["scan"]["analyzed_files"]
    assert warm["scan"]["bytes_read"] == 0

    put(repo, "src/prices.py", "def total(quantity): return 11 * quantity\n")
    git(repo, "add", "--", "src/prices.py")
    put(repo, "src/prices.py", "def total(quantity): return 12 * quantity\n")
    (repo / "src/removed.py").unlink()
    (repo / "src/reporting.py").rename(repo / "src/exports.py")
    put(repo, "src/new_code.py", "def live(): return 'new'\n")
    recorded = snapshot(repo)

    result = plan_project(repo, cache_dir=cache)
    changes = {entry["file"]: entry for entry in result["changes"]}
    assert result["git"]["baseline"] == baseline
    assert result["scan"]["python_parsed"] == 3
    assert changes["src/prices.py"]["staged"] and changes["src/prices.py"]["working_tree"]
    assert [(item["symbol"], item["status"]) for item in changes["src/prices.py"]["symbols"]] == [("total", "modified")]
    assert changes["src/exports.py"]["old_file"] == "src/reporting.py"
    assert changes["src/removed.py"]["status"] == "deleted"
    assert changes["src/removed.py"]["symbols"][0]["status"] == "deleted"
    assert changes["src/new_code.py"]["status"] == "added"
    assert set(result["selection"]["ordered_tests"]) == {
        "tests/test_order.py::test_total[one]", "tests/test_order.py::test_total[three]", "tests/test_unknown.py::test_unknown",
    }
    assert result["omitted"] == {"tests/test_account.py::test_account": "outside_mode_scope"}
    assert {"src/removed.py", "src/new_code.py"} <= set(result["unverified_files"])
    assert snapshot(repo) == recorded


def test_removed_module_still_reaches_its_importing_test(repo):
    put(repo, "tests/test_deleted_import.py", """
        from account import label
        from removed import previously_supported

        def test_removed_import():
            assert label() and previously_supported()
    """)
    git(repo, "add", "--", "tests/test_deleted_import.py")
    git(repo, "commit", "-qm", "Test a second source dependency")
    (repo / "src/removed.py").unlink()

    plan = plan_project(repo, use_cache=False)
    assert "tests/test_deleted_import.py::test_removed_import" in plan["selection"]["ordered_tests"]
    assert "tests/test_account.py::test_account" not in plan["selection"]["ordered_tests"]


def test_common_configuration_preserves_tests_and_collection_change_invalidates(repo, tmp_path):
    cache = tmp_path / "cache"
    analyze(repo, cache_dir=cache)
    put(repo, "pyproject.toml", "[tool.pytest.ini_options]\npythonpath = ['src']\npython_functions = 'test check'\n")
    info = analyze(repo, cache_dir=cache)
    assert info["scan"]["python_parsed"] == info["scan"]["python_files"]
    put(repo, "tests/conftest.py", "def pytest_generate_tests(metafunc): pass\n")
    result = plan_project(repo, cache_dir=cache, mode="quick", budget_seconds=1)
    assert result["full_runner_scope"]
    assert result["pytest"]["argv"] == ["python", "-m", "pytest"]
    assert result["selection"]["over_budget"]
    assert "tests/conftest.py" in result["impact"]["expanded_for"]


def test_large_asset_is_hashed_without_parsing_and_uncertainty_is_reported(repo, tmp_path, monkeypatch):
    asset = "assets/generated.js"
    file = put(repo, asset, "x" * (project_module.MAX_FILE + 1))
    git(repo, "add", "--", asset)
    git(repo, "commit", "-qm", "Large asset")
    cache = tmp_path / "cache"

    cold = plan_project(repo, cache_dir=cache)
    warm = plan_project(repo, cache_dir=cache)
    assert cold["changes"] == warm["changes"] == []
    assert cold["scan"]["unanalysed"] == warm["scan"]["unanalysed"] == [{"file": asset, "reason": "file_size_limit"}]
    assert "unanalysed_files" not in cold["impact"]["expanded_for"]
    assert warm["scan"]["bytes_read"] == 0

    with file.open("r+b") as handle:
        handle.write(b"y")
    modified = plan_project(repo, cache_dir=cache)
    change, = modified["changes"]
    assert (change["file"], change["status"], change["working_tree_unknown"]) == (asset, "modified", False)

    monkeypatch.setattr(project_module, "MAX_BYTES", project_module.MAX_FILE)
    bounded = plan_project(repo, use_cache=False)
    change, = bounded["changes"]
    assert (change["file"], change["status"], change["working_tree"]) == (asset, "unknown", False)
    assert change["working_tree_unknown_reason"] == "byte_budget"
    assert "unanalysed_files" in bounded["impact"]["expanded_for"]


def test_parametrize_changes_and_timeout_metadata(repo, tmp_path, monkeypatch):
    cache = tmp_path / "cache"
    original = repo / "tests/test_order.py"
    initial = plan_project(repo, cache_dir=cache, mode="full")
    one = "tests/test_order.py::test_total[one]"
    three = "tests/test_order.py::test_total[three]"
    assert {one, three} <= initial["tests"].keys()
    put(repo, "collected.txt", f"{one}\n{three}\n")
    original.write_text(original.read_text().replace("[1, 3]", "[1, 2, 4]").replace('["one", "three"]', '["one", "two", "four"]'))
    changed = plan_project(repo, cache_dir=cache, mode="standard", evidence_options={"collection": "collected.txt"})
    assert three not in changed["tests"]
    assert "tests/test_order.py::test_total[four]" in changed["selection"]["ordered_tests"]
    assert changed["evidence"]["stale_collection_entries"] == 2

    parse = project_module.python_structure
    def bounded(data, path, collection, **options):
        if str(path).endswith("test_order.py"):
            raise ScanDeadline
        return parse(data, path, collection, **options)
    monkeypatch.setattr(project_module, "python_structure", bounded)
    partial = plan_project(repo, use_cache=False)
    assert partial["scan"]["status"] == "time_limit"
    assert partial["scan"]["python_parsed"] > 0
    assert partial["full_runner_scope"]
    assert any(entry["file"] == "tests/test_order.py" for entry in partial["scan"]["unanalysed"])


def test_parameterized_autouse_fixture_uses_whole_function_selector(repo, tmp_path):
    put(repo, "tests/conftest.py", '''
        import pytest
        @pytest.fixture(autouse=True, params=["x", "y"])
        def host(request):
            return request.param
    ''')
    result = plan_project(repo, cache_dir=tmp_path / "cache")
    grouped = "tests/test_order.py::test_total"
    assert grouped in result["selection"]["ordered_tests"]
    assert result["tests"][grouped]["identity"] == "function_selector"
    assert not any(id.startswith(grouped + "[") for id in result["tests"])


def test_readonly_sources_and_git_filters(repo, tmp_path):
    source = put(repo, "src/exec_example.py", '''
        from pathlib import Path
        Path(__file__).with_name("did-run").write_text("untrusted side effect")
        def normal():
            return 1
    ''')
    put(repo, ".gitattributes", "*.py filter=canary\n")
    git(repo, "config", "filter.canary.clean", "touch FILTER_EXECUTED; cat")
    put(repo, ".env", "password='secret'\n")
    put(repo, "src/service_credentials.py", "marker = 'credential-canary'\n")
    put(repo, "node_modules/extension/test_binary.py", "raise SystemExit()\n")
    outside = put(tmp_path, "outside.py", "SECRET_TOKEN = 'credential-canary'")
    (repo / "src/link.py").symlink_to(outside)
    os.link(outside, repo / "src/hardlink.py")
    before = snapshot(repo)
    result = plan_project(repo, cache_dir=tmp_path / "cache", mode="standard")
    dumped = json.dumps(result)
    assert source.read_bytes() == before["src/exec_example.py"]
    assert "src/exec_example.py" in dumped
    assert "credential-canary" not in dumped and "service_credentials" not in dumped
    assert "node_modules" not in dumped
    assert not (repo / "src/did-run").exists()
    assert not (repo / "FILTER_EXECUTED").exists()
    assert snapshot(repo) == before


def test_preexisting_coverage_junit_and_history(repo, tmp_path):
    test = "tests/test_order.py::test_total[one]"
    coverage = {"meta": {"timestamp": "2025-01-01T00:00:00Z"}, "files": {
        "src/prices.py": {"executed_lines": [2], "missing_lines": [8], "contexts": {"2": [f"linux|{test}|run"]}},
        "src/account.py": {"executed_lines": [2], "missing_lines": []},
    }}
    put(repo, "coverage.json", json.dumps(coverage))
    put(repo, "junit.xml", '''
        <testsuites><testsuite timestamp="2025-01-02T00:00:00Z">
          <testcase classname="tests.test_order" name="test_total[one]" time="3.25"/>
          <testcase classname="tests.test_account" name="test_account" time="12" />
        </testsuite></testsuites>
    ''')
    put(repo, "test-history.json", json.dumps({"runs": [
        {"nodeid": test, "seconds": 8.0, "outcome": "failed", "recorded_at": "2025-01-03T00:00:00Z"},
    ]}))
    put(repo, "src/prices.py", "def total(quantity): return 12 * quantity\n")
    result = plan_project(repo, cache_dir=tmp_path / "cache", evidence_options={"cutoff": "2025-01-02T10:00:00Z"})
    meta = result["tests"][test]
    assert meta["expected_seconds"] == 3.25
    assert meta["history"] == {"runs": 1, "failures": 0, "latest_outcome": "passed"}
    assert meta["evidence"]["runtime_coverage"] == {"src/prices.py": [2]}
    assert result["coverage"]["historical_executed_lines"] == 2
    assert result["tests"]["tests/test_account.py::test_account"]["evidence"]["runtime_coverage"] == {}
    assert result["evidence"]["issues"] == ["test-history.json: outside_history_cutoff"]
    assert "src/prices.py" in {file["file"] for file in result["changes"] if file["selected_links"]}


def test_guarded_collection_narrows_indirect_uncertainty_and_recovers_when_collection_changes(repo, tmp_path):
    put(repo, "pyproject.toml", """
        [tool.pytest.ini_options]
        pythonpath = ['src']
        testpaths = ['tests']
        addopts = "-m 'not slow'"
        markers = ['slow: slow tests']
    """)
    put(repo, "tests/conftest.py", """
        from importlib import import_module

        def optional_dependency(name):
            return import_module(name)

        def pytest_collection_modifyitems(config, items):
            pass
    """)
    account = put(repo, "tests/test_account.py", f"""
        import pytest
        from account import label

        @pytest.mark.parametrize("expected", ["account"], ids=["{'long' * 190}"])
        def test_account(expected):
            assert label() == expected

        @pytest.mark.slow
        def test_slow():
            raise AssertionError("marker should deselect this")
    """)
    git(repo, "add", "--", ".")
    git(repo, "commit", "-qm", "Collection with a marker, hook and long IDs")
    put(repo, "src/prices.py", "def total(quantity): return 10 * quantity + 0\n")
    cache = tmp_path / "cache"
    before = plan_project(repo, cache_dir=cache, static_impact=True)
    assert before["full_runner_scope"]

    subprocess.run([sys.executable, "-B", "-m", "kakudo", "test-optimization", "collect", str(repo),
                    "--python", sys.executable], check=True, capture_output=True, text=True)
    conservative = plan_project(repo, cache_dir=cache)
    assert conservative["selection"]["all_count"] == conservative["selection"]["selected_count"] == 4

    plan = plan_project(repo, cache_dir=cache, static_impact=True)
    assert plan["selection"]["all_count"] == 4
    assert plan["selection"]["selected_count"] == 3
    assert "tests/test_unknown.py::test_unknown" in plan["selection"]["ordered_tests"]
    omitted, = plan["omitted"]
    assert len(omitted) > 512 and plan["omitted"][omitted] == "indirect_dependency_unknown"
    command, = plan["execution"]["commands"]
    assert command["collection_guard"]
    (repo / command["args_filename"]).write_text(command["args_file"], encoding="utf-8")
    argv = [sys.executable, "-B", *command["argv"][1:], "--", "-q", "-p", "no:cacheprovider"]
    result = subprocess.run(argv, cwd=repo, check=True, capture_output=True, text=True)
    assert "3 passed" in result.stdout and "deselected" in result.stdout

    with account.open("a", encoding="utf-8") as file:
        file.write("\ndef test_new_case():\n    assert False\n")
    stale = subprocess.run(argv, cwd=repo, capture_output=True, text=True)
    assert stale.returncode == 1
    assert "収集結果が計画と異なる" in stale.stdout
    assert "test_new_case" in stale.stdout and "1 failed, 4 passed" in stale.stdout


def test_python_runtime_imports_keep_live_branches(repo, tmp_path):
    path = "src/orders.py"
    put(repo, path, """
        from typing import TYPE_CHECKING as checking
        import typing_extensions as ext
        if checking:
            from account import label
        else:
            from prices import total
        if not ext.TYPE_CHECKING:
            from reporting import ready
        else:
            import removed
        def place(item):
            from shipping import send
            return send(item)
    """)
    cache = tmp_path / "cache"
    imports = analyze(repo, cache_dir=cache)["structures"][path]["imports"]
    assert {module for _, module, _ in imports} == {"typing", "typing_extensions", "prices", "reporting", "shipping"}

    put(repo, "src/typing.py", "TYPE_CHECKING = True\n")
    shadowed = analyze(repo, cache_dir=cache)["structures"][path]["imports"]
    assert {module for _, module, _ in shadowed} == {"typing", "typing_extensions", "account", "prices", "reporting", "shipping"}

    put(repo, path, """
        from typing_extensions import TYPE_CHECKING
        TYPE_CHECKING = True
        if TYPE_CHECKING:
            from account import label
    """)
    imports = analyze(repo, cache_dir=cache)["structures"][path]["imports"]
    assert {module for _, module, _ in imports} == {"typing_extensions", "account"}


def test_runtime_baseline_narrows_only_with_full_run_and_attributed_lines(repo, tmp_path):
    with (repo / "src/account.py").open("a", encoding="utf-8") as source:
        source.write("\nfrom orders import place\n")
    git(repo, "add", "--", ".")
    git(repo, "commit", "-qm", "Account imports orders without calling it")
    revision = git(repo, "rev-parse", "HEAD")
    capture = [sys.executable, "-B", "-m", "kakudo", "test-optimization", "collect", str(repo), "--python", sys.executable]
    subprocess.run(capture, check=True, capture_output=True, text=True)
    subprocess.run([sys.executable, "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", "-o", "junit_family=xunit1",
                    "--junitxml=junit.xml"], cwd=repo, check=True, capture_output=True, text=True)
    changed = "src/prices.py"
    coverage = {"meta": {"show_contexts": True}, "files": {changed: {
        "executed_lines": [1, 2], "missing_lines": [],
        "contexts": {"1": [""], "2": ["tests/test_order.py::test_total[one]|run", "tests/test_order.py::test_total[three]|run"]},
    }}}
    put(repo, "coverage.json", json.dumps(coverage))
    put(repo, changed, "def total(quantity):\n    return quantity * 11\n")
    cache = tmp_path / "cache"
    account = "tests/test_account.py::test_account"
    assert plan_project(repo, cache_dir=cache)["selection"]["selected_count"] == 4
    evidence = {"runtime_baseline": revision}
    plan = plan_project(repo, cache_dir=cache, evidence_options=evidence)
    assert plan["evidence"]["runtime_baseline"]["edited_lines"] == {changed: [2]}
    assert plan["omitted"] == {account: "runtime_baseline_unreached"}
    assert set(plan["selection"]["ordered_tests"]) == {
        "tests/test_order.py::test_total[one]", "tests/test_order.py::test_total[three]", "tests/test_unknown.py::test_unknown",
    }
    assert plan["execution"]["commands"][0]["collection_guard"]

    stale_revision = plan_project(repo, cache_dir=cache, evidence_options={"runtime_baseline": "0" * 40})
    assert stale_revision["evidence"]["runtime_baseline"]["status"] == "revision_unconfirmed"
    assert stale_revision["selection"]["selected_count"] == 4

    xml = (repo / "junit.xml").read_text(encoding="utf-8")
    put(repo, "junit.xml", xml.replace('name="test_account"', 'name="other_test"'))
    mismatch = plan_project(repo, cache_dir=cache, evidence_options=evidence)
    assert mismatch["evidence"]["runtime_baseline"]["status"] == "baseline_suite_unconfirmed"
    assert mismatch["selection"]["selected_count"] == 4
    put(repo, "junit.xml", xml)

    coverage["files"][changed]["contexts"]["2"].append("")
    put(repo, "coverage.json", json.dumps(coverage))
    unattributed = plan_project(repo, cache_dir=cache, evidence_options=evidence)
    assert unattributed["evidence"]["runtime_baseline"]["status"] == "line_contexts_unconfirmed"
    assert unattributed["selection"]["selected_count"] == 4

    put(repo, changed, "def total(quantity=1):\n    return quantity * 11\n")
    signature = plan_project(repo, cache_dir=cache, evidence_options=evidence)
    assert signature["evidence"]["runtime_baseline"]["status"] == "unsupported_changes"
    assert signature["selection"]["selected_count"] == 4

    put(repo, changed, "def total(quantity):\n    return quantity * 11\n")
    coverage["files"][changed]["contexts"]["2"][-1] = "kakudo-collect:tests/test_account.py"
    put(repo, "coverage.json", json.dumps(coverage))
    collection_dependency = plan_project(repo, cache_dir=cache, evidence_options=evidence)
    assert collection_dependency["evidence"]["runtime_baseline"]["collection_files"] == ["tests/test_account.py"]
    assert collection_dependency["selection"]["selected_count"] == 4


def test_short_plan_keeps_required_test_and_reports_scoped_timing(repo):
    test = "tests/test_order.py::test_total[one]"
    moment = "2025-01-02T10:00:00Z"
    put(repo, "test-optimization.json", json.dumps({"tests": {test: {"mandatory": True}}}))
    put(repo, "test-history.json", json.dumps({
        "revision": git(repo, "rev-parse", "HEAD"), "job": "python", "environment": "Linux Python 3.11",
        "runner": "pytest", "cwd": ".",
        "runs": [
            {"nodeid": test, "seconds": 3.5, "outcome": "passed", "recorded_at": moment},
            {"nodeid": test, "seconds": 0.1, "outcome": "failed", "recorded_at": moment, "cwd": "other"},
        ],
        "wall_clock": [
            {"workers": 4, "seconds": 2.75, "recorded_at": moment},
            {"workers": 4, "seconds": 4, "recorded_at": "2025-01-03T10:00:00Z"},
        ],
    }))
    put(repo, "src/prices.py", "def total(quantity): return quantity * 10 + 0\n")
    result = plan_project(repo, mode="optimized", budget_seconds=1, use_cache=False, evidence_options={"cutoff": moment})
    assert test in result["selection"]["ordered_tests"]
    assert result["selection"]["over_budget"]
    assert result["tests"][test]["expected_seconds"] == 3.5
    assert result["evidence"]["unmatched_history_entries"] == 1
    observation, = result["prediction"]["historical_wall_clock"]
    assert (observation["seconds"], observation["workers"], observation["environment"]) == (2.75, 4, "Linux Python 3.11")


def test_cli_plan_is_runnable_on_the_small_fixture(repo, tmp_path):
    put(repo, "src/prices.py", "def total(quantity): return 10 * quantity + 0\n")
    argv = [sys.executable, "-B", "-m", "kakudo", "test-optimization", "plan", str(repo), "--cache-dir", str(tmp_path / "cache")]
    run = subprocess.run(argv, check=True, capture_output=True, text=True)
    plan = json.loads(run.stdout)
    assert plan["pytest"]["argv"][:4] == ["python", "-m", "pytest", "--"]
    run = subprocess.run([sys.executable, "-B", "-m", "pytest", "-p", "no:cacheprovider", "-q", *plan["pytest"]["argv"][3:]],
                         check=True, capture_output=True, text=True, cwd=repo)
    assert "3 passed" in run.stdout
    csv = subprocess.check_output([*argv, "--format", "csv"], text=True)
    assert "selected,1," in csv and "omitted,,tests/test_account.py::test_account" in csv
    md = subprocess.check_output([*argv, "--format", "markdown"], text=True)
    assert "## 未網羅の検証条件" in md


def test_historical_replay_can_measure_missed_defects(repo, tmp_path):
    baseline = git(repo, "rev-parse", "HEAD")
    put(repo, "src/prices.py", "def total(quantity): return 10 * quantity + 1\n")
    git(repo, "commit", "-aqm", "Introduced regression")
    moment = "2025-01-02T10:00:00Z"
    plan = plan_project(repo, cache_dir=tmp_path / "cache", baseline=baseline, mode="standard",
                        evidence_options={"cutoff": moment})
    observations = [{"nodeid": id, "seconds": 2, "outcome": "failed" if defect else "passed",
                     "defects": [defect] if defect else [], "recorded_at": "2025-01-03T00:00:00Z"}
                    for id, defect in [("tests/test_order.py::test_total[one]", "main"),
                                       ("tests/test_order.py::test_total[three]", None),
                                       ("tests/test_unknown.py::test_unknown", None),
                                       ("tests/test_account.py::test_account", "missed")]]
    outcome = replay({"revision": git(repo, "rev-parse", "HEAD"), "as_of": moment, "observations": observations}, {"standard": plan})
    assert outcome["strategies"]["full"]["observed_defect_recall"] == 1
    assert outcome["strategies"]["standard"]["missed_defects"] == ["missed"]
    assert outcome["strategies"]["standard"]["serial_duration_reduction"] == 0.25

    full = plan_project(repo, baseline=baseline, mode="full", use_cache=False, evidence_options={"cutoff": moment})
    observations.append({"nodeid": "browser/flow.test.js", "runner": "node", "cwd": "browser", "seconds": 2,
                         "outcome": "failed", "defects": ["browser"], "recorded_at": "2025-01-03T00:00:00Z"})
    mixed = replay({"revision": git(repo, "rev-parse", "HEAD"), "as_of": moment, "observations": observations},
                   {"pytest_full": full})
    assert mixed["strategies"]["pytest_full"]["missed_defects"] == ["browser"]
    assert mixed["strategies"]["pytest_full"]["missed_failed_tests"] == ["browser/flow.test.js"]
