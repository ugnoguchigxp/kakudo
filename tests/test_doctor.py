import json
from argparse import Namespace
from pathlib import Path

from kakudo import doctor


def test_diagnosis_is_read_only_and_names_missing_prerequisites(tmp_path, monkeypatch, capsys):
    script = tmp_path / "examples/fermi-estimation/serve.cjs"
    script.parent.mkdir(parents=True)
    script.touch()
    monkeypatch.setattr(doctor, "_demo_script", lambda: script)
    monkeypatch.setattr(doctor, "_installed_node_commands", lambda _state: None)
    monkeypatch.setattr(doctor, "which", lambda _name: "/usr/bin/codex")
    monkeypatch.setattr(doctor, "find_spec", lambda name: None if name in {"sentence_transformers", "sklearn"} else object())
    monkeypatch.setattr("kakudo.integration.retrieval._find_cached_snapshot", lambda _model: (None, None))

    before = set(tmp_path.rglob("*"))
    assert doctor.run(Namespace(format="json")) == 0
    assert set(tmp_path.rglob("*")) == before
    result = json.loads(capsys.readouterr().out)
    assert result["core"]["state"] == result["demo_files"]["state"] == "ready"
    assert result["codex"]["state"] == "unknown"
    for key in ("node", "project_value_ui", "tabulens_ui", "prediction", "ranking", "ruri_model", "ruri", "hybrid"):
        assert result[key]["state"] == "needs_setup"
        assert result[key]["detail"]


def test_ruri_checks_for_model_files(tmp_path: Path, monkeypatch):
    monkeypatch.setattr("kakudo.integration.retrieval._find_cached_snapshot", lambda _model: ("v1", tmp_path))
    (tmp_path / "config.json").write_text("{}", encoding="utf-8")
    (tmp_path / "pytorch_model.bin").write_bytes(b"nonempty")
    assert doctor.diagnose()["ruri_model"]["state"] == "needs_setup"
    (tmp_path / "model.safetensors").write_bytes(b"nonempty")
    assert doctor.diagnose()["ruri_model"]["state"] == "needs_setup"
    (tmp_path / "tokenizer.json").write_text("{}", encoding="utf-8")
    assert doctor.diagnose()["ruri_model"]["state"] == "ready"
