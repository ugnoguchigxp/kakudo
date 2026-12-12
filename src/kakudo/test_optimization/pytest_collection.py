"""Capture and apply pytest collection in the target project's Python environment."""

import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
import tempfile


SCHEMA = "kakudo.pytest-collection.v1"
SELECTION_ENV = "KAKUDO_PYTEST_SELECTION"
COVERAGE_ENV = "KAKUDO_PYTEST_COLLECTION_CONTEXTS"
COLLECTION_CONTEXT = "kakudo-collect:"


def collection_digest(nodeids):
    payload = json.dumps(sorted(nodeids), ensure_ascii=True, separators=(",", ":"))
    return sha256(payload.encode("ascii")).hexdigest()


class CollectionRecorder:
    def __init__(self):
        self.nodeids = []

    def pytest_collection_finish(self, session):
        self.nodeids = [item.nodeid for item in session.items]


def register_coverage_contexts(config, pytest):
    from coverage import Coverage  # pyright: ignore[reportMissingImports]  # coverage is the target project's dependency

    class CollectionCoverage:
        active = ""

        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def pytest_make_collect_report(self, collector):
            coverage = Coverage.current()
            path = collector.path
            root = config.invocation_params.dir
            if coverage is None or not isinstance(collector, pytest.Module) or not path.is_relative_to(root):
                return (yield)
            previous = self.active
            self.active = COLLECTION_CONTEXT + path.relative_to(root).as_posix()
            coverage.switch_context(self.active)
            try:
                return (yield)
            finally:
                self.active = previous
                coverage.switch_context(previous)

    config.pluginmanager.register(CollectionCoverage(), "kakudo-test-collection-coverage")


def pytest_configure(config):
    """Install the runner-side check in pytest and its local xdist workers."""
    import pytest

    if os.environ.get(COVERAGE_ENV):
        register_coverage_contexts(config, pytest)
    selection = os.environ.get(SELECTION_ENV)
    if selection is None:
        return

    expected, path = json.loads(selection)
    wanted = set(Path(path).read_text(encoding="utf-8").splitlines())
    if not wanted or "" in wanted:
        raise pytest.UsageError("Kakudo の選定リストにテスト ID がありません。")

    class Selection:
        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def pytest_collection_modifyitems(self, config, items):
            result = yield
            observed = [item.nodeid for item in items]
            if collection_digest(observed) != expected or not wanted.issubset(observed):
                config.issue_config_time_warning(
                    pytest.PytestWarning("pytest の収集結果が計画と異なるため、この実行では収集した全テストを実行します。"),
                    stacklevel=2,
                )
                return result
            retained, deselected = [], []
            for item in items:
                (retained if item.nodeid in wanted else deselected).append(item)
            if deselected:
                config.hook.pytest_deselected(items=deselected)
                items[:] = retained
            return result

    config.pluginmanager.register(Selection(), "kakudo-test-selection")


def capture(pytest, output, options):
    recorder = CollectionRecorder()
    status = pytest.main(["--collect-only", "-qq", *options], plugins=[recorder])
    if status != pytest.ExitCode.OK:
        return status
    if not recorder.nodeids or len(recorder.nodeids) != len(set(recorder.nodeids)):
        print("空または重複した pytest の収集結果は保存できません。", file=sys.stderr)
        return pytest.ExitCode.USAGE_ERROR
    report = {
        "schema_version": SCHEMA, "directory": str(Path.cwd().resolve()),
        "recorded_at": datetime.now(timezone.utc).isoformat(), "pytest_version": pytest.__version__,
        "nodeids": recorder.nodeids, "digest": collection_digest(recorder.nodeids),
    }
    output = output.resolve()
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=output.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(report, file, ensure_ascii=True)
            file.close()
            temporary.replace(output)
        finally:
            temporary.unlink(missing_ok=True)
    print(f"pytest の収集結果 {len(recorder.nodeids):,} 件を {output} に保存しました。")
    return status


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_subparsers(dest="action", required=True)
    collect = actions.add_parser("collect")
    collect.add_argument("output", type=Path)
    actions.add_parser("record")
    run = actions.add_parser("run")
    run.add_argument("digest")
    run.add_argument("selection", type=Path)
    arguments = sys.argv[1:]
    try:
        separator = arguments.index("--")
    except ValueError:
        separator = len(arguments)
    args = parser.parse_args(arguments[:separator])
    options = arguments[separator + 1:]

    # Match python -m pytest's project import path when the launcher lives elsewhere.
    sys.path.insert(0, str(Path.cwd()))
    import pytest

    if args.action == "collect":
        return capture(pytest, args.output, options)
    if args.action == "record":
        os.environ[COVERAGE_ENV] = "1"
    else:
        os.environ[SELECTION_ENV] = json.dumps([args.digest, str(args.selection.resolve(strict=True))])
    plugin_path = str(Path(__file__).resolve().parent)
    sys.path.insert(0, plugin_path)
    os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, [plugin_path, os.environ.get("PYTHONPATH")]))
    return pytest.main(["-p", "pytest_collection", *options])


if __name__ == "__main__":
    sys.exit(main())
