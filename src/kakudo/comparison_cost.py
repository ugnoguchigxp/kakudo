"""Collect the ledger costs of a solved plan without changing the search objective."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction
from typing import Literal

from .design import DesignRun, dependencies, typed_entry
from .ledger import Estimate, Fact, LedgerEntry, latest_revision, replacement_index
from .mapping.dsl import render_number

Scenario = Literal["low", "typical", "high"]
Category = Literal["implementation", "confirmation", "rework"]
SCENARIOS: tuple[Scenario, ...] = ("low", "typical", "high")
CATEGORIES: tuple[Category, ...] = ("implementation", "confirmation", "rework")


@dataclass(frozen=True)
class CostLine:
    category: Category
    estimate_id: str
    entry: Estimate | Fact
    unit: str
    values: tuple[Decimal, Decimal, Decimal]


@dataclass(frozen=True)
class PlanCosts:
    lines: tuple[CostLine, ...]
    issues: tuple[str, ...]
    unit: str | None

    def total(self, scenario: int) -> Fraction:
        return sum((Fraction(item.values[scenario]) for item in self.lines), Fraction(0))


def decimal_text(value: Fraction, scale: int) -> str:
    rendered = str(render_number(value, "decimal", scale, "exact"))
    return rendered.rstrip("0").rstrip(".") if scale else rendered


def _resolve_cost(run: DesignRun, successors: dict[str, LedgerEntry], category: Category, estimate_id: str) -> CostLine | None:
    original = typed_entry(run.entries, estimate_id, Estimate)
    entry = latest_revision(original, successors)
    if entry.status != "active":
        return None
    if isinstance(entry, Estimate):
        values, unit = (entry.low, entry.typical, entry.high), entry.unit
    elif isinstance(entry, Fact) and entry.measurement is not None:
        measured = entry.measurement.value
        values, unit = (measured, measured, measured), entry.measurement.unit
    else:
        return None
    if unit != original.unit or min(values) < 0:
        return None
    return CostLine(category, estimate_id, entry, unit, values)


def collect_costs(run: DesignRun, report: dict) -> PlanCosts:
    if run.solution.selection is None:
        return PlanCosts((), (), None)

    refs: dict[Category, set[str]] = {category: set() for category in CATEGORIES}
    issues = []
    for id_ in report["selected_candidate_ids"]:
        estimates = run.design.candidates[id_].cost_estimate_ids
        if not estimates:
            issues.append(f"{id_} の実装工数に見積もりがありません。")
        refs["implementation"].update(estimates)

    questions = {row["id"]: row for row in report["confirmations"] if row["affects_selection"]}
    for id_, question in sorted(questions.items()):
        if question["status"] != "active":
            issues.append(f"{id_} が更新されています。確認結果を反映して候補の根拠を見直してください。")
            continue
        costs = run.design.question_costs.get(id_)
        if costs is None:
            issues.append(f"{id_} の確認工数と手戻り見込みに見積もりがありません。")
            continue
        refs["confirmation"].update(costs.confirmation_estimate_ids)
        refs["rework"].update(costs.rework_estimate_ids)
    for evidence in run.solution.unconfirmed_evidence:
        basis = dependencies(run.entries, [evidence.ledger_id]) if evidence.ledger_id is not None else []
        if questions.keys().isdisjoint(entry.id for entry in basis):
            issues.append(f"{evidence.ledger_id or evidence.document} の未確認の根拠に、対応する確認事項がありません。")

    successors = replacement_index(run.entries.values())
    lines: dict[str, CostLine] = {}
    for category, ids in refs.items():
        for id_ in sorted(ids):
            line = _resolve_cost(run, successors, category, id_)
            if line is None:
                issues.append(f"{id_} に同じ単位の有効な見積もりまたは実測値がありません。")
                continue
            previous = lines.get(line.entry.id)
            if previous is not None and previous.category != category:
                issues.append(f"{line.entry.id} が複数の費目に割り当てられています。")
            else:
                lines.setdefault(line.entry.id, line)

    units = {line.unit for line in lines.values()}
    if len(units) > 1:
        issues.append("見積もりの単位が異なるため合計できません。")
    unit = next(iter(units)) if len(units) == 1 and not issues else None
    return PlanCosts(tuple(lines.values()), tuple(dict.fromkeys(issues)), unit)
