from collections import Counter, defaultdict
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path

from .intake import Dataset, InputFile, load_dataset
from .models import ObservedEvent, Order
from .timing import distribution, elapsed, precedes, stage_intervals


SCHEMA_VERSION = "kakudo.process-mining.v1"


@dataclass(frozen=True)
class OrderState:
    status: str
    reason: str
    terminal: ObservedEvent | None = None


def _event_order(observed: ObservedEvent) -> tuple:
    event = observed.event
    sequence = event.sequence if event.sequence is not None else -1
    return event.occurred_at, observed.row.source, sequence, event.id


def _order_state(
    dataset: Dataset, order: Order, by_activity: dict, owners: dict[str, str],
) -> OrderState:
    if order.shipment_mode != "single":
        return OrderState("excluded", "shipment_scope_" + order.shipment_mode)
    shipments = by_activity["shipped"]
    cancellations = by_activity["order_cancelled"]
    if len(shipments) > 1:
        return OrderState("excluded", "multiple_shipments")
    if not dataset.trusted(owners["shipped"], order.id):
        return OrderState("unknown", "shipping_records_uncertain")
    if any(item.event.occurred_at < order.received_at for item in (*shipments, *cancellations)):
        return OrderState("unknown", "terminal_before_receipt")
    if shipments:
        shipped = shipments[0]
        if any(precedes(shipped, cancelled) is not True for cancelled in cancellations):
            return OrderState("unknown", "shipping_cancellation_order")
        return OrderState("shipped", "shipment_confirmed", shipped)
    if cancellations and dataset.trusted(owners["order_cancelled"], order.id):
        return OrderState("cancelled", "cancellation_confirmed", cancellations[0])
    terminal_sources = {owners[activity] for activity in ("shipped", "order_cancelled") if activity in owners}
    if all(dataset.covers(source, order.id, order.received_at, dataset.config.period.end) for source in terminal_sources):
        return OrderState("open", "no_terminal_event")
    return OrderState("unknown", "terminal_coverage_incomplete")


def _deadline(dataset: Dataset, order: Order, state: OrderState) -> tuple[str, str]:
    if state.status in {"excluded", "cancelled"}:
        return "excluded", state.reason
    if order.promised_ship_at is None:
        return "unknown", "missing_deadline"
    if order.promised_ship_at >= dataset.config.period.end:
        return "pending", "deadline_not_elapsed"
    if state.status == "shipped" and state.terminal is not None:
        return ("late", "shipped_after_deadline") if state.terminal.event.occurred_at > order.promised_ship_at else (
            "on_time", "shipped_by_deadline",
        )
    if state.status == "open":
        return "late", "open_after_deadline"
    return "unknown", state.reason


def _approval(
    dataset: Dataset, order: Order, state: OrderState, grants: list[ObservedEvent], source: str,
) -> dict:
    rule = dataset.config.approval_rule

    def result(status: str, reason: str, *evidence: ObservedEvent) -> dict:
        return {"status": status, "reason": reason, "event_keys": [event.key for event in evidence]}

    if state.status in {"excluded", "cancelled"}:
        return result("excluded", state.reason)
    if order.received_at < rule.effective_from:
        return result("unknown", "rule_version_unavailable")
    if order.amount_jpy is None:
        return result("unknown", "missing_order_amount")
    if order.amount_jpy < rule.min_amount_jpy:
        return result("not_required", "below_threshold")
    if state.status == "open":
        return result("pending", "awaiting_shipment")
    if state.status != "shipped" or state.terminal is None:
        return result("unknown", state.reason)

    shipment = state.terminal
    if not dataset.trusted(source, order.id):
        return result("unknown", "approval_records_uncertain", shipment)
    if any(grant.event.occurred_at < order.received_at for grant in grants):
        return result("unknown", "approval_before_receipt", shipment)
    if earlier := [grant for grant in grants if precedes(grant, shipment) is True]:
        return result("compliant", "approved_before_shipping", earlier[-1], shipment)
    if tied := [grant for grant in grants if precedes(grant, shipment) is None]:
        return result("unknown", "approval_shipping_order", *tied, shipment)
    evidence = (shipment, *grants[:1])
    if dataset.covers(source, order.id, order.received_at, shipment.event.occurred_at):
        return result("violation", "no_approval_before_shipping", *evidence)
    return result("unknown", "approval_coverage_incomplete", *evidence)


def _route(
    dataset: Dataset, order: Order, events: list[ObservedEvent], received: ObservedEvent | None,
    state: OrderState, milestone_sources: set[str],
) -> tuple[tuple[str, ...] | None, str | None]:
    if state.status != "shipped" or state.terminal is None:
        return None, state.status
    if received is None:
        return None, "receipt_records_uncertain"
    shipped = state.terminal
    if precedes(received, shipped) is not True:
        return None, "milestone_order_uncertain"
    config = dataset.config
    milestones = [
        item for item in events
        if config.activities[item.event.activity].milestone and precedes(shipped, item) is not True
    ]
    if milestones[0] != received or milestones[-1] != shipped:
        return None, "milestone_order_uncertain"
    if any(precedes(left, right) is not True for left, right in zip(milestones, milestones[1:])):
        return None, "milestone_order_uncertain"
    if not all(dataset.covers(source, order.id, order.received_at, shipped.event.occurred_at) for source in milestone_sources):
        return None, "milestone_coverage_incomplete"
    return tuple(item.event.activity for item in milestones), None


def _analyze_order(dataset: Dataset, order: Order, owners: dict[str, str], milestone_sources: set[str]) -> dict:
    events = sorted(dataset.events.get(order.id, ()), key=_event_order)
    by_activity: dict[str, list[ObservedEvent]] = defaultdict(list)
    for observed in events:
        by_activity[observed.event.activity].append(observed)
    receipts = by_activity["order_received"]
    received = receipts[0] if (
        len(receipts) == 1
        and receipts[0].event.occurred_at == order.received_at
        and dataset.trusted(receipts[0].row.source, order.id)
    ) else None
    state = _order_state(dataset, order, by_activity, owners)
    deadline, deadline_reason = _deadline(dataset, order, state)
    approval = _approval(dataset, order, state, by_activity["approval_granted"], owners["approval_granted"])
    route, route_reason = _route(dataset, order, events, received, state, milestone_sources)
    terminal = state.terminal
    lead = None
    if received and state.status == "shipped" and terminal and precedes(received, terminal) is True:
        lead = elapsed(received, terminal)
    stages = {}
    if state.status not in {"excluded", "cancelled"}:
        for key, stage in dataset.config.stages.items():
            if intervals := stage_intervals(dataset, order, events, stage, terminal):
                stages[key] = intervals
    return {
        "id": order.id,
        "order_row": dataset.order_rows[order.id].as_dict(),
        "amount_jpy": order.amount_jpy,
        "received_at": order.received_at.isoformat(),
        "promised_ship_at": order.promised_ship_at.isoformat() if order.promised_ship_at else None,
        "terminal_at": terminal.event.occurred_at.isoformat() if terminal else None,
        "state": state.status,
        "state_reason": state.reason,
        "deadline": deadline,
        "deadline_reason": deadline_reason,
        "approval": approval,
        "route": route,
        "route_reason": route_reason,
        "lead_seconds": lead,
        "stages": stages,
        "events": [observed.as_dict() for observed in events],
    }


def _flow(cases: list[dict]) -> dict:
    variants: dict[tuple, list[str]] = defaultdict(list)
    occurrences: Counter[tuple[str, str]] = Counter()
    orders_by_edge: dict[tuple[str, str], set[str]] = defaultdict(set)
    for case in cases:
        if route := case["route"]:
            variants[route].append(case["id"])
            for edge in zip(route, route[1:]):
                occurrences[edge] += 1
                orders_by_edge[edge].add(case["id"])
    return {
        "observed_orders": sum(len(order_ids) for order_ids in variants.values()),
        "variants": [
            {"activities": route, "order_ids": order_ids}
            for route, order_ids in sorted(variants.items(), key=lambda item: (-len(item[1]), item[0]))
        ],
        "transitions": [
            {"from": edge[0], "to": edge[1], "occurrences": count, "orders": len(orders_by_edge[edge])}
            for edge, count in sorted(occurrences.items(), key=lambda item: (-len(orders_by_edge[item[0]]), item[0]))
        ],
        "excluded": dict(Counter(case["route_reason"] for case in cases if case["route_reason"])),
    }


def _stages(dataset: Dataset, cases: list[dict]) -> list[dict]:
    result = []
    for key, stage in dataset.config.stages.items():
        members = [case for case in cases if key in case["stages"]]
        eligible = [case for case in members if case["deadline"] in {"late", "on_time"}]
        measured = {
            case["id"]: [interval["seconds"] for interval in case["stages"][key] if interval["seconds"] is not None]
            for case in members
        }
        result.append({
            "id": key,
            "label": stage.label,
            "start": stage.start,
            "end": stage.end,
            "completion": stage.completion,
            "order_ids": [case["id"] for case in members],
            "deadline_known": len(eligible),
            "late_orders": sum(case["deadline"] == "late" for case in eligible),
            "measured_orders": sum(bool(values) for values in measured.values()),
            "duration": distribution([value for durations in measured.values() for value in durations]),
        })
    return result


def _file_report(file: InputFile) -> dict:
    return {"file": file.name, "sha256": file.digest, "counts": dict(file.counts)}


def analyze(path: str | Path) -> dict:
    """Read a versioned local analysis manifest and return reproducible results."""
    dataset = load_dataset(Path(path))
    config = dataset.config
    owners = config.activity_sources()
    milestone_sources = {source for activity, source in owners.items() if config.activities[activity].milestone}
    cases = [_analyze_order(dataset, dataset.orders[key], owners, milestone_sources) for key in sorted(dataset.orders)]
    inputs = {
        key: {
            **_file_report(file),
            "label": config.sources[key].label if key != "orders" else "受注属性",
            "coverage": config.sources[key].coverage.model_dump(mode="json")
            if key != "orders" and config.sources[key].coverage else None,
        }
        for key, file in sorted(dataset.files.items())
    }
    fingerprint = [dataset.manifest.digest, {key: info["sha256"] for key, info in inputs.items()}]
    run_id = hashlib.sha256(json.dumps([SCHEMA_VERSION, fingerprint], sort_keys=True).encode()).hexdigest()
    return {
        "schema_version": SCHEMA_VERSION,
        "run_id": run_id,
        "name": config.name,
        "timezone": config.timezone,
        "period": config.period.model_dump(mode="json"),
        "manifest": _file_report(dataset.manifest),
        "inputs": inputs,
        "approval_rule": config.approval_rule.model_dump(mode="json"),
        "activities": {key: activity.label for key, activity in config.activities.items()},
        "summary": {
            "orders": len(cases),
            "input_events": sum(info["counts"].get("read", 0) for key, info in inputs.items() if key != "orders"),
            "accepted_events": sum(len(case["events"]) for case in cases),
            "states": dict(Counter(case["state"] for case in cases)),
            "deadlines": dict(Counter(case["deadline"] for case in cases)),
            "approvals": dict(Counter(case["approval"]["status"] for case in cases)),
            "lead_time": distribution([case["lead_seconds"] for case in cases if case["lead_seconds"] is not None]),
        },
        "flow": _flow(cases),
        "stages": _stages(dataset, cases),
        "issues": [issue.as_dict() for issue in dataset.issues],
        "cases": cases,
    }
