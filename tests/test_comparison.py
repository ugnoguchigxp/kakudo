import hashlib
import json
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest

from kakudo.comparison import compare
from kakudo.comparison_cost import collect_costs
from kakudo.design import run_design
from kakudo.design_markdown import render_markdown
from kakudo.design_report import build_report
from kakudo.ledger import load_ledger
from kakudo.mapping.jsonio import load_json
from kakudo.mapping.problem import require_candidate, validate_selection
from kakudo.mapping.solver import solve
from kakudo.mapping.verification import check_selection, verify

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/order-shipping"
DESIGN = EXAMPLE / "comparison.json"


def _write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@pytest.fixture
def example_copy(tmp_path):
    for name in ("comparison.json", "confirmed-addresses.schema.json", "shipment.schema.json", "ledger.yaml"):
        shutil.copyfile(EXAMPLE / name, tmp_path / name)
    return tmp_path / "comparison.json"


def _compare(path=DESIGN):
    run = run_design(path)
    return compare(run, build_report(run))


def _observe_order_cost(path, amount, unit="時間"):
    ledger_path = path.with_name("ledger.yaml")
    data = load_ledger(ledger_path).model_dump(mode="json")
    original = next(entry for entry in data["entries"] if entry["id"] == "E-007")
    original["status"] = "replaced"
    data["entries"].append({
        "id": "F-010", "kind": "fact", "author": "設計担当", "recorded_on": "2026-11-29",
        "statement": "合成試作で注文担当側の変換工数を実測した。",
        "evidence": [{"document": "合成試作の工数記録", "location": "注文担当側の実装工数"}],
        "measurement": {"value": amount, "unit": unit}, "replaces": ["E-007"],
    })
    updated = path.with_name("observed-ledger.yaml")
    _write_json(updated, data)
    manifest = load_json(path)
    manifest["ledger"] = updated.name
    _write_json(path, manifest)
    return updated


def test_fixed_candidate_is_enforced_by_the_independent_verifier():
    problem = run_design(DESIGN).problem
    alternative = ["template:M-003", "template:M-005"]
    old_optimum = ["template:M-003", "template:M-004"]
    fixed = require_candidate(problem, "template:M-005")

    assert problem.id != fixed.id
    assert fixed.experiment == problem.experiment
    assert check_selection(fixed, old_optimum) == "UNSAT"
    with pytest.raises(ValueError, match="missing a fixed candidate"):
        validate_selection(fixed, old_optimum)
    assert verify(problem, alternative).status == "SAT"
    proof = verify(fixed, alternative)
    assert (proof.status, proof.score, proof.lower_bound, proof.upper_bound) == ("UNSAT", 199, 199, 199)


def test_disputes_are_solved_and_costs_preserve_adoptability():
    result = _compare()
    assert result["status"] == "compared" and result["unit"] == "時間"
    assert [(trial["fixed_candidate_id"], trial["status"]) for trial in result["fixed_trials"]] == [
        ("M-005", "optimal"), ("M-006", "optimal"),
    ]
    assert {item["kind"] for item in result["disputes"]} == {"competing_output", "unconfirmed_meaning"}
    base, alternate, partial = result["plans"]
    assert (base["solve"]["score"], alternate["solve"]["score"], partial["solve"]["score"]) == (200, 199, 199)
    assert base["samples"][0]["result"] == alternate["samples"][0]["result"]
    assert base["samples"][0]["result"]["output"]["shipment.destination"] == "合成出荷配送先"
    assert partial["samples"][0]["result"]["output"]["shipment.destination"] == "合成登録住所"
    assert (base["adoption"], alternate["adoption"], partial["adoption"]) == ("adoptable", "adoptable", "partial")
    assert partial["questions"][0]["id"] == "Q-001"
    assert partial["cost"]["scenarios"]["typical"] == {
        "implementation": "3", "confirmation": "2", "rework": "5", "total": "10",
    }
    assert {item["ledger_id"] for item in partial["cost"]["items"]} == {"E-006", "E-009", "E-010", "E-011"}

    assert [[(row["plan_id"], row["total"], row["adoption_rank"]) for row in ranks]
            for ranks in result["rankings"].values()] == [
        [("optimum", "2.5", 1), ("fixed-M-006", "4.5", None), ("fixed-M-005", "5.5", 2)],
        [("optimum", "6", 1), ("fixed-M-005", "8", 2), ("fixed-M-006", "10", None)],
        [("fixed-M-005", "11", 1), ("optimum", "13", 2), ("fixed-M-006", "18", None)],
    ]


def test_thresholds_are_strictly_inside_the_width_and_trace_to_decisions():
    first, second = _compare()["next_measurements"]
    assert (first["estimate_id"], first["low"], first["high"], first["review_decision_ids"]) == ("E-007", "2", "11", ["D-004"])
    assert first["crossings"] == [
        {"value": "7", "equal_total": "8", "below": "optimum", "above": "fixed-M-005", "affects_adoption_rank": True},
        {"value": "9", "equal_total": "10", "below": "optimum", "above": "fixed-M-006", "affects_adoption_rank": False},
    ]
    assert (second["estimate_id"], second["review_decision_ids"]) == ("E-011", ["D-005"])
    assert second["crossings"] == [
        {"value": "3", "equal_total": "8", "below": "fixed-M-006", "above": "fixed-M-005", "affects_adoption_rank": False},
    ]


def test_recorded_measurement_changes_the_leading_plan_and_queues_the_decision(example_copy):
    updated = _observe_order_cost(example_copy, "8")
    run = run_design(example_copy)
    report = build_report(run)
    comparison = compare(run, report)
    ranked = comparison["rankings"]["typical"]
    assert [(row["plan_id"], row["total"], row["adoption_rank"]) for row in ranked] == [
        ("fixed-M-005", "8", 1), ("optimum", "9", 2), ("fixed-M-006", "10", None),
    ]
    base = comparison["plans"][0]
    assert base["solve"]["score"] == 200
    line = next(item for item in base["cost"]["items"] if item["estimate_id"] == "E-007")
    assert line["ledger_id"] == "F-010" and set(line["values"].values()) == {"8"}
    assert not any(item["estimate_id"] == "E-007" for item in comparison["next_measurements"])
    intro = render_markdown({**report, "comparison": comparison}).split("\n## ", 1)[0]
    assert (
        "**標準条件での採用順位1位**\n\n"
        "- 出荷窓口が確認した配送先の二項目をつないで使う（`M-003`と`M-005`） · 8 時間\n\n"
        "**得点で選んだ基準案** この対象範囲で採用可能です（`M-003`、`M-004`）。"
    ) in intro

    result = subprocess.run([sys.executable, "-m", "kakudo", "ledger", "reassess", str(updated), "--format", "json"],
                            check=True, capture_output=True)
    decision = next(item for item in json.loads(result.stdout)["reassessments"] if item["decision_id"] == "D-004")
    assert decision["reasons"] == [{"estimate_id": "E-007", "replacement_id": "F-010", "dependency_path": ["D-004", "E-007"]}]


def test_equal_costs_share_adoption_rank(example_copy):
    _observe_order_cost(example_copy, "7")
    run = run_design(example_copy)
    report = build_report(run)
    comparison = compare(run, report)
    ranked = comparison["rankings"]["typical"]
    assert [(row["plan_id"], row["total"], row["adoption_rank"]) for row in ranked[:2]] == [
        ("fixed-M-005", "8", 1), ("optimum", "8", 1),
    ]
    intro = render_markdown({**report, "comparison": comparison}).split("\n## ", 1)[0]
    assert (
        "**標準条件での採用順位1位**\n\n"
        "- 注文担当が確認した配送先を使う（`M-003`と`M-004`） · 8 時間\n"
        "- 出荷窓口が確認した配送先の二項目をつないで使う（`M-003`と`M-005`） · 8 時間\n\n"
    ) in intro


def test_measurement_with_different_unit_does_not_fill_the_cost_line(example_copy):
    _observe_order_cost(example_copy, "8", unit="分")
    comparison = _compare(example_copy)
    base = comparison["plans"][0]
    assert base["cost"]["scenarios"]["typical"] is None
    assert "E-007" in base["cost"]["issues"][0]
    assert all(row["plan_id"] != "optimum" for row in comparison["rankings"]["typical"])


def test_missing_question_costs_do_not_count_as_zero(example_copy):
    design = load_json(example_copy)
    design.pop("question_costs")
    _write_json(example_copy, design)
    result = _compare(example_copy)
    partial = result["plans"][2]
    assert partial["cost"]["scenarios"]["typical"] is None
    assert "Q-001" in partial["cost"]["issues"][0]
    assert {row["plan_id"] for row in result["rankings"]["typical"]} == {"optimum", "fixed-M-005"}


def test_infeasible_fixed_candidate_is_reported_without_a_rank(example_copy):
    ledger = example_copy.with_name("ledger.yaml")
    data = load_ledger(ledger).model_dump(mode="json")
    data["entries"].append({
        "id": "C-006", "kind": "constraint", "author": "設計担当", "recorded_on": "2026-11-29",
        "statement": "比較用の試験として出荷窓口の地区項目は使えない。", "depends_on": ["F-009"],
        "rule": {"type": "input_capacity", "input_field": "dispatch.address_area", "capacity": 0},
    })
    _write_json(ledger, data)

    result = _compare(example_copy)
    trial = result["fixed_trials"][0]
    assert (trial["fixed_candidate_id"], trial["status"], trial["proof"]["status"], trial["plan_id"]) == (
        "M-005", "infeasible", "UNSAT", None,
    )
    assert all(row["plan_id"] != "fixed-M-005" for row in result["rankings"]["typical"])


def test_comparison_waits_for_a_proven_base_optimum(example_copy):
    design = load_json(example_copy)
    design["cases"]["blank-address-options"]["verify_ms"] = 0
    _write_json(example_copy, design)

    run = run_design(example_copy)
    report = build_report(run)
    result = compare(run, report)
    assert result["status"] == "base_not_optimal"
    assert result["fixed_trials"] == [] and result["rankings"] == {}
    markdown = render_markdown({**report, "comparison": result})
    assert "標準条件での採用順位1位" not in markdown
    assert "元の案の最適性を確認できていないため、費用の比較は保留です。" in markdown


def test_report_limits_ranks_to_plans_generated_by_fixing_one_candidate(example_copy):
    design = load_json(example_copy)
    current = design["candidates"]["M-003"]
    output = "shipment.customer_id"
    design["candidates"]["M-007"] = {
        **current, "outputs": {output: {"op": "concat", "args": [current["outputs"][output]]}},
        "cost_estimate_ids": ["E-012"],
    }
    design["cases"][design["default_case"]]["candidates"].append("M-007")
    _write_json(example_copy, design)

    ledger_path = example_copy.with_name("ledger.yaml")
    ledger = load_ledger(ledger_path).model_dump(mode="json")
    entries = {entry["id"]: entry for entry in ledger["entries"]}
    ledger["entries"] += [
        {**entries["M-003"], "id": "M-007", "statement": "単項目の連結式で取引先 ID を渡す合成案。"},
        {**entries["E-006"], "id": "E-012", "depends_on": ["M-007"], "low": 1, "typical": 1, "high": 1},
    ]
    for estimate_id, hours in {"E-006": 10, "E-007": 10, "E-008": 1}.items():
        entries[estimate_id].update(low=hours, typical=hours, high=hours)
    _write_json(ledger_path, ledger)

    run = run_design(example_copy)
    base = build_report(run)
    result = compare(run, base)
    assert base["selected_candidate_ids"] == ["M-003", "M-004"]
    assert [(row["plan_id"], row["total"], row["adoption_rank"]) for row in result["rankings"]["typical"]] == [
        ("fixed-M-005", "11", 1), ("fixed-M-007", "11", 1), ("fixed-M-006", "19", None), ("optimum", "20", 3),
    ]

    combined = require_candidate(require_candidate(run.problem, "template:M-005"), "template:M-007")
    combined_run = replace(run, problem=combined, solution=solve(combined))
    combined_report = build_report(combined_run)
    assert combined_report["adoption"] == "adoptable"
    assert combined_report["selected_candidate_ids"] == ["M-005", "M-007"]
    assert collect_costs(combined_run, combined_report).total(1) == 2

    markdown = render_markdown({**base, "comparison": result})
    assert "候補を一度に1件ずつ固定" in markdown
    assert "費用順位は同じ単位で見積もりがそろった **4 案の中で**" in markdown
    assert "採用順位はそのうち採用可能な **3 案の中で**" in markdown


def test_comparison_cli_regression_outputs(tmp_path):
    command = [sys.executable, "-m", "kakudo", "design", str(DESIGN), "--compare", "--format"]
    expected = load_json(EXAMPLE / "comparison-sha256.json")
    for output_format in ("json", "markdown"):
        first = subprocess.check_output([*command, output_format], cwd=tmp_path)
        second = subprocess.check_output([*command, output_format], cwd=tmp_path)
        assert first == second
        assert hashlib.sha256(first).hexdigest() == expected[output_format]
        if output_format == "markdown":
            text = first.decode()
            assert "採用順位は **7 時間** が境目です" in text and "両案とも 8 時間" in text
            assert "`E-007`" in text and "`D-004`" in text and "部分案" in text
        else:
            assert json.loads(first)["comparison"]["next_measurements"] == _compare()["next_measurements"]


@pytest.mark.parametrize("compare_plans", [False, True], ids=["failed-sample", "compared-plans"])
def test_shared_json_keeps_decisions_and_omits_sample_details(example_copy, compare_plans):
    design = load_json(example_copy)
    samples = design["cases"][design["default_case"]]["samples"]
    samples[0].update({"customer.address_area": "private-area", "customer.address_line": "private-line"})
    if not compare_plans:
        samples.append({**samples[0], "private-extra-field": "private-extra-value"})
    _write_json(example_copy, design)

    command = [sys.executable, "-m", "kakudo", "design", str(example_copy)]
    if compare_plans:
        command.append("--compare")
    full = json.loads(subprocess.check_output([*command, "--format", "json"]))
    shared = json.loads(subprocess.check_output([*command, "--format", "shared-json"]))

    rows = [full]
    if compare_plans:
        plans = full["comparison"]["plans"]
        assert len(plans) == 3
        assert plans[-1]["samples"][0]["result"]["output"]["shipment.destination"] == "private-areaprivate-line"
        rows.extend(plans)
    else:
        assert full["adoption"] == "review_required"
        assert full["samples"][1]["result"] == {"error": "unknown_input", "location": "/private-extra-field"}
    for row in rows:
        assert row.pop("samples")[0]["input"]["order.customer_id"] == "C-TEST-04"
        row["sample_checks"] = {"passed": 1, "failed": 0 if compare_plans else 1}
    assert shared == full
