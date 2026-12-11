"""Replay the evidence that was available at a specified planning time."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from fractions import Fraction
from typing import Annotated, Literal

from pydantic import Field, field_serializer, model_validator

from .models import (
    Amount, Case, Count, Id, Instant, Lines, Model, Positive, RelativePath,
    TestResult, Text, by_id, references, utc,
)


def minutes_between(start: datetime, end: datetime) -> Fraction:
    delta = utc(end) - utc(start)
    return Fraction((delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds, 60000000)


class Event(Model):
    id: Id
    at: Instant
    known_at: Instant | None = None
    source: Text

    @property
    def available_at(self) -> datetime:
        return self.known_at or self.at

    @model_validator(mode="after")
    def chronological(self):
        if self.available_at < self.at:
            raise ValueError(f"{self.id}: evidence became known before it occurred.")
        return self


class Work(Event):
    kind: Literal["work"]
    task: Id
    attempt: Positive = 1
    started_at: Instant
    result: Id | None = None
    remaining_minutes: Positive | None = None
    cost_yen: Amount
    usage_minutes: dict[Id, Count] = Field(default_factory=dict)

    @model_validator(mode="after")
    def progress(self):
        if self.started_at > self.at or (self.result is None) == (self.remaining_minutes is None):
            raise ValueError(f"{self.id}: specify a result for finished work or remaining time for ongoing work.")
        return self


class Booking(Event):
    kind: Literal["reservation"]
    reservation: Id
    status: Literal["confirmed", "unavailable"]
    cost_yen: Amount = 0


class QualityEvent(Event):
    commit: Text
    catalog_revision: Id
    environment: Id


class Unit(QualityEvent):
    kind: Literal["unit"]
    files: dict[RelativePath, Lines] | None = None
    coverage_file: RelativePath | None = None
    branches: Lines | None = None
    result: TestResult | None = None
    junit_file: RelativePath | None = None

    @model_validator(mode="after")
    def reports(self):
        if (self.files is None) == (self.coverage_file is None):
            raise ValueError(f"{self.id}: provide either file counts or a Coverage.py report.")
        if (self.result is None) == (self.junit_file is None):
            raise ValueError(f"{self.id}: provide either a suite result or a JUnit report.")
        return self


class JUnitCase(Model):
    file: RelativePath
    nodeid: Text | None = None
    classname: Text | None = None
    name: Text | None = None

    @model_validator(mode="after")
    def selector(self):
        if self.nodeid is not None:
            if self.classname is not None or self.name is not None:
                raise ValueError("Use nodeid alone or classname and name for a JUnit match.")
        elif self.classname is None or self.name is None:
            raise ValueError("Use nodeid or both classname and name for a JUnit match.")
        return self


class TestEvidence(QualityEvent):
    kind: Literal["test"]
    check: Id
    runner: Id
    assertions: frozenset[Id]
    external_environment: Id | None = None
    result: TestResult | None = None
    junit: JUnitCase | None = None

    @field_serializer("assertions", when_used="json")
    def ordered_assertions(self, assertions: frozenset[str]) -> list[str]:
        return sorted(assertions)

    @model_validator(mode="after")
    def reports(self):
        if (self.result is None) == (self.junit is None):
            raise ValueError(f"{self.id}: provide an outcome or select a JUnit result.")
        return self


class Approval(Event):
    kind: Literal["approval"]
    commit: Text
    catalog_revision: Id
    owner: Id
    decision: Literal["approved", "rejected"]


class Deployment(Event):
    kind: Literal["deployment"]
    commit: Text


class Effect(Event):
    kind: Literal["effect"]
    commit: Text
    metric_value: Text
    samples: Count | None = None
    decision: Literal["adopt", "stop", "continue"]


Observation = Annotated[Work | Booking | Unit | TestEvidence | Approval | Deployment | Effect, Field(discriminator="kind")]


class ObservationLog(Model):
    schema_version: Literal[1]
    case_id: Id
    case_revision: Id
    events: tuple[Observation, ...]


def event_order(event: Event) -> tuple:
    return utc(event.at), utc(event.available_at), event.id


@dataclass(frozen=True)
class ReservationState:
    latest: Booking
    confirmed_since: datetime | None
    acquired_by_cutoff: bool | None

    def held_by(self, cutoff: datetime) -> bool:
        return self.confirmed_since is not None and self.confirmed_since <= cutoff


@dataclass(frozen=True)
class Snapshot:
    events: tuple[Observation, ...]
    work: dict[str, tuple[Work, ...]]
    bookings: dict[str, ReservationState]

    @property
    def spent(self) -> Fraction:
        return sum((Fraction(row.cost_yen) for rows in self.work.values() for row in rows), Fraction(0)) + sum(
            Fraction(row.latest.cost_yen) for row in self.bookings.values()
        )


def ordered_observations(case: Case, log: ObservationLog | None) -> tuple[Observation, ...]:
    """Validate the log and retain the first representation of each observation ID."""
    index = {}
    if log is not None:
        if (case.id, case.revision) != (log.case_id, log.case_revision):
            raise ValueError("The observation log is for a different case or revision.")
        for event in log.events:
            previous = index.setdefault(event.id, event)
            if previous != event:
                raise ValueError(f"Conflicting observations with ID {event.id}.")
    return tuple(sorted(index.values(), key=event_order))


def _work_progress_order(event: Work) -> tuple:
    # Several updates can share a clock reading. Cumulative progress and the
    # attempt number put a partial record before completion or a retry.
    at, known_at, _ = event_order(event)
    return at, event.attempt, event.result is not None, known_at, event.cost_yen, tuple(sorted(event.usage_minutes.items()))


def replay_observations(case: Case, ordered: tuple[Observation, ...], as_of: datetime) -> Snapshot:
    events = tuple(event for event in ordered if event.available_at <= as_of)
    tasks = by_id(case.tasks, "task")
    reservations = by_id(case.reservations, "reservation")
    work: dict[str, dict[int, Work]] = {}
    bookings: dict[str, ReservationState] = {}
    work_events = (event for event in events if isinstance(event, Work))
    for event in sorted(work_events, key=_work_progress_order):
        references((event.task,), tasks, f"{event.id} task")
        _record_work(event, tasks[event.task], work.setdefault(event.task, {}), case.start_at)
    booking_events = (event for event in events if isinstance(event, Booking))
    for event in sorted(booking_events, key=lambda item: (*event_order(item)[:2], item.cost_yen)):
        references((event.reservation,), reservations, f"{event.id} reservation")
        previous = bookings.get(event.reservation)
        cutoff = reservations[event.reservation].book_by
        bookings[event.reservation] = _record_booking(event, previous, cutoff)
    return Snapshot(events, {task: tuple(attempts.values()) for task, attempts in work.items()}, bookings)


def snapshot(case: Case, log: ObservationLog | None, as_of: datetime) -> Snapshot:
    return replay_observations(case, ordered_observations(case, log), as_of)


def _record_booking(event: Booking, previous: ReservationState | None, cutoff: datetime) -> ReservationState:
    if previous and event.cost_yen < previous.latest.cost_yen:
        raise ValueError(f"{event.id}: cumulative reservation cost decreased.")
    if previous and event.at == previous.latest.at and event.status != previous.latest.status:
        raise ValueError(f"{event.id}: conflicting reservation statuses at the same time.")
    confirmed = event.status == "confirmed"
    confirmed_since = None
    if confirmed:
        confirmed_since = (previous.confirmed_since if previous else None) or event.at
    acquired = previous.acquired_by_cutoff if previous else None
    if event.at <= cutoff and acquired is not True:
        acquired = confirmed
    return ReservationState(event, confirmed_since, acquired)


def _record_work(event: Work, task, attempts: dict[int, Work], case_start: datetime) -> None:
    if event.started_at < case_start or event.attempt > 1 + task.retries:
        raise ValueError(f"{event.id}: work starts before the case or exceeds the retry limit.")
    if event.result is not None and event.result not in {*task.results, "passed", "failed"}:
        raise ValueError(f"{event.id}: unexpected task result.")
    if task.kind == "study" and event.result == "passed":
        raise ValueError(f"{event.id}: record the named study result.")
    if event.usage_minutes.keys() != task.demands.keys():
        raise ValueError(f"{event.id}: provide actual occupancy for every resource used by the task.")
    elapsed = minutes_between(event.started_at, event.at)
    if any(amount > elapsed * task.demands[key] for key, amount in event.usage_minutes.items()):
        raise ValueError(f"{event.id}: resource occupancy exceeds the elapsed time and assigned units.")
    previous = attempts.get(event.attempt)
    if previous:
        if (event.started_at != previous.started_at or previous.result is not None
                or event.cost_yen < previous.cost_yen
                or any(event.usage_minutes[key] < amount for key, amount in previous.usage_minutes.items())):
            raise ValueError(f"{event.id}: conflicting or decreasing work observation.")
        if (event.result is None and event.remaining_minutes != previous.remaining_minutes
                and (event.at, event.available_at, event.cost_yen, event.usage_minutes)
                == (previous.at, previous.available_at, previous.cost_yen, previous.usage_minutes)):
            raise ValueError(f"{event.id}: conflicting remaining times at the same instant; specify when the update became known.")
    elif event.attempt != len(attempts) + 1:
        raise ValueError(f"{event.id}: missing earlier work attempts.")
    elif event.attempt > 1:
        earlier = attempts[event.attempt - 1]
        if earlier.result != "failed" or earlier.available_at > event.started_at:
            raise ValueError(f"{event.id}: a retry needs an earlier observed failure.")
    attempts[event.attempt] = event
