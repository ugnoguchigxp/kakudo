import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from kakudo.design import run_design
from kakudo.design_markdown import render_markdown
from kakudo.design_report import build_report
from kakudo.mapping.jsonio import load_json

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/order-shipping"
DESIGN = EXAMPLE / "design.json"
EXPECTED = load_json(EXAMPLE / "expected.json")
REPORT_HASHES = load_json(EXAMPLE / "report-sha256.json")


def save_json(path, document):
    path.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@pytest.fixture
def example_copy(tmp_path):
    for name in ("design.json", "ledger.yaml", "orders.openapi.yaml", "shipment.schema.json"):
        shutil.copyfile(EXAMPLE / name, tmp_path / name)
    return tmp_path / "design.json"


def test_case_rejects_expressions_that_do_not_match_the_ledger_candidate(example_copy):
    design = load_json(example_copy)
    design["candidates"]["M-001"]["outputs"]["shipment.destination"]["field"] = "customer.address"
    save_json(example_copy, design)

    with pytest.raises(ValueError, match="M-001: expression inputs and outputs must match the ledger candidate"):
        run_design(example_copy)


def test_audit_reports_a_model_constraint_without_a_ledger_id_and_the_reverse(example_copy):
    path = example_copy.with_name("shipment.schema.json")
    schema = load_json(path)
    schema["required"] = ["shipment.customer_id"]
    save_json(path, schema)

    report = build_report(run_design(example_copy))
    audit = report["constraint_audit"]
    assert report["solve"]["status"] == "optimal"
    assert report["adoption"] == "review_required"
    assert any(row["subjects"] == ("shipment.customer_id",) and row["status"] == "missing_ledger_basis"
               for row in audit["model"])
    assert any(row["id"] == "C-001" and row["status"] == "not_applied" for row in audit["ledger"])


def test_exclusion_is_traced_when_both_candidates_are_available(example_copy):
    design = load_json(example_copy)
    design["cases"]["address-present"]["candidates"].append("M-002")
    save_json(example_copy, design)

    report = build_report(run_design(example_copy))
    constraints = report["constraint_audit"]["model"]
    assert any(row["kind"] == "exclusion" and row["ledger_ids"] == ["C-004"] for row in constraints)
    if report["adoption"] == "adoptable":
        assert report["samples"][0]["result"]["output"]["shipment.destination"] == "合成ギフト配送先"
    else:
        assert report["adoption"] == "partial"
        assert "M-002" in report["selected_candidate_ids"]


def test_closing_question_does_not_make_a_mapping_approved_without_updated_basis(example_copy):
    ledger_path = example_copy.with_name("ledger.yaml")
    ledger = ledger_path.read_text(encoding="utf-8").replace("    kind: question\n", "    kind: question\n    status: replaced\n")
    ledger_path.write_text(ledger + """
  - id: F-008
    kind: fact
    author: 出荷業務責任者
    recorded_on: 2026-11-29
    statement: 注文別配送先が空欄のときは、マスタ住所への代入を認めない。
    evidence:
      - document: 合成出荷手順書
        location: 配送先が空欄の場合
    replaces: [Q-001]
""", encoding="utf-8")

    report = build_report(run_design(example_copy, "missing-evidence"))
    assert report["adoption"] == "partial"
    assert "Q-001" in report["stale_basis_ids"]
    assert report["confirmations"][0]["status"] == "replaced"
    assert any(row["id"] == "C-005" and row["status"] == "not_applied" for row in report["constraint_audit"]["ledger"])


def test_report_distinguishes_a_selection_without_proven_optimality(example_copy):
    design = load_json(example_copy)
    design["cases"]["address-present"]["verify_ms"] = 0
    save_json(example_copy, design)

    report = build_report(run_design(example_copy))
    assert report["solve"]["search_status"] == "optimal"
    assert report["solve"]["status"] == "feasible" and report["solve"]["proof"]["status"] == "UNKNOWN"
    assert "**求解状態** 実行可能。" in render_markdown(report)


def run_cli(*args, cwd=None):
    return subprocess.run([sys.executable, "-m", "kakudo", "design", str(DESIGN), *args], capture_output=True, cwd=cwd)


@pytest.mark.parametrize("case_id", EXPECTED)
def test_order_shipping_cli_matches_the_expected_case_and_both_report_formats(case_id):
    json_result = run_cli("--case", case_id, "--format", "json")
    markdown = run_cli("--case", case_id)
    assert (json_result.returncode, json_result.stderr) == (0, b"")
    assert (markdown.returncode, markdown.stderr) == (0, b"")
    report = json.loads(json_result.stdout)
    sample = report["samples"][0]["result"]["output"]["shipment.destination"] if report["samples"] else None
    assert {
        "adoption": report["adoption"], "status": report["solve"]["status"], "proof": report["solve"]["proof"]["status"],
        "score": report["solve"]["score"], "selected_candidate_ids": report["selected_candidate_ids"],
        "candidate_shortages": [item["field"] for item in report["candidate_shortages"]],
        "meaning_unconfirmed": [item["candidate_id"] for item in report["meaning_unconfirmed"]],
        "destination": sample,
    } == EXPECTED[case_id]
    assert hashlib.sha256(json_result.stdout).hexdigest() == REPORT_HASHES[case_id]["json"]
    assert hashlib.sha256(markdown.stdout).hexdigest() == REPORT_HASHES[case_id]["markdown"]


def test_report_text_gives_the_decision_maker_the_answer_and_follow_up(tmp_path):
    first = run_cli(cwd=tmp_path)
    second = run_cli(cwd=tmp_path)
    assert first.returncode == second.returncode == 0
    assert first.stdout == second.stdout
    text = first.stdout.decode("utf-8")
    assert "注文別配送先が入っている受注を自動連携の対象にするか決めてください" in text
    assert "この対象範囲で採用可能です（`M-001`、`M-003`）" in text
    assert "出荷業務責任者に「注文別配送先が空の場合、どの注文で取引先マスタの住所を配送先にしてよいか」" in text
    assert "その注文で照合用の取引先 ID も送れると分かれば、自動連携の対象を見直せます" in text
    assert "標準 3 時間（1.5〜5 時間）" in text


def test_cli_reports_unknown_case_with_available_choices():
    result = run_cli("--case", "typo", "--format", "json")
    assert result.returncode == 1 and result.stdout == b""
    assert b"unknown case 'typo'" in result.stderr
    assert all(case_id.encode() in result.stderr for case_id in EXPECTED)
