import asyncio
import json
from pathlib import Path
from shutil import copyfile

import pytest

from kakudo.project_files import inspect_root
from kakudo.development_planning.models import Check
from kakudo.project_store import StoreError, open_store
from kakudo.project_value import EVALUATION_KIND, EVALUATION_VERSION, IMPROVEMENTS_KIND, IMPROVEMENTS_VERSION
from kakudo.project_value.codex import CodexRunner, select_judge
from kakudo.project_value.contracts import Judge, JudgeSelection, Profile, read_artifact
from kakudo.project_value.service import JudgeError, evaluate, improvements


@pytest.fixture
def source(tmp_path, monkeypatch):
    project = tmp_path / "shipment"
    project.mkdir()
    (project / "README.md").write_text("# Shipment\n受付フロー\n", encoding="utf-8")
    docs = project / "docs" / "operations"
    docs.mkdir(parents=True)
    (docs / "receiving.md").write_text("受付・照合の順に記録する。\n", encoding="utf-8")
    fixture = Path(__file__).with_name("fixtures") / "project-value-codex.py"
    executable = tmp_path / "codex"
    copyfile(fixture, executable)
    executable.chmod(0o700)
    monkeypatch.setenv("KAKUDO_PROJECT_VALUE_CODEX", str(executable))
    return project


def run(source, *, judge=None, previous=None, deadline=5):
    return asyncio.run(evaluate(source, Profile(name="Shipment"), judge or select_judge(JudgeSelection()), CodexRunner(deadline),
                                previous=previous))


def save(store, project, kind, result, inputs=(), producer="project-value"):
    return store.save_artifact(project, kind, result.model_dump(mode="json"), producer=producer, inputs=inputs)


def test_shared_store_reopens_evaluation_comparison_and_improvements(source, tmp_path):
    first = run(source)
    assert first.comparison is None
    assert first.schema_version == EVALUATION_VERSION
    assert first.report.overall_score == 70
    assert "受付件数の実績は未確認。" in first.report.not_verified
    assert first.evidence[0].path == "README.md"
    traceability, handover = first.report.dimensions
    assert traceability.label == "受付の追跡可能性"
    assert traceability.evidence == ["docs/operations/receiving.md"]
    assert traceability.metrics[0].value == 2
    assert traceability.metrics[0].unit == "手順"
    assert handover.label == "担当交代時の引き継ぎ"
    assert handover.score is None
    assert handover.metrics[0].value is None
    assert first.judge.model == "fixture-model"
    assert first.activity[-1].phase == "complete"
    (source / "README.md").write_text("Revision two\n", encoding="utf-8")
    second = run(source, previous=first, judge=Judge(model=first.judge.model, mode="reevaluation"))
    assert second.comparison.overall_delta == 6
    assert second.comparison.dimension_deltas == {traceability.key: 6}
    assert second.comparison.observations == ["受付履歴の説明を確認しました。"]
    assert second.evidence[0].sha256 != first.evidence[0].sha256
    changed = run(source, previous=first, judge=Judge(model="alternate"))
    assert changed.comparison.overall_delta is None
    assert changed.comparison.changed_conditions == ["実行モデル"]
    ideas = asyncio.run(improvements(second, [traceability.key], first.judge, CodexRunner(5)))
    assert ideas.schema_version == IMPROVEMENTS_VERSION
    assert ideas.dimension_labels == {traceability.key: traceability.label}
    assert ideas.evaluation_run_id == second.run_id
    assert ideas.ideas[0].acceptance_criteria

    database = tmp_path / "store" / "projects.sqlite3"
    with open_store(database) as store:
        project = store.resolve_source({"kind": "directory", **inspect_root(source)})["id"]
        scan = store.save_artifact(project, "workload_scan", {
            "schema_version": "kakudo.workload-profile.v1", "name": "Shipment", "estimate_status": "analysis_only",
        }, producer="workload-analysis")
        original = save(store, project, EVALUATION_KIND, first)
        reevaluation = save(store, project, EVALUATION_KIND, second, [original["id"]])
        saved = save(store, project, IMPROVEMENTS_KIND, ideas, [reevaluation["id"]])
        idea = ideas.ideas[0]
        check = Check(id="value-acceptance", layer="internal", expected=idea.acceptance_criteria[0],
                      assertions={"result"}, environment="app-test", required=True,
                      source=f"評価 {reevaluation['id']} の改善案 {idea.id}")
        assert check.expected == "一件の試験で受付と確認の時刻が表示される。"
        assert str(idea.id) in check.source
        duplicate = save(store, project, IMPROVEMENTS_KIND, ideas, [reevaluation["id"]])
        assert duplicate["duplicate"] and duplicate["id"] == saved["id"]
        with pytest.raises(StoreError, match="元の評価"):
            save(store, project, IMPROVEMENTS_KIND, ideas, [scan["id"]])
        with pytest.raises(StoreError, match="元の評価"):
            save(store, project, IMPROVEMENTS_KIND, ideas, [original["id"]])
        other = tmp_path / "other"
        other.mkdir()
        unrelated = store.resolve_source({"kind": "directory", **inspect_root(other)})["id"]
        with pytest.raises(StoreError, match="元の評価"):
            save(store, unrelated, IMPROVEMENTS_KIND, ideas, [reevaluation["id"]])
        with pytest.raises(StoreError, match="使った評価"):
            save(store, project, IMPROVEMENTS_KIND, ideas)
        assert save(store, unrelated, IMPROVEMENTS_KIND, ideas, producer="cli")["inputs"] == []
    with open_store(database) as store:
        assert store.get_artifact(reevaluation["id"])["inputs"] == [original["id"]]
        assert store.get_artifact(saved["id"])["inputs"] == [reevaluation["id"]]
        assert store.get_artifact(saved["id"])["payload"] == ideas.model_dump(mode="json")
        assert len(store.list_artifacts(project, "workload_scan")) == 1


@pytest.mark.parametrize(("mode", "detail", "deadline"), [
    ("empty", "契約 JSON", 5), ("unknown-evidence", "読み取っていない資料", 5),
    ("fail", "実行を完了できません", 5), ("hang", "時間内", 0.5),
])
def test_invalid_response_or_interruption_can_be_retried(source, monkeypatch, mode, detail, deadline):
    monkeypatch.setenv("KAKUDO_PROJECT_VALUE_FIXTURE", mode)
    with pytest.raises(JudgeError, match=detail):
        run(source, deadline=deadline)
    monkeypatch.delenv("KAKUDO_PROJECT_VALUE_FIXTURE")
    assert run(source).report.overall_score == 70


def test_requested_files_stay_inside_the_project(source, tmp_path, monkeypatch):
    outside = tmp_path / "notes.md"
    outside.write_text("outside", encoding="utf-8")
    (source / "AGENTS.md").symlink_to(outside)
    (source / ".env").write_text("secret", encoding="utf-8")
    (source / "docs" / "operations" / "signing.pem").write_text("secret", encoding="utf-8")
    (source / "README.md").write_text("Overview\n" * 5000, encoding="utf-8")
    monkeypatch.setenv("KAKUDO_PROJECT_VALUE_FIXTURE", "outside")
    result = run(source)
    evidence = {item.path: item for item in result.evidence}
    assert set(evidence) == {".", "README.md", "docs/operations/receiving.md"}
    assert evidence["README.md"].truncated


def test_comparison_keeps_deltas_only_for_equivalent_axes(source, monkeypatch):
    first = run(source)
    monkeypatch.setenv("KAKUDO_PROJECT_VALUE_FIXTURE", "changed-criterion")
    current = run(source, previous=first)
    assert current.comparison.changed_conditions == ["評価軸または判断基準"]
    assert current.comparison.dimension_deltas == {current.report.dimensions[0].key: 0}
    assert current.comparison.overall_delta is None


def test_legacy_records_can_be_opened_and_reused(source, tmp_path):
    raw = json.loads(Path(__file__).with_name("fixtures").joinpath("project-value-v1.json").read_text(encoding="utf-8"))
    legacy = read_artifact(raw["evaluation"], EVALUATION_KIND)
    ideas = read_artifact(raw["improvements"], IMPROVEMENTS_KIND)
    assert legacy.model_dump(mode="json") == raw["evaluation"]
    assert ideas.model_dump(mode="json") == raw["improvements"]
    updated = run(source, previous=legacy)
    assert updated.comparison.previous_run_id == legacy.run_id
    assert "評価の形式" in updated.comparison.changed_conditions
    assert updated.comparison.overall_delta is None
    generated = asyncio.run(improvements(legacy, ["conceptValue"], updated.judge, CodexRunner(5)))
    assert generated.evaluation_run_id == legacy.run_id
    with open_store(tmp_path / "records" / "projects.sqlite3") as store:
        project = store.resolve_source({"kind": "directory", **inspect_root(source)})["id"]
        record = save(store, project, EVALUATION_KIND, legacy)
        existing = save(store, project, IMPROVEMENTS_KIND, ideas, [record["id"]])
        current = save(store, project, EVALUATION_KIND, updated, [record["id"]])
        assert store.get_artifact(record["id"])["payload"] == raw["evaluation"]
        assert store.get_artifact(existing["id"])["payload"] == raw["improvements"]
        assert store.get_artifact(current["id"])["inputs"] == [record["id"]]
