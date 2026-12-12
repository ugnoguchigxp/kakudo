"""Public Python API for Kakudo decision workflows."""

from collections.abc import Iterable
from dataclasses import dataclass, field
import json
from pathlib import Path
from typing import Literal, TypedDict, cast

from .benefit import BenefitAssumptions, BenefitResult, calculate_benefit
from .comparison import compare as compare_plans
from .comparison_report import Adoption, ComparisonReport
from .constraint_repair import ConstraintProblem, SolverDisagreement
from .constraint_repair import diagnose as _diagnose
from .constraint_repair import load_problem as load_constraint_problem
from .constraint_repair.models import validate_ledger_references
from .design import DesignInput, load_design_input, solve_design
from .design_report import build_report, shareable_report
from .ledger import Ledger, Reassessment, load_ledger, parse_ledger
from .ledger_measurement import MeasurementDraft, record_measurement
from .mapping.models import SpecPair

__all__ = [
    "BenefitAssumptions", "BenefitResult", "ComparisonReport", "ConstraintDiagnosis", "ConstraintProblem",
    "DesignInput", "DesignResult", "Ledger", "MeasurementDraft",
    "Reassessment", "SolverDisagreement", "diagnose_constraints", "evaluate_design", "load_constraint_problem",
    "calculate_benefit", "load_design", "load_ledger", "parse_ledger", "reassess", "record_measurement",
]


class ConstraintDiagnosis(TypedDict):
    schema_version: Literal[1]
    title: str
    cost_unit: str
    hard_overrides: list[str]
    status: Literal["unknown", "consistent", "conflict", "escalation_required"]
    proof: str | None
    conflicts: list[dict]
    conflicts_complete: bool
    repair: dict | None
    alternatives: list[dict]
    single_changes: list[dict]
    confirmations: list[dict]
    requirements: list[dict]
    limits: dict


@dataclass(frozen=True)
class DesignResult:
    """Design evaluation with the same output contract as the CLI."""

    spec: SpecPair
    _report: dict = field(repr=False)

    @property
    def adoption(self) -> Adoption:
        return self._report["adoption"]

    @property
    def solve_status(self) -> str:
        return self._report["solve"]["status"]

    @property
    def comparison(self) -> ComparisonReport | None:
        return ComparisonReport.model_validate(self._report) if "comparison" in self._report else None

    def to_dict(self, *, shared: bool = False) -> dict:
        """Return an independent report, optionally replacing examples with check counts."""
        report = shareable_report(self._report) if shared else self._report
        return json.loads(json.dumps(report, ensure_ascii=False, allow_nan=False))


def load_design(path: str | Path, case_id: str | None = None) -> DesignInput:
    """Load a design and the selected case's referenced files."""
    return load_design_input(Path(path), case_id)


def evaluate_design(inputs: DesignInput, *, compare: bool = True) -> DesignResult:
    run = solve_design(inputs)
    report = build_report(run)
    if compare:
        report["comparison"] = compare_plans(run, report)
        report.pop("cost")
    return DesignResult(run.problem.spec, report)


def reassess(ledger: Ledger) -> tuple[Reassessment, ...]:
    return ledger.reassessments()


def diagnose_constraints(
    problem: ConstraintProblem, *, ledger: Ledger | None = None, time_limit_ms: int = 10_000,
    max_conflicts: int = 20, alternatives: int = 3, hard: Iterable[str] = (),
) -> ConstraintDiagnosis:
    if ledger is not None:
        validate_ledger_references(problem, ledger)
    return cast(ConstraintDiagnosis, _diagnose(problem, time_limit_ms=time_limit_ms, max_conflicts=max_conflicts,
                                                alternatives=alternatives, hard=tuple(hard)))
