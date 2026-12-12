"""Check CP-SAT conclusions against an independently built Z3 model."""

from __future__ import annotations

import time
from collections.abc import Iterable, Sequence
from functools import reduce
from typing import Literal, cast

import z3

from .cpsat import Plan
from .models import ConstraintProblem, Requirement, Term

Answer = Literal["SAT", "UNSAT", "UNKNOWN"]


def _times(left: z3.ArithRef, right: z3.ArithRef) -> z3.ArithRef:
    return cast(z3.ArithRef, left * right)


class Z3Check:
    def __init__(self, problem: ConstraintProblem):
        self.problem = problem
        self.context = z3.Context()
        self.variables = {item.id: z3.Int(item.id, ctx=self.context) for item in problem.variables}
        self.domain = {
            item.id: z3.And(self.variables[item.id] >= item.min, self.variables[item.id] <= item.max)
            for item in problem.variables
        }

    def _side(self, terms: Sequence[Term]) -> z3.ArithRef:
        parts: list[z3.ArithRef] = []
        for term in terms:
            value: z3.ArithRef = z3.IntVal(term.coef, ctx=self.context)
            if term.vars:
                value = _times(value, reduce(_times, (self.variables[name] for name in term.vars)))
            parts.append(value)
        return cast(z3.ArithRef, z3.Sum(parts)) if len(parts) > 1 else parts[0]

    def requirement(self, requirement: Requirement, value=None) -> z3.BoolRef:
        if requirement.bound is not None:
            bound = requirement.bound
            left = self.variables[bound.variable]
            right = bound.value if value is None else value
            operator = bound.operator
        else:
            relation = requirement.relation
            assert relation is not None  # Requirement requires a bound or a relation
            left, right, operator = self._side(relation.left), self._side(relation.right), relation.operator
        if operator == "<=":
            return cast(z3.BoolRef, left <= right)
        if operator == ">=":
            return cast(z3.BoolRef, left >= right)
        return cast(z3.BoolRef, left == right)

    def check(self, formulas: Iterable[z3.BoolRef], deadline: float, variables: Iterable[str] | None = None) -> Answer:
        """Check the formulas within the variable domains.

        ``variables`` may name the variables the formulas use; the other domains are
        non-empty and independent, so leaving them out does not change the answer.
        """
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining < 1:
            return "UNKNOWN"
        solver = z3.Solver(ctx=self.context)
        solver.set(random_seed=0, timeout=min(remaining, 2**32 - 2))
        domain = self.domain.values() if variables is None else (self.domain[name] for name in set(variables))
        solver.add(*domain, *formulas)
        return cast(Answer, str(solver.check()).upper())

    def subset(self, ids: Iterable[str], deadline: float) -> Answer:
        requirements = [self.problem.requirement(id_) for id_ in ids]
        used = [name for item in requirements for name in item.variable_ids]
        return self.check((self.requirement(item) for item in requirements), deadline, used)

    def after(self, plan: Plan, requirements: Sequence[Requirement] | None = None) -> list[z3.BoolRef]:
        changes = {change.requirement_id: change for change in plan.changes}
        formulas = []
        for requirement in self.problem.requirements if requirements is None else requirements:
            change = changes.get(requirement.id)
            if change is None:
                formulas.append(self.requirement(requirement))
            elif change.action == "relax":
                formulas.append(self.requirement(requirement, requirement.change_value(change.slack)))
        return formulas

    def cheaper_repair(self, cost: int, requirements: Sequence[Requirement] | None = None) -> list[z3.BoolRef]:
        """Formulas that hold exactly when some permitted change costs less than ``cost``.

        Helper names contain ``#``, which variable IDs cannot, so they never alias an input variable.
        """
        formulas: list[z3.BoolRef] = []
        costs: list[z3.ArithRef] = []
        for requirement in self.problem.requirements if requirements is None else requirements:
            if not requirement.changeable:
                formulas.append(self.requirement(requirement))
                continue
            options: list[tuple[z3.BoolRef, z3.ArithRef]] = []
            if requirement.relax is not None:
                relax = requirement.relax
                assert requirement.bound is not None  # relax applies only to bounds
                amount = z3.Int(f"slack#{requirement.id}", ctx=self.context)
                formulas.append(cast(z3.BoolRef, z3.And(amount >= 0, amount <= requirement.max_slack)))
                value = requirement.bound.value + amount if requirement.bound.operator == "<=" else requirement.bound.value - amount
                options.append((self.requirement(requirement, value),
                                cast(z3.ArithRef, z3.If(amount > 0, relax.fixed_cost + cast(z3.ArithRef, relax.cost_per_unit * amount), 0))))
            else:
                options.append((self.requirement(requirement), z3.IntVal(0, ctx=self.context)))
            if requirement.remove_cost is not None:
                gone = z3.Bool(f"removed#{requirement.id}", ctx=self.context)
                holds, price = options[0]
                formulas.append(cast(z3.BoolRef, z3.Or(gone, holds)))
                costs.append(cast(z3.ArithRef, z3.If(gone, requirement.remove_cost, price)))
            else:
                formulas.append(options[0][0])
                costs.append(options[0][1])
        total = cast(z3.ArithRef, z3.Sum(costs)) if costs else z3.IntVal(0, ctx=self.context)
        formulas.append(total < cost)
        return formulas
