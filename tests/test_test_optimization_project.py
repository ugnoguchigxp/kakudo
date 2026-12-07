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
    def bounded(data, path, collection):
        if str(path).endswith("test_order.py"):
            raise ScanDeadline
        return parse(data, path, collection)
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
