import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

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


def test_dependency_blocks_candidate_when_prerequisite_is_omitted(example_copy):
    design = load_json(example_copy)
    design["cases"]["missing-evidence"]["candidates"].remove("M-003")
    save_json(example_copy, design)

    report = build_report(run_design(example_copy, "missing-evidence"))
    assert report["solve"]["status"] == "infeasible"
    assert report["solve"]["proof"]["status"] == "UNSAT"
    assert report["adoption"] == "no_plan" and report["selected_candidate_ids"] == []
    blocked = next(row for row in report["candidates"] if row["id"] == "M-002")
    assert blocked["state"] == "blocked" and blocked["reason_ids"] == ["C-003", "M-003"]
    assert any(row["id"] == "C-003" and row["status"] == "applied" for row in report["constraint_audit"]["ledger"])


def test_json_numeric_samples_retain_fixed_point_precision(example_copy):
    design = load_json(example_copy)
    source = design["sources"]["with-address"]
    source.update(file="numeric.schema.json", format="json-schema")
    source.pop("operation")
    amount = {"type": "number", "multipleOf": 1e-18}
    save_json(example_copy.with_name(source["file"]), {
        "type": "object", "required": ["order.shipping_address", "order.customer_id"],
        "properties": {"order.shipping_address": amount, "order.customer_id": {"type": "string"},
                       "customer.address": {"type": "string"}},
    })
    target_path = example_copy.with_name("shipment.schema.json")
    target = load_json(target_path)
    target["properties"]["shipment.destination"] = amount
    save_json(target_path, target)
    regular = {"order.customer_id": "C-TEST-01", "customer.address": "合成マスタ住所"}
    design["cases"]["address-present"]["samples"] = [
        {**regular, "order.shipping_address": "EXACT_NUMBER"},
        {**regular, "order.shipping_address": "12.34"},
    ]
    exact = "1.234567891234567891"
    example_copy.write_text(json.dumps(design, ensure_ascii=False).replace('"EXACT_NUMBER"', exact), encoding="utf-8")

    report = build_report(run_design(example_copy))
    assert report["adoption"] == "adoptable"
    assert [sample["result"]["output"]["shipment.destination"] for sample in report["samples"]] == [exact, "12.34"]
    assert report["samples"][0]["input"]["order.shipping_address"] == exact
    assert "## 出力する項目" in render_markdown(report)


def test_failed_sample_holds_adoption_and_explains_the_location(example_copy):
    design = load_json(example_copy)
    design["cases"]["address-present"]["samples"][0]["order.shipping_address"] = 42
    save_json(example_copy, design)

    report = build_report(run_design(example_copy))
    assert report["solve"]["status"] == "optimal"
    assert report["adoption"] == "review_required"
    assert report["samples"][0]["result"] == {"error": "input_outside_domain", "location": "/order.shipping_address"}
    text = render_markdown(report)
    assert "サンプルの変換失敗を確認するまで、採用を保留してください" in text
    assert "サンプル 1 の `/order.shipping_address`" in text


def test_closing_question_does_not_make_a_mapping_approved_without_updated_basis(example_copy):
    ledger_path = example_copy.with_name("ledger.yaml")
    ledger = ledger_path.read_text(encoding="utf-8").replace("    kind: question\n", "    kind: question\n    status: replaced\n")
    ledger_path.write_text(ledger + """
  - id: F-010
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
        "conflict_ledger_ids": [id_ for item in report["conflict"]["constraints"] for id_ in item["ledger_ids"]]
        if "conflict" in report else None,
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


def test_cli_prepares_a_new_draft_without_guessing_mappings_or_overwriting(tmp_path):
    directory = tmp_path / "new-design"
    command = [sys.executable, "-m", "kakudo", "init", str(directory),
               "--source", str(EXAMPLE / "confirmed-addresses.schema.json"),
               "--target", str(EXAMPLE / "shipment.schema.json")]
    created = subprocess.run(command, capture_output=True)
    assert (created.returncode, created.stderr) == (0, b"")

    path = directory / "design.json"
    original = path.read_bytes()
    report = build_report(run_design(path))
    assert report["adoption"] == "no_plan" and report["candidates"] == []
    assert any(item["field"] == "shipment.destination" for item in report["candidate_shortages"])
    assert any(item["id"] == "C-001" and item["status"] == "applied" for item in report["constraint_audit"]["ledger"])

    repeated = subprocess.run(command, capture_output=True)
    assert repeated.returncode == 1 and path.read_bytes() == original



@pytest.mark.parametrize("through_fact", [False, True])
def test_stale_design_basis_holds_adoption_even_when_candidates_are_confirmed(example_copy, through_fact):
    ledger_path = example_copy.with_name("ledger.yaml")
    ledger = yaml.safe_load(ledger_path.read_text(encoding="utf-8"))
    common = {"kind": "fact", "author": "検証", "recorded_on": "2026-12-05",
              "evidence": [{"document": "合成の設計条件", "location": "対象範囲"}]}
    old = {**common, "id": "F-091", "statement": "旧版の対象範囲。"}
    extra = [{"id": "F-092", "statement": "旧版の対象範囲に基づく確認。", "depends_on": ["F-091"], **common}]
    replacement = {**common, "id": "F-093", "statement": "新版の対象範囲。", "replaces": ["F-091"]}
    ledger["entries"] += [old, *extra]
    design = load_json(example_copy)
    design["basis"] = "F-092" if through_fact else "F-091"
    save_json(example_copy, design)
    ledger_path.write_text(yaml.safe_dump(ledger, allow_unicode=True), encoding="utf-8")
    assert build_report(run_design(example_copy))["adoption"] == "adoptable"

    old["status"] = "replaced"
    ledger["entries"].append(replacement)
    ledger_path.write_text(yaml.safe_dump(ledger, allow_unicode=True), encoding="utf-8")
    report = build_report(run_design(example_copy))
    assert report["solve"]["status"] == "optimal"
    assert report["selected_candidate_ids"] == ["M-001", "M-003"]
    assert report["adoption"] == "review_required"
    assert report["stale_basis_ids"] == ["F-091"]
    assert "F-091" in render_markdown(report)

    design["basis"] = "F-093"
    save_json(example_copy, design)
    assert build_report(run_design(example_copy))["adoption"] == "adoptable"


def test_cli_initializes_openapi_and_holds_adoption_when_a_reviewed_file_changes(tmp_path):
    source = tmp_path / "orders.openapi.yaml"
    shutil.copyfile(EXAMPLE / source.name, source)
    directory = tmp_path / "draft"
    created = subprocess.run([sys.executable, "-m", "kakudo", "init", str(directory),
                              "--source", str(source), "--source-operation", "GET", "/orders/with-address",
                              "response", "--source-status", "200",
                              "--target", str(EXAMPLE / "shipment.schema.json")], capture_output=True, text=True)
    assert created.returncode == 0, created.stderr

    design_path = directory / "design.json"
    design = load_json(design_path)
    ledger_path = directory / "ledger.yaml"
    ledger = yaml.safe_load(ledger_path.read_text(encoding="utf-8"))
    assert design["sources"]["input"]["operation"]["status"] == "200"
    assert ledger["entries"][0]["evidence"][0]["location"].startswith("#/paths/")
    assert ledger["entries"][0]["evidence"][0]["version"] == "sha256:" + hashlib.sha256(source.read_bytes()).hexdigest()

    candidate = {"id": "M-001", "kind": "candidate", "author": "検証", "recorded_on": "2026-12-05",
                 "statement": "受注の配送先を渡す。", "depends_on": ["F-001", "F-002"],
                 "input_fields": ["order.shipping_address"], "output_fields": ["shipment.destination"]}
    ledger["entries"].append(candidate)
    ledger_path.write_text(yaml.safe_dump(ledger, allow_unicode=True), encoding="utf-8")
    design["candidates"]["M-001"] = {"basis": "F-001", "outputs": {
        "shipment.destination": {"op": "ref", "field": "order.shipping_address"},
    }}
    design["cases"]["initial"]["candidates"] = ["M-001"]
    save_json(design_path, design)
    report = build_report(run_design(design_path))
    assert report["adoption"] == "adoptable"
    assert [item["status"] for item in report["schema_versions"]] == ["current", "current"]

    with source.open("a", encoding="utf-8") as stream:
        stream.write("\n# 合成仕様の新版\n")
    report = build_report(run_design(design_path))
    assert report["solve"]["status"] == "optimal"
    assert report["adoption"] == "review_required"
    assert report["stale_basis_ids"] == ["F-001"]
    assert report["schema_versions"][0]["status"] == "changed"
    assert "仕様ファイルが更新されています" in render_markdown(report)
