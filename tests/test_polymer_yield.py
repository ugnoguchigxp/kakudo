from __future__ import annotations

import importlib.util
from pathlib import Path
import subprocess
import sys

import yaml

from kakudo.ledger import load_ledger

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "examples" / "polymer-yield"


def _load_solver():
    spec = importlib.util.spec_from_file_location("polymer_yield_solver", DEMO / "solver.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["polymer_yield_solver"] = module
    spec.loader.exec_module(module)
    return module


def test_polymer_yield_ledger_valid_and_synced():
    ledger = load_ledger(DEMO / "ledger.yaml")
    assert len(ledger.entries) >= 40
    result = subprocess.run(
        [sys.executable, str(DEMO / "sync_ledger.py"), "--check"],
        text=True,
        capture_output=True,
    )
    assert result.returncode == 0, result.stderr


def test_polymer_yield_ledger_reassessment_on_measured_replacement(tmp_path):
    data = load_ledger(DEMO / "ledger.yaml").model_dump(mode="json")
    e003 = next(e for e in data["entries"] if e["id"] == "E-003")
    e003["status"] = "replaced"
    data["entries"].append(
        {
            "id": "F-099",
            "kind": "fact",
            "author": "テスト実測",
            "recorded_on": "2026-12-05",
            "statement": "実機秤量によりバッチパージ量を 78g と測定した。",
            "evidence": [{"document": "電子天秤ログ", "location": "Batch-01"}],
            "measurement": {"value": "78", "unit": "g"},
            "replaces": ["E-003"],
        }
    )
    p = tmp_path / "ledger.yaml"
    p.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    reassessments = load_ledger(p).reassessments()
    affected = {r.decision_id for r in reassessments}
    assert "D-001" in affected
    assert "D-004" in affected


def test_ortools_sequence_blend_and_spool_solvers():
    solver = _load_solver()

    jobs = [
        {"id": "J1", "stateKey": "PLA:black", "durationMin": 60, "dueMin": 500},
        {"id": "J2", "stateKey": "PLA:white", "durationMin": 60, "dueMin": 500},
        {"id": "J3", "stateKey": "PLA:red", "durationMin": 60, "dueMin": 500},
    ]
    purge_matrix = {
        "PLA:white": {"PLA:red": 25, "PLA:black": 18},
        "PLA:red": {"PLA:white": 65, "PLA:black": 20},
        "PLA:black": {"PLA:white": 105, "PLA:red": 75},
    }
    time_matrix = {
        "PLA:white": {"PLA:red": 4, "PLA:black": 4},
        "PLA:red": {"PLA:white": 8, "PLA:black": 4},
        "PLA:black": {"PLA:white": 12, "PLA:red": 9},
    }
    seq = solver.solve_sequence_cpsat(jobs, purge_matrix, time_matrix, "PLA:white", "PLA:black", True)
    assert seq.feasible is True
    assert seq.order == [2, 1, 0] or seq.total_purge_g <= 90

    blend = solver.solve_blend_lp(
        [
            {"id": "MED", "totalMassG": 200, "allowRecycled": False, "maxFeasibleRatio": 0.5, "virginCostPerKg": 3400},
            {"id": "BOX", "totalMassG": 500, "allowRecycled": True, "maxFeasibleRatio": 0.6, "virginCostPerKg": 2800},
        ],
        recycled_supply_g=400,
    )
    assert blend["feasible"] is True
    med = next(p for p in blend["products"] if p["id"] == "MED")
    box = next(p for p in blend["products"] if p["id"] == "BOX")
    assert med["assignedRatio"] == 0.0
    assert abs(box["recycledUsedG"] - 300.0) < 1e-3

    spool = solver.solve_spool_mip(
        [{"id": "J1", "resin": "PLA", "color": "white", "printerId": "P3", "requiredG": 150}],
        [
            {"id": "S-SMALL", "resin": "PLA", "color": "white", "remainingG": 100},
            {"id": "S-OK", "resin": "PLA", "color": "white", "remainingG": 180},
        ],
        [{"id": "P3", "canMidSwap": False}],
    )
    assert spool["feasible"] is True
    assert spool["assignments"][0]["spools"] == ["S-OK"]
