from decimal import Decimal, Inexact, ROUND_DOWN, localcontext
import json
from pathlib import Path
import subprocess
import sys

import pytest

from kakudo.benefit import render_benefit
from kakudo.sdk import BenefitAssumptions, MeasurementDraft, calculate_benefit, evaluate_design, load_design, record_measurement

ORDER = Path(__file__).resolve().parents[1] / "examples" / "order-shipping"


@pytest.fixture
def report_and_assumptions():
    report = evaluate_design(load_design(ORDER / "comparison.json")).to_dict(shared=True)
    assumptions = json.loads((ORDER / "benefit-assumptions.json").read_bytes())
    return report, assumptions


def test_monetary_example_preserves_exact_difference(report_and_assumptions):
    report, assumptions = report_and_assumptions
    assumptions["unit"] = "万円"
    for plan in report["comparison"]["plans"]:
        if plan["id"] not in {"fixed-M-005", "optimum"}:
            continue
        total = "1200" if plan["id"] == "fixed-M-005" else "980"
        cost = plan["cost"]
        cost["unit"] = "万円"
        cost["items"] = [{**cost["items"][1], "unit": "万円", "values": dict.fromkeys(cost["scenarios"], total)}]
        cost["scenarios"] = {case: {"implementation": total, "rework": "0", "confirmation": "0", "total": total}
                             for case in cost["scenarios"]}
    for cost, amount in zip(assumptions["extra_costs"], ("20", "5"), strict=True):
        cost.update(unit="万円", amount=amount)
    result = calculate_benefit(report, BenefitAssumptions.model_validate(assumptions))
    assert result.status == "calculated"
    typical = result.scenarios["typical"]
    assert (typical.plan_saving, typical.net, typical.return_ratio) == (220, 195, Decimal("7.8"))


@pytest.mark.parametrize(("damage", "reason"), [
    ("period", "対象期間"), ("duplicate", "重複"), ("missing", "入力してください"), ("plan", "候補 ID"),
    ("ineligible", "採用可能"), ("total", "合計"), ("scope", "対象範囲"),
])
def test_incomplete_or_incompatible_comparisons_dont_produce_a_ratio(report_and_assumptions, damage, reason):
    report, assumptions = report_and_assumptions
    if damage == "period":
        assumptions["extra_costs"][0]["period"] = "別期間"
    elif damage == "duplicate":
        assumptions["extra_costs"][0]["ledger_refs"] = ["E-007"]
    elif damage == "missing":
        assumptions["extra_costs"].clear()
    elif damage == "plan":
        assumptions["selected"]["candidate_ids"] = ["M-999"]
    elif damage == "ineligible":
        report["comparison"]["plans"][0]["adoption"] = "partial"
    elif damage == "total":
        report["comparison"]["plans"][0]["cost"]["scenarios"]["typical"]["total"] = "5"
    elif damage == "scope":
        report["scope"] = "別の注文に切り替えた。"
    result = calculate_benefit(report, BenefitAssumptions.model_validate(assumptions))
    assert result.status == "unavailable" and not result.scenarios
    assert any(reason in issue for issue in result.reasons)


def test_conversion_requires_a_rate_and_shows_hours_while_waiting(report_and_assumptions):
    report, assumptions = report_and_assumptions
    assumptions["unit"] = "円"
    data = BenefitAssumptions.model_validate(assumptions)
    blocked = calculate_benefit(report, data)
    assert blocked.status == "unavailable"
    assert blocked.plan_difference_in_original_unit.unit == "時間"
    assert blocked.plan_difference_in_original_unit.scenarios["typical"] == 2
    assumptions["conversions"] = [{"from_unit": "時間", "rate": "1234.567", "evidence": "この試算の単価"}]
    converted = calculate_benefit(report, BenefitAssumptions.model_validate(assumptions))
    assert converted.scenarios["typical"].net == Decimal("2469.134")


def test_sdk_ratio_is_independent_of_callers_decimal_context(report_and_assumptions):
    report, assumptions = report_and_assumptions
    assumptions["extra_costs"][0]["amount"] = "1.5"
    data = BenefitAssumptions.model_validate(assumptions)
    normal = calculate_benefit(report, data)
    with localcontext() as context:
        context.prec = 6
        context.rounding = ROUND_DOWN
        context.traps[Inexact] = True
        exact_caller = calculate_benefit(report, data)
        assert render_benefit(exact_caller) == render_benefit(normal)
    assert exact_caller.scenarios["typical"].return_ratio == Decimal("0.3333333333333333333333333333")
    assert exact_caller.scenarios["typical"].net == Decimal("0.5")


def test_scope_copied_from_design_can_contain_padding_and_long_descriptions(report_and_assumptions):
    report, assumptions = report_and_assumptions
    scope = ("注文から出荷まで。" * 240) + "  \n"
    report["scope"] = assumptions["scope"] = scope
    assert calculate_benefit(report, BenefitAssumptions.model_validate(assumptions)).status == "calculated"


def test_shared_estimate_must_have_the_same_values_in_both_plans(report_and_assumptions):
    report, assumptions = report_and_assumptions
    cost = report["comparison"]["plans"][0]["cost"]
    shared = next(item for item in cost["items"] if item["estimate_id"] == "E-006")
    shared["values"]["typical"] = "2"
    cost["scenarios"]["typical"].update(implementation="7", total="7")
    result = calculate_benefit(report, BenefitAssumptions.model_validate(assumptions))
    assert result.status == "unavailable" and not result.scenarios
    assert any("共有する見積もり E-006" in issue for issue in result.reasons)


def test_cli_and_sdk_recalculate_with_the_recorded_candidates(report_and_assumptions, tmp_path):
    report, assumptions = report_and_assumptions
    comparison_file = tmp_path / "report.json"
    assumptions_file = tmp_path / "costs.json"
    comparison_file.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
    assumptions_file.write_text(json.dumps(assumptions, ensure_ascii=False), encoding="utf-8")
    data = BenefitAssumptions.model_validate(assumptions)
    before = calculate_benefit(report, data)
    cli = subprocess.run([sys.executable, "-m", "kakudo", "benefit", str(comparison_file), "--assumptions",
                          str(assumptions_file), "--format", "json"], check=True, capture_output=True, text=True)
    assert json.loads(cli.stdout) == before.model_dump(mode="json")
    assert before.scenarios["typical"].net == 2 and before.scenarios["typical"].return_ratio is None

    inputs = load_design(ORDER / "comparison.json")
    estimate = next(item for item in inputs.ledger.entries if item.id == "E-007")
    for value, expected in ((7, 0), (8, -1)):
        draft = MeasurementDraft.model_validate({
            "schema_version": "kakudo.ledger-measurement.v1", "estimate_id": estimate.id,
            "expected": estimate.model_dump(mode="json", include={"low", "typical", "high", "unit", "statement", "basis"}),
            "measurement": {"value": value, "unit": "時間"}, "recorded_on": "2026-12-12",
            "author": "設計担当", "evidence": [{"document": "試作記録", "location": "行8"}],
        })
        current = evaluate_design(inputs.with_ledger(record_measurement(inputs.ledger, draft))).comparison
        result = calculate_benefit(current, data)
        assert result.basis == "estimate_with_measurements"
        assert result.scenarios["typical"].net == expected
