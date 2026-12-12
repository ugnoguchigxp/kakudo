"""Replay a fixed plan without using the outcome of unfinished work to place it."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from fractions import Fraction
from graphlib import TopologicalSorter

from .models import Case, Node, Plan, QualityEstimate, Reservation, Scenario, Task, by_id, utc
from .observations import Snapshot, Work, minutes_between
from .quality import forecast_quality


def _windows(resource) -> list[tuple[datetime, datetime]]:
    merged: list[tuple[datetime, datetime]] = []
    for start, end in sorted((utc(window.start), utc(window.end)) for window in resource.windows):
        if merged and start <= merged[-1][1]:
            merged[-1] = merged[-1][0], max(merged[-1][1], end)
        else:
            merged.append((start, end))
    return merged


@dataclass(frozen=True)
class Claim:
    start: datetime
    end: datetime
    units: int
    reservation: str | None = None


class Calendar:
    def __init__(self, case: Case):
        self.resources = by_id(case.resources, "resource")
        self.windows = {resource.id: _windows(resource) for resource in case.resources}
        self.reservations: dict[str, Reservation] = {}
        self.claims: dict[str, dict[str, Claim]] = {}

    def _in_window(self, resource: str, start: datetime, end: datetime) -> bool:
        return any(left <= start and end <= right for left, right in self.windows[resource])

    def reserve(self, booking: Reservation) -> bool:
        resource = booking.resource
        start, end = utc(booking.window.start), utc(booking.window.end)
        if not self._in_window(resource, start, end):
            return False
        existing = self.reservations.get(booking.id)
        self.reservations[booking.id] = booking
        if self._fits(resource, Claim(start, end, 0)):
            return True
        if existing is None:
            del self.reservations[booking.id]
        else:
            self.reservations[booking.id] = existing
        return False

    def _fits(self, resource: str, claim: Claim) -> bool:
        if not self._in_window(resource, claim.start, claim.end):
            return False
        bookings = [booking for booking in self.reservations.values() if booking.resource == resource]
        claims = [claim, *(row[resource] for row in self.claims.values() if resource in row)]
        boundaries = {point for row in claims for point in (row.start, row.end)}
        boundaries.update(utc(point) for booking in bookings for point in (booking.window.start, booking.window.end))
        for point in boundaries:
            if not claim.start <= point < claim.end:
                continue
            active = Counter()
            for row in claims:
                if row.start <= point < row.end:
                    active[row.reservation] += row.units
            held = {booking.id: booking.units for booking in bookings
                    if booking.window.start <= point < booking.window.end}
            if any(units > held.get(key, 0) for key, units in active.items() if key is not None):
                return False
            if active[None] + sum(held.values()) > self.resources[resource].capacity:
                return False
        return True

    def _demands(self, task: Task, start: datetime, end: datetime) -> dict[str, Claim]:
        booked = self.reservations.get(task.reservation)
        return {resource: Claim(start, end, units, booked.id if booked and booked.resource == resource else None)
                for resource, units in task.demands.items()}

    def hold(self, task: Task, start: datetime, end: datetime) -> bool:
        if task.reservation and task.reservation not in self.reservations:
            return False
        claims = self._demands(task, start, end)
        if any(not self._fits(resource, claim) for resource, claim in claims.items()):
            return False
        self.claims[task.id] = claims
        return True

    def release(self, task: str) -> None:
        self.claims.pop(task, None)

    def earliest(self, task: Task, now: datetime, horizon: datetime) -> datetime | None:
        start = max(now, utc(task.earliest_start)) if task.earliest_start else now
        span = timedelta(minutes=task.time_limit)
        latest = horizon - span
        if task.latest_start:
            latest = min(latest, utc(task.latest_start))
        if task.reservation:
            booking = self.reservations.get(task.reservation)
            if booking is None:
                return None
            start = max(start, utc(booking.window.start))
            latest = min(latest, utc(booking.window.end) - span)
        candidates = {start}
        for resource in task.demands:
            candidates.update(left for left, _ in self.windows[resource])
            candidates.update(rows[resource].end for rows in self.claims.values() if resource in rows)
            candidates.update(utc(booking.window.end) for booking in self.reservations.values()
                              if booking.resource == resource)
        for at in sorted(point for point in candidates if start <= point <= latest):
            if all(self._fits(resource, claim) for resource, claim in self._demands(task, at, at + span).items()):
                return at
        return None


@dataclass(frozen=True)
class World:
    scenario: Scenario
    study_result: str | None
    probability: Fraction | None


@dataclass
class Run:
    spent: Fraction
    remaining: Fraction = Fraction(0)
    acceptance_at: datetime | None = None
    issues: list[dict] = field(default_factory=list)
    assumed_bookings: list[str] = field(default_factory=list)
    waiting_minutes: Fraction = Fraction(0)
    external_wait_minutes: Fraction = Fraction(0)
    usage_minutes: Counter = field(default_factory=Counter)
    steps: list[dict] = field(default_factory=list)
    quality: dict = field(default_factory=dict)

    @property
    def total(self) -> Fraction:
        return self.spent + self.remaining


@dataclass(frozen=True)
class Attempt:
    number: int
    ready_at: datetime
    start: datetime
    end: datetime
    elapsed: Fraction
    result: str
    fixed_cost: Fraction
    resumed: bool = False
    timed_out: bool = False


def _dependency_state(node: Node, terminal: dict[str, str]) -> str:
    if any(dep in terminal and terminal[dep] != result for dep, result in node.when.items()):
        return "skipped"
    if not node.when.keys() <= terminal.keys():
        return "waiting"
    unsuccessful = {"failed", "blocked", "skipped"}
    if any(terminal.get(dep) in unsuccessful for dep in node.after):
        return "blocked"
    if not node.after <= terminal.keys():
        return "waiting"
    if node.after_any and not any(dep in terminal and terminal[dep] not in unsuccessful for dep in node.after_any):
        return "blocked" if node.after_any <= terminal.keys() else "waiting"
    return "ready"


class Simulation:
    def __init__(self, case: Case, plan: Plan, world: World, snapshot: Snapshot, as_of: datetime,
                 estimate: QualityEstimate | None, observed_quality: dict | None = None, *,
                 defer_until: datetime | None = None):
        self.case = case
        self.world = world
        self.snapshot = snapshot
        self.estimate = estimate
        self.observed_quality = observed_quality
        self.as_of = utc(as_of)
        self.action_at = max(self.as_of, utc(defer_until)) if defer_until is not None else self.as_of
        self.now = max(self.as_of, utc(case.start_at))
        self.horizon = utc(case.end)
        self.tasks = by_id(case.tasks, "task")
        self.bookings = by_id(case.reservations, "reservation")
        self.calendar = Calendar(case)
        self.pending = {node.task: node for node in plan.nodes}
        self.terminal: dict[str, str] = {}
        self.active: dict[str, Attempt] = {}
        self.attempts: Counter = Counter()
        self.ready_at: dict[str, datetime] = {}
        self.incompatible_work: dict[str, Work] = {}
        self.retested: set[str] = set()
        self.unit_retested = False
        self.run = Run(snapshot.spent, quality=self._quality())

    def _quality(self) -> dict:
        return forecast_quality(self.case.quality, self.estimate, self.observed_quality,
                                self.retested, self.unit_retested)

    def issue(self, code: str, **detail) -> None:
        self.run.issues.append({"code": code, **detail})

    def _restore_bookings(self) -> bool:
        # Established bookings consume capacity, including bookings for a different branch.
        for key, state in self.snapshot.bookings.items():
            booking = self.bookings[key]
            if state.held_by(booking.book_by) and booking.window.end > self.now:
                if not self.calendar.reserve(booking):
                    self.issue("conflicting_reservation", reservation=key)
                    return False
        return True

    def _book(self) -> bool:
        needed = dict.fromkeys(self.tasks[key].reservation for key in self.pending if self.tasks[key].reservation)
        available = True
        for key in needed:
            if key in self.calendar.reservations:
                continue
            booking = self.bookings[key]
            state = self.snapshot.bookings.get(key)
            if booking.window.end <= self.now:
                code = "reservation_window_elapsed"
            elif state:
                code = "reservation_cutoff" if state.latest.status == "confirmed" else "reservation_unavailable"
            elif self.action_at > booking.book_by:
                code = "reservation_cutoff"
            else:
                self.run.remaining += Fraction(booking.fee_yen)
                outcome = self.world.scenario.reservations.get(key, True)
                if outcome and self.calendar.reserve(booking):
                    self.run.assumed_bookings.append(key)
                    continue
                code = "reservation_unavailable"
            self.issue(code, reservation=key, cutoff=booking.book_by, resource=booking.resource)
            available = False
        return available

    def _replay(self) -> list[Work] | None:
        running = []
        completed: dict[str, Work] = {}
        outside = []
        for key, rows in self.snapshot.work.items():
            task = self.tasks[key]
            for recorded in rows:
                self.run.usage_minutes.update(recorded.usage_minutes)
                if task.kind == "wait" or (task.kind == "study" and not task.demands):
                    self.run.external_wait_minutes += minutes_between(recorded.started_at, recorded.at)
            if key in self.pending:
                self.run.steps.extend(_observed_step(row) for row in rows)
            elif rows[-1].result is None:
                outside.append(key)
        if outside:
            for key in outside:
                self.issue("active_work_outside_plan", task=key)
            return None

        order = TopologicalSorter({key: sorted(node.dependencies) for key, node in self.pending.items()}).static_order()
        for key in order:
            rows = self.snapshot.work.get(key)
            if not rows:
                continue
            first, last = rows[0], rows[-1]
            node, task = self.pending[key], self.tasks[key]
            known_at_start = {dep: completed[dep].result for dep in node.dependencies
                              if dep in completed and completed[dep].available_at <= first.started_at}
            if _dependency_state(node, known_at_start) != "ready":
                if last.result is None:
                    self.issue("active_work_incompatible_with_plan", task=key, observation_id=last.id)
                    return None
                self.incompatible_work[key] = last
                continue
            self.attempts[key] = last.attempt
            if last.result is None:
                running.append(last)
                continue
            if last.result != "failed" or last.attempt > task.retries:
                completed[key] = last
                self.terminal[key] = last.result
                del self.pending[key]
                if task.kind == "acceptance":
                    self.issue("approval_evidence_required", task=key)
        self._prepare()
        return running

    def _assumptions(self, task: Task, attempt: int) -> tuple[int, str, Fraction]:
        entries = self.world.scenario.attempts.get(task.id)
        record = entries[min(attempt, len(entries)) - 1] if entries else None
        result = record.result if record else "passed"
        if task.kind == "study" and result == "passed":
            result = self.world.study_result or "failed"
        cost = record.fixed_yen if record and record.fixed_yen is not None else task.fixed_yen
        return (record.minutes or task.minutes) if record else task.minutes, result, Fraction(cost)

    def _resume(self, observation: Work) -> bool:
        task = self.tasks[observation.task]
        limit = utc(observation.started_at) + timedelta(minutes=task.time_limit)
        finish = utc(observation.at) + timedelta(minutes=observation.remaining_minutes)
        end = min(limit, finish)
        if end <= self.now:
            self.issue("stale_running_observation", task=task.id, observation_id=observation.id)
            return False
        if end > self.horizon:
            self.issue("active_work_past_horizon", task=task.id, observation_id=observation.id)
            return False
        if not self.calendar.hold(task, self.now, limit):
            self.issue("active_work_resource_conflict", task=task.id, resources=sorted(task.demands))
            return False
        _, result, _ = self._assumptions(task, observation.attempt)
        timed_out = finish > limit
        self.active[task.id] = Attempt(observation.attempt, self.now, self.now, end,
                                       minutes_between(observation.at, end), "failed" if timed_out else result,
                                       Fraction(0), resumed=True, timed_out=timed_out)
        return True

    def _start(self, task: Task) -> None:
        self.attempts[task.id] += 1
        number = self.attempts[task.id]
        minutes, outcome, cost = self._assumptions(task, number)
        occupied = min(minutes, task.time_limit)
        timed_out = minutes > task.time_limit
        if not self.calendar.hold(task, self.now, self.now + timedelta(minutes=task.time_limit)):
            raise RuntimeError("The calendar changed between placement and allocation.")
        self.active[task.id] = Attempt(number, self.ready_at[task.id], self.now,
                                       self.now + timedelta(minutes=occupied), Fraction(occupied),
                                       "failed" if timed_out else outcome, cost, timed_out=timed_out)

    def _finish(self, key: str, attempt: Attempt) -> None:
        task = self.tasks[key]
        self.calendar.release(key)
        del self.active[key]
        usage = {resource: attempt.elapsed * units for resource, units in task.demands.items()}
        cost = attempt.fixed_cost + sum(
            minutes * Fraction(self.calendar.resources[key].yen_per_hour) / 60 for key, minutes in usage.items()
        )
        self.run.remaining += cost
        self.run.usage_minutes.update(usage)
        self.run.waiting_minutes += minutes_between(attempt.ready_at, attempt.start)
        if task.kind == "wait" or (task.kind == "study" and not task.demands):
            self.run.external_wait_minutes += attempt.elapsed
        self.run.steps.append({"task": key, "attempt": attempt.number, "started_at": attempt.start, "end_at": attempt.end,
                               "ready_at": attempt.ready_at, "result": attempt.result, "cost_yen": cost,
                               "usage_minutes": usage, "kind": "remaining" if attempt.resumed else "forecast",
                               "source": task.source, "timed_out": attempt.timed_out})
        if attempt.result == "failed" and attempt.number <= task.retries:
            self.ready_at[key] = self.now
            return
        self.terminal[key] = attempt.result
        self.pending.pop(key)
        if attempt.result == "failed":
            self.issue("task_failed", task=key, timed_out=attempt.timed_out)
        else:
            self.retested.update(task.test_checks)
            self.unit_retested |= task.tests_unit
            if task.test_checks or task.tests_unit:
                self.run.quality = self._quality()
        if task.kind == "acceptance" and attempt.result != "failed":
            self.run.quality = self._quality()
            if self.run.quality["passed"]:
                self.run.acceptance_at = attempt.end
            else:
                self.issue("quality_requirements_pending", task=key, layers=self.run.quality["blocking_layers"],
                           required=self.run.quality["missing_required"])

    def _prepare(self) -> None:
        # Resolve ineligible branches before looking for a slot for their successors.
        while True:
            resolved = False
            for key, node in list(self.pending.items()):
                if key in self.active:
                    continue
                outcome = _dependency_state(node, self.terminal)
                if outcome == "waiting":
                    continue
                if outcome == "ready":
                    observed = self.incompatible_work.get(key)
                    if observed is None:
                        self.ready_at.setdefault(key, self.now)
                        continue
                    outcome = "blocked"
                    self.issue("observed_prerequisites_missing", task=key, observation_id=observed.id,
                               prerequisites=sorted(node.dependencies))
                elif outcome == "blocked":
                    self.issue("prerequisite_failed", task=key, prerequisites=sorted(node.dependencies))
                del self.pending[key]
                self.terminal[key] = outcome
                resolved = True
            if not resolved:
                return

    def simulate(self) -> Run:
        # Resolve known branches before committing to further reservations.
        running = self._replay()
        if running is None or not self._restore_bookings():
            return self.run
        booking_due = self.now < self.action_at
        if (not booking_due and not self._book()) or not all(self._resume(last) for last in running):
            return self.run
        while self.pending:
            for key, attempt in list(self.active.items()):
                if attempt.end <= self.now:
                    self._finish(key, attempt)
            self._prepare()
            if booking_due:
                if self.now < self.action_at:
                    self.now = min(self.action_at, min((attempt.end for attempt in self.active.values()),
                                                      default=self.action_at))
                    continue
                if not self._book():
                    break
                booking_due = False
            later = []
            for key in self.pending:
                if key in self.active or key not in self.ready_at:
                    continue
                task = self.tasks[key]
                at = self.calendar.earliest(task, self.now, self.horizon)
                if at == self.now:
                    self._start(task)
                elif at is not None:
                    later.append(at)
            later.extend(attempt.end for attempt in self.active.values())
            if not later:
                for key in self.pending:
                    if key in self.ready_at:
                        task = self.tasks[key]
                        self.issue("no_available_slot", task=key, resources=sorted(task.demands),
                                   reservation=task.reservation, latest_start=task.latest_start)
                break
            self.now = min(later)
        return self.run


def _observed_step(record: Work) -> dict:
    return {"task": record.task, "attempt": record.attempt, "started_at": record.started_at,
            "end_at": record.at, "ready_at": None, "result": record.result, "cost_yen": record.cost_yen,
            "usage_minutes": record.usage_minutes, "kind": "observed", "observation_id": record.id,
            "source": record.source}
