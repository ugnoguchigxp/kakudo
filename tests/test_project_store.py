import json
import multiprocessing
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys

import pytest

from kakudo import project_store
from kakudo.project_files import inspect_root
from kakudo.project_store import StoreError, directory_revision, open_store

pytestmark = pytest.mark.skipif(os.name != "posix", reason="Directory identities use POSIX inode numbers")

ROOT = Path(__file__).resolve().parents[1]
CLI = [sys.executable, "-m", "kakudo"]


def profile(name="api", status="estimated", **extra):
    return {"schema_version": project_store.WORKLOAD_PROFILE, "source": "workload-analysis", "name": name,
            "estimate_status": status, "project": {"name": name}, **extra}


def directory_source(path):
    root = inspect_root(path)
    return {"kind": "directory", "path": root["path"], "identity": root["identity"], "name": root["name"]}


@pytest.fixture
def store_path(tmp_path):
    return tmp_path / "data" / "projects.sqlite3"


@pytest.fixture
def store(store_path):
    with open_store(store_path) as opened:
        yield opened


@pytest.fixture
def project(store, tmp_path):
    folder = tmp_path / "work" / "api"
    folder.mkdir(parents=True)
    return store.resolve_source(directory_source(folder))["id"]


def test_creates_private_file_with_schema(store, store_path):
    assert stat.S_IMODE(store_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(store_path.parent.stat().st_mode) == 0o700
    assert store.db.execute("PRAGMA user_version").fetchone()[0] == project_store.SCHEMA_VERSION
    assert store.db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_default_location_follows_environment(monkeypatch, tmp_path):
    monkeypatch.delenv("KAKUDO_DATA_DIR", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    assert project_store.default_path() == tmp_path / "xdg" / "kakudo" / "projects.sqlite3"
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "custom"))
    assert project_store.default_path() == tmp_path / "custom" / "projects.sqlite3"


def test_rejects_links_and_future_versions(tmp_path):
    target = tmp_path / "real.sqlite3"
    target.write_bytes(b"")
    link = tmp_path / "link.sqlite3"
    link.symlink_to(target)
    with pytest.raises(StoreError):
        with open_store(link):
            pass
    future = tmp_path / "future.sqlite3"
    sqlite3.connect(future).execute("PRAGMA user_version = 99").connection.close()
    with pytest.raises(StoreError):
        with open_store(future):
            pass


def test_migrates_an_empty_file(tmp_path):
    empty = tmp_path / "empty.sqlite3"
    empty.touch(mode=0o600)
    with open_store(empty) as opened:
        assert opened.list_projects() == []


def test_directory_resolution_rules(store, tmp_path):
    first = tmp_path / "work" / "one"
    first.mkdir(parents=True)
    created = store.resolve_source(directory_source(first))
    assert created["matched"] == "new" and created["name"] == "one"
    assert store.resolve_source(directory_source(first)) == {**created, "matched": "existing"}

    # Moving keeps device and inode; the recorded path no longer exists.
    moved = tmp_path / "work" / "moved"
    first.rename(moved)
    assert store.resolve_source(directory_source(moved))["id"] == created["id"]
    assert store.sources(created["id"])[0]["locator"] == str(moved.resolve())

    # Re-cloning at the same path changes the inode but stays the same project.
    moved.rmdir()
    moved.mkdir()
    assert store.resolve_source(directory_source(moved))["id"] == created["id"]

    other = tmp_path / "work" / "other"
    other.mkdir()
    assert store.resolve_source(directory_source(other))["id"] != created["id"]


def test_reused_inode_with_existing_path_is_a_new_project(store, tmp_path):
    folder = tmp_path / "a"
    folder.mkdir()
    first = store.resolve_source(directory_source(folder))
    impostor = tmp_path / "b"
    impostor.mkdir()
    source = {**directory_source(impostor), "identity": inspect_root(folder)["identity"]}
    assert store.resolve_source(source)["id"] != first["id"]


def test_rejects_store_inside_selected_project(tmp_path):
    folder = tmp_path / "project"
    folder.mkdir()
    with open_store(folder / ".kakudo" / "projects.sqlite3") as inner:
        with pytest.raises(StoreError):
            inner.resolve_source(directory_source(folder))


def test_zip_and_github_sources(store):
    zipped = store.resolve_source({"kind": "zip", "sha256": "a" * 64, "name": "api.zip"})
    assert zipped["name"] == "api.zip"
    assert store.resolve_source({"kind": "zip", "sha256": "a" * 64})["id"] == zipped["id"]
    hub = store.resolve_source({"kind": "github", "repository": "octo/api", "name": "octo/api"})
    assert hub["id"] != zipped["id"]
    assert store.resolve_source({"kind": "github", "repository": "octo/api"})["matched"] == "existing"
    for bad in ({"kind": "zip", "sha256": "../x"}, {"kind": "github", "repository": "a/b/c"}, {"kind": "url"}):
        with pytest.raises(StoreError):
            store.resolve_source(bad)


def test_duplicate_payloads_merge_inputs(store, project):
    scan = store.save_artifact(project, "workload_scan", profile(status="analysis_only"), producer="workload-analysis")
    first = store.save_artifact(project, "workload_profile", {"b": 1, **profile()}, producer="workload-analysis")
    reordered = dict(reversed(list({"b": 1, **profile()}.items())))
    second = store.save_artifact(project, "workload_profile", reordered, producer="workload-analysis",
                                 inputs=[scan["id"]], label="ignored")
    assert second["id"] == first["id"] and second["duplicate"]
    assert second["inputs"] == [scan["id"]] and second["label"] is None
    assert len(store.list_artifacts(project)) == 2


def test_duplicate_save_rejects_lineage_cycles(store, project):
    scan = store.save_artifact(project, "workload_scan", profile(status="analysis_only"), producer="workload-analysis")
    derived = store.save_artifact(project, "workload_profile", profile(), producer="workload-analysis",
                                  inputs=[scan["id"]])
    final = store.save_artifact(project, "slo_evaluation", {"schema_version": "kakudo.slo-evaluation.v1"},
                                producer="performance-slo", inputs=[derived["id"]])
    for artifact, kind, payload, loop in ((scan, "workload_scan", profile(status="analysis_only"), derived),
                                          (scan, "workload_scan", profile(status="analysis_only"), final),
                                          (scan, "workload_scan", profile(status="analysis_only"), scan),
                                          (derived, "workload_profile", profile(), derived)):
        with pytest.raises(StoreError, match="循環"):
            store.save_artifact(project, kind, payload, producer="workload-analysis", inputs=[loop["id"]])
        assert store.artifact_meta(artifact["id"])["inputs"] == ([] if artifact is scan else [scan["id"]])
    # A non-cyclic input is still added to the existing result.
    other = store.save_artifact(project, "workload_scan", profile("other", status="analysis_only"),
                                producer="workload-analysis")
    again = store.save_artifact(project, "workload_profile", profile(), producer="workload-analysis",
                                inputs=[other["id"]])
    assert again["duplicate"] and again["inputs"] == sorted([scan["id"], other["id"]])


def test_validates_kind_schema_and_size(store, project, monkeypatch):
    with pytest.raises(StoreError):
        store.save_artifact(project, "unknown", profile(), producer="x")
    with pytest.raises(StoreError):
        store.save_artifact(project, "slo_evaluation", profile(), producer="performance-slo")
    with pytest.raises(StoreError):
        store.save_artifact(project, "workload_profile", profile(), producer="Bad Producer")
    monkeypatch.setattr(project_store, "MAX_PAYLOAD_BYTES", 100)
    with pytest.raises(StoreError):
        store.save_artifact(project, "workload_profile", profile(note="x" * 200), producer="workload-analysis")


def test_records_revision_from_payload(store, project):
    commit = "c" * 40
    meta = store.save_artifact(project, "workload_profile", profile(project={"name": "api", "source_revision": "git:" + commit}),
                               producer="workload-analysis")
    assert meta["source_revision"] == "git:" + commit
    ignored = store.save_artifact(project, "workload_profile", profile(project={"source_revision": "git:nope"}),
                                  producer="workload-analysis")
    assert ignored["source_revision"] is None


def test_inputs_must_belong_to_the_same_project(store, project):
    other = store.create_project("other")["id"]
    foreign = store.save_artifact(other, "workload_profile", profile(), producer="workload-analysis")
    with pytest.raises(StoreError):
        store.save_artifact(project, "slo_evaluation", {"schema_version": "kakudo.slo-evaluation.v1"},
                            producer="performance-slo", inputs=[foreign["id"]])


def test_lineage_protects_inputs_but_forget_removes_everything(store, project):
    base = store.save_artifact(project, "workload_profile", profile(), producer="workload-analysis")
    store.save_artifact(project, "slo_evaluation", {"schema_version": "kakudo.slo-evaluation.v1"},
                        producer="performance-slo", inputs=[base["id"]])
    with pytest.raises(StoreError):
        store.delete_artifact(base["id"])
    with pytest.raises(sqlite3.IntegrityError):
        store.db.execute("DELETE FROM artifacts WHERE id = ?", (base["id"],))
    store.forget_project(project)
    assert store.db.execute("SELECT count(*) FROM artifacts").fetchone()[0] == 0
    assert store.db.execute("SELECT count(*) FROM artifact_inputs").fetchone()[0] == 0


def test_retention_keeps_pinned_and_inputs(store, project):
    pinned = store.save_artifact(project, "workload_profile", profile("p0"), producer="workload-analysis")
    store.set_pinned(pinned["id"], True)
    referenced = store.save_artifact(project, "workload_profile", profile("p1"), producer="workload-analysis")
    store.save_artifact(project, "slo_evaluation", {"schema_version": "kakudo.slo-evaluation.v1"},
                        producer="performance-slo", inputs=[referenced["id"]])
    plain = [store.save_artifact(project, "workload_profile", profile(f"p{index}"), producer="workload-analysis")
             for index in range(2, 23)]
    names = {meta["summary"]["name"] for meta in store.list_artifacts(project, "workload_profile")}
    assert {"p0", "p1"} <= names
    assert plain[0]["summary"]["name"] not in names
    assert plain[-1]["summary"]["name"] in names
    # Twenty newest unpinned results remain, plus the older one another result was derived from.
    assert len(names - {"p0"}) == 21


def test_empty_projects_expire(store, project, tmp_path):
    keep = store.create_project("kept")["id"]
    store.save_artifact(keep, "workload_profile", profile(), producer="workload-analysis")
    old = "2000-01-01T00:00:00.000000+00:00"
    store.db.execute("UPDATE projects SET updated_at = ?", (old,))
    fresh = tmp_path / "fresh"
    fresh.mkdir()
    store.resolve_source(directory_source(fresh))
    ids = {row["id"] for row in store.list_projects(include_empty=True)}
    assert project not in ids and keep in ids


def test_merge_carries_pins_to_the_surviving_copy(store, project):
    target = store.create_project("target")["id"]
    kept = store.save_artifact(target, "workload_profile", profile("same"), producer="workload-analysis")
    moving = store.save_artifact(project, "workload_profile", profile("same"), producer="workload-analysis")
    store.set_pinned(moving["id"], True)
    plain_kept = store.save_artifact(target, "workload_profile", profile("both"), producer="workload-analysis")
    store.set_pinned(plain_kept["id"], True)
    store.save_artifact(project, "workload_profile", profile("both"), producer="workload-analysis")
    unpinned = store.save_artifact(target, "workload_profile", profile("neither"), producer="workload-analysis")
    store.save_artifact(project, "workload_profile", profile("neither"), producer="workload-analysis")
    store.merge_projects(project, target)
    assert store.artifact_meta(kept["id"])["pinned"] is True
    assert store.artifact_meta(plain_kept["id"])["pinned"] is True
    assert store.artifact_meta(unpinned["id"])["pinned"] is False


def test_merge_moves_sources_results_and_lineage(store, project, tmp_path):
    target = store.create_project("target")["id"]
    shared = store.save_artifact(target, "workload_profile", profile("same"), producer="workload-analysis")
    copy = store.save_artifact(project, "workload_profile", profile("same"), producer="workload-analysis")
    evaluation = store.save_artifact(project, "slo_evaluation", {"schema_version": "kakudo.slo-evaluation.v1"},
                                     producer="performance-slo", inputs=[copy["id"]])
    merged = store.merge_projects(project, target)
    assert merged["id"] == target and merged["sources"][0]["kind"] == "directory"
    assert store.artifact_meta(evaluation["id"])["inputs"] == [shared["id"]]
    assert {meta["project_id"] for meta in store.list_artifacts(target)} == {target}
    with pytest.raises(StoreError):
        store.project(project)
    folder = tmp_path / "work" / "api"
    assert store.resolve_source(directory_source(folder))["id"] == target


def _save_many(path, worker):
    with open_store(path) as opened:
        project = opened.find_project(opened.list_projects(include_empty=True)[0]["id"])
        for index in range(100):
            opened.save_artifact(project, "test_plan", {"schema_version": "kakudo.test-plan.v1", "n": f"{worker}-{index}"},
                                 producer="test-optimization")


def test_concurrent_writers(store_path, monkeypatch):
    with open_store(store_path) as opened:
        project = opened.create_project("busy")["id"]
    monkeypatch.setattr(project_store, "KEEP_ARTIFACTS", 1000)
    context = multiprocessing.get_context("fork")
    workers = [context.Process(target=_save_many, args=(store_path, name)) for name in ("a", "b")]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(60)
        assert worker.exitcode == 0
    with open_store(store_path) as opened:
        assert len(opened.list_artifacts(project, limit=500)) == 200


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True, stderr=subprocess.DEVNULL).strip()


def test_revision_uses_hardened_git(store, tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    git(repo, "-c", "user.name=K", "-c", "user.email=k@example.invalid", "commit", "-q", "--allow-empty", "-m", "one")
    marker = tmp_path / "fsmonitor-ran"
    hook = tmp_path / "monitor.sh"
    hook.write_text(f"#!/bin/sh\ntouch {marker}\n")
    hook.chmod(0o755)
    git(repo, "config", "core.fsmonitor", str(hook))
    revision = directory_revision(repo)
    assert revision == "git:" + git(repo, "rev-parse", "HEAD")
    assert not marker.exists()

    project = store.resolve_source(directory_source(repo))["id"]
    saved = store.save_artifact(project, "workload_profile", profile(project={"source_revision": revision}),
                                producer="workload-analysis")
    assert store.revision_status(saved["id"]) == "same"
    git(repo, "-c", "core.fsmonitor=false", "-c", "user.name=K", "-c", "user.email=k@example.invalid",
        "commit", "-q", "--allow-empty", "-m", "two")
    assert store.revision_status(saved["id"]) == "different"
    assert not marker.exists()
    unknown = store.save_artifact(project, "workload_profile", profile("zip", project={"source_revision": "zip:" + "a" * 64}),
                                  producer="workload-analysis")
    assert store.revision_status(unknown["id"]) == "unknown"


def test_test_plan_accepts_planner_reports(store, project):
    head = "f" * 40
    for version in ("kakudo.test-plan.v1", "kakudo.pytest-plan.v1"):
        meta = store.save_artifact(project, "test_plan", {"schema_version": version, "data_kind": "project",
                                                         "git": {"baseline": "e" * 40, "head": head}},
                                   producer="test-optimization")
        assert meta["source_revision"] == "git:" + head


def test_snapshot_revision():
    assert project_store.snapshot_revision({"kind": "github", "commit_sha": "d" * 40, "sha256": "e" * 64}) == "git:" + "d" * 40
    assert project_store.snapshot_revision({"kind": "zip", "sha256": "e" * 64}) == "zip:" + "e" * 64
    assert project_store.snapshot_revision({"kind": "zip", "sha256": "../"}) is None


def run_cli(store_path, *args):
    return subprocess.run([*CLI, "projects", "--store", str(store_path), *args], capture_output=True, text=True, cwd=ROOT)


def test_cli_round_trip(store_path, tmp_path):
    source = tmp_path / "profile.json"
    source.write_text(json.dumps(profile("cli")), encoding="utf-8")
    imported = run_cli(store_path, "import", str(source), "--name", "CLI project")
    assert imported.returncode == 0, imported.stderr
    listed = json.loads(run_cli(store_path, "list", "--format", "json").stdout)["projects"]
    assert listed[0]["name"] == "CLI project"
    artifact = listed[0]["latest"]["workload_profile"]["id"]
    exported = tmp_path / "out.json"
    assert run_cli(store_path, "export", artifact[:8], "-o", str(exported)).returncode == 0
    assert json.loads(exported.read_text(encoding="utf-8")) == profile("cli")
    assert run_cli(store_path, "pin", artifact[:8]).returncode == 0
    assert "ピン留め" in run_cli(store_path, "show", listed[0]["id"][:8]).stdout
    refused = run_cli(store_path, "forget", listed[0]["id"])
    assert refused.returncode == 1 and "--yes" in refused.stderr
    assert run_cli(store_path, "forget", listed[0]["id"], "--yes").returncode == 0
    assert json.loads(run_cli(store_path, "list", "--format", "json").stdout)["projects"] == []


def test_cli_import_failures_create_nothing(store_path, tmp_path):
    def projects():
        return json.loads(run_cli(store_path, "list", "--all", "--format", "json").stdout)["projects"]

    bad = {
        "wrong.json": ('{"schema_version": "nope"}', "schema_version"),
        "broken.json": ("{not json", "projects:"),
        "list.json": ("[1]", "projects:"),
    }
    for name, (text, message) in bad.items():
        file = tmp_path / name
        file.write_text(text, encoding="utf-8")
        failed = run_cli(store_path, "import", str(file), "--name", "Empty")
        assert failed.returncode == 1 and message in failed.stderr and "Traceback" not in failed.stderr, name
    binary = tmp_path / "binary.json"
    binary.write_bytes(b"\xff\xfe\x00{")
    failed = run_cli(store_path, "import", str(binary), "--name", "Empty")
    assert failed.returncode == 1 and failed.stderr.startswith("projects: ") and "Traceback" not in failed.stderr
    kind_mismatch = tmp_path / "ok.json"
    kind_mismatch.write_text(json.dumps(profile("cli")), encoding="utf-8")
    failed = run_cli(store_path, "import", str(kind_mismatch), "--name", "Empty", "--kind", "slo_evaluation")
    assert failed.returncode == 1 and "Traceback" not in failed.stderr
    assert projects() == []
    assert run_cli(store_path, "import", str(kind_mismatch), "--name", "Kept").returncode == 0
    assert [project["name"] for project in projects()] == ["Kept"]


def test_worker_bridge(tmp_path):
    env = {**os.environ, "KAKUDO_DATA_DIR": str(tmp_path / "records")}
    worker = ROOT / "examples" / "shared" / "project-worker.py"

    def call(action, request):
        output = subprocess.run([sys.executable, "-I", "-B", str(worker), action], input=json.dumps(request),
                                capture_output=True, text=True, env=env, check=True).stdout
        return json.loads(output)

    folder = tmp_path / "api"
    folder.mkdir()
    resolved = call("resolve", {"source": directory_source(folder)})["result"]
    saved = call("save", {"project_id": resolved["id"], "kind": "workload_profile", "payload": profile(),
                          "producer": "workload-analysis"})["result"]
    fetched = call("get", {"artifact_id": saved["id"]})["result"]
    assert fetched["payload"] == profile() and fetched["revision_status"] == "unknown"
    assert call("get", {"artifact_id": "missing"}) == {"error": "成果物が見つかりません。", "status": 404}
    assert call("save", {"project_id": resolved["id"]})["status"] == 400
    assert call("list", {})["result"]["projects"][0]["id"] == resolved["id"]
