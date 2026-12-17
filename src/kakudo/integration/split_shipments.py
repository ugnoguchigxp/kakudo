"""Plan and verify reverse settlement against the original ERP order."""

from __future__ import annotations

from collections import Counter
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Any, Literal, Protocol
from zoneinfo import ZoneInfo

from pydantic import Field, field_validator, model_validator

from .contracts import fingerprint
from .dsl import DslError
from .schema import IntegrationModel, _load_structured

SPLIT_SHIPMENT_TOPIC = "topic.split_shipment.confirmed"
MONEY = ("merchandise", "tax", "common_expense")
Nonnegative = Annotated[int, Field(ge=0, strict=True)]
Positive = Annotated[int, Field(gt=0, strict=True)]
LineNumber = Annotated[str, Field(pattern=r"^[0-9]{1,6}$")]


class SplitSettlementRule(IntegrationModel):
    revision: str = Field(min_length=1)
    evidence: str = Field(min_length=1)
    tax_rates_bps: dict[str, Annotated[int, Field(ge=0, le=10000, strict=True)]] = Field(min_length=1)
    taxable_amount: Literal["merchandise", "merchandise_plus_common_expense"]
    tax_rounding: Literal["down", "half_up"]
    common_expense_basis: Literal["merchandise", "pieces"]
    allocation: Literal["line_largest_remainder_then_cumulative_down"]
    unresolved: list[str] = Field(default_factory=list)

    @field_validator("revision", "evidence")
    @classmethod
    def nonblank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("The settlement rule needs a revision and evidence")
        return value


class SplitShipment(IntegrationModel):
    shipment_id: str = Field(min_length=1, max_length=32, pattern=r"^[A-Za-z0-9_-]+$")
    sequence: Positive
    zone: Literal["AMBIENT", "CHILLED", "FROZEN"]
    waybill_no: str = Field(min_length=1, max_length=32, pattern=r"^[A-Za-z0-9_-]+$")
    confirmed_at_utc: str
    quantities_pcs: dict[LineNumber, Positive] = Field(min_length=1)

    @field_validator("confirmed_at_utc", mode="before")
    @classmethod
    def utc_confirmation(cls, value: Any) -> str:
        if isinstance(value, str) and "T" in value:
            instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        elif isinstance(value, datetime):
            instant = value
        else:
            raise ValueError("A UTC shipment confirmation instant is required")
        if (offset := instant.utcoffset()) is None or offset.total_seconds() != 0:
            raise ValueError("A UTC shipment confirmation instant is required")
        return instant.isoformat().replace("+00:00", "Z")


class SplitShipmentBatch(IntegrationModel):
    order_no: str = Field(min_length=1)
    rule_revision: str = Field(min_length=1)
    common_expense_jpy: Nonnegative
    tax_jpy: Nonnegative
    shipments: list[SplitShipment] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_shipments(self):
        for key in ("shipment_id", "sequence"):
            if len({getattr(shipment, key) for shipment in self.shipments}) != len(self.shipments):
                raise ValueError(f"Duplicate {key} in the shipment batch")
        return self


def load_split_shipment_batch(path: Path) -> SplitShipmentBatch:
    return SplitShipmentBatch.model_validate(_load_structured(path))


class ShipmentPartition(Protocol):
    zone: str
    reference: str
    event_id: str
    tax_category: str
    wire_requests: dict[str, dict[str, Any]]


class PreparedSplitShipment(IntegrationModel):
    shipment: SplitShipment
    partition_ref: str
    partition_event: str
    settlement_id: str
    request: dict[str, Any]
    wms_lines: dict[str, str]
    partition_remaining_pcs: int

    @property
    def event(self) -> str:
        return "evt-split-ship-" + self.shipment.shipment_id


def _jpy(value: Any) -> int:
    amount = Decimal(str(value))
    if not amount.is_finite() or amount < 0 or amount != amount.to_integral_value():
        raise DslError("SPLIT_SETTLEMENT_REVIEW_REQUIRED fractional or invalid JPY")
    return int(amount)


def _allocate(total: int, weights: dict[str, int]) -> dict[str, int]:
    """Largest remainders go to the original line numbers in ascending order on ties."""
    if total == 0:
        return dict.fromkeys(weights, 0)
    denominator = sum(weights.values())
    if not denominator:
        raise DslError("SPLIT_SETTLEMENT_REVIEW_REQUIRED allocation with zero basis")
    shares = {key: divmod(total * weight, denominator) for key, weight in weights.items()}
    allocated = {key: share for key, (share, _) in shares.items()}
    left = total - sum(allocated.values())
    for key in sorted(weights, key=lambda key: (-shares[key][1], int(key)))[:left]:
        allocated[key] += 1
    return allocated


def plan_split_shipments(
    order: dict,
    partitions: list[ShipmentPartition],
    rule: SplitSettlementRule | None,
    batch: SplitShipmentBatch,
    previous: list[PreparedSplitShipment],
) -> list[PreparedSplitShipment]:
    if rule is None or rule.unresolved or batch.rule_revision != rule.revision or len(partitions) < 2:
        raise DslError("SPLIT_SETTLEMENT_REVIEW_REQUIRED settlement rule or split scope")
    if order["order_no"] != batch.order_no:
        raise DslError("SPLIT_SHIPMENT_ORDER_MISMATCH")

    lines = {row["line_no"]: row for row in order["lines"]}
    merchandise = {no: _jpy(row["line_amount"]) for no, row in lines.items()}
    part_lines = {
        (p.zone, row["line_seq"]): row for p in partitions
        for row in p.wire_requests["system_b_wms"]["lines"]
    }
    numbers = {int(no): no for no in lines}
    if len(part_lines) != len(numbers) or {seq for _, seq in part_lines} != numbers.keys():
        raise DslError("SPLIT_SHIPMENT_LINE_SCOPE")
    quantities = {numbers[seq]: row["quantity_pcs"] for (_, seq), row in part_lines.items()}
    categories = {p.tax_category for p in partitions}
    if len(categories) != 1 or (category := next(iter(categories))) not in rule.tax_rates_bps:
        raise DslError("SPLIT_SETTLEMENT_REVIEW_REQUIRED tax category")
    common = _allocate(batch.common_expense_jpy, merchandise if rule.common_expense_basis == "merchandise" else quantities)
    taxable = {
        no: merchandise[no] + (common[no] if rule.taxable_amount == "merchandise_plus_common_expense" else 0)
        for no in lines
    }
    tax, remainder = divmod(sum(taxable.values()) * rule.tax_rates_bps[category], 10000)
    tax += int(rule.tax_rounding == "half_up" and remainder >= 5000)
    if tax != batch.tax_jpy:
        raise DslError("SPLIT_SETTLEMENT_TAX_MISMATCH")
    budgets = dict(zip(MONEY, (merchandise, _allocate(tax, taxable), common), strict=True))
    settlement_id = fingerprint([
        order["order_no"], order.get("revision_no"), rule.model_dump(mode="json"),
        batch.common_expense_jpy, batch.tax_jpy, quantities, budgets,
    ])

    by_sequence = {row.shipment.sequence: row for row in previous}
    by_id = {row.shipment.shipment_id: row for row in previous}
    sent: Counter[str] = Counter()
    for row in previous:
        if row.settlement_id != settlement_id:
            raise DslError("REPLAY_CONFLICT split settlement basis changed")
        sent.update(row.shipment.quantities_pcs)
    by_zone = {p.zone: p for p in partitions}
    prepared = []
    for shipment in sorted(batch.shipments, key=lambda row: row.sequence):
        if shipment.sequence in by_sequence or shipment.shipment_id in by_id:
            saved = by_sequence.get(shipment.sequence)
            if saved is None or shipment != saved.shipment:
                raise DslError("REPLAY_CONFLICT split shipment changed")
            continue
        if shipment.sequence != len(previous) + len(prepared) + 1:
            raise DslError("SPLIT_SHIPMENT_SEQUENCE_GAP")
        partition = by_zone.get(shipment.zone)
        if partition is None:
            raise DslError("SPLIT_SHIPMENT_PARTITION_MISMATCH")
        erp_lines = []
        wms_lines = {}
        for no, delta in sorted(shipment.quantities_pcs.items(), key=lambda item: int(item[0])):
            wire = part_lines.get((shipment.zone, int(no)))
            if no not in lines or wire is None:
                raise DslError(f"SPLIT_SHIPMENT_LINE_SCOPE {no}")
            before = sent[no]
            after = before + delta
            ordered = quantities[no]
            if after > ordered:
                raise DslError(f"EXCESS_SHIPMENT {no}")
            sent[no] = after
            erp_lines.append({
                "line_no": no, "item_cd": lines[no]["item_cd"], "shipped_qty": delta,
                **{f"{name}_jpy": values[no] * after // ordered - values[no] * before // ordered
                   for name, values in budgets.items()},
            })
            wms_lines[no] = wire["sku_id"]
        remaining = {no: qty - sent[no] for no, qty in quantities.items()}
        settlement = {
            "revision": rule.revision, "evidence": rule.evidence, "basis": settlement_id,
            **{f"{name}_jpy": sum(row[f"{name}_jpy"] for row in erp_lines) for name in MONEY},
        }
        prepared.append(PreparedSplitShipment(
            shipment=shipment, partition_ref=partition.reference, partition_event=partition.event_id,
            settlement_id=settlement_id, wms_lines=wms_lines,
            partition_remaining_pcs=sum(remaining[numbers[seq]] for zone, seq in part_lines if zone == partition.zone),
            request={
                "order_no": order["order_no"], "shipment_ref_no": shipment.shipment_id,
                "shipment_version": 2, "tracking_no": shipment.waybill_no, "lines": erp_lines,
                "shipped_at_jst": datetime.fromisoformat(shipment.confirmed_at_utc).astimezone(
                    ZoneInfo("Asia/Tokyo")
                ).isoformat(),
                "remaining_pcs": sum(remaining.values()), "settlement": settlement,
            },
        ))
    return prepared


def _same_receipt(reply: dict, expected: dict, group: str, line_key: str, key_type: type) -> bool:
    if not isinstance(reply, dict):
        return False
    actual = {name: reply.get(name) for name in expected}
    lines = actual[group]
    if not isinstance(lines, list) or any(not isinstance(line, dict) or type(line.get(line_key)) is not key_type
                                          for line in lines):
        return False
    try:
        actual[group] = sorted(lines, key=lambda line: int(line[line_key]))
        return fingerprint(actual) == fingerprint(expected)
    except (TypeError, ValueError):
        return False


def verify_wms_confirmation(plan: PreparedSplitShipment, outbound_id: str, reply: dict) -> bool:
    shipment = plan.shipment
    expected = {
        "outbound_id": outbound_id, "shipment_id": shipment.shipment_id,
        "source_order_ref": plan.partition_ref, "waybill_no": shipment.waybill_no,
        "confirmed_at_utc": shipment.confirmed_at_utc, "remaining_pcs": plan.partition_remaining_pcs,
        "total_shipped_pcs": sum(shipment.quantities_pcs.values()),
        "shipped_lines": [
            {"line_seq": int(no), "sku_id": plan.wms_lines[no], "confirmed_qty_pcs": quantity}
            for no, quantity in sorted(shipment.quantities_pcs.items(), key=lambda item: int(item[0]))
        ],
    }
    return _same_receipt(reply, expected, "shipped_lines", "line_seq", int)


def verify_erp_settlement(request: dict, reply: dict) -> bool:
    expected = {key: request[key] for key in (
        "order_no", "shipment_ref_no", "lines", "settlement", "shipped_at_jst", "remaining_pcs", "tracking_no",
    )}
    expected.update(accepted=True, status_cd="20" if request["remaining_pcs"] else "30")
    return _same_receipt(reply, expected, "lines", "line_no", str)
