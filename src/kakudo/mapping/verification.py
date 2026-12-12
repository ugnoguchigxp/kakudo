"""Independently check mapping feasibility and strict improvement with Z3."""

from __future__ import annotations

import time
from typing import Literal, cast

import z3

from .models import Contract
from .problem import Problem, check_frozen_candidates, validate_selection


ProofStatus = Literal["SAT", "UNSAT", "UNKNOWN"]
ConstraintKind = Literal["required_output", "output_limit", "input_capacity", "dependency", "exclusion", "fixed_candidate"]


class Proof(Contract):
    schema_version: Literal[1] = 1
    problem_id: str
    query: Literal["feasibility", "strict_improvement"]
    status: ProofStatus
    selection: list[str] | None = None
    score: int | None = None
    witness: list[str] | None = None
    witness_score: int | None = None
    lower_bound: int | None = None
    upper_bound: int | None = None
    upper_bound_basis: str | None = None
    gap: int | None = None
    reason: str | None = None


ConstraintKey = tuple[ConstraintKind, tuple[str, ...], int | None]


class Encoding:
    def __init__(self, problem: Problem, seed: int | None = None, track: bool = False):
        self.problem = problem
        self.context = z3.Context()
        self.solver = z3.Solver(ctx=self.context)
        self.solver.set(random_seed=problem.experiment.seed if seed is None else seed)
        self.track = track
        self.tracked: list[tuple[ConstraintKey, z3.BoolRef]] = []
        self.variables = {
            item.id: z3.Bool(f"selected_{index}", ctx=self.context)
            for index, item in enumerate(problem.candidates)
        }
        self.zero = z3.IntVal(0, ctx=self.context)
        self.score = self.total((item.id, item.score) for item in problem.candidates)
        for field in problem.spec.target:
            count = self.total((item.id, 1) for item in problem.candidates if field.id in item.outputs)
            if field.required:
                self._add(("required_output", (field.id,), None), cast(z3.BoolRef, count == 1))
            else:
                limit = 0 if field.excluded else 1
                self._add(("output_limit", (field.id,), limit), count <= limit)
        for field, capacity in problem.experiment.capacities.items():
            count = self.total((item.id, 1) for item in problem.candidates if field in item.inputs)
            self._add(("input_capacity", (field,), capacity), count <= capacity)
        for candidate, requirements in problem.experiment.requires.items():
            if candidate in self.variables:
                for requirement in requirements:
                    required = self.variables.get(requirement, z3.BoolVal(False, ctx=self.context))
                    self._add(("dependency", (candidate, requirement), None),
                              cast(z3.BoolRef, z3.Implies(self.variables[candidate], required)))
        for left, right in problem.experiment.excludes:
            if left in self.variables and right in self.variables:
                self._add(("exclusion", tuple(sorted((left, right))), None),
                          cast(z3.BoolRef, z3.Not(z3.And(self.variables[left], self.variables[right]))))
        for candidate in problem.fixed_candidates:
            if candidate not in self.variables:
                raise ValueError(f"cannot fix an unchecked candidate: {candidate}")
            self._add(("fixed_candidate", (candidate,), None), self.variables[candidate])

    def _add(self, key: ConstraintKey, formula: z3.BoolRef) -> None:
        if not self.track:
            self.solver.add(formula)
            return
        label = z3.Bool(f"constraint_{len(self.tracked)}", ctx=self.context)
        self.solver.add(z3.Implies(label, formula))
        self.tracked.append((key, label))

    def total(self, contributions) -> z3.ArithRef:
        return cast(z3.ArithRef, z3.Sum([self.zero, *(z3.If(self.variables[key], weight, 0) for key, weight in contributions)]))

    def check(self, deadline: float, assumptions: tuple[z3.BoolRef, ...] = ()):
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining < 1:
            return z3.unknown, "time_limit"
        self.solver.set(timeout=min(remaining, 2**32 - 2))
        answer = self.solver.check(*assumptions)
        return answer, self.solver.reason_unknown() if answer == z3.unknown else None

    def fixed(self, selection: list[str]) -> tuple[z3.BoolRef, ...]:
        chosen = set(selection)
        if len(chosen) != len(selection) or chosen - self.variables.keys():
            raise ValueError("selection contains duplicated or unknown candidate IDs")
        return tuple(var if key in chosen else cast(z3.BoolRef, z3.Not(var)) for key, var in self.variables.items())

    def selection(self) -> list[str]:
        model = self.solver.model()
        return [key for key, var in self.variables.items() if z3.is_true(model.eval(var, model_completion=True))]

    def require_improvement(self, score: int) -> None:
        maximum_by_output: dict[str, int] = {}
        for candidate in self.problem.candidates:
            # Charge the entire score of each candidate to one of its outputs.
            # Each output can have at most one producer, including bundled candidates.
            output = min(candidate.outputs)
            maximum_by_output[output] = max(maximum_by_output.get(output, 0), candidate.score)
        self.solver.add(self.score <= sum(maximum_by_output.values()), self.score > score)


def _unproven(problem: Problem, selection: list[str] | None, score: int | None, reason: str | None) -> Proof:
    upper = sum(max(0, item.score) for item in problem.candidates)
    return Proof(
        problem_id=problem.id, query="feasibility" if selection is None else "strict_improvement",
        status="UNKNOWN", selection=selection, score=score, lower_bound=score,
        upper_bound=upper, upper_bound_basis="sum_of_positive_candidate_scores",
        gap=upper - score if score is not None else None, reason=reason,
    )


def check_selection(problem: Problem, selection: list[str]) -> str:
    """Ask Z3 whether that exact selection meets the selection constraints."""
    deadline = time.monotonic() + problem.experiment.verify_ms / 1000
    encoding = Encoding(problem)
    answer, _ = encoding.check(deadline, encoding.fixed(selection))
    return str(answer).upper()


def verify(problem: Problem, selection: list[str] | None) -> Proof:
    """Check feasibility or independently prove that no better selection exists."""
    deadline = time.monotonic() + problem.experiment.verify_ms / 1000
    check_frozen_candidates(problem)
    score = validate_selection(problem, selection)[0] if selection is not None else None
    if time.monotonic() >= deadline:
        return _unproven(problem, selection, score, "time_limit")
    encoding = Encoding(problem)
    if selection is not None:
        fixed, reason = encoding.check(deadline, encoding.fixed(selection))
        if fixed == z3.unsat:
            raise ValueError("Z3 rejected a selection accepted by the mapping validator")
        if fixed == z3.unknown:
            return _unproven(problem, selection, score, reason)
        assert score is not None  # validate_selection scored the selection above
        encoding.require_improvement(score)
    answer, reason = encoding.check(deadline)
    witness = encoding.selection() if answer == z3.sat else None
    witness_score = validate_selection(problem, witness)[0] if witness is not None else None
    upper = sum(max(0, item.score) for item in problem.candidates)
    basis = "sum_of_positive_candidate_scores"
    if answer == z3.unsat:
        upper = score
        basis = "strict_improvement_unsat" if score is not None else None
    lower = max((value for value in (score, witness_score) if value is not None), default=None)
    if upper is not None and lower is not None and upper < lower:
        raise ValueError("verification bounds inconsistent with the independently evaluated score")
    if answer == z3.sat and score is not None:
        assert witness_score is not None  # a SAT answer always yields a witness
        if witness_score <= score:
            raise ValueError("verification returned a witness without strict improvement")
    return Proof(
        problem_id=problem.id, query="feasibility" if score is None else "strict_improvement",
        status=cast(ProofStatus, str(answer).upper()), selection=selection, score=score, witness=witness,
        witness_score=witness_score, lower_bound=lower, upper_bound=upper, upper_bound_basis=basis,
        gap=upper - lower if upper is not None and lower is not None else None,
        reason=reason,
    )


def explain_infeasible(problem: Problem) -> list[ConstraintKey] | None:
    """Return a minimal set of selection constraints that cannot hold together, or None if undecided."""
    from kakudo.constraint_repair.mus import Undecided, minimize

    deadline = time.monotonic() + problem.experiment.verify_ms / 1000
    encoding = Encoding(problem, track=True)
    labels = [label for _, label in encoding.tracked]

    def core(subset):
        answer, reason = encoding.check(deadline, tuple(labels[index] for index in subset))
        if answer == z3.sat:
            return None
        if answer == z3.unknown:
            raise Undecided(reason)
        found = {str(label) for label in encoding.solver.unsat_core()}
        return [index for index in subset if str(labels[index]) in found]

    try:
        start = core(range(len(labels)))
        if start is None:
            raise ValueError("Z3 found a selection for a mapping reported as infeasible")
        found = minimize(start, core)
    except Undecided:
        return None
    keys: list[ConstraintKey] = []
    for index in found:
        if encoding.tracked[index][0] not in keys:
            keys.append(encoding.tracked[index][0])
    return keys
