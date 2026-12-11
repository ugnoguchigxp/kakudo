import asyncio
from pathlib import Path
from shutil import copyfile

import pytest

from kakudo.project_files import inspect_root
from kakudo.development_planning.models import Check
from kakudo.project_store import StoreError, open_store
from kakudo.project_value import EVALUATION_KIND, IMPROVEMENTS_KIND
from kakudo.project_value.codex import CodexRunner, select_judge
from kakudo.project_value.contracts import Judge, JudgeSelection, Profile
from kakudo.project_value.service import JudgeError, evaluate, improvements


@pytest.fixture
def source(tmp_path, monkeypatch):
    project = tmp_path / "shipment"
    project.mkdir()
    (project / "README.md").write_text("# Shipment\n受付フロー\n", encoding="utf-8")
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
    assert first.report.overall_score == 70
    assert "受付件数の実績は未確認。" in first.report.not_verified
    assert first.evidence[0].path == "README.md"
    assert first.judge.model == "fixture-model"
    assert first.activity[-1].phase == "complete"
    (source / "README.md").write_text("Revision two\n", encoding="utf-8")
    second = run(source, previous=first)
    assert second.comparison.overall_delta == 6
    assert second.comparison.dimension_deltas["conceptValue"] == 6
    assert second.evidence[0].sha256 != first.evidence[0].sha256
    changed = run(source, previous=first, judge=Judge(model="alternate"))
    assert changed.comparison.overall_delta is None
    assert changed.comparison.changed_conditions == ["実行モデルまたはモード"]
    ideas = asyncio.run(improvements(second, ["conceptValue"], first.judge, CodexRunner(5)))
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
    ("missing-axis", "欠落または重複", 5), ("fail", "実行を完了できません", 5), ("hang", "時間内", 0.25),
])
def test_invalid_response_or_interruption_can_be_retried(source, monkeypatch, mode, detail, deadline):
    monkeypatch.setenv("KAKUDO_PROJECT_VALUE_FIXTURE", mode)
    with pytest.raises(JudgeError, match=detail):
        run(source, deadline=deadline)
    monkeypatch.delenv("KAKUDO_PROJECT_VALUE_FIXTURE")
    assert run(source).report.overall_score == 70


def test_untrusted_links_are_not_sent_to_judge(source, tmp_path):
    outside = tmp_path / "notes.md"
    outside.write_text("outside", encoding="utf-8")
    (source / "AGENTS.md").symlink_to(outside)
    result = run(source)
    assert "AGENTS.md" not in {item.path for item in result.evidence}
