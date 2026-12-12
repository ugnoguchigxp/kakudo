from hashlib import sha256
import json
from pathlib import Path
from shutil import copyfile
import subprocess
import sys

import pytest

from kakudo.sdk import (
    DesignInput, MeasurementDraft, diagnose_constraints, evaluate_design, load_constraint_problem, load_design,
    parse_ledger, reassess, record_measurement,
)

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
ORDER = EXAMPLES / "order-shipping"
FILES = ("ledger.yaml", "confirmed-addresses.schema.json", "shipment.schema.json")


def test_file_memory_and_cli_agree_outside_checkout(tmp_path, monkeypatch):
    files = {name: (ORDER / name).read_bytes() for name in FILES}
    memory = DesignInput.from_bytes((ORDER / "comparison.json").read_bytes(), files)
    monkeypatch.chdir(tmp_path)
    report = evaluate_design(memory)
    as_dict = report.to_dict(shared=True)
    cli = subprocess.run(
        [sys.executable, "-m", "kakudo", "design", str(ORDER / "comparison.json"), "--compare", "--format", "shared-json"],
        check=True, capture_output=True, text=True,
    )
    assert as_dict == json.loads(cli.stdout)
    assert as_dict == evaluate_design(load_design(ORDER / "comparison.json")).to_dict(shared=True)
    assert "samples" not in as_dict and all("samples" not in plan for plan in as_dict["comparison"]["plans"])
    as_dict["comparison"]["plans"].clear()
    assert len(report.comparison.comparison.plans) == 3
    assert list(tmp_path.iterdir()) == []

    del files["ledger.yaml"]
    with pytest.raises(ValueError, match="missing design input 'ledger.yaml'"):
        DesignInput.from_bytes((ORDER / "comparison.json").read_bytes(), files)


def test_measurement_replaces_estimate_without_mutating_inputs():
    inputs = load_design(ORDER / "comparison.json")
    original = inputs.ledger
    estimate = next(item for item in original.entries if item.id == "E-007")
    draft = MeasurementDraft.model_validate({
        "schema_version": "kakudo.ledger-measurement.v1", "estimate_id": "E-007",
        "expected": estimate.model_dump(mode="json", include={"low", "typical", "high", "unit", "statement", "basis"}),
        "measurement": {"value": "8", "unit": "時間"},
        "recorded_on": "2026-12-12", "author": "設計担当",
        "evidence": [{"document": "試作記録", "location": "行8"}],
    })
    updated = record_measurement(original, draft)
    assert next(item for item in original.entries if item.id == "E-007").status == "active"
    assert record_measurement(updated, draft) is updated
    assert "D-004" in {item.decision_id for item in reassess(updated)}
    after = evaluate_design(inputs.with_ledger(updated)).comparison
    assert [row["total"] for row in after.comparison.rankings["typical"]] == ["8", "9", "10"]


def test_constraint_diagnosis_uses_same_result_as_cli():
    path = EXAMPLES / "constraint-repair/if-throughput.yaml"
    problem = load_constraint_problem(path)
    report = diagnose_constraints(problem)
    cli = subprocess.run([sys.executable, "-m", "kakudo", "constraint-repair", "check", str(path), "--format", "json"],
                         check=True, capture_output=True, text=True)
    assert report == json.loads(cli.stdout)
    assert report["conflicts"] and report["repair"]


def test_file_backed_schema_evidence_uses_the_resolved_document(tmp_path):
    for name in (*FILES, "comparison.json"):
        copyfile(ORDER / name, tmp_path / name)
    inputs = load_design(ORDER / "comparison.json")
    ledger = inputs.ledger.model_dump(mode="json")
    actual = "confirmed-addresses.schema.json"
    elsewhere = tmp_path / "elsewhere" / "inside"
    elsewhere.mkdir(parents=True)
    (tmp_path / "alias").symlink_to(elsewhere, target_is_directory=True)
    ref = next(entry for entry in ledger["entries"] if entry["id"] == "F-002")["evidence"][0]
    ref.update(document=f"alias/../{actual}", version=f"sha256:{'0' * 64}")
    copyfile(ORDER / actual, elsewhere.parent / actual)
    (tmp_path / "ledger.yaml").write_text(json.dumps(ledger), encoding="utf-8")

    result = evaluate_design(load_design(tmp_path / "comparison.json")).to_dict()
    assert all(item["fact_id"] != "F-002" for item in result.get("schema_versions", []))

    (tmp_path / "selected-schema.json").symlink_to(tmp_path / actual)
    ref["document"] = "selected-schema.json"
    (tmp_path / "ledger.yaml").write_text(json.dumps(ledger), encoding="utf-8")
    updated = evaluate_design(load_design(tmp_path / "comparison.json")).to_dict()
    assert any(item["fact_id"] == "F-002" and item["status"] == "changed" for item in updated["schema_versions"])

    # The selected files can have the same lexical name while resolving to different files.
    manifest_path = tmp_path / "comparison.json"
    manifest = json.loads(manifest_path.read_bytes())
    case = manifest["cases"][manifest["default_case"]]
    other_name = manifest["target"]["file"]
    copyfile(ORDER / actual, elsewhere.parent / other_name)
    descriptor = manifest["sources"][case["source"]]
    ref["document"] = descriptor["file"] = f"alias/../{other_name}"
    ref["version"] = f"sha256:{sha256((ORDER / actual).read_bytes()).hexdigest()}"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    (tmp_path / "ledger.yaml").write_text(json.dumps(ledger), encoding="utf-8")

    checks = evaluate_design(load_design(manifest_path)).to_dict()["schema_versions"]
    assert any(check["fact_id"] == "F-002" and check["status"] == "current" for check in checks)


def test_file_backed_design_checks_new_schema_evidence_after_ledger_update(tmp_path, monkeypatch):
    for name in (*FILES, "comparison.json"):
        copyfile(ORDER / name, tmp_path / name)
    monkeypatch.chdir(tmp_path)
    inputs = load_design("comparison.json")
    original = evaluate_design(inputs).to_dict()
    alias = tmp_path / "schema-evidence.json"
    alias.symlink_to(tmp_path / "confirmed-addresses.schema.json")
    ledger = inputs.ledger.model_dump(mode="json")
    ref = next(entry for entry in ledger["entries"] if entry["id"] == "F-002")["evidence"][0]
    ref.update(document=alias.name, version=f"sha256:{'0' * 64}")
    other = tmp_path / "work"
    other.mkdir()
    monkeypatch.chdir(other)

    updated = inputs.with_ledger(parse_ledger(json.dumps(ledger)))
    alias.unlink()
    result = evaluate_design(updated).to_dict()
    assert any(check["fact_id"] == "F-002" and check["status"] == "changed" for check in result["schema_versions"])
    assert evaluate_design(inputs).to_dict() == original
