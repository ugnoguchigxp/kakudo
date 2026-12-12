"""Compare the costs of two decision alternatives with the cost of making the decision."""

from collections.abc import Mapping
from datetime import date
from decimal import Context, Decimal, ROUND_HALF_EVEN, localcontext
from fractions import Fraction
from hashlib import sha256
import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .comparison_cost import CATEGORIES, SCENARIOS, Scenario, decimal_text
from .comparison_report import ComparisonReport, ComparedPlan, CostItem

RESULT_VERSION = "kakudo.decision-benefit.v1"
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
Identifier = Annotated[str, StringConstraints(min_length=1)]
Amount = Annotated[Decimal, Field(ge=0, max_digits=30, decimal_places=12)]
Rate = Annotated[Decimal, Field(gt=0, max_digits=30, decimal_places=12)]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, frozen=True)


class PlanReference(Contract):
    plan_id: Identifier
    candidate_ids: Annotated[tuple[Identifier, ...], Field(min_length=1)]
    label: Text

    @model_validator(mode="after")
    def unique_ids(self):
        if len(set(self.candidate_ids)) != len(self.candidate_ids):
            raise ValueError("候補 ID が重複しています。")
        return self


class Baseline(PlanReference):
    timing: Literal["before_comparison", "assumed"]
    recorded_on: date
    reason: Text


class ExtraCost(Contract):
    id: Text
    category: Literal["investigation", "analysis"]
    amount: Amount
    unit: Text
    period: Text
    evidence: Text
    basis: Literal["estimate", "measured"] = "estimate"
    ledger_refs: tuple[Text, ...] = ()


class Conversion(Contract):
    from_unit: Text
    rate: Rate
    evidence: Text


class BenefitAssumptions(Contract):
    schema_version: Literal["kakudo.decision-benefit-input.v1"]
    design_id: Identifier
    case_id: Identifier
    comparison_version: Literal[1]
    scope: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    period: Text
    unit: Text
    baseline: Baseline
    selected: PlanReference
    extra_costs: tuple[ExtraCost, ...]
    conversions: tuple[Conversion, ...] = ()

    @model_validator(mode="after")
    def unique_conversions(self):
        units = [item.from_unit for item in self.conversions]
        if self.unit in units or len(units) != len(set(units)):
            raise ValueError("換算元の単位は重複できません。")
        return self


class Impact(Contract):
    baseline_cost: Decimal
    selected_cost: Decimal
    plan_saving: Decimal
    investigation: Decimal
    analysis: Decimal
    net: Decimal
    return_ratio: Decimal | None


class PlanDifference(Contract):
    unit: str
    scenarios: dict[Scenario, Decimal]


class BenefitResult(Contract):
    schema_version: Literal["kakudo.decision-benefit.v1"] = RESULT_VERSION
    source_sha256: str
    assumptions: BenefitAssumptions
    status: Literal["calculated", "unavailable"]
    basis: Literal["estimate", "estimate_with_measurements"]
    baseline_items: tuple[CostItem, ...] = ()
    selected_items: tuple[CostItem, ...] = ()
    scenarios: dict[Scenario, Impact] = Field(default_factory=dict)
    reasons: tuple[str, ...] = ()
    plan_difference_in_original_unit: PlanDifference | None = None


def _resolve_plan(comparison: ComparisonReport, reference: PlanReference) -> ComparedPlan | None:
    candidates = set(reference.candidate_ids)
    matches = [plan for plan in comparison.comparison.plans if set(plan.selected_candidate_ids) == candidates]
    if len(matches) == 1:
        return matches[0]
    identified = [plan for plan in matches if plan.id == reference.plan_id]
    return identified[0] if len(identified) == 1 else None


def _plan_issues(plan: ComparedPlan | None, label: str) -> list[str]:
    if plan is None:
        return [f"{label}の候補 ID が比較結果にありません。案を選び直してください。"]
    if plan.adoption != "adoptable":
        return [f"{label}は採用可能になっていません。"]
    if len(set(plan.selected_candidate_ids)) != len(plan.selected_candidate_ids):
        return [f"{label}の候補 ID が重複しています。"]
    cost = plan.cost
    if cost.issues or not cost.unit or not cost.items:
        return [f"{label}の費用を確定できません。", *cost.issues]
    if (any(line.unit != cost.unit or line.values.keys() != set(SCENARIOS)
            or min(line.values.values(), default=Decimal(0)) < 0 for line in cost.items)
            or len({line.estimate_id for line in cost.items}) != len(cost.items)
            or len({line.ledger_id for line in cost.items}) != len(cost.items)):
        return [f"{label}の明細の単位、値、または台帳 ID を確認してください。"]
    for scenario in SCENARIOS:
        reported = cost.scenarios.get(scenario)
        if reported is None:
            return [f"{label}の少なめ・標準・多めの費用がそろっていません。"]
        subtotals = {category: sum((Fraction(line.values[scenario]) for line in cost.items if line.category == category),
                                   Fraction(0)) for category in CATEGORIES}
        if (reported.total != sum(subtotals.values()) or
                any(getattr(reported, category) != subtotals[category] for category in CATEGORIES)):
            return [f"{label}の費用が明細の合計と一致しません。"]
    return []


def _shared_cost_issues(baseline: tuple[CostItem, ...], selected: tuple[CostItem, ...]) -> list[str]:
    def values(item: CostItem):
        return item.ledger_id, item.statement, item.unit, item.values

    by_estimate = {item.estimate_id: values(item) for item in baseline}
    return [f"共有する見積もり {item.estimate_id} の明細が案によって異なります。"
            for item in selected if item.estimate_id in by_estimate and by_estimate[item.estimate_id] != values(item)]


def _extra_cost_issues(assumptions: BenefitAssumptions, plan_items: tuple[CostItem, ...]) -> list[str]:
    seen = {identifier for item in plan_items for identifier in (item.estimate_id, item.ledger_id)}
    issues = []
    if {item.category for item in assumptions.extra_costs} != {"investigation", "analysis"}:
        issues.append("追加調査費と分析費を入力してください。費用がない場合は0を指定してください。")
    for item in assumptions.extra_costs:
        keys = {item.id, *item.ledger_refs}
        if seen & keys:
            issues.append(f"{item.id} は案の費用または別の追加費用と重複しています。")
        seen.update(keys)
        if item.period != assumptions.period:
            issues.append(f"{item.id} の費用の対象期間が比較と一致しません。")
    return issues


def _impact(
    baseline: Decimal, selected: Decimal, investigation: Fraction, analysis: Fraction, scale: int,
) -> Impact:
    difference = Fraction(baseline) - Fraction(selected)
    additional = investigation + analysis
    net = difference - additional
    ratio = None
    if additional:
        exact_ratio = net / additional
        context = Context(prec=28, rounding=ROUND_HALF_EVEN)
        ratio = context.divide(Decimal(exact_ratio.numerator), Decimal(exact_ratio.denominator))
    return Impact(baseline_cost=baseline, selected_cost=selected, plan_saving=Decimal(decimal_text(difference, scale)),
                  investigation=Decimal(decimal_text(investigation, scale)), analysis=Decimal(decimal_text(analysis, scale)),
                  net=Decimal(decimal_text(net, scale)), return_ratio=ratio)


def calculate_benefit(
    comparison: ComparisonReport | Mapping[str, object], assumptions: BenefitAssumptions,
) -> BenefitResult:
    """Compute scenario differences using the identities and cost lines of a design comparison."""
    report = ComparisonReport.model_validate(comparison)
    source = json.dumps(report.model_dump(mode="json"), sort_keys=True, ensure_ascii=False)
    source_sha256 = sha256(source.encode("utf-8")).hexdigest()
    baseline = _resolve_plan(report, assumptions.baseline)
    selected = _resolve_plan(report, assumptions.selected)
    baseline_items = baseline.cost.items if baseline is not None else ()
    selected_items = selected.cost.items if selected is not None else ()
    items = baseline_items + selected_items
    measured = any(item.ledger_id.startswith("F-") for item in items) or any(
        item.basis == "measured" for item in assumptions.extra_costs)
    basis = "estimate_with_measurements" if measured else "estimate"
    reasons = []
    if (report.design_id, report.case_id, report.schema_version) != (
        assumptions.design_id, assumptions.case_id, assumptions.comparison_version,
    ):
        reasons.append("設計 ID、ケース ID、または比較の形式が一致しません。")
    if report.scope.strip() != assumptions.scope:
        reasons.append("比較の対象範囲が変わりました。基準案と選択案を確認してください。")
    reasons.extend(_plan_issues(baseline, "基準案"))
    reasons.extend(_plan_issues(selected, "選択案"))
    reasons.extend(_shared_cost_issues(baseline_items, selected_items))
    reasons.extend(_extra_cost_issues(assumptions, items))
    rates = {assumptions.unit: Decimal(1), **{item.from_unit: item.rate for item in assumptions.conversions}}
    units = {item.unit for item in items} | {item.unit for item in assumptions.extra_costs if item.amount != 0}
    missing = units - rates.keys()
    original_difference = None
    if missing:
        if not reasons and baseline and selected and baseline.cost.unit and baseline.cost.unit == selected.cost.unit:
            differences: dict[Scenario, Decimal] = {}
            for key in SCENARIOS:
                left, right = baseline.cost.scenarios[key], selected.cost.scenarios[key]
                if left is not None and right is not None:
                    scale = max(0, -int(left.total.as_tuple().exponent), -int(right.total.as_tuple().exponent))
                    differences[key] = Decimal(decimal_text(Fraction(left.total) - Fraction(right.total), scale))
            original_difference = PlanDifference(unit=baseline.cost.unit, scenarios=differences)
        reasons.append(f"比較の単位 {assumptions.unit} への換算が必要です（{'、'.join(sorted(missing))}）。")
    if reasons or baseline is None or selected is None:
        return BenefitResult(source_sha256=source_sha256, assumptions=assumptions, status="unavailable",
                             basis=basis, baseline_items=baseline_items, selected_items=selected_items, reasons=tuple(reasons),
                             plan_difference_in_original_unit=original_difference)

    # Fractions preserve the input decimals, including multiplication by a unit rate.
    amounts = [value for item in items for value in item.values.values()]
    amounts.extend(item.amount for item in assumptions.extra_costs)
    scale = max(0, *(-int(value.as_tuple().exponent) for value in amounts))
    scale += max(0, *(-int(rate.as_tuple().exponent) for rate in rates.values()))

    def extras(category: str) -> Fraction:
        return sum((Fraction(item.amount) * Fraction(rates[item.unit])
                    for item in assumptions.extra_costs if item.category == category and item.amount), Fraction(0))

    def total(plan: ComparedPlan, scenario: Scenario) -> Decimal:
        value = sum((Fraction(item.values[scenario]) * Fraction(rates[item.unit]) for item in plan.cost.items), Fraction(0))
        return Decimal(decimal_text(value, scale))

    investigation, analysis = extras("investigation"), extras("analysis")
    scenarios: dict[Scenario, Impact] = {
        key: _impact(total(baseline, key), total(selected, key), investigation, analysis, scale)
        for key in SCENARIOS
    }
    return BenefitResult(source_sha256=source_sha256, assumptions=assumptions, status="calculated",
                         basis=basis, baseline_items=baseline_items, selected_items=selected_items, scenarios=scenarios)


def render_benefit(result: BenefitResult) -> str:
    data = result.assumptions
    label = "実測を含む試算" if result.basis == "estimate_with_measurements" else "見込み"
    baseline = "比較前の記録" if data.baseline.timing == "before_comparison" else "仮定による比較"
    lines = [
        "# 意思決定の費用対効果", "",
        f"- 対象　{data.design_id} / {data.case_id}",
        f"- 対象範囲　{data.scope}",
        f"- 期間と単位　{data.period} / {data.unit}",
        f"- 基準案　{data.baseline.label}（{baseline}、{data.baseline.recorded_on}）",
        f"- 選定理由　{data.baseline.reason}",
        f"- 選択案　{data.selected.label}",
        f"- 数値の区分　{label}", "",
    ]
    if result.reasons:
        lines.extend(["## 算定保留", "", *(f"- {reason}" for reason in result.reasons)])
        if difference := result.plan_difference_in_original_unit:
            lines.extend(["", "## 元の単位での案の費用差", ""])
            for key, caption in zip(SCENARIOS, ("少なめ", "標準", "多め"), strict=True):
                lines.append(f"- {caption}　{difference.scenarios[key]:f} {difference.unit}")
        return "\n".join(lines) + "\n"
    lines.extend([
        "| 条件 | 基準案 | 選択案 | 案の費用差 | 追加調査費 | 分析費 | 差引効果 | 追加費用に対する比率 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ])
    for key, caption in zip(SCENARIOS, ("少なめ", "標準", "多め"), strict=True):
        impact = result.scenarios[key]
        with localcontext(Context(prec=28, rounding=ROUND_HALF_EVEN)):
            ratio = f"{impact.return_ratio:.1%}" if impact.return_ratio is not None else "算定対象外"
        values = (impact.baseline_cost, impact.selected_cost, impact.plan_saving, impact.investigation, impact.analysis, impact.net)
        lines.append("| " + " | ".join([caption, *(format(value, "f") for value in values), ratio]) + " |")
    lines.extend(["", "## 費用の根拠", ""])
    for title, items in (("基準案", result.baseline_items), ("選択案", result.selected_items)):
        lines.extend(f"- {title} · {item.ledger_id} · {item.statement}" for item in items)
    lines.extend(f"- {item.id} · {item.evidence}" for item in data.extra_costs)
    lines.extend(f"- {item.from_unit} の換算 · {item.evidence}" for item in data.conversions)
    return "\n".join(lines) + "\n"
