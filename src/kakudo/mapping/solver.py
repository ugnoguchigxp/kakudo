"""Search with CP-SAT and classify the outcome using independent verification."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Literal

from ortools.sat.python import cp_model

from .models import Contract, Evidence, Expression
from .problem import Problem
from .verification import Proof, explain_infeasible, verify

SearchStatus = Literal["optimal", "feasible", "infeasible", "unknown"]


@dataclass(frozen=True)
class ModelConstraint:
    kind: Literal["required_output", "output_limit", "input_capacity", "dependency", "exclusion", "fixed_candidate"]
    subjects: tuple[str, ...]
    limit: int | None = None


@dataclass(frozen=True)
class SearchResult:
    status: SearchStatus
    selection: list[str] | None = None
    model_constraints: tuple[ModelConstraint, ...] = ()


class Solution(Contract):
    status: SearchStatus
    search_status: SearchStatus
    selection: list[str] | None
    score: int | None
    mapping: dict[str, Expression]
    proof: Proof
    partial: bool
    unconfirmed_evidence: tuple[Evidence, ...]
    model_constraints: tuple[ModelConstraint, ...] = ()
    conflict: tuple[ModelConstraint, ...] | None = None


class SolverInconsistency(ValueError):
    def __init__(self, search_status: SearchStatus, proof: Proof):
        self.search_status = search_status
        self.proof = proof
        super().__init__(f"CP-SAT returned {search_status}, but Z3 found a witness for {proof.query}")


def search(problem: Problem) -> SearchResult:
    deadline = time.monotonic() + problem.experiment.search_ms / 1000
    model = cp_model.CpModel()
    variables = {item.id: model.new_bool_var(item.id) for item in problem.candidates}
    constraints: list[ModelConstraint] = []
    for field in problem.spec.target:
        count = sum(variables[item.id] for item in problem.candidates if field.id in item.outputs)
        if field.required:
            model.add(count == 1)
            constraints.append(ModelConstraint("required_output", (field.id,)))
        else:
            limit = 0 if field.excluded else 1
            model.add(count <= limit)
            constraints.append(ModelConstraint("output_limit", (field.id,), limit))
    for field, capacity in problem.experiment.capacities.items():
        usages = [variables[item.id] for item in problem.candidates if field in item.inputs]
        model.add(sum(usages) <= min(capacity, len(usages)))
        constraints.append(ModelConstraint("input_capacity", (field,), capacity))
    for candidate, requirements in problem.experiment.requires.items():
        if candidate in variables:
            for required in requirements:
                if required in variables:
                    model.add_implication(variables[candidate], variables[required])
                else:
                    model.add(variables[candidate] == 0)
                constraints.append(ModelConstraint("dependency", (candidate, required)))
    for left, right in problem.experiment.excludes:
        if left in variables and right in variables:
            model.add(variables[left] + variables[right] <= 1)
            constraints.append(ModelConstraint("exclusion", tuple(sorted((left, right)))))
    for candidate in problem.fixed_candidates:
        if candidate not in variables:
            raise ValueError(f"cannot fix an unchecked candidate: {candidate}")
        model.add(variables[candidate] == 1)
        constraints.append(ModelConstraint("fixed_candidate", (candidate,)))
    model.maximize(sum(item.score * variables[item.id] for item in problem.candidates))

    invalid = model.validate()
    if invalid:
        raise ValueError(f"CP-SAT rejected the mapping model: {invalid}")
    model_constraints = tuple(constraints)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return SearchResult("unknown", model_constraints=model_constraints)
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.random_seed = problem.experiment.seed
    solver.parameters.max_time_in_seconds = remaining
    status = solver.solve(model)
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        selection = sorted(key for key, variable in variables.items() if solver.value(variable))
        return SearchResult("optimal" if status == cp_model.OPTIMAL else "feasible", selection, model_constraints)
    if status == cp_model.INFEASIBLE:
        return SearchResult("infeasible", model_constraints=model_constraints)
    if status == cp_model.UNKNOWN:
        return SearchResult("unknown", model_constraints=model_constraints)
    raise ValueError(f"CP-SAT rejected the mapping model: {solver.status_name(status)}")


def solve(problem: Problem) -> Solution:
    searched = search(problem)
    proof = verify(problem, searched.selection)
    if proof.status == "SAT" and searched.status in ("infeasible", "optimal"):
        raise SolverInconsistency(searched.status, proof)
    if searched.selection is None:
        status = "infeasible" if proof.status == "UNSAT" else "unknown"
    else:
        status = "optimal" if proof.status == "UNSAT" else "feasible"
    selected = set(searched.selection or ())
    mapping: dict[str, Expression] = {}
    unconfirmed_evidence: list[Evidence] = []
    for candidate in problem.candidates:
        if candidate.id in selected:
            mapping.update(candidate.outputs)
            for item in candidate.unconfirmed_evidence:
                if item not in unconfirmed_evidence:
                    unconfirmed_evidence.append(item)
    conflict = None
    if status == "infeasible":
        keys = explain_infeasible(problem)
        if keys is not None:
            conflict = tuple(ModelConstraint(kind, subjects, limit) for kind, subjects, limit in keys)
    return Solution(
        status=status, search_status=searched.status, selection=searched.selection,
        score=proof.score, mapping=mapping, proof=proof, partial=bool(unconfirmed_evidence),
        unconfirmed_evidence=tuple(unconfirmed_evidence),
        model_constraints=searched.model_constraints, conflict=conflict,
    )
