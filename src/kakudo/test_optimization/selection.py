"""Weighted set cover and budgeted maximum coverage over explicit checks."""

from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
import heapq
import math


MICROS = 1_000_000
MODES = ("quick", "standard", "optimized", "deep", "full")
NO_PREREQUISITES = frozenset()


def time_units(seconds, *, budget=False):
    if type(seconds) not in (float, int) or not 0 <= seconds <= 10**9:
        raise ValueError("Seconds must be a finite number between 0 and 1,000,000,000")
    value = Decimal(str(seconds)) * MICROS
    rounding = ROUND_FLOOR if budget else ROUND_CEILING
    return int(value.to_integral_value(rounding=rounding))


@dataclass(frozen=True)
class Candidate:
    id: str
    seconds: float
    checks: frozenset[str]
    mandatory: bool = False
    requires: tuple[str, ...] = ()
    priority: int = 0
    fixtures: tuple[str, ...] = ()


class Selection:
    def __init__(self, tests, weights=None, required=()):
        self.tests = {test.id: test for test in tests}
        if len(self.tests) != len(tests):
            raise ValueError("Duplicate test identifiers")
        self.costs = {test.id: time_units(test.seconds) for test in tests}
        self.weights = dict(weights or {})
        if any(type(weight) not in (float, int) or not 0 < weight <= 10**9 for weight in self.weights.values()):
            raise ValueError("Check weights must be finite positive numbers")
        self.required = set(required)
        self.targets = self.required.union(*(test.checks for test in tests))
        self.mandatory = {test.id for test in tests if test.mandatory}
        for test in tests:
            missing = set(test.requires) - self.tests.keys()
            if missing:
                raise ValueError(f"Unknown prerequisite of {test.id}: {', '.join(sorted(missing))}")
        self.closures = {}
        self.dependents = defaultdict(set)
        self.expand_dependencies()

    def expand_dependencies(self):
        roots = [test.id for test in self.tests.values() if not test.requires]
        pending = {test.id: set(test.requires) for test in self.tests.values() if test.requires}
        downstream = defaultdict(list)
        for test, prereqs in pending.items():
            for prereq in prereqs:
                downstream[prereq].append(test)
        visited = closure_links = 0
        for test in roots:
            visited += 1
            for child in downstream[test]:
                pending[child].remove(test)
                if pending[child]:
                    continue
                closure = set(self.tests[child].requires)
                for prereq in self.tests[child].requires:
                    closure.update(self.closures.get(prereq, ()))
                closure_links += len(closure)
                if closure_links > 1_000_000:
                    raise ValueError("Test prerequisites exceed the analyzed dependency limit")
                self.closures[child] = closure
                for prereq in closure:
                    self.dependents[prereq].add(child)
                roots.append(child)
        if visited != len(self.tests):
            raise ValueError("Test prerequisites contain a cycle")

    def closure(self, ids):
        result = set(ids)
        for test in ids:
            result.update(self.closures.get(test, ()))
        return result

    def value(self, checks):
        return math.fsum(self.weights.get(check, 1) for check in checks)

    def measure(self, ids):
        checks = set()
        cost = 0
        for test in ids:
            cost += self.costs[test]
            checks.update(self.tests[test].checks)
        return cost, checks

    def greedy(self, initial, targets, budget):
        chosen = set(initial)
        cost, checks = self.measure(chosen)
        missing = set(targets) - checks
        if not missing or budget is not None and cost > budget:
            return chosen

        queue = []
        loads = defaultdict(int)

        def enqueue(test):
            loads[test] += 1
            if test in chosen:
                return
            bundle = set(self.closures.get(test, NO_PREREQUISITES) - chosen)
            bundle.add(test)
            added_cost, covers = self.measure(bundle)
            if budget is not None and cost + added_cost > budget:
                return
            gain = self.value(covers & missing)
            if gain:
                heapq.heappush(queue, (-gain / max(added_cost, 1), -gain, added_cost,
                                       -self.tests[test].priority, test, loads[test]))

        for test in self.tests:
            enqueue(test)
        while missing and queue:
            ratio, gain, added_cost, _, test, version = heapq.heappop(queue)
            if test in chosen or version != loads[test]:
                continue
            bundle = set(self.closures.get(test, NO_PREREQUISITES) - chosen)
            bundle.add(test)
            actual_cost, covers = self.measure(bundle)
            if budget is not None and cost + actual_cost > budget:
                continue
            actual_gain = self.value(covers & missing)
            if actual_gain <= 0:
                continue
            # Gains can only decrease while cost is fixed. The inverted dependency index
            # refreshes scores whose package costs decreased after a prerequisite was selected.
            if actual_cost != added_cost or -actual_gain != gain or -actual_gain / max(actual_cost, 1) != ratio:
                enqueue(test)
                continue
            chosen.update(bundle)
            missing.difference_update(covers)
            cost += actual_cost
            for affected in set().union(*(self.dependents.get(id, ()) for id in bundle)):
                enqueue(affected)
        return chosen

    def exact(self, fixed, required, budget):
        """Compare greedy with exhaustive search on small sets."""
        if len(self.tests) > 14:
            return None
        optional = sorted(self.tests.keys() - fixed)
        fixed_cost, fixed_checks = self.measure(fixed)
        bit = {test: 1 << i for i, test in enumerate(optional)}
        needs = [sum(bit.get(id, 0) for id in self.closures.get(test, ())) for test in optional]
        best = None
        for mask in range(1 << len(optional)):
            if any(mask & (1 << i) and need & mask != need for i, need in enumerate(needs)):
                continue
            chosen = {test for i, test in enumerate(optional) if mask & (1 << i)}
            cost, checks = self.measure(chosen)
            cost += fixed_cost
            if budget is not None and cost > budget or not required <= checks | fixed_checks:
                continue
            key = ((-self.value(checks | fixed_checks) if budget is not None else 0), cost, mask.bit_count(), mask)
            if best is None or key < best[0]:
                best = key, chosen
        return None if best is None else fixed | best[1]

    def optimize(self, budget_seconds=None):
        budget = None if budget_seconds is None else time_units(budget_seconds, budget=True)
        fixed = self.closure(self.mandatory)
        attainable = self.measure(self.tests)[1]
        hard = self.required & attainable
        if budget is None:
            greedy = self.greedy(fixed, self.targets, None)
            exact = self.exact(fixed, attainable, None)
            chosen = greedy if exact is None else exact
        else:
            necessary = self.greedy(fixed, hard, None)
            if self.measure(necessary)[0] > budget:
                minimum = self.exact(fixed, hard, None)
                if minimum is not None:
                    necessary = minimum
            greedy = self.greedy(necessary, self.targets, budget)
            if self.measure(necessary)[0] <= budget:
                # Compare with using the remaining budget for a single high-value package.
                used, initial_checks = self.measure(necessary)
                best = greedy
                best_cost, best_checks = self.measure(best)
                score = self.value(best_checks - initial_checks), -best_cost
                for test in sorted(self.tests.keys() - necessary):
                    bundle = self.closure({test}) - necessary
                    extra, covers = self.measure(bundle)
                    if used + extra <= budget:
                        rank = self.value(covers - initial_checks), -(used + extra)
                        if rank > score:
                            best, score = necessary | bundle, rank
                greedy = best
            exact = self.exact(fixed, hard, budget)
            chosen = greedy if exact is None else exact
        return self.summary(chosen, greedy=greedy, exact=exact, budget_seconds=budget_seconds)

    def order(self, selected):
        waits = {test: set(self.tests[test].requires) for test in selected}
        ready = [self.order_key(test) for test, prereqs in waits.items() if not prereqs]
        heapq.heapify(ready)
        downstream = defaultdict(list)
        for test, prereqs in waits.items():
            for prereq in prereqs:
                downstream[prereq].append(test)
        ordered = []
        while ready:
            *_, test = heapq.heappop(ready)
            ordered.append(test)
            for child in downstream[test]:
                waits[child].remove(test)
                if not waits[child]:
                    heapq.heappush(ready, self.order_key(child))
        return ordered

    def order_key(self, test):
        case = self.tests[test]
        return (-case.priority, -self.value(case.checks) / max(self.costs[test], 1), case.fixtures, test)

    def summary(self, ids, *, greedy=None, exact=None, budget_seconds=None, impacted=None):
        selected = self.closure(set(ids) | self.mandatory)
        serial, covered = self.measure(selected)
        all_serial, all_checks = self.measure(self.tests)
        result = {
            "ordered_tests": self.order(selected), "mandatory_tests": sorted(self.mandatory),
            "prerequisites": sorted(set().union(*(self.closures.get(test, ()) for test in selected))),
            "serial_seconds": serial / MICROS, "all_serial_seconds": all_serial / MICROS,
            "budget_seconds": budget_seconds,
            "over_budget": budget_seconds is not None and serial > time_units(budget_seconds, budget=True),
            "covered_checks": sorted(covered), "uncovered_checks": sorted(self.targets - covered),
            "required_uncovered": sorted(self.required - covered),
            "covered_weight": self.value(covered), "available_weight": self.value(all_checks),
            "selected_count": len(selected), "all_count": len(self.tests),
            "count_reduction": 1 - len(selected) / len(self.tests) if self.tests else None,
            "duration_reduction": 1 - serial / all_serial if all_serial else None,
            "greedy": self.objective(greedy), "exact": self.objective(exact),
        }
        if impacted is not None:
            cost, checks = self.measure(self.closure(impacted | self.mandatory))
            result["impact_serial_seconds"] = cost / MICROS
            result["impact_weight"] = self.value(checks)
        return result

    def objective(self, ids):
        if ids is None:
            return None
        cost, covered = self.measure(ids)
        return {"serial_seconds": cost / MICROS, "covered_weight": self.value(covered), "count": len(ids)}
