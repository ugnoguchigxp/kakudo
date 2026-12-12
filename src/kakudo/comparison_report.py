"""Typed view of the cost and plan identities in a design comparison report."""

from typing import Literal

from pydantic import BaseModel, ConfigDict

from .comparison_cost import Category, Scenario
from .ledger import Number

Adoption = Literal["adoptable", "partial", "no_plan", "review_required"]


class ReportView(BaseModel):
    model_config = ConfigDict(frozen=True, allow_inf_nan=False)


class CostAmounts(ReportView):
    implementation: Number
    confirmation: Number
    rework: Number
    total: Number


class CostItem(ReportView):
    estimate_id: str
    ledger_id: str
    statement: str
    unit: str
    category: Category
    values: dict[Scenario, Number]


class PlanCost(ReportView):
    unit: str | None
    issues: tuple[str, ...]
    scenarios: dict[Scenario, CostAmounts | None]
    items: tuple[CostItem, ...]


class ComparedPlan(ReportView):
    id: str
    adoption: Adoption
    selected_candidate_ids: tuple[str, ...]
    cost: PlanCost


class Comparison(ReportView):
    status: Literal["compared", "insufficient_costs_or_plans"]
    unit: str | None
    plans: tuple[ComparedPlan, ...]
    rankings: dict[Scenario, list[dict]]
    next_measurements: tuple[dict, ...]


class ComparisonReport(ReportView):
    schema_version: Literal[1]
    title: str
    design_id: str
    case_id: str
    scope: str
    comparison: Comparison
