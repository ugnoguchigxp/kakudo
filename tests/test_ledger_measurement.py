import json
import shutil
import subprocess
import sys
from decimal import Decimal
from pathlib import Path

import pytest

from kakudo.ledger import Fact, load_ledger
from kakudo.ledger_measurement import apply_measurement


EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "order-shipping"


def cli(*args: object) -> str:
    return subprocess.run([sys.executable, "-m", "kakudo", *map(str, args)],
                          check=True, capture_output=True, text=True).stdout


@pytest.fixture
def measurement(tmp_path):
    ledger = load_ledger(EXAMPLE / "ledger.yaml")
    estimate = next(entry for entry in ledger.entries if entry.id == "E-007")
    draft = {
        "schema_version": "kakudo.ledger-measurement.v1",
        "estimate_id": "E-007",
        "expected": estimate.model_dump(mode="json", include={"low", "typical", "high", "unit", "statement", "basis"}),
        "measurement": {"value": 8, "unit": "時間"},
        "recorded_on": "2026-12-07",
        "author": "設計担当",
        "evidence": [{"document": "試作記録", "location": "記録行8"}],
    }
    path = tmp_path / "measurement.json"
    path.write_text(json.dumps(draft, ensure_ascii=False), encoding="utf-8")
    return path


def test_cli_writes_a_reviewable_ledger_and_the_design_can_be_compared_again(tmp_path, measurement):
    for name in ("comparison.json", "confirmed-addresses.schema.json", "shipment.schema.json"):
        shutil.copyfile(EXAMPLE / name, tmp_path / name)
    original = EXAMPLE / "ledger.yaml"
    reviewed = tmp_path / "ledger.yaml"
    reviewed.write_text(cli("ledger", "record-measurement", original, measurement), encoding="utf-8")
    ledger = load_ledger(reviewed)
    actual = next(entry for entry in ledger.entries if isinstance(entry, Fact) and entry.replaces == ("E-007",))
    assert actual.measurement.value == 8
    assert actual.evidence[0].location == "記録行8"
    assert apply_measurement(ledger, measurement) == ledger
    reassessments = json.loads(cli("ledger", "reassess", reviewed, "--format", "json"))["reassessments"]
    review = next(row for row in reassessments if row["decision_id"] == "D-004")
    assert review["reasons"] == [{"estimate_id": "E-007", "replacement_id": actual.id,
                                  "dependency_path": ["D-004", "E-007"]}]
    report = json.loads(cli("design", tmp_path / "comparison.json", "--compare", "--format", "json"))
    assert [(row["plan_id"], row["total"]) for row in report["comparison"]["rankings"]["typical"][:2]] == [
        ("fixed-M-005", "8"), ("optimum", "9"),
    ]


@pytest.mark.parametrize(("field", "new", "message"), [
    ("expected", {"typical": "6"}, "比較時から変わっています"),
    ("measurement", {"unit": "分"}, "同じ単位"),
    ("measurement", {"value": -1}, "0以上"),
])
def test_stale_or_mismatched_measurement_is_rejected(measurement, field, new, message):
    draft = json.loads(measurement.read_text(encoding="utf-8"))
    draft[field].update(new)
    measurement.write_text(json.dumps(draft, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match=message):
        apply_measurement(load_ledger(EXAMPLE / "ledger.yaml"), measurement)


def test_measurement_json_rejects_duplicate_values(measurement):
    draft = measurement.read_text(encoding="utf-8")
    measurement.write_text(draft.replace('"value": 8', '"value": 6, "value": 8', 1), encoding="utf-8")
    with pytest.raises(ValueError, match="duplicated JSON key 'value'"):
        apply_measurement(load_ledger(EXAMPLE / "ledger.yaml"), measurement)


def test_measurement_json_preserves_decimal_precision(measurement):
    value = "8.1234567890123456789"
    draft = measurement.read_text(encoding="utf-8")
    measurement.write_text(draft.replace('"value": 8', f'"value": {value}', 1), encoding="utf-8")
    reviewed = apply_measurement(load_ledger(EXAMPLE / "ledger.yaml"), measurement)
    fact = next(entry for entry in reviewed.entries if isinstance(entry, Fact) and "E-007" in entry.replaces)
    assert fact.measurement.value == Decimal(value)
