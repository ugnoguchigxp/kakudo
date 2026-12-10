"""Evaluate a candidate's deadlines, shared resources, and prerequisite work."""

from bisect import insort
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from .case import active_documents, fact_available, ledger_value, step_order, unconfirmed_dependencies, within
from .contracts import CaseState, Deadline, Receipt
from .store import stamp


@dataclass(frozen=True)
class Boundary:
    at: datetime
    inclusive: bool
    reason: str
    id: str
    deadline: Deadline

    def shifted(self, elapsed: timedelta):
        return Boundary(self.at - elapsed, self.inclusive, self.reason, self.id, self.deadline)

    def closed(self, when: datetime) -> bool:
        return when > self.at if self.inclusive else when >= self.at

    def as_data(self) -> dict:
        return {"at": stamp(self.at), "inclusive": self.inclusive, "reason": self.reason, "id": self.id,
                "source_deadline": self.deadline.model_dump(mode="json")}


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


def active_receipts(state: CaseState, when: datetime, documents: set[str]) -> dict[str, Receipt]:
    receipts = {}
    for id_, receipt in state.receipts.items():
        book_by = state.windows[id_].book_by
        if (receipt.secured_at <= when and within(receipt.secured_at, book_by) and within(when, receipt.use_by)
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


def _track(timeline: Timeline, deadline: Deadline, target: datetime, anchor: datetime,
           reason: str, id_: str, documents: set[str]):
    if deadline.citation.document_version_id in documents:
        timeline.boundaries.append(Boundary(deadline.at - (target - anchor), deadline.inclusive,
                                            reason, id_, deadline))
    return deadline_blocker(deadline, target, reason, id_, documents)


def _earliest_slot(slots: list[tuple[datetime, datetime]], start: datetime, duration: timedelta) -> datetime:
    if duration:
        for occupied_from, occupied_until in slots:
            if start + duration <= occupied_from:
                break
            start = max(start, occupied_until)
    return start


def calculate_timeline(state: CaseState, step_ids: list[str], when: datetime, receipts: dict[str, Receipt],
                       hypothetical: dict[str, bool], completed: dict[str, datetime],
                       documents: set[str]) -> Timeline:
    timeline = Timeline()
    resource_slots: dict[str, list[tuple[datetime, datetime]]] = {}
    blocked = set()
    for id_ in step_order(state, step_ids):
        step = state.steps[id_]
        if id_ in completed:
            timeline.finished[id_] = completed[id_]
            timeline.steps.append({"id": id_, "label": step.label, "status": "completed_in_path",
                                   "ends_at": stamp(completed[id_]), "blockers": []})
            continue
        prerequisites = [timeline.finished[other] for other in step.after]
        window = state.windows.get(step.window_id)
        receipt = receipts.get(step.window_id)
        window_start = when
        if window is not None:
            window_start = receipt.secured_at if receipt else when + timedelta(seconds=window.booking_seconds)
        start = max(when, window_start, *prerequisites)
        duration = timedelta(seconds=step.duration_seconds)
        slots = None
        if step.resource:
            slots = resource_slots.setdefault(step.resource, [])
            start = _earliest_slot(slots, start, duration)
        end = start + duration
        timeline.finished[id_] = end

        blockers = approval_blockers(state, step.approval_ids, when, documents, hypothetical)
        dependencies = sorted(set(step.after) & blocked)
        if dependencies:
            blockers.append({"id": id_, "kind": "pending", "reason": "prerequisite_blocked", "step_ids": dependencies})
        if step.complete_by:
            issue = _track(timeline, step.complete_by, end, when, "step_deadline", id_, documents)
            if issue:
                blockers.append(issue)
        if window is not None:
            limits = [window.use_by]
            if receipt and receipt.use_by != window.use_by:
                limits.append(receipt.use_by)
            for use_by in limits:
                issue = _track(timeline, use_by, end, when, "window_use_closed", window.id, documents)
                if issue:
                    blockers.append(issue)
            if receipt is None:
                issue = _track(timeline, window.book_by, window_start, when, "reservation_closed", window.id, documents)
                blockers.append(issue or {"id": window.id, "kind": "pending", "reason": "reservation_receipt_required"})

        if blockers:
            blocked.add(id_)
            timeline.blockers.extend(blockers)
        elif slots is not None and duration:
            insort(slots, (start, end))
        timeline.steps.append({"id": id_, "label": step.label, "after": step.after, "resource": step.resource,
                               "starts_at": stamp(start), "ends_at": stamp(end),
                               "status": "blocked" if blockers else "ready" if start == when else "scheduled",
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
    return documents, active_receipts(state, when, documents)
