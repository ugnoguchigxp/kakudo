"""Exclusive selection of quantity-balanced candidate posting groups."""

from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from itertools import combinations
from time import monotonic

from .models import Posting, Search


@dataclass(frozen=True)
class Group:
    erp: tuple[Posting, ...]
    mes: tuple[Posting, ...]
    basis: str

    @property
    def refs(self) -> tuple[str, ...]:
        return tuple(item.ref for item in (*self.erp, *self.mes))

    @property
    def delta(self) -> int:
        return sum(item.ticks for item in self.erp) - sum(item.ticks for item in self.mes)

    @property
    def explained(self) -> int:
        return min(sum(item.ticks for item in side) for side in (self.erp, self.mes))


@dataclass(frozen=True)
class Component:
    refs: tuple[str, ...]
    status: str
    choices: tuple[tuple[Group, ...], ...] = ()


class SearchLimit(Exception):
    pass


def compatible(left: Posting, right: Posting) -> bool:
    first, second = left.row.event_id, right.row.event_id
    return not first or not second or first == second


def candidate_groups(erp: list[Posting], mes: list[Posting], tolerance: int, search: Search,
                     deadline: float) -> list[Group]:
    window = timedelta(minutes=search.window_minutes)
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    groups = []
    checks = 0

    def check():
        nonlocal checks
        checks += 1
        if checks > search.max_checks or monotonic() >= deadline:
            raise SearchLimit

    for anchors, others, is_erp in ((erp, mes, True), (mes, erp, False)):
        indexed = sorted(others, key=lambda item: (item.row.occurred_at, item.ref))
        times = [item.row.occurred_at - epoch for item in indexed]
        for anchor in anchors:
            date = anchor.row.occurred_at - epoch
            lo = bisect_left(times, date - window)
            hi = bisect_right(times, date + window)
            nearby = []
            for index in range(lo, hi):
                check()
                other = indexed[index]
                if other.ticks <= anchor.ticks + tolerance and compatible(anchor, other):
                    nearby.append(other)
            for size in range(1 if is_erp else 2, min(len(nearby), search.max_group_size) + 1):
                for members in combinations(nearby, size):
                    check()
                    if abs(anchor.ticks - sum(item.ticks for item in members)) <= tolerance:
                        if len(groups) >= search.max_candidates:
                            raise SearchLimit
                        left, right = ((anchor,), members) if is_erp else (members, (anchor,))
                        groups.append(Group(left, right, "quantity"))
    return groups


def conflict_components(groups: list[Group]):
    by_ref = defaultdict(list)
    for index, group in enumerate(groups):
        for ref in group.refs:
            by_ref[ref].append(index)
    visited = set()
    for initial in range(len(groups)):
        if initial in visited:
            continue
        pending = [initial]
        visited.add(initial)
        refs, indices = set(), []
        while pending:
            index = pending.pop()
            indices.append(index)
            for ref in groups[index].refs:
                if ref in refs:
                    continue
                refs.add(ref)
                for neighbor in by_ref[ref]:
                    if neighbor not in visited:
                        visited.add(neighbor)
                        pending.append(neighbor)
        yield tuple(sorted(refs)), [groups[index] for index in sorted(indices)]


def resolve(refs: tuple[str, ...], groups: list[Group], deadline: float) -> Component:
    if monotonic() >= deadline:
        return Component(refs, "limited")
    if len(groups) == 1:
        return Component(refs, "suggested", ((groups[0],),))

    from ortools.sat.python import cp_model

    weights = [group.explained for group in groups]
    if sum(weights) >= 2**62:
        return Component(refs, "limited")
    model = cp_model.CpModel()
    choose = [model.new_bool_var(f"group_{index}") for index in range(len(groups))]
    variables = defaultdict(list)
    for group, variable in zip(groups, choose, strict=True):
        for ref in group.refs:
            variables[ref].append(variable)
    for index, ref in enumerate(refs):
        model.add_exactly_one([*variables[ref], model.new_bool_var(f"unmatched_{index}")])
    objective = sum(variable * weight for variable, weight in zip(choose, weights, strict=True))
    model.maximize(objective)

    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1

    def solve():
        remaining = deadline - monotonic()
        if remaining <= 0:
            return cp_model.UNKNOWN
        solver.parameters.max_time_in_seconds = remaining
        return solver.solve(model)

    def selection():
        return tuple(index for index, variable in enumerate(choose) if solver.value(variable))

    status = solve()
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return Component(refs, "limited")
    indices = selection()
    best = tuple(groups[index] for index in indices)
    if status == cp_model.FEASIBLE:
        return Component(refs, "limited", (best,))

    model.add(objective == sum(weights[index] for index in indices))
    model.add(sum(choose[index] for index in indices) < len(indices))
    model.clear_objective()
    status = solve()
    if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return Component(refs, "ambiguous", (best, tuple(groups[index] for index in selection())))
    return Component(refs, "suggested" if status == cp_model.INFEASIBLE else "limited", (best,))


def suggest(erp: list[Posting], mes: list[Posting], tolerance: int, search: Search,
            deadline: float) -> list[Component]:
    if not erp or not mes:
        return []
    try:
        groups = candidate_groups(erp, mes, tolerance, search, deadline)
    except SearchLimit:
        return [Component(tuple(sorted(row.ref for row in (*erp, *mes))), "limited")]
    return [resolve(refs, group, deadline) for refs, group in conflict_components(groups)]

