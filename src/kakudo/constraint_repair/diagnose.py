"""Diagnose conflicting requirements and propose the cheapest permitted changes."""

from __future__ import annotations

import time
from collections.abc import Sequence

from .cpsat import Checker, HittingSets, Plan, cheapest_repair
from .models import ConstraintProblem
from .mus import Undecided, minimize
from .z3check import Answer, Z3Check


class SolverDisagreement(ValueError):
    def __init__(self, claim: str, answer: str):
        super().__init__(f"CP-SAT concluded {claim}, but Z3 answered {answer}")


def _part(core: Sequence[str] | None, members: set[str]) -> list[str] | None:
    return None if core is None else [id_ for id_ in core if id_ in members]


class _Diagnosis:
    def __init__(self, problem: ConstraintProblem, deadline: float, max_conflicts: int, alternatives: int):
        self.problem = problem
        self.deadline = deadline
        self.max_conflicts = max_conflicts
        self.alternatives = alternatives
        self.order = [item.id for item in problem.requirements]
        self.hard = [item.id for item in problem.requirements if not item.changeable]
        self.soft = [item.id for item in problem.requirements if item.changeable]
        self.checker = Checker(problem)
        self.z3 = Z3Check(problem)
        self.parts: list | None = None
        self.groups = _groups(problem)
        self.group_of = {id_: index for index, group in enumerate(self.groups) for id_ in group}
        self.group_checkers: dict[int, Checker] = {}

    def local_checker(self, core: Sequence[str]) -> tuple[Checker, list[str]]:
        """A small model for one variable-linked group whose requirements in ``core`` conflict.

        A minimal conflict always lies inside one group, so shrinking it there gives the
        same answer as the whole model with far smaller solves.
        """
        for index in dict.fromkeys(self.group_of[id_] for id_ in core):
            if index not in self.group_checkers:
                self.group_checkers[index] = Checker(_subproblem(self.problem, self.groups[index]))
            members = set(self.groups[index])
            local = [id_ for id_ in core if id_ in members]
            hard = [id_ for id_ in self.hard if id_ in members]
            found = self.group_checkers[index].core(dict.fromkeys([*hard, *local]), self.deadline)
            if found is not None:
                return self.group_checkers[index], found
        raise ValueError("CP-SAT returned a conflict that no single group of requirements explains")

    def core(self, ids: Sequence[str]) -> list[str] | None:
        return self.checker.core(ids, self.deadline)

    def expect(self, claim: str, answer: Answer, expected: Answer) -> Answer:
        if answer not in (expected, "UNKNOWN"):
            raise SolverDisagreement(claim, answer)
        return answer

    def prove_conflict(self, ids: list[str]) -> Answer:
        """Z3 must find the set unsatisfiable and every set with one member left out satisfiable."""
        answers = [self.expect("a conflict", self.z3.subset(ids, self.deadline), "UNSAT")]
        for id_ in ids:
            rest = [other for other in ids if other != id_]
            answers.append(self.expect("a minimal conflict", self.z3.subset(rest, self.deadline), "SAT"))
        return "UNKNOWN" if "UNKNOWN" in answers else "UNSAT"

    def hard_conflict(self, core: list[str]) -> dict:
        checker, core = self.local_checker(core)
        found = minimize(core, lambda subset: checker.core(subset, self.deadline))
        return {"requirement_ids": [], "hard_ids": found}

    def conflict(self, core: list[str]) -> dict:
        checker, core = self.local_checker(core)
        members = {item.id for item in checker.encoding.problem.requirements}
        soft, hard = set(self.soft), set(self.hard)
        local_hard = [id_ for id_ in self.hard if id_ in members]

        def check(subset):
            return checker.core(subset, self.deadline)

        start = [id_ for id_ in core if id_ in soft]
        changeable = minimize(start, lambda subset: _part(check([*local_hard, *subset]), soft))
        hard_core = _part(check([*local_hard, *changeable]), hard)
        assert hard_core is not None  # minimize() keeps `changeable` unsatisfiable together with the hard requirements
        fixed = minimize(hard_core, lambda subset: _part(check([*subset, *changeable]), hard))
        return {"requirement_ids": changeable, "hard_ids": fixed}

    def plan(self, plan: Plan) -> dict:
        changes = []
        for change in plan.changes:
            requirement = self.problem.requirement(change.requirement_id)
            changes.append({
                "requirement_id": change.requirement_id, "action": change.action,
                "from": requirement.bound.value if requirement.bound is not None else None,
                "to": requirement.change_value(change.slack) if change.action == "relax" else None,
                "cost": change.cost,
            })
        return {"cost": plan.cost, "change_count": len(changes), "changes": changes}

    def verified(self, plan: Plan) -> Answer:
        return self.expect("a working repair", self.z3.check(self.z3.after(plan), self.deadline), "SAT")


def diagnose(problem: ConstraintProblem, *, time_limit_ms: int = 10_000, max_conflicts: int = 20,
             alternatives: int = 3, hard: Sequence[str] = ()) -> dict:
    if time_limit_ms < 0 or max_conflicts < 1 or alternatives < 0:
        raise ValueError("time limit and alternatives must not be negative, and max conflicts must be at least 1")
    problem = problem.with_hard(tuple(hard)) if hard else problem
    deadline = time.monotonic() + time_limit_ms / 1000
    run = _Diagnosis(problem, deadline, max_conflicts, alternatives)
    report = {
        "schema_version": 1, "title": problem.title, "cost_unit": problem.cost_unit,
        "hard_overrides": list(hard), "status": "unknown", "proof": None,
        "conflicts": [], "conflicts_complete": False,
        "repair": None, "alternatives": [], "single_changes": [],
        "confirmations": [], "requirements": [],
        "limits": {"time_limit_ms": time_limit_ms, "max_conflicts": max_conflicts, "alternatives": alternatives,
                   "stopped": None},
    }
    try:
        _run(run, report)
    except Undecided as stop:
        report["limits"]["stopped"] = stop.reason
    _describe(problem, report)
    return report


def _run(run: _Diagnosis, report: dict) -> None:
    core = run.core(run.hard)
    if core is not None:
        proof = run.expect("a conflict among requirements that may not change", run.z3.subset(run.hard, run.deadline), "UNSAT")
        report["proof"] = proof
        report["status"] = "escalation_required" if proof == "UNSAT" else "unknown"
        conflict = run.hard_conflict(core)
        conflict["proof"] = run.prove_conflict(conflict["hard_ids"])
        report["conflicts"] = [conflict]
        return

    core = run.core(run.order)
    if core is None:
        proof = run.expect("that every requirement can hold", run.z3.subset(run.order, run.deadline), "SAT")
        report["proof"] = proof
        report["status"] = "consistent" if proof == "SAT" else "unknown"
        report["conflicts_complete"] = True
        return
    proof = run.expect("a conflict", run.z3.subset(run.order, run.deadline), "UNSAT")
    report["proof"] = proof
    report["status"] = "conflict" if proof == "UNSAT" else "unknown"

    hitting_set = HittingSets({item.id: item.unit_weight() for item in run.problem.requirements if item.changeable},
                              run.order)
    conflicts, set_aside = [], []
    while True:
        if core is None:
            report["conflicts_complete"] = True
            break
        if len(conflicts) >= run.max_conflicts:
            report["limits"]["stopped"] = "max_conflicts"
            break
        conflict = run.conflict(core)
        conflict["proof"] = run.prove_conflict([*conflict["requirement_ids"], *conflict["hard_ids"]])
        conflicts.append(conflict)
        report["conflicts"] = conflicts
        set_aside = hitting_set([item["requirement_ids"] for item in conflicts], run.deadline)
        core = run.core([id_ for id_ in run.order if id_ not in set_aside])

    _repair(run, report, conflicts)
    _single_changes(run, report, conflicts)


def _groups(problem: ConstraintProblem) -> list[list[str]]:
    """Requirements linked through shared variables; separate groups cannot affect each other."""
    parent = list(range(len(problem.requirements)))

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    owner: dict[str, int] = {}
    for index, requirement in enumerate(problem.requirements):
        for name in requirement.variable_ids:
            if name in owner:
                parent[root(index)] = root(owner[name])
            else:
                owner[name] = index
    groups: dict[int, list[str]] = {}
    for index, requirement in enumerate(problem.requirements):
        groups.setdefault(root(index), []).append(requirement.id)
    return list(groups.values())


def _subproblem(problem: ConstraintProblem, ids: Sequence[str]) -> ConstraintProblem:
    chosen = set(ids)
    requirements = tuple(item for item in problem.requirements if item.id in chosen)
    used = {name for item in requirements for name in item.variable_ids}
    variables = tuple(item for item in problem.variables if item.id in used)
    return problem.model_copy(update={"requirements": requirements, "variables": variables})


class _Part:
    def __init__(self, problem: ConstraintProblem):
        self.problem = problem
        self.ids = {item.id for item in problem.requirements}
        self.variables = [item.id for item in problem.variables]


def _parts(run: _Diagnosis, conflicts: list[dict]) -> list[_Part]:
    """One part per variable-linked group that holds a found conflict, plus one for everything else."""
    involved = {id_ for item in conflicts for id_ in (*item["requirement_ids"], *item["hard_ids"])}
    parts, rest = [], []
    for group in _groups(run.problem):
        if involved.intersection(group):
            parts.append(group)
        else:
            rest.extend(group)
    if rest:
        parts.append(rest)
    return [_Part(_subproblem(run.problem, ids)) for ids in parts]


def _merge(run: _Diagnosis, plans: Sequence[Plan]) -> Plan:
    position = {id_: index for index, id_ in enumerate(run.order)}
    changes = sorted((change for plan in plans for change in plan.changes), key=lambda change: position[change.requirement_id])
    return Plan(tuple(changes), sum(plan.cost for plan in plans), all(plan.optimal for plan in plans))


def _repair(run: _Diagnosis, report: dict, conflicts: list[dict]) -> None:
    """Repair each part on its own: the cheapest overall repair is the cheapest repair of every part."""
    run.parts = _parts(run, conflicts)
    best = []
    for part in run.parts:
        plan = cheapest_repair(part.problem, run.deadline)
        if plan is None:
            report["repair"] = {"status": "none", "proof": None}
            return
        best.append(plan)
    plan = _merge(run, best)
    proof = run.verified(plan)
    optimality = None
    if plan.optimal and proof == "SAT":
        answers = [
            run.expect("the cheapest repair", run.z3.check(
                run.z3.cheaper_repair(chosen.cost, part.problem.requirements), run.deadline, part.variables), "UNSAT")
            for part, chosen in zip(run.parts, best, strict=True) if chosen.cost > 0
        ]
        optimality = "UNKNOWN" if "UNKNOWN" in answers else "UNSAT"
    status = "optimal" if optimality == "UNSAT" else "feasible"
    report["repair"] = {"status": status, "proof": proof, "optimality_proof": optimality, **run.plan(plan)}

    # Alternatives change the plan of one part and keep the recommended plan everywhere else.
    candidates = []
    for index, (part, chosen) in enumerate(zip(run.parts, best, strict=True)):
        if not chosen.changes:
            continue
        excluded = [chosen.ids]
        for rank in range(run.alternatives):
            other = cheapest_repair(part.problem, run.deadline, exclude=excluded)
            if other is None:
                break
            merged = _merge(run, [other if position == index else plan_ for position, plan_ in enumerate(best)])
            candidates.append(((merged.cost, len(merged.changes), index, rank), merged))
            excluded.append(other.ids)
    for _, merged in sorted(candidates, key=lambda item: item[0])[:run.alternatives]:
        report["alternatives"].append({"proof": run.verified(merged), **run.plan(merged)})


def _single_changes(run: _Diagnosis, report: dict, conflicts: list[dict]) -> None:
    """For each relaxable requirement in a conflict, the value that alone makes its linked requirements hold."""
    parts = getattr(run, "parts", None) or _parts(run, conflicts)
    in_conflict = {id_ for item in conflicts for id_ in item["requirement_ids"]}
    for requirement in run.problem.requirements:
        if requirement.id not in in_conflict or requirement.relax is None:
            continue
        assert requirement.bound is not None  # relax applies only to bounds
        part = next(item for item in parts if requirement.id in item.ids)
        single = cheapest_repair(part.problem, run.deadline, only=requirement.id)
        row = {"requirement_id": requirement.id, "from": requirement.bound.value, "to": None, "cost": None,
               "proof": None, "minimal_proof": None}
        if single is not None:
            change = single.changes[0]
            after = run.z3.after(single, part.problem.requirements)
            row.update(to=requirement.change_value(change.slack), cost=change.cost,
                       proof=run.expect("a working single change", run.z3.check(after, run.deadline, part.variables), "SAT"))
            if single.optimal:
                closer = requirement.change_value(change.slack - 1)
                formulas = [run.z3.requirement(item, closer) if item.id == requirement.id else run.z3.requirement(item)
                            for item in part.problem.requirements]
                row["minimal_proof"] = run.expect("the smallest single change",
                                                  run.z3.check(formulas, run.deadline, part.variables), "UNSAT")
            else:
                row["minimal_proof"] = "UNKNOWN"  # CP-SAT stopped before proving this is the smallest change.
        report["single_changes"].append(row)


def _describe(problem: ConstraintProblem, report: dict) -> None:
    referenced = set(report["hard_overrides"])
    for conflict in report["conflicts"]:
        referenced.update(conflict["requirement_ids"], conflict["hard_ids"])
    for plan in ([report["repair"]] if report["repair"] else []) + report["alternatives"]:
        referenced.update(change["requirement_id"] for change in plan.get("changes", ()))
    referenced.update(row["requirement_id"] for row in report["single_changes"])
    rows = []
    for requirement in problem.requirements:
        if requirement.id not in referenced:
            continue
        row = requirement.model_dump(mode="json", by_alias=True, exclude_none=True,
                                     include={"id", "statement", "classification", "source", "ledger_id", "bound", "relation", "relax",
                                              "remove_cost"})
        if requirement.bound is not None:
            variable = problem.variable(requirement.bound.variable)
            row["variable"] = {"id": variable.id, "label": variable.label or variable.id, "unit": variable.unit}
        rows.append(row)
    report["requirements"] = rows
    in_conflict = {id_ for conflict in report["conflicts"] for id_ in conflict["requirement_ids"]}
    report["confirmations"] = [
        {"requirement_id": requirement.id, "ledger_id": requirement.ledger_id, "statement": requirement.statement}
        for requirement in problem.requirements
        if requirement.classification == "unconfirmed" and requirement.id in in_conflict
    ]
