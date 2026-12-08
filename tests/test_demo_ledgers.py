import json
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

from kakudo.ledger import load_ledger


EXAMPLES = Path(__file__).resolve().parents[1] / "examples"


def test_tolerance_analysis_ledger_passes_cli_validation():
    source = EXAMPLES / "tolerance-analysis" / "ledger.yaml"
    result = subprocess.run(
        [sys.executable, "-m", "kakudo", "ledger", "validate", str(source)],
        text=True,
        capture_output=True,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(("demo", "estimate_id", "value", "output"), [
    ("waste-collection", "E-002", "0.95", lambda data: data["defaults"]["dailyKg"]),
    ("mountain-search", "E-003", "8", lambda data: data["E-003"][1]),
    ("disaster-response", "E-002", "10", lambda data: data["estimates"]["E-002"]["typical"]),
    ("group-testing", "E-002", "0.6", lambda data: data["estimates"]["E-002"]["typical"]),
    ("quality-decomposition", "E-001", "90", lambda data: data["estimates"]["E-001"]["typical"]),
    ("crowd-flow", "E-002", "1.2", lambda data: data["estimates"]["E-002"]["typical"]),
    ("polymer-yield", "E-001", "35", lambda data: data["estimates"]["E-001"]["typical"]),
    ("effort-estimation", "E-005", "2.7", lambda data: data["estimates"]["E-005"]["base"]),
    ("semantic-integration", "E-001", "220", lambda data: data["estimates"]["E-001"]["typical"]),
    ("global-batch-scheduling", "E-002", "0.75", lambda data: data["estimates"]["E-002"]["base"]),
    ("factory-staffing", "E-004", "18000", lambda data: data["estimates"]["E-004"]["typical"]),
])
def test_measurement_updates_demo_default_and_reassesses_the_decision(tmp_path, demo, estimate_id, value, output):
    source = EXAMPLES / demo / "ledger.yaml"
    data = load_ledger(source).model_dump(mode="json")
    original = next(entry for entry in data["entries"] if entry["id"] == estimate_id)
    original["status"] = "replaced"
    common = {"author": "合成検証", "recorded_on": "2026-12-05"}
    data["entries"] += [
        {**common, "id": "F-099", "kind": "fact", "statement": "合成条件を測定した。",
         "evidence": [{"document": "検証記録", "location": "測定値"}],
         "measurement": {"value": value, "unit": original["unit"]}, "replaces": [estimate_id]},
        {**common, "id": "D-099", "kind": "decision", "statement": "旧推定に基づく判断。", "depends_on": [estimate_id]},
    ]
    ledger_path = tmp_path / "ledger.yaml"
    ledger_path.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    target = tmp_path / "result.js"
    result = subprocess.run([sys.executable, str(source.with_name("sync_ledger.py")), "--ledger", str(ledger_path),
                             "--output", str(target)], text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    browser_data = json.loads(target.read_text(encoding="utf-8").split(" = ", 1)[1].split(";\n", 1)[0])
    assert output(browser_data) == float(value)
    decision = next(item for item in load_ledger(ledger_path).reassessments() if item.decision_id == "D-099")
    assert decision.reasons[0].replacement_id == "F-099"
