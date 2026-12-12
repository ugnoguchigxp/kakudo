"""Find a feasible order and the latest feasible start under shared-resource deadlines."""

from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta
from graphlib import TopologicalSorter
from time import monotonic

from ortools.sat.python import cp_model

from .contracts import Deadline

TICK = timedelta(microseconds=1)


@dataclass(frozen=True)
class Limit:
    deadline: Deadline
    reason: str
    id: str

    def offset(self, when: datetime) -> int:
        return (self.deadline.at - when) // TICK - int(not self.deadline.inclusive)


@dataclass(frozen=True)
class Job:
    id: str
    duration: int
    resource: str | None
    after: tuple[str, ...]
    release: int
    limits: tuple[Limit, ...]
    fixed: bool = False


def competing(jobs: list[Job]) -> bool:
    return max(Counter(job.resource for job in jobs if job.resource and job.duration).values(), default=0) > 1


def _anchor_upper_bound(jobs: list[Job], when: datetime) -> int:
    by_id = {job.id: job for job in jobs}
    minimum_end = {}
    for id_ in TopologicalSorter({job.id: job.after for job in jobs}).static_order():
        job = by_id[id_]
        minimum_end[id_] = (0 if job.fixed else
                            max([job.release, *(minimum_end[other] for other in job.after)]) + job.duration)

    limits = [limit.offset(when) - (job.release if limit.reason == "reservation_closed" else minimum_end[job.id])
              for job in jobs if not job.fixed for limit in job.limits]
    return max(0, min(limits, default=0))


def _solve(jobs: list[Job], when: datetime, *, latest: bool, ready: set[str], solve_until: float):
    if monotonic() >= solve_until:
        return "unknown", {}, None
    horizon = sum(job.duration for job in jobs) + max(job.release for job in jobs)
    latest_anchor = _anchor_upper_bound(jobs, when) if latest else 0
    model = cp_model.CpModel()
    anchor = model.new_int_var(0, latest_anchor, "anchor")
    starts = {job.id: model.new_int_var(0, horizon + latest_anchor, job.id) for job in jobs}
    durations = {job.id: job.duration for job in jobs}
    occupied = defaultdict(list)
    for job in jobs:
        start = starts[job.id]
        if job.fixed:
            model.add(start == job.release)
        else:
            model.add(start >= anchor + job.release)
        end = start + job.duration
        for other in job.after:
            model.add(start >= starts[other] + durations[other])
        for limit in job.limits:
            model.add((anchor + job.release if limit.reason == "reservation_closed" else end) <= limit.offset(when))
        if job.resource and job.duration:
            occupied[job.resource].append(model.new_fixed_size_interval_var(start, job.duration, job.id))
    for intervals in occupied.values():
        if len(intervals) > 1:
            model.add_no_overlap(intervals)
    if latest:
        model.maximize(anchor)
        model.add_decision_strategy([anchor], cp_model.CHOOSE_FIRST, cp_model.SELECT_UPPER_HALF)
    else:
        model.minimize(sum(starts[key] for key in sorted(ready & starts.keys())) if ready else sum(starts.values()))
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.max_time_in_seconds = max(0, min(0.2, solve_until - monotonic()))
    if latest:
        solver.parameters.search_branching = cp_model.FIXED_SEARCH
    status = solver.solve(model)
    if status == cp_model.INFEASIBLE:
        return "infeasible", {}, None
    if status not in (cp_model.FEASIBLE, cp_model.OPTIMAL) or latest and status != cp_model.OPTIMAL:
        return "unknown", {}, None
    return "feasible", {id_: solver.value(start) for id_, start in starts.items()}, solver.value(anchor)


def plan(jobs: list[Job], when: datetime, ready: set[str], solve_until: float):
    jobs = sorted(jobs, key=lambda job: job.id)
    status, starts, _ = _solve(jobs, when, latest=False, ready=ready, solve_until=solve_until)
    if status != "feasible":
        return status, {}, None
    boundary = None
    if any(job.limits for job in jobs if not job.fixed):
        required_slack = _anchor_upper_bound(jobs, when)
        slack = min((limit.offset(when) - (job.release if limit.reason == "reservation_closed"
                                          else starts[job.id] + job.duration)
                     for job in jobs if not job.fixed for limit in job.limits), default=0)
        if not any(job.fixed for job in jobs) and slack == required_slack:
            anchor, at_limit = slack, {id_: start + slack for id_, start in starts.items()}
        else:
            latest_status, at_limit, anchor = _solve(jobs, when, latest=True, ready=ready, solve_until=solve_until)
            if latest_status != "feasible":
                return "unknown_cutoff", starts, None
            assert anchor is not None  # a feasible solve returns the anchor value
        for job in jobs:
            if job.fixed:
                continue
            for limit in job.limits:
                touch = anchor + job.release if limit.reason == "reservation_closed" else at_limit[job.id] + job.duration
                if touch == limit.offset(when):
                    at = when + (anchor + int(not limit.deadline.inclusive)) * TICK
                    candidate = (at, limit.deadline.inclusive, limit.reason, limit.id, limit.deadline)
                    if boundary is None or candidate[:4] < boundary[:4]:
                        boundary = candidate
    return status, starts, boundary
