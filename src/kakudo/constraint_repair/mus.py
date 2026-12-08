"""Shrink an unsatisfiable set of labelled constraints to a minimal one."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import TypeVar

T = TypeVar("T")


class Undecided(Exception):
    """A satisfiability check stopped without an answer, usually at the time limit."""

    def __init__(self, reason: str | None = None):
        self.reason = reason or "unknown"
        super().__init__(self.reason)


def minimize(items: Sequence[T], unsat_core: Callable[[Sequence[T]], Sequence[T] | None]) -> list[T]:
    """Return a minimal unsatisfiable subset of ``items`` by deletion.

    ``unsat_core(subset)`` returns ``None`` when the subset is satisfiable and an
    unsatisfiable part of it otherwise (the whole subset is a valid answer). It raises
    :class:`Undecided` when it cannot tell. The order of ``items`` fixes which
    elements are tried first, so the result is deterministic for a deterministic check.
    """
    order = {item: index for index, item in enumerate(items)}
    keep = list(items)
    necessary: set[T] = set()
    index = 0
    while index < len(keep):
        candidate = keep[index]
        if candidate in necessary:
            index += 1
            continue
        trial = keep[:index] + keep[index + 1:]
        core = unsat_core(trial)
        if core is None:
            necessary.add(candidate)
            index += 1
            continue
        allowed = set(core) | necessary
        keep = sorted((item for item in trial if item in allowed), key=order.__getitem__)
        index = sum(1 for item in keep if order[item] < order[candidate])
    return keep
