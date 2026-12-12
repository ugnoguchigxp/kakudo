"""Search with CP-SAT: feasibility under assumptions, hitting sets and cheapest repairs."""

from __future__ import annotations

import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Literal

from ortools.sat.python import cp_model

from .models import ConstraintProblem, Requirement, Term
from .mus import Undecided


def _solve(model: cp_model.CpModel, deadline: float) -> tuple[int, cp_model.CpSolver]:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise Undecided("time_limit")
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.random_seed = 0
    solver.parameters.max_time_in_seconds = remaining
    status = solver.solve(model)
    if status == cp_model.MODEL_INVALID:
        raise ValueError(f"CP-SAT rejected the constraint model: {model.validate()}")
    if status == cp_model.UNKNOWN:
        raise Undecided("time_limit")
    return int(status), solver


class _Encoding:
    def __init__(self, problem: ConstraintProblem):
        self.problem = problem
        self.model = cp_model.CpModel()
        self.variables = {item.id: self.model.new_int_var(item.min, item.max, item.id) for item in problem.variables}
        self.bounds = {item.id: (item.min, item.max) for item in problem.variables}
        self.products: dict[tuple[str, ...], tuple[cp_model.IntVar, int, int]] = {}

    def _product(self, names: tuple[str, ...]):
        if len(names) == 1:
            return self.variables[names[0]]
        key = tuple(sorted(names))
        if key not in self.products:
            accumulated, low, high = self.variables[key[0]], *self.bounds[key[0]]
            for index, name in enumerate(key[1:], start=2):
                other_low, other_high = self.bounds[name]
                corners = [low * other_low, low * other_high, high * other_low, high * other_high]
                low, high = min(corners), max(corners)
                product = self.model.new_int_var(low, high, f"product_{len(self.products)}_{index}")
                self.model.add_multiplication_equality(product, [accumulated, self.variables[name]])
                accumulated = product
            self.products[key] = (accumulated, low, high)
        return self.products[key][0]

    def side(self, terms: Sequence[Term]):
        return sum(term.coef * self._product(term.vars) if term.vars else term.coef for term in terms)

    def add(self, requirement: Requirement, slack=None):
        if requirement.bound is not None:
            bound = requirement.bound
            left, right = self.variables[bound.variable], bound.value
            if slack is not None:
                left = left - slack if bound.operator == "<=" else left + slack
            operator = bound.operator
        else:
            relation = requirement.relation
            assert relation is not None  # Requirement requires a bound or a relation
            left, right, operator = self.side(relation.left), self.side(relation.right), relation.operator
        if operator == "<=":
            return self.model.add(left <= right)
        if operator == ">=":
            return self.model.add(left >= right)
        return self.model.add(left == right)


class Checker:
    """One model with an activation literal per requirement, queried with assumptions."""

    def __init__(self, problem: ConstraintProblem):
        self.encoding = _Encoding(problem)
        self.literals = {}
        for requirement in problem.requirements:
            literal = self.encoding.model.new_bool_var(f"active_{requirement.id}")
            self.encoding.add(requirement).only_enforce_if(literal)
            self.literals[requirement.id] = literal
        self.by_index = {literal.index: id_ for id_, literal in self.literals.items()}

    def core(self, active: Iterable[str], deadline: float) -> list[str] | None:
        """Return None if the active requirements can hold together, else a conflicting part of them."""
        active = list(active)
        model = self.encoding.model
        model.clear_assumptions()
        model.add_assumptions([self.literals[id_] for id_ in active])
        status, solver = _solve(model, deadline)
        if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            return None
        found = {self.by_index[index] for index in solver.sufficient_assumptions_for_infeasibility() if index in self.by_index}
        chosen = [id_ for id_ in active if id_ in found]
        return chosen or active


def _components(conflicts: Sequence[Sequence[str]]) -> list[list[int]]:
    """Group conflicts that share a requirement; separate groups can be hit independently."""
    parent = list(range(len(conflicts)))

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    owner: dict[str, int] = {}
    for index, conflict in enumerate(conflicts):
        for id_ in conflict:
            if id_ in owner:
                parent[root(index)] = root(owner[id_])
            else:
                owner[id_] = index
    groups: dict[int, list[int]] = {}
    for index in range(len(conflicts)):
        groups.setdefault(root(index), []).append(index)
    return list(groups.values())


class HittingSets:
    """Cheapest set of requirements meeting every conflict; ties keep earlier requirements.

    Cost, then count, then the file-order tie-break are all separable over groups of
    conflicts that share no requirement, so each group is solved on its own and cached.
    """

    def __init__(self, weights: dict[str, int], order: Sequence[str]):
        self.weights = weights
        self.position = {id_: index for index, id_ in enumerate(order)}
        self.cache: dict[frozenset[frozenset[str]], list[str]] = {}

    def __call__(self, conflicts: Sequence[Sequence[str]], deadline: float) -> list[str]:
        chosen: list[str] = []
        for group in _components(conflicts):
            key = frozenset(frozenset(conflicts[index]) for index in group)
            if key not in self.cache:
                order = sorted({id_ for members in key for id_ in members}, key=self.position.__getitem__)
                self.cache[key] = hitting_set([sorted(members) for members in key], self.weights, order, deadline)
            chosen += self.cache[key]
        return sorted(chosen, key=self.position.__getitem__)


def hitting_set(conflicts: Sequence[Sequence[str]], weights: dict[str, int], order: Sequence[str],
                deadline: float) -> list[str]:
    """Cheapest set of requirements meeting every conflict in one CP-SAT model."""
    members = [id_ for id_ in order if any(id_ in conflict for conflict in conflicts)]
    model = cp_model.CpModel()
    chosen = {id_: model.new_bool_var(id_) for id_ in members}
    for conflict in conflicts:
        model.add_bool_or([chosen[id_] for id_ in conflict])
    cost = sum(weights[id_] * chosen[id_] for id_ in members)
    count = sum(chosen.values())
    return _lexicographic(model, chosen, members, (cost, count), deadline)


def _lexicographic(model: cp_model.CpModel, chosen: dict, members: Sequence[str], objectives, deadline: float) -> list[str]:
    for objective in objectives:
        _fix_minimum(model, objective, deadline)
    model.clear_objective()
    status, solver = _solve(model, deadline)
    current = {id_ for id_ in members if solver.value(chosen[id_])}
    for id_ in members:
        if id_ not in current:
            model.add(chosen[id_] == 0)
            continue
        model.clear_assumptions()
        model.add_assumptions([chosen[id_].Not()])
        status, solver = _solve(model, deadline)
        model.clear_assumptions()
        if status == cp_model.INFEASIBLE:
            model.add(chosen[id_] == 1)
        else:
            model.add(chosen[id_] == 0)
            current = {key for key in members if solver.value(chosen[key])}
    return [id_ for id_ in members if id_ in current]


def _fix_minimum(model: cp_model.CpModel, objective, deadline: float) -> None:
    """Minimize ``objective`` and keep it at its minimum for the following stages."""
    if isinstance(objective, int):
        return
    model.minimize(objective)
    status, solver = _solve(model, deadline)
    if status == cp_model.INFEASIBLE:
        raise ValueError("the model became infeasible while breaking ties")
    if status != cp_model.OPTIMAL:
        raise Undecided("time_limit")
    model.add(objective == solver.value(objective))
    model.clear_objective()


@dataclass(frozen=True)
class Change:
    requirement_id: str
    action: Literal["relax", "remove"]
    slack: int
    cost: int


@dataclass(frozen=True)
class Plan:
    changes: tuple[Change, ...]
    cost: int
    optimal: bool

    @property
    def ids(self) -> frozenset[str]:
        return frozenset(change.requirement_id for change in self.changes)


def cheapest_repair(problem: ConstraintProblem, deadline: float, *, only: str | None = None,
                    exclude: Sequence[frozenset[str]] = ()) -> Plan | None:
    """Find the cheapest permitted change that lets every requirement hold.

    Ties are broken by fewer changes, then by keeping earlier requirements unchanged,
    then by relaxing instead of removing, then by smaller relaxations in file order.
    ``only`` restricts the search to relaxing that one requirement. Returns None when
    no permitted change works.
    """
    encoding = _Encoding(problem)
    model = encoding.model
    changed, removed, slack = {}, {}, {}
    cost_terms = []
    for requirement in problem.requirements:
        may_change = requirement.changeable and (only is None or requirement.id == only)
        may_remove = may_change and only is None and requirement.remove_cost is not None
        may_relax = may_change and requirement.relax is not None
        if not (may_remove or may_relax):
            encoding.add(requirement)
            continue
        parts = []
        if may_relax:
            relax = requirement.relax
            assert relax is not None  # may_relax implies a relax rule
            relaxed = model.new_bool_var(f"relaxed_{requirement.id}")
            amount = model.new_int_var(0, requirement.max_slack, f"slack_{requirement.id}")
            model.add(amount >= relaxed)
            model.add(amount <= requirement.max_slack * relaxed)
            slack[requirement.id] = amount
            cost_terms += [relax.fixed_cost * relaxed, relax.cost_per_unit * amount]
            parts.append(relaxed)
            constraint = encoding.add(requirement, amount)
        else:
            constraint = encoding.add(requirement)
        if may_remove:
            gone = model.new_bool_var(f"removed_{requirement.id}")
            removed[requirement.id] = gone
            assert requirement.remove_cost is not None  # may_remove implies a remove cost
            cost_terms.append(requirement.remove_cost * gone)
            parts.append(gone)
            constraint.only_enforce_if(gone.Not())
        if len(parts) == 2:
            model.add(sum(parts) <= 1)
        flag = model.new_bool_var(f"changed_{requirement.id}")
        model.add(flag == sum(parts))
        changed[requirement.id] = flag
    for ids in exclude:
        literals = [changed[id_] for id_ in ids if id_ in changed]
        if len(literals) == len(ids):
            model.add(sum(literals) <= len(literals) - 1)

    members = list(changed)
    cost = sum(cost_terms)
    if not isinstance(cost, int):
        model.minimize(cost)
    status, solver = _solve(model, deadline)
    if status == cp_model.INFEASIBLE:
        return None
    optimal = status == cp_model.OPTIMAL
    if optimal:
        if not isinstance(cost, int):
            model.add(cost == solver.value(cost))
        model.clear_objective()
        try:
            kept = set(_lexicographic(model, changed, members, (sum(changed.values()),), deadline))
            # Unchanged requirements already have zero slack, so only changed ones need a stage.
            for objective in (sum(removed.values()), sum(slack.values()),
                              *(slack[id_] for id_ in members if id_ in slack and id_ in kept)):
                _fix_minimum(model, objective, deadline)
            status, solver = _solve(model, deadline)
        except Undecided:
            pass  # The cost-optimal solution found first stays valid; only the tie-break is incomplete.
    changes = []
    for requirement in problem.requirements:
        id_ = requirement.id
        if id_ not in changed or not solver.value(changed[id_]):
            continue
        if id_ in removed and solver.value(removed[id_]):
            assert requirement.remove_cost is not None  # only removable requirements enter `removed`
            changes.append(Change(id_, "remove", 0, requirement.remove_cost))
        else:
            assert requirement.relax is not None  # a changed, unremoved requirement was relaxed
            amount = solver.value(slack[id_])
            changes.append(Change(id_, "relax", amount, requirement.relax.fixed_cost + requirement.relax.cost_per_unit * amount))
    return Plan(tuple(changes), sum(change.cost for change in changes), optimal)
