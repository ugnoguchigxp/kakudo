"""Evaluate a candidate's deadlines, shared resources, and prerequisite work."""

from bisect import insort
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta

from . import resource_schedule
from .case import active_documents, fact_available, ledger_value, step_basis, step_order, unconfirmed_dependencies, within
from .contracts import CaseState, Deadline, Receipt
from .resource_schedule import Job, Limit, TICK
from .store import stamp


@dataclass(frozen=True)
class Boundary:
    at: datetime
    inclusive: bool
    reason: str
    id: str
    deadline: Deadline
    proven: bool = True

    def shifted(self, elapsed: timedelta):
        return replace(self, at=self.at - elapsed)

    def closed(self, when: datetime) -> bool:
        return when > self.at if self.inclusive else when >= self.at

    def as_data(self) -> dict:
        output = {"at": stamp(self.at), "inclusive": self.inclusive, "reason": self.reason, "id": self.id,
                  "source_deadline": self.deadline.model_dump(mode="json")}
        if not self.proven:
            output["certainty"] = "working_schedule"
        return output


def approval(state: CaseState, id_: str, when: datetime, documents: set[str], hypothetical: dict[str, bool]) -> bool | None:
    if hypothetical.get(id_) is False:
        return False
    entry = ledger_value(state, id_)
    if (isinstance(entry.value, bool) and fact_available(entry, when, documents)
            and not unconfirmed_dependencies(state, entry.depends_on, when, documents)):
        return entry.value
    return hypothetical.get(id_)


@dataclass
class Timeline:
    steps: list[dict] = field(default_factory=list)
    boundaries: list[Boundary] = field(default_factory=list)
    finished: dict[str, datetime] = field(default_factory=dict)
    blockers: list[dict] = field(default_factory=list)
    search: str | None = None
    variable_duration: bool = False


def receipts_for_decision(state: CaseState, when: datetime, known: dict[str, Receipt]) -> dict[str, Receipt]:
    receipts = {}
    for id_, receipt in known.items():
        window = state.windows[id_]
        booked_at = when + timedelta(seconds=window.booking_seconds)
        # An expired receipt still explains the lost use window when rebooking has closed.
        if within(when, receipt.use_by) or not within(booked_at, window.book_by):
            receipts[id_] = receipt
    return receipts


def _sourced_receipts(state: CaseState, when: datetime, documents: set[str]) -> dict[str, Receipt]:
    receipts = {}
    for id_, receipt in state.receipts.items():
        book_by = state.windows[id_].book_by
        if (receipt.secured_at <= when and within(receipt.secured_at, book_by)
                and receipt.citation.document_version_id in documents
                and receipt.use_by.citation.document_version_id in documents
                and book_by.citation.document_version_id in documents):
            receipts[id_] = receipt
    return receipts


def deadline_blocker(deadline: Deadline, target: datetime, reason: str, id_: str, documents: set[str]) -> dict | None:
    if deadline.citation.document_version_id not in documents:
        return {"id": id_, "kind": "pending", "reason": "deadline_source_replaced"}
    if not within(target, deadline):
        return {"id": id_, "kind": "expired", "reason": reason, "deadline": deadline.model_dump(mode="json")}
    return None


def _track(timeline: Timeline, deadline: Deadline, target: datetime, elapsed: timedelta | None,
           reason: str, id_: str, documents: set[str], *, proven: bool):
    if elapsed is not None and deadline.citation.document_version_id in documents:
        timeline.boundaries.append(Boundary(deadline.at - elapsed, deadline.inclusive, reason, id_, deadline, proven))
    return deadline_blocker(deadline, target, reason, id_, documents)


def _earliest_slot(slots: list[tuple[datetime, datetime]], start: datetime, duration: timedelta) -> datetime:
    if duration:
        for occupied_from, occupied_until in slots:
            if start + duration <= occupied_from:
                break
            start = max(start, occupied_until)
    return start


def _active_progress(state, when, documents):
    return {id_: item for id_, item in state.progress.items()
            if item.observed_at <= when and item.citation.document_version_id in documents
            and item.definition_sha256 == step_basis(state.steps[id_])}


def progress_review_at(state, when, documents, *, include_paths: bool):
    progress = _active_progress(state, when, documents)
    steps = {id_ for option in state.options.values() for id_ in option.steps}
    if include_paths and state.study:
        steps.update(id_ for path in state.study.paths for id_ in path.start_steps)
    steps -= {id_ for id_, item in progress.items() if item.completed_at is not None}
    resources = {state.steps[id_].resource for id_ in steps if state.steps[id_].resource}
    dates = []
    for id_, item in progress.items():
        if item.completed_at is not None or item.remaining_seconds is None:
            continue
        if id_ not in steps and state.steps[id_].resource not in resources:
            continue
        durations = [item.remaining_seconds]
        if item.remaining_range is not None:
            durations.extend((item.remaining_range.low, item.remaining_range.high))
        dates.extend(item.observed_at + timedelta(seconds=value) for value in durations)
    return min((at for at in dates if at > when), default=None)


def _remaining(item, when, duration_bound):
    seconds = getattr(item.remaining_range, duration_bound) if duration_bound and item.remaining_range else item.remaining_seconds
    if seconds is not None:
        return max(timedelta(), item.observed_at + timedelta(seconds=seconds) - when)
    return timedelta()


def _duration(step, active, when, duration_bound):
    if active:
        return _remaining(active, when, duration_bound)
    seconds = getattr(step.duration_range, duration_bound) if duration_bound and step.duration_range else step.duration_seconds
    return timedelta(seconds=seconds)


def _has_variable_duration(state, remaining, in_progress, when):
    resources = {state.steps[id_].resource for id_ in remaining if state.steps[id_].resource}
    for id_ in remaining - in_progress.keys():
        interval = state.steps[id_].duration_range
        if interval and interval.low < interval.high:
            return True
    return any((id_ in remaining or state.steps[id_].resource in resources)
               and _remaining(item, when, "low") < _remaining(item, when, "high")
               for id_, item in in_progress.items() if item.remaining_range is not None)


def _limits(step, window, receipt):
    if step.complete_by:
        yield Limit(step.complete_by, "step_deadline", step.id)
    if window:
        yield Limit(window.use_by, "window_use_closed", window.id)
        if receipt and receipt.use_by != window.use_by:
            yield Limit(receipt.use_by, "window_use_closed", window.id)
        if not receipt:
            yield Limit(window.book_by, "reservation_closed", window.id)


def _jobs(state, order, when, receipts, completed, in_progress, documents, duration_bound):
    jobs = []
    for id_ in order:
        if id_ in completed:
            continue
        step = state.steps[id_]
        window = state.windows.get(step.window_id)
        receipt = receipts.get(step.window_id)
        release = timedelta(seconds=window.booking_seconds) if window and not receipt else timedelta()
        active = in_progress.get(id_)
        duration = _duration(step, active, when, duration_bound)
        limits = tuple(limit for limit in _limits(step, window, receipt) if limit.deadline.citation.document_version_id in documents)
        jobs.append(Job(id_, duration // TICK, step.resource, tuple(key for key in step.after if key not in completed),
                        0 if active else release // TICK, limits, fixed=active is not None))
    for id_ in sorted(in_progress.keys() - set(order)):
        step = state.steps[id_]
        if step.resource:
            jobs.append(Job(id_, _remaining(in_progress[id_], when, duration_bound) // TICK, step.resource, (), 0, (), fixed=True))
    return jobs


def calculate_timeline(state: CaseState, step_ids: list[str], when: datetime, receipts: dict[str, Receipt],
                       hypothetical: dict[str, bool], completed: dict[str, datetime],
                       documents: set[str], solve_until: float, *, duration_bound: str | None = None) -> Timeline:
    order = step_order(state, sorted(step_ids))
    progress = _active_progress(state, when, documents)
    actual = {id_: item.completed_at for id_, item in progress.items() if item.completed_at is not None}
    completed = {id_: at for id_, at in (completed | actual).items() if id_ in step_ids}
    in_progress = {id_: item for id_, item in progress.items() if item.completed_at is None and id_ not in completed}
    timeline = _place(state, order, when, receipts, hypothetical, completed, actual, in_progress, documents, {}, duration_bound)
    jobs = _jobs(state, order, when, receipts, completed, in_progress, documents, duration_bound)
    if not resource_schedule.competing(jobs):
        return timeline
    ready = {row["id"] for row in timeline.steps if not any(item["kind"] == "pending" for item in row["blockers"])}
    status, starts, boundary = resource_schedule.plan(jobs, when, ready, solve_until)
    if starts:
        timeline = _place(state, order, when, receipts, hypothetical, completed, actual, in_progress, documents, starts, duration_bound)
        if boundary:
            best = Boundary(*boundary)
            progress_unknown = any(item["reason"] in ("step_progress_update_required", "resource_progress_unknown")
                                   for item in timeline.blockers)
            if progress_unknown and best.reason != "reservation_closed":
                best = replace(best, proven=False)
            booking_limits = [item for item in timeline.boundaries if item.reason == "reservation_closed" and item != best]
            timeline.boundaries = [best, *booking_limits]
        elif status == "unknown_cutoff":
            timeline.boundaries = [replace(item, proven=False) if item.reason != "reservation_closed" else item
                                   for item in timeline.boundaries]
    elif status == "unknown":
        # The greedy projection could miss a deadline even when a feasible order exists.
        for row in timeline.steps:
            for blocker in row["blockers"]:
                if blocker["kind"] == "expired" and blocker["reason"] != "reservation_closed":
                    blocker.update(kind="pending", reason="resource_schedule_search_incomplete")
        timeline.boundaries = [item for item in timeline.boundaries if item.reason == "reservation_closed"]
        timeline.blockers.append({"id": "schedule", "kind": "pending", "reason": "resource_schedule_search_incomplete"})
    elif status == "infeasible" and not any(item["kind"] == "expired" for item in timeline.blockers):
        timeline.blockers.append({"id": "schedule", "kind": "failed", "reason": "resource_schedule_infeasible"})
    timeline.search = status
    return timeline


def _place(state, order, when, receipts, hypothetical, completed, actual, in_progress, documents, starts, duration_bound):
    timeline = Timeline(variable_duration=_has_variable_duration(state, set(order) - completed.keys(), in_progress, when))
    resource_slots: dict[str, list[tuple[datetime, datetime]]] = {}
    unknown_resources = set()
    for id_, item in in_progress.items():
        resource = state.steps[id_].resource
        if resource:
            remaining = _remaining(item, when, duration_bound)
            if remaining:
                insort(resource_slots.setdefault(resource, []), (when, when + remaining))
            else:
                unknown_resources.add(resource)
    blocked = set()
    elapsed = {}
    uncertain = set()
    for id_ in order:
        step = state.steps[id_]
        if id_ in completed:
            timeline.finished[id_] = completed[id_]
            status = "completed" if id_ in actual else "completed_in_path"
            timeline.steps.append({"id": id_, "label": step.label, "status": status,
                                   "ends_at": stamp(completed[id_]), "blockers": []})
            continue
        prerequisites = [timeline.finished[other] for other in step.after]
        window = state.windows.get(step.window_id)
        receipt = receipts.get(step.window_id)
        window_start = when
        if window is not None:
            window_start = receipt.secured_at if receipt else when + timedelta(seconds=window.booking_seconds)
        start = max(when, window_start, *prerequisites)
        active = in_progress.get(id_)
        duration = _duration(step, active, when, duration_bound)
        booking_delay = window_start - when if window and not receipt else timedelta()
        # Work already underway will continue while the decision is pending.
        elapsed[id_] = (None if active else duration + max(
            [booking_delay, *(elapsed[key] for key in step.after if elapsed.get(key) is not None)]))
        slots = None
        if active:
            start = when
        elif id_ in starts:
            start = when + starts[id_] * TICK
        elif step.resource:
            slots = resource_slots.setdefault(step.resource, [])
            start = _earliest_slot(slots, start, duration)
        end = start + duration
        timeline.finished[id_] = end

        blockers = approval_blockers(state, step.approval_ids, when, documents, hypothetical)
        if active and not duration:
            blockers.append({"id": id_, "kind": "pending", "reason": "step_progress_update_required"})
        elif not active and step.resource in unknown_resources:
            blockers.append({"id": id_, "kind": "pending", "reason": "resource_progress_unknown"})
        if active and not duration or step.resource in unknown_resources or uncertain.intersection(step.after):
            uncertain.add(id_)
        dependencies = sorted(set(step.after) & blocked)
        if dependencies:
            blockers.append({"id": id_, "kind": "pending", "reason": "prerequisite_blocked", "step_ids": dependencies})
        finish_delay = end - when if starts and not active else elapsed[id_]
        for limit in _limits(step, window, receipt):
            booking = limit.reason == "reservation_closed"
            spent = booking_delay if booking else finish_delay
            issue = _track(timeline, limit.deadline, window_start if booking else end, spent, limit.reason, limit.id,
                           documents, proven=booking or id_ not in uncertain)
            if issue:
                blockers.append(issue)
            elif booking:
                assert window is not None  # reservation_closed limits are only yielded for a step window
                blockers.append({"id": window.id, "kind": "pending", "reason": "reservation_receipt_required"})

        if blockers:
            blocked.add(id_)
            timeline.blockers.extend(blockers)
        elif slots is not None and duration:
            insort(slots, (start, end))
        status = "blocked" if blockers else "in_progress" if active else "ready" if start == when else "scheduled"
        timeline.steps.append({"id": id_, "label": step.label, "after": step.after, "resource": step.resource,
                               "starts_at": stamp(active.started_at if active else start), "ends_at": stamp(end),
                               "status": status,
                               "blockers": blockers})
    return timeline


def approval_blockers(state: CaseState, ids: list[str], when: datetime, documents: set[str], hypothetical: dict[str, bool]) -> list[dict]:
    blockers = []
    for id_ in ids:
        allowed = approval(state, id_, when, documents, hypothetical)
        if allowed is not True:
            blockers.append({"id": id_, "kind": "failed" if allowed is False else "pending",
                             "reason": "approval_denied" if allowed is False else "approval_required"})
    return blockers


def actual_context(state: CaseState, when: datetime) -> tuple[set[str], dict[str, Receipt]]:
    documents = active_documents(state)
    return documents, receipts_for_decision(state, when, _sourced_receipts(state, when, documents))
