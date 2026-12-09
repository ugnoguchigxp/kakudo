import json
import subprocess
import sys
from decimal import Decimal
from pathlib import Path

import yaml

from kakudo.ledger import AcceptedAssumption, Candidate, Constraint, Estimate, Fact, Ledger, load_ledger

ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples/order-shipping/ledger.yaml"


def test_pilot_scores_total_time_and_incorrect_adoptions(tmp_path):
    answer_key = tmp_path / "answer-key.json"
    answer_key.write_text(json.dumps({
        "decisions": {"preferred": "M-001"}, "confirmations": {"contact": "operations"},
        "adoptable_candidate_ids": ["M-001", "M-002"],
    }), encoding="utf-8")
    records = tmp_path / "review-records.json"
    records.write_text(json.dumps([
        {"participant": "A", "method": "manual", "order": 1, "preparation_seconds": 50, "review_seconds": 90,
         "reused_design": False, "answers": {"preferred": "M-003"}, "adopted_candidate_ids": ["M-003", "M-003"]},
        {"participant": "B", "method": "kakudo", "order": 1, "preparation_seconds": 60, "review_seconds": 25,
         "normalization_seconds": 30, "reused_design": False, "answers": {"preferred": "M-001"},
         "adopted_candidate_ids": ["M-001"]},
    ]), encoding="utf-8")

    raw = subprocess.check_output([
        sys.executable, ROOT / "benchmarks/review_order_shipping.py", "--records", records, "--answer-key", answer_key,
    ])
    review = json.loads(raw)["human_review"]
    assert review["status"] == "recorded"
    assert [(run["method"], run["total_seconds"], run["incorrect_adoption_count"]) for run in review["runs"]] == [
        ("manual", 140, 1), ("kakudo", 85, 0),
    ]


def test_order_shipping_ledger_connects_candidates_constraints_and_evidence():
    entries = {item.id: item for item in load_ledger(EXAMPLE).entries}

    order_address = entries["M-001"]
    master_address = entries["M-002"]
    assert isinstance(order_address, Candidate)
    assert isinstance(master_address, Candidate)
    assert order_address.output_fields == master_address.output_fields == ("shipment.destination",)
    assert "Q-001" in master_address.depends_on

    rules = {item.id: item.rule.model_dump(mode="json") for item in entries.values() if isinstance(item, Constraint)}
    assert rules == {
        "C-001": {"type": "required_output", "output_field": "shipment.destination"},
        "C-002": {"type": "input_capacity", "input_field": "order.shipping_address", "capacity": 1},
        "C-003": {"type": "dependency", "candidate_id": "M-002", "required_candidate_id": "M-003"},
        "C-004": {"type": "exclusion", "candidate_ids": ["M-001", "M-002"]},
        "C-005": {"type": "accepted_assumption", "question_id": "Q-001"},
    }
    assumption = entries["C-005"].rule
    assert isinstance(assumption, AcceptedAssumption)
    assert entries[assumption.question_id].status == "active"

    estimate = entries["E-001"]
    observation = entries["F-005"]
    assert isinstance(estimate, Estimate) and estimate.status == "replaced"
    assert isinstance(observation, Fact) and observation.replaces == (estimate.id,)
    assert observation.measurement.unit == estimate.unit == "分/件"
    assert observation.measurement.value == Decimal("0.5") < estimate.low == 2


def test_reassessment_starts_with_observation_and_persists_until_each_decision_is_replaced():
    original = load_ledger(EXAMPLE)
    entries = {item["id"]: item for item in original.model_dump(mode="json")["entries"]}
    before_observation = [
        {**item, "status": "active"} if item["id"] == "E-001" else item
        for item in entries.values()
        if item["id"] not in {"T-001", "F-005"}
    ]
    assert Ledger.model_validate({"entries": before_observation}).reassessments() == ()
    assert [item.decision_id for item in original.reassessments()] == ["D-001", "D-002"]

    entries["D-001"]["status"] = "withdrawn"
    withdrawn = Ledger.model_validate({"entries": list(entries.values())})
    assert [(item.decision_id, item.status) for item in withdrawn.reassessments()] == [
        ("D-001", "withdrawn"), ("D-002", "active"),
    ]

    for old_id, new_id, remaining in [("D-001", "D-004", ["D-002"]), ("D-002", "D-005", [])]:
        entries[old_id]["status"] = "replaced"
        entries[new_id] = {
            **entries[old_id], "id": new_id, "status": "active", "recorded_on": "2026-11-29",
            "statement": "実測値を踏まえ、在庫確認の計測を先に進める。",
            "depends_on": ["F-005"], "replaces": [old_id],
        }
        reviewed = Ledger.model_validate({"entries": list(entries.values())})
        assert [item.decision_id for item in reviewed.reassessments()] == remaining


def run_cli(*args: str | Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, "-m", "kakudo", *map(str, args)], capture_output=True, text=True)


def test_cli_validates_the_example_and_reports_the_expected_paths():
    validated = run_cli("ledger", "validate", EXAMPLE)
    assert (validated.returncode, validated.stderr) == (0, "")
    assert validated.stdout == "台帳を検証しました（42 件）。\n"

    reported = run_cli("ledger", "reassess", EXAMPLE, "--format", "json")
    assert (reported.returncode, reported.stderr) == (0, "")
    expected = {
        "reassessments": [
            {
                "decision_id": "D-001",
                "statement": "配送先の転記を自動化する試作を先に進める。",
                "status": "active",
                "reasons": [{"estimate_id": "E-001", "replacement_id": "F-005", "dependency_path": ["D-001", "E-001"]}],
            },
            {
                "decision_id": "D-002",
                "statement": "日次の削減見込みをもとに、次の開発期間で配送先連携の実装枠を確保する。",
                "status": "active",
                "reasons": [
                    {"estimate_id": "E-001", "replacement_id": "F-005", "dependency_path": ["D-002", "E-003", "E-001"]},
                ],
            },
        ],
    }
    assert reported.stdout == json.dumps(expected, ensure_ascii=False, indent=2) + "\n"

    markdown = run_cli("ledger", "reassess", EXAMPLE)
    assert (markdown.returncode, markdown.stderr) == (0, "")
    assert markdown.stdout == (
        "# 再評価が必要な判断\n\n"
        "- **D-001** 配送先の転記を自動化する試作を先に進める。\n"
        "  - D-001 → E-001。E-001 は F-005 で置換済み。\n"
        "- **D-002** 日次の削減見込みをもとに、次の開発期間で配送先連携の実装枠を確保する。\n"
        "  - D-002 → E-003 → E-001。E-001 は F-005 で置換済み。\n"
    )


def test_cli_returns_validation_errors_on_stderr(tmp_path):
    entries = load_ledger(EXAMPLE).model_dump(mode="json")["entries"]
    entries[0]["depends_on"] = ["D-999"]
    invalid = tmp_path / "invalid.yaml"
    invalid.write_text(yaml.safe_dump({"entries": entries}, allow_unicode=True), encoding="utf-8")

    result = run_cli("ledger", "reassess", invalid, "--format", "json")
    assert result.returncode == 1
    assert result.stdout == ""
    assert "O-001: unknown entry ID D-999" in result.stderr


def test_cli_reports_an_invalid_yaml_date_without_a_traceback(tmp_path):
    invalid = tmp_path / "invalid-date.yaml"
    invalid.write_text(
        "entries:\n"
        "  - id: O-001\n"
        "    kind: objective\n"
        "    author: 設計担当\n"
        "    recorded_on: 2026-02-31\n"
        "    statement: 無効な日付の例\n",
        encoding="utf-8",
    )

    result = run_cli("ledger", "validate", invalid)
    assert result.returncode == 1
    assert result.stdout == ""
    assert str(invalid) in result.stderr
    assert "entries.0.objective.recorded_on" in result.stderr
    assert "expected a valid ISO calendar date" in result.stderr
    assert "Traceback" not in result.stderr



def test_reassess_reports_direct_and_indirect_dependents_of_replaced_facts(tmp_path):
    common = {"author": "検証", "recorded_on": "2026-12-05"}
    evidence = [{"document": "合成仕様", "location": "対象範囲"}]
    entries = [
        {**common, "id": "F-001", "kind": "fact", "statement": "旧条件。", "evidence": evidence, "status": "replaced"},
        {**common, "id": "F-002", "kind": "fact", "statement": "新条件。", "evidence": evidence, "replaces": ["F-001"]},
        {**common, "id": "F-003", "kind": "fact", "statement": "旧条件に基づく記録。", "evidence": evidence,
         "depends_on": ["F-001"]},
        {**common, "id": "D-001", "kind": "decision", "statement": "直接の判断。", "depends_on": ["F-001"]},
        {**common, "id": "D-002", "kind": "decision", "statement": "間接の判断。", "depends_on": ["F-003"]},
    ]
    path = tmp_path / "ledger.yaml"
    path.write_text(yaml.safe_dump({"entries": entries}, allow_unicode=True), encoding="utf-8")
    response = run_cli("ledger", "reassess", path, "--format", "json")
    assert response.returncode == 0, response.stderr
    rows = json.loads(response.stdout)["reassessments"]
    assert [(row["decision_id"], row["reasons"]) for row in rows] == [
        ("D-001", [{"fact_id": "F-001", "replacement_id": "F-002", "dependency_path": ["D-001", "F-001"]}]),
        ("D-002", [{"fact_id": "F-001", "replacement_id": "F-002", "dependency_path": ["D-002", "F-003", "F-001"]}]),
    ]
    assert "D-002 → F-003 → F-001。F-001 は F-002 で置換済み" in run_cli("ledger", "reassess", path).stdout
