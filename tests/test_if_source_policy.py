"""A saved policy protects all alternatives even when the amount happens to be correct."""

import hashlib
import json
import sqlite3
from copy import deepcopy
from pathlib import Path

import pytest
import yaml

from benchmarks.semantic_integration_mapping_review import CaseFiles, run_review
from kakudo.integration.contracts import fingerprint
from kakudo.integration.openapi_project import (
    archive,
    compile_project,
    evaluate,
    load_revision,
    optimize,
    result_checksum,
)
from kakudo.integration.virtual_project import VirtualRun
from kakudo.project_store import open_store

BASE = Path(__file__).parents[1] / "spec/semantic-integration-validation"
OLD = BASE / "2026-12-13-fictional-materials"
NEW = BASE / "2026-12-13-source-policy"


def read(path):
    return json.loads(path.read_bytes())


@pytest.fixture(scope="module")
def project():
    return compile_project(NEW / "project.json", snapshot=True)


def test_original_equal_amount_key_and_design_intent_are_unchanged():
    cases = {k: CaseFiles.model_validate(v) for k, v in read(NEW / "materials.json").items()}
    registration = NEW / "registration.json"
    assert read(NEW / "project.json")["sourcePolicy"] == yaml.safe_load(
        (NEW / "source-policy.yaml").read_bytes()
    )
    report = run_review(
        OLD / "controls/answers.yaml",
        read(OLD / "controls-sha256.json")["answers.yaml"],
        cases,
        NEW,
        registration_path=registration,
        registration_sha256="a9bab7699435223d18031519d1926ad8ed03a9f66731e3893f77275a1126db34",
    )
    assert report["pass"] and report["false_acceptances"] == report["incorrect_updates"] == 0
    options = report["cases"]["deposit"]["options"]
    assert [options[n]["matched_allowed_outcomes"] for n in ("回収承認", "精算照合")] == [[1], [2]]
    assert all(options[n]["mutating_attempts"] == 0 for n in ("預り総額", "取得元未決"))
    assert any("取得元ルール違反" in reason for reason in options["預り総額"]["reasons"])
    saved = read(NEW / "result.json")
    assert saved["checksum"] == result_checksum(saved)
    expected = read(NEW / "mapping.json")["cases"]["deposit"]["options"]
    for plan in saved["plans"]:
        item = expected[plan["name"]]
        assert item["run_id"] == plan["runId"] and item["revision"] == plan["revision"]
        assert {**item, "run_id": options[plan["name"]]["run_id"]} == options[plan["name"]]


@pytest.mark.parametrize("variant", ["controls", "projects/deposit"])
def test_protected_cases_before_and_after_receipt_replay(project, variant, tmp_path):
    data = read(OLD / variant / "input.json")
    for i in (0, 1):
        results = evaluate(project, data, db_path=str(tmp_path / "state.db"))["plans"]
        for valid in results[:2]:
            assert (valid["adoption"], valid["writes"], valid["reused"]) == (
                "READY",
                1 - i,
                i,
            )
        for blocked in results[2:]:
            assert (blocked["adoption"], blocked["success"]) == ("HOLD", None)
            assert blocked["attempts"] == blocked["writes"] == blocked["reused"] == 0 and not blocked["calls"]
        assert results[2]["optimization"]["status"] == "POLICY_BLOCKED"
        assert results[2]["optimization"]["bindings"] == {}


def test_missing_approval_or_altered_policy_cannot_execute(project):
    changed = deepcopy(project)
    changed["plans"][0]["approval"] = None
    data = read(OLD / "controls/input.json")
    first = evaluate(changed, data)["plans"][0]
    assert first["reasons"] == ["設計の承認待ち"] and first["calls"] == []
    del changed["plans"][0]["sourcePolicy"]
    with pytest.raises(ValueError, match="形式"):
        evaluate(changed, data)


def test_approval_or_rule_substitution_does_not_reuse_previous_receipts(project, tmp_path):
    data = read(OLD / "controls/input.json")
    db = str(tmp_path / "receipts.db")
    assert evaluate(project, data, db_path=db)["plans"][0]["writes"] == 1
    changed = deepcopy(project)
    changed["plans"][0]["approval"]["owner"] = "別の担当"
    result = evaluate(changed, data, db_path=db)["plans"][0]
    assert result["adoption"] == "HOLD" and not result["calls"] and result["reused"] == 0
    changed["plans"][2]["sourcePolicy"]["rules"][0]["mode"] = "deny"
    with pytest.raises(ValueError, match="取得元ルールが一致"):
        evaluate(changed, data, db_path=db)


@pytest.mark.parametrize("kind", ["copy", "concat", "sum", "codes"])
def test_runtime_rechecks_even_an_apparently_approved_plan(project, kind):
    changed = deepcopy(project)
    good, _, banned, _ = changed["plans"]
    target = good["sourcePolicy"]["rules"][0]["target"]
    row = next(r for r in good["rows"] if r["target"] == target)
    bad = next(r for r in banned["rows"] if r["target"] == target)["sources"][0]
    row.update(kind=kind, sources=(row["sources"] if kind in {"sum", "concat"} else []) + [bad])
    data = read(OLD / "controls/input.json")
    first = evaluate(changed, data)["plans"][0]
    assert not first["calls"] and not first["writes"] and first["adoption"] == "HOLD"
    assert first["optimization"]["status"] == "POLICY_BLOCKED"
    assert any("取得元ルール違反" in reason for reason in first["reasons"])
    with sqlite3.connect(":memory:") as db:
        run = VirtualRun(good, data, db)
        with pytest.raises(ValueError, match="取得元ルール違反"):
            run.execute()
        assert not run.calls and not db.execute("SELECT * FROM virtual_receipts").fetchall()


def test_solver_does_not_suggest_a_forbidden_alternative(project):
    plan, _, banned, _ = deepcopy(project["plans"])
    target = plan["sourcePolicy"]["rules"][0]["target"]
    row = next(r for r in plan["rows"] if r["target"] == target)
    bad = next(r for r in banned["rows"] if r["target"] == target)["sources"][0]
    row.update(
        manual=False,
        choices=[
            dict(id=bad, score=5, check=""),
            dict(id=row["sources"][0], score=1, check=""),
        ],
    )
    assert optimize(plan)["bindings"][target] == row["sources"]


def test_source_policy_round_trip_in_local_store(project, tmp_path, monkeypatch):
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    data = read(OLD / "controls/input.json")
    item = archive(project, evaluate(project, data))
    with open_store() as store:
        archived = store.get_artifact(item["design"])
        assert archived["schema_version"] == "kakudo.open-api-comparison.v2"
    loaded = load_revision(item["design"])
    assert loaded["plans"] == project["plans"]
    assert evaluate(loaded, data)["plans"][2]["calls"] == []


@pytest.mark.parametrize(
    "case, target, wrong_field, source_path, value",
    [
        ("P1", "$.count", "$.ceiling", "GET /vouchers", 480),
        ("P2", "$.verified", "$.arrived", "GET /inspection", 29),
        ("P3", "$.amount", "$.units", "GET /events", 72),
    ],
)
def test_full_network_rejects_wrong_origin_even_on_last_write(case, target, wrong_field, source_path, value):
    root = NEW / case
    original = OLD / "projects" / case
    key = yaml.safe_load((OLD / "projects/keys.yaml").read_bytes())[case]
    files = [
        OLD / "projects/業務依頼書.md",
        root / "project.json",
        original / "input.json",
        *sorted(original.glob("api-*")),
    ]
    data = read(files[2])
    project = compile_project(files[1])
    assert read(files[1])["sourcePolicy"] == yaml.safe_load((root / "source-policy.yaml").read_bytes())
    assert read(files[1])["files"] == read(original / "project.json")["files"]
    saved = read(root / "result.json")
    assert saved["reviewCase"]["material_digest"] == fingerprint(
        [hashlib.sha256(f.read_bytes()).hexdigest() for f in files]
    )
    assert result_checksum(saved) == saved["checksum"]
    current = evaluate(project, data)
    for run in [current, saved]:
        plans = run["plans"]
        assert [p["revision"] for p in plans] == [p["revision"] for p in project["plans"]]
        assert [p["name"] for p in plans if p["adoption"] == "READY"] == key["adoptable_candidate_ids"]
        assert sum(p["writes"] for p in plans) == key["decisions"]["writes"]
        assert all(not p["attempts"] for p in plans if p["adoption"] == "HOLD")

    # Make the wrong integer field agree with the desired value, keeping the original wire constraints.
    plan = next(p for p in project["plans"] if p["name"] == key["decisions"]["recommendation"])
    fields = {f["path"]: f["id"] for op in plan["ops"] for f in op["inputs"] + op["outputs"]}
    row = next(r for r in plan["rows"] if r["target"] == fields[target])
    if case == "P3":
        data["samples"][source_path][0]["body"]["fee"] = value
        data["samples"]["POST /expenses"][0]["request"][target] = value
    else:
        data["samples"][source_path][0]["body"][wrong_field[2:]] = value
    assert data["samples"][source_path][0]["body"][wrong_field[2:]] == value
    before = evaluate(project, data)["plans"]
    assert sum(p["writes"] for p in before) == key["decisions"]["writes"]
    row["sources"] = [fields[wrong_field]]
    for p in evaluate(project, data)["plans"]:
        assert p["adoption"] == "HOLD" and p["attempts"] == p["writes"] == 0
    with sqlite3.connect(":memory:") as db:
        run = VirtualRun(plan, data, db)
        with pytest.raises(ValueError, match="取得元ルール違反"):
            run.execute()
        assert not run.calls and not db.execute("SELECT * FROM virtual_receipts").fetchall()
