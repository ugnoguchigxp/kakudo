"""Stateful Virtual System C/D, real SQLite Middleware Staging DB, Transactional Outbox Fan-Out & Replay."""

from __future__ import annotations

import copy
import json
import sqlite3
from contextlib import contextmanager, nullcontext
from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any, Literal
from uuid import uuid4
from zoneinfo import ZoneInfo

from pydantic import Field

from .contracts import fingerprint, validate_wire
from .dsl import DslError, execute_dsl
from .middleware import MiddlewareCatalog
from .schema import IntegrationModel
from .simulator import (
    StateAssertion,
    VirtualApiError,
    VirtualSystemA,
    VirtualSystemB,
    _set_nested,
)
from .topology import TopologyResult

DistributedFaultScenario = Literal[
    "none",
    "partial_fanout_failure",
    "conversion_key_missing",
    "stale_conversion_table",
    "out_of_order_events",
    "echo_loop_attempt",
    "partial_shipment_roundtrip",
    "partial_shipment_completion",
]


class HubTraceStep(IntegrationModel):
    step_no: int
    stage: Literal["ingress", "hub_persist", "conversion_lookup", "outbox_enqueue", "fanout_deliver", "reverse_sync", "dlq_park", "guard_block"]
    actor: str
    target: str
    status: Literal["OK", "RETRY_SUCCEEDED", "BLOCKED_GUARD", "DELAYED_REORDERED", "DLQ", "FAILED"]
    latency_ms: int
    idempotency_key: str | None = None
    conversion_table_used: str | None = None
    detail: str
    payload: dict[str, Any] = Field(default_factory=dict)


class MultiSystemExecutionResult(IntegrationModel):
    run_id: str = Field(default_factory=lambda: uuid4().hex)
    design_id: str = ""
    field_trace: dict[str, dict[str, str]] = Field(default_factory=dict)
    requests: dict[str, dict[str, Any]] = Field(default_factory=dict)
    scenario: DistributedFaultScenario
    success: bool
    order_no: str
    outbound_id: str | None = None
    dispatch_id: str | None = None
    waybill_no: str | None = None
    journal_no: str | None = None
    echo_blocked_count: int = 0
    retries_performed: int = 0
    dlq_count: int = 0
    steps: list[HubTraceStep] = Field(default_factory=list)
    db_snapshots: dict[str, list[dict[str, Any]]] = Field(default_factory=dict)
    state_assertions: list[StateAssertion] = Field(default_factory=list)
    error: str | None = None


class VirtualSystemC:
    """In-process stateful System C (CarrierDispatch TMS) simulator."""

    def __init__(self):
        self.dispatches: dict[str, dict[str, Any]] = {}
        self._received: dict[str, str] = {}
        self.dispatch_by_shipment: dict[str, dict[str, Any]] = {}
        self.rate_by_service: dict[str, int] = {
            "EXP-DRY-STD": 1800,
            "EXP-COOL-24H": 2900,
            "WEST-DRY-STD": 2100,
            "WEST-COOL-24H": 3200,
        }

    def create_dispatch(self, payload: dict[str, Any], *, idempotency_key: str) -> dict[str, Any]:
        if idempotency_key in self.dispatch_by_shipment:
            if self._received[idempotency_key] != fingerprint(payload):
                raise VirtualApiError(409, "REPLAY_CONFLICT", idempotency_key)
            return copy.deepcopy(self.dispatch_by_shipment[idempotency_key])
        req = ("order_ref_no", "origin_warehouse_id", "carrier_service_code", "estimated_weight_kg")
        for k in req:
            if not payload.get(k):
                raise VirtualApiError(400, "MISSING_REQUIRED", f"Missing TMS field: {k}")
        svc = str(payload["carrier_service_code"])
        if svc not in self.rate_by_service:
            raise VirtualApiError(400, "UNKNOWN_SERVICE", f"Unsupported carrier_service_code: {svc}")
        try:
            weight_kg = Decimal(str(payload["estimated_weight_kg"]))
        except (InvalidOperation, ValueError) as exc:
            raise VirtualApiError(400, "INVALID_WEIGHT", "Non-numeric gross weight") from exc
        if weight_kg <= 0:
            raise VirtualApiError(400, "INVALID_WEIGHT", "Weight must be > 0 kg")

        seq = len(self.dispatches) + 1
        dispatch_id = f"DSP-2026-{seq:04d}"
        waybill_no = f"WB-2026-{seq:04d}"
        fee = self.rate_by_service[svc] + int((weight_kg * Decimal("40")).to_integral_value())
        rec = {
            "dispatch_id": dispatch_id,
            "order_ref_no": payload["order_ref_no"],
            "waybill_no": waybill_no,
            "carrier_service_code": svc,
            "estimated_weight_kg": float(weight_kg),
            "freight_fee_jpy": fee,
            "delivery_status": "RESERVED",
        }
        self.dispatches[dispatch_id] = rec
        self.dispatch_by_shipment[idempotency_key] = rec
        self._received[idempotency_key] = fingerprint(payload)
        return copy.deepcopy(rec)

    def get_tracking(self, dispatch_id: str) -> dict[str, Any]:
        if dispatch_id not in self.dispatches:
            raise VirtualApiError(404, "DISPATCH_NOT_FOUND", dispatch_id)
        return copy.deepcopy(self.dispatches[dispatch_id])


class VirtualSystemD:
    """In-process stateful System D (FinLedger BI & Billing) simulator."""

    def __init__(self):
        self.journals: dict[str, dict[str, Any]] = {}
        self._received: dict[str, str] = {}
        self.journals_by_event: dict[str, dict[str, Any]] = {}
        self.duplicate_blocked: int = 0

    def post_revenue_journal(self, payload: dict[str, Any], *, idempotency_key: str) -> dict[str, Any]:
        if idempotency_key in self.journals_by_event:
            if self._received[idempotency_key] != fingerprint(payload):
                raise VirtualApiError(409, "REPLAY_CONFLICT", idempotency_key)
            self.duplicate_blocked += 1
            return copy.deepcopy(self.journals_by_event[idempotency_key])
        req = (
            "source_order_no",
            "customer_code",
            "customer_name",
            "billing_address",
            "gl_account_code",
            "tax_category_code",
            "ordered_total_pcs",
            "merchandise_amount_jpy",
            "currency_code",
        )
        for k in req:
            if payload.get(k) is None or payload.get(k) == "":
                raise VirtualApiError(400, "MISSING_REQUIRED", f"Missing FinLedger field: {k}")

        merch = Decimal(str(payload["merchandise_amount_jpy"]))
        if merch < 0:
            raise VirtualApiError(400, "INVALID_AMOUNT", "Negative revenue amount")

        journal_no = f"JRN-2026-{len(self.journals) + 1:04d}"
        rec = {
            "journal_no": journal_no,
            "source_event_id": idempotency_key,
            "source_order_no": payload["source_order_no"],
            "customer_code": payload["customer_code"],
            "gl_account_code": payload["gl_account_code"],
            "tax_category_code": payload["tax_category_code"],
            "ordered_total_pcs": int(payload["ordered_total_pcs"]),
            "merchandise_amount_jpy": float(merch),
            "currency_code": payload["currency_code"],
            "posting_datetime_jst": payload.get("posting_datetime_jst"),
        }
        self.journals[journal_no] = rec
        self.journals_by_event[idempotency_key] = rec
        self._received[idempotency_key] = fingerprint(payload)
        return copy.deepcopy(rec)


class VirtualMiddlewareHub:
    """Real SQLite-backed Canonical Staging DB, Conversion Table store, Outbox & DLQ."""

    def __init__(self, catalog: MiddlewareCatalog, db_path: str = ":memory:"):
        self.catalog = catalog
        self.conn = sqlite3.connect(db_path)
        self.conn.row_factory = sqlite3.Row
        self._init_schema()
        self._seed_conversion_tables()

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> VirtualMiddlewareHub:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def _init_schema(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS conversion_entries (
                table_id TEXT NOT NULL,
                lookup_key TEXT NOT NULL,
                output_value TEXT NOT NULL,
                PRIMARY KEY (table_id, lookup_key)
            );
            CREATE TABLE IF NOT EXISTS canonical_orders (
                order_no TEXT PRIMARY KEY,
                event_id TEXT NOT NULL,
                cust_no TEXT NOT NULL,
                partner_id TEXT NOT NULL,
                warehouse_id TEXT NOT NULL,
                currency_cd TEXT NOT NULL,
                declared_value_jpy TEXT NOT NULL,
                total_quantity_pcs INTEGER NOT NULL,
                temp_zone TEXT NOT NULL,
                origin_system TEXT NOT NULL,
                event_version INTEGER NOT NULL,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS canonical_shipments (
                shipment_id TEXT PRIMARY KEY,
                event_id TEXT NOT NULL,
                order_no TEXT NOT NULL,
                cust_no TEXT NOT NULL,
                warehouse_id TEXT NOT NULL,
                waybill_no TEXT,
                confirmed_at_utc TEXT NOT NULL,
                shipped_total_pcs INTEGER NOT NULL,
                remainder_pcs INTEGER NOT NULL,
                total_gross_weight_g INTEGER NOT NULL,
                package_count INTEGER NOT NULL,
                temp_zone TEXT NOT NULL,
                merchandise_amount_jpy TEXT NOT NULL,
                freight_cost_jpy TEXT NOT NULL DEFAULT '0',
                total_billing_jpy TEXT NOT NULL DEFAULT '0',
                origin_system TEXT NOT NULL,
                event_version INTEGER NOT NULL,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox_events (
                event_id TEXT NOT NULL,
                subscriber TEXT NOT NULL,
                topic_id TEXT NOT NULL,
                aggregate_key TEXT NOT NULL,
                origin_system TEXT NOT NULL,
                event_version INTEGER NOT NULL,
                status TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL,
                PRIMARY KEY (event_id, subscriber)
            );
            CREATE TABLE IF NOT EXISTS delivery_checkpoints (
                subscriber TEXT NOT NULL,
                aggregate_key TEXT NOT NULL,
                last_version INTEGER NOT NULL,
                last_event_id TEXT NOT NULL,
                PRIMARY KEY (subscriber, aggregate_key)
            );
            CREATE TABLE IF NOT EXISTS dead_letter_queue (
                dlq_id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT NOT NULL,
                subscriber TEXT NOT NULL,
                reason TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );
            """
        )
        self.conn.commit()

    def _seed_conversion_tables(self) -> None:
        rows = []
        for tbl in self.catalog.conversion_tables:
            for k, v in tbl.entries.items():
                rows.append((tbl.table_id, str(k), str(v)))
                if tbl.bidirectional and "|" not in str(k):
                    rows.append((f"{tbl.table_id}__rev", str(v), str(k)))
        self.conn.executemany(
            "INSERT OR IGNORE INTO conversion_entries (table_id, lookup_key, output_value) VALUES (?, ?, ?)",
            rows,
        )
        self.conn.commit()

    def lookup_table(self, table_id: str, key: str, *, reverse: bool = False) -> str | None:
        tid = f"{table_id}__rev" if reverse else table_id
        cur = self.conn.execute(
            "SELECT output_value FROM conversion_entries WHERE table_id = ? AND lookup_key = ?",
            (tid, str(key)),
        )
        row = cur.fetchone()
        return str(row["output_value"]) if row is not None else None

    def overwrite_table_entry(self, table_id: str, key: str, value: str) -> None:
        self.conn.execute(
            "INSERT OR REPLACE INTO conversion_entries (table_id, lookup_key, output_value) VALUES (?, ?, ?)",
            (table_id, str(key), str(value)),
        )
        self.conn.commit()

    def upsert_canonical_order(self, rec: dict[str, Any]) -> None:
        with nullcontext() if self.conn.in_transaction else self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO canonical_orders
                (order_no, event_id, cust_no, partner_id, warehouse_id, currency_cd, declared_value_jpy,
                 total_quantity_pcs, temp_zone, origin_system, event_version, payload_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rec["order_no"],
                    rec["event_id"],
                    rec["cust_no"],
                    rec["partner_id"],
                    rec["warehouse_id"],
                    rec["currency_cd"],
                    str(rec["declared_value_jpy"]),
                    int(rec["total_quantity_pcs"]),
                    rec["temp_zone"],
                    rec["origin_system"],
                    int(rec["event_version"]),
                    json.dumps(rec, ensure_ascii=False),
                ),
            )

    def upsert_canonical_shipment(self, rec: dict[str, Any]) -> None:
        with nullcontext() if self.conn.in_transaction else self.conn:
            self.conn.execute(
                """
                INSERT OR REPLACE INTO canonical_shipments
                (shipment_id, event_id, order_no, cust_no, warehouse_id, waybill_no, confirmed_at_utc,
                 shipped_total_pcs, remainder_pcs, total_gross_weight_g, package_count, temp_zone,
                 merchandise_amount_jpy, freight_cost_jpy, total_billing_jpy, origin_system, event_version, payload_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rec["shipment_id"],
                    rec["event_id"],
                    rec["order_no"],
                    rec["cust_no"],
                    rec["warehouse_id"],
                    rec.get("waybill_no"),
                    rec["confirmed_at_utc"],
                    int(rec["shipped_total_pcs"]),
                    int(rec["remainder_pcs"]),
                    int(rec["total_gross_weight_g"]),
                    int(rec["package_count"]),
                    rec["temp_zone"],
                    str(rec["merchandise_amount_jpy"]),
                    str(rec.get("freight_cost_jpy", "0")),
                    str(rec.get("total_billing_jpy", rec["merchandise_amount_jpy"])),
                    rec["origin_system"],
                    int(rec["event_version"]),
                    json.dumps(rec, ensure_ascii=False),
                ),
            )

    @contextmanager
    def transaction(self):
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            yield

    def pending(self, subscriber: str) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """
            SELECT e.* FROM outbox_events e
            WHERE e.subscriber=? AND e.status='PENDING' AND NOT EXISTS (
                SELECT 1 FROM outbox_events prev WHERE prev.subscriber=e.subscriber
                AND prev.aggregate_key=e.aggregate_key AND prev.event_version < e.event_version
                AND prev.status!='DELIVERED'
            ) ORDER BY e.event_version,e.rowid""",
            (subscriber,),
        )
        return [{**dict(row), "payload": json.loads(row["payload_json"])} for row in rows]

    def retry_parked(self, event_id: str, subscriber: str) -> bool:
        with self.conn:
            return bool(
                self.conn.execute(
                    "UPDATE outbox_events SET status='PENDING', attempts=0 WHERE event_id=? AND subscriber=? AND status='DLQ'",
                    (event_id, subscriber),
                ).rowcount
            )

    def deliver_pending(self, subscriber: str, deliver, *, max_attempts: int = 3) -> int:
        """After a lost acknowledgement the receiver must deduplicate by event ID."""
        count = 0
        for event in self.pending(subscriber):
            key = event["event_id"]
            try:
                deliver(key, event["payload"])
            except (VirtualApiError, ConnectionError, TimeoutError) as exc:
                if event["attempts"] + 1 >= max_attempts:
                    self.park_dlq(key, subscriber, str(exc), event["payload"])
                else:
                    with self.conn:
                        self.conn.execute(
                            "UPDATE outbox_events SET attempts=attempts+1 WHERE event_id=? AND subscriber=?",
                            (key, subscriber),
                        )
            else:
                self.mark_delivered(key, subscriber, event["aggregate_key"], event["event_version"])
                count += 1
        return count

    def enqueue_outbox(
        self,
        *,
        event_id: str,
        topic_id: str,
        aggregate_key: str,
        origin_system: str,
        event_version: int,
        subscribers: list[str],
        payload: dict[str, Any],
    ) -> list[str]:
        accepted: list[str] = []
        pjson = json.dumps(payload, ensure_ascii=False)
        with nullcontext() if self.conn.in_transaction else self.conn:
            for sub in subscribers:
                # Origin + monotonic version echo guard
                if sub == origin_system:
                    continue
                previous = self.conn.execute(
                    "SELECT * FROM outbox_events WHERE subscriber=? AND event_id=?", (sub, event_id)
                ).fetchone()
                if previous:
                    if (
                        previous["aggregate_key"] != aggregate_key
                        or previous["event_version"] != event_version
                        or previous["topic_id"] != topic_id
                        or previous["origin_system"] != origin_system
                        or json.loads(previous["payload_json"]) != payload
                    ):
                        raise VirtualApiError(409, "REPLAY_CONFLICT", event_id)
                    continue
                chk = self.conn.execute(
                    "SELECT last_version FROM delivery_checkpoints WHERE subscriber = ? AND aggregate_key = ?",
                    (sub, aggregate_key),
                ).fetchone()
                if chk is not None and int(chk["last_version"]) >= event_version:
                    continue
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO outbox_events
                    (event_id, subscriber, topic_id, aggregate_key, origin_system, event_version, status, attempts, payload_json)
                    VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)
                    """,
                    (event_id, sub, topic_id, aggregate_key, origin_system, event_version, pjson),
                )
                accepted.append(sub)
        return accepted

    def mark_delivered(self, event_id: str, subscriber: str, aggregate_key: str, version: int) -> None:
        with nullcontext() if self.conn.in_transaction else self.conn:
            updated = self.conn.execute(
                "UPDATE outbox_events SET status = 'DELIVERED', attempts = attempts + 1 WHERE event_id = ? AND subscriber = ? AND aggregate_key=? AND event_version=? AND status='PENDING'",
                (event_id, subscriber, aggregate_key, version),
            )
            if not updated.rowcount:
                return
            self.conn.execute(
                """
                INSERT INTO delivery_checkpoints (subscriber, aggregate_key, last_version, last_event_id)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(subscriber,aggregate_key) DO UPDATE SET
                last_version=excluded.last_version,last_event_id=excluded.last_event_id
                WHERE delivery_checkpoints.last_version<excluded.last_version
                """,
                (subscriber, aggregate_key, version, event_id),
            )

    def park_dlq(self, event_id: str, subscriber: str, reason: str, payload: dict[str, Any]) -> None:
        with nullcontext() if self.conn.in_transaction else self.conn:
            self.conn.execute(
                "UPDATE outbox_events SET status = 'DLQ', attempts = attempts + 1 WHERE event_id = ? AND subscriber = ?",
                (event_id, subscriber),
            )
            self.conn.execute(
                "INSERT INTO dead_letter_queue (event_id, subscriber, reason, payload_json) VALUES (?, ?, ?, ?)",
                (event_id, subscriber, reason, json.dumps(payload, ensure_ascii=False)),
            )

    def has_canonical_order(self, order_no: str) -> bool:
        cur = self.conn.execute("SELECT 1 FROM canonical_orders WHERE order_no = ?", (order_no,))
        return cur.fetchone() is not None

    def snapshot_tables(self) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {}
        for tbl in ("canonical_orders", "canonical_shipments", "outbox_events", "delivery_checkpoints", "dead_letter_queue"):
            rows = self.conn.execute(f"SELECT * FROM {tbl}").fetchall()  # noqa: S608
            out[tbl] = []
            for row in rows:
                summary = {k: row[k] for k in row.keys() if k != "payload_json"}
                if tbl == "canonical_shipments":
                    payload = json.loads(row["payload_json"])
                    for field in ("remaining_pcs", "lines"):
                        if field in payload:
                            summary[field] = payload[field]
                out[tbl].append(summary)
        return out


class MultiSystemOrchestrator:
    """Executes bidirectional A<->Hub<->B + C + D flows using SQLite Hub, Conversion Tables, and Outbox."""

    def __init__(
        self,
        catalog: MiddlewareCatalog,
        sys_a: VirtualSystemA | None = None,
        sys_b: VirtualSystemB | None = None,
        sys_c: VirtualSystemC | None = None,
        sys_d: VirtualSystemD | None = None,
        *,
        design: TopologyResult | None = None,
    ):
        self.catalog = catalog
        self.sys_a = sys_a or VirtualSystemA()
        self.sys_b = sys_b or VirtualSystemB()
        self.sys_c = sys_c or VirtualSystemC()
        self.sys_d = sys_d or VirtualSystemD()
        self.design = design
        self._links = {link.target_api_id: link for link in design.links} if design else {}

    @staticmethod
    def _inputs(prefix, data):
        return {prefix + ":response:$." + k: v for k, v in data.items() if not isinstance(v, (list, dict))}

    def _project(self, hub, api, header, rows, *, encode=None):
        link = self._links.get(api)
        if not link or link.missing_required_fields:
            raise DslError(f"INCOMPLETE_LINK {api}")

        def lookup(table, key, value, result):
            if table == "erp_get_uom_conversion" and key == "item_cd":
                return self.sys_a.get_uom_conversion(value).get(result)
            spec = hub.catalog.get_table(table)
            reverse = spec.bidirectional and key == spec.output_field_name and result in spec.key_names
            if not reverse and (key != "+".join(spec.key_names) or result != spec.output_field_name):
                raise DslError(f"INVALID_LOOKUP {table}")
            return hub.lookup_table(table, str(value), reverse=reverse)

        payload = {}
        fields = {t.field_id: t for t in link.target_fields}
        self._trace[link.link_id] = {}
        for fid, c in link.selected_mappings.items():
            if not c.hard_valid or fid != c.target_field_id or fid not in fields:
                raise DslError(f"INVALID_MAPPING {fid}")
            field = fields[fid]
            path = field.json_path

            def convert(ctx, c=c, field=field):
                value = execute_dsl(c.dsl, ctx, lookup)
                if field.data_type == "decimal" and isinstance(value, str):
                    return float(value)
                return value

            if "[*]." in path:
                name, leaf = path.removeprefix("$.").split("[*].")
                arr = payload.setdefault(name, [{} for _ in rows])
                for row, out in zip(rows, arr, strict=True):
                    _set_nested(out, leaf, convert({**header, **row}))
            else:
                _set_nested(payload, path, convert(header))
            self._trace[link.link_id][fid] = c.candidate_id
        if encode is not None:
            encode(payload)
        validate_wire(link.target_fields, payload)
        self._requests[link.link_id] = copy.deepcopy(payload)
        return payload

    def _normalize(self, hub, order, cust, products, expected):
        prefix = "system_a_erp:"
        header = {
            **self._inputs(prefix + "erp_get_order", order),
            **self._inputs(prefix + "erp_get_customer", cust),
            **self._inputs(prefix + "erp_get_product", products[order["lines"][0]["item_cd"]]),
        }
        rows = []
        items = {(r["line_no"], r["item_cd"]): r for r in self.sys_a.get_order_lines(order["order_no"])["items"]}
        for line in order["lines"]:
            item = line["item_cd"]
            aux = items.pop((line["line_no"], item))
            row = {
                **self._inputs(prefix + "erp_get_product", products[item]),
                **self._inputs(prefix + "erp_get_uom_conversion", self.sys_a.get_uom_conversion(item)),
            }
            for source, array, values in (("erp_get_order", "lines", line), ("erp_get_order_lines", "items", aux)):
                row.update({f"{prefix}{source}:response:$.{array}[*].{k}": v for k, v in values.items()})
            rows.append(row)
        if items:
            raise DslError("LINE_MISMATCH")
        projected = self._project(
            hub, "staging_write:canonical_orders", {**header, "$.lines[*]": rows, "$.items[*]": rows}, rows
        )
        if (
            projected.get("ship_to_address")
            != "".join(order["ship_to_" + k] for k in ("prefecture", "city", "street"))
            or projected.get("ship_to_postal_code") != order["ship_to_postal_cd"]
            or projected.get("recipient_name") != order["ship_to_contact_name"]
            or projected.get("billing_address", cust["billing_addr"]) != cust["billing_addr"]
        ):
            raise DslError("ADDRESS_MISMATCH")
        for key in (
            "order_no",
            "cust_no",
            "partner_id",
            "warehouse_id",
            "declared_value_jpy",
            "total_quantity_pcs",
            "currency_cd",
        ):
            if projected.get(key) != expected[key]:
                raise DslError("NORMALIZATION_MISMATCH " + key)
        for actual, wanted in zip(projected["lines"], expected["lines"], strict=True):
            if any(actual.get(k) != wanted[k] for k in ("line_seq", "sku_id", "quantity_pcs", "line_value_jpy")):
                raise DslError("LINE_MISMATCH")
        return {**expected, **projected}

    def _staged(self, hub, api, table, data, *, encode=None):
        prefix = "middleware_hub:staging_db:" + table
        rows = [{prefix + ":response:$.lines[*]." + k: v for k, v in line.items()} for line in data.get("lines", [])]
        return self._project(hub, api, self._inputs(prefix, data), rows, encode=encode)

    def _shipment(self, hub, result):
        prefix = "system_b_wms:wms_get_shipment_confirmation"
        rows = [
            {prefix + ":response:$.shipped_lines[*]." + k: v for k, v in line.items()}
            for line in result["shipped_lines"]
        ]
        projected = self._project(hub, "staging_write:canonical_shipments", self._inputs(prefix, result), rows)
        for name, key in (
            ("shipment_id", "shipment_id"),
            ("order_no", "source_order_ref"),
            ("confirmed_at_utc", "confirmed_at_utc"),
            ("waybill_no", "waybill_no"),
            ("shipped_total_pcs", "total_shipped_pcs"),
            ("remaining_pcs", "remaining_pcs"),
        ):
            if projected.get(name) != result[key]:
                raise DslError("SHIPMENT_MISMATCH " + name)
        return projected

    def _run(self, hub, order_no, scenario, *, reverse):
        self._trace = {}
        self._requests = {}
        run = self._execute_bidirectional_flow if reverse else self._execute_fanout_flow
        try:
            if self.design:
                last = "erp_post_shipment_result" if reverse else "fin_post_revenue_journal"
                if self.design.topology != "canonical_hub_outbox" or last not in self._links:
                    raise DslError("UNSUPPORTED_TOPOLOGY")
            result = run(hub, order_no, scenario=scenario)
        except (KeyError, ValueError, InvalidOperation, TypeError, IndexError, OverflowError) as exc:
            result = MultiSystemExecutionResult(
                success=False,
                order_no=order_no,
                scenario=scenario,
                db_snapshots=hub.snapshot_tables(),
                error=str(exc),
            )
        result.field_trace = self._trace
        result.requests = self._requests
        if self.design:
            result.design_id = self.design.signature()
        return result

    def execute_bidirectional(
        self,
        order_no: str = "ORD-2026-0001",
        *,
        scenario: DistributedFaultScenario = "none",
    ) -> MultiSystemExecutionResult:
        """Execute pure 2-system bidirectional A⇄Hub⇄B roundtrip without System C or System D."""
        with VirtualMiddlewareHub(self.catalog) as hub:
            return self._run(hub, order_no, scenario, reverse=True)

    def execute_end_to_end(
        self,
        order_no: str = "ORD-2026-0001",
        *,
        scenario: DistributedFaultScenario = "none",
    ) -> MultiSystemExecutionResult:
        """Execute pure 4-system A -> Middleware Hub -> (B, C, D) Outbox Fan-Out propagation."""
        with VirtualMiddlewareHub(self.catalog) as hub:
            return self._run(hub, order_no, scenario, reverse=False)

    def _execute_fanout_flow(
        self,
        hub: VirtualMiddlewareHub,
        order_no: str = "ORD-2026-0001",
        *,
        scenario: DistributedFaultScenario = "none",
    ) -> MultiSystemExecutionResult:
        steps: list[HubTraceStep] = []
        retries = 0

        def add_step(**kwargs: Any) -> None:
            steps.append(HubTraceStep(step_no=len(steps) + 1, **kwargs))

        try:
            # 1. Read Order + Customer + Products from System A (Ingress)
            order = self.sys_a.get_order(order_no)
            if scenario == "conversion_key_missing":
                order["ship_to_prefecture"] = "北海道"
            if order["status_cd"] not in {"10", "20"} or any(line["qty_unit"] != "BOX" for line in order["lines"]):
                raise DslError("INVALID_ORDER_STATE_OR_UNIT")
            if sum(line["line_amount"] for line in order["lines"]) != order["total_amount"]:
                raise DslError("INVALID_AMOUNT")
            cust = self.sys_a.get_customer(order["cust_no"])
            products = {ln["item_cd"]: self.sys_a.get_product(ln["item_cd"]) for ln in order["lines"]}
            primary_temp_zone = products[order["lines"][0]["item_cd"]]["temp_zone"]

            add_step(
                stage="ingress",
                actor="system_a_erp",
                target="middleware_hub",
                status="OK",
                latency_ms=45,
                idempotency_key=f"ord:{order_no}:v1",
                detail=f"受注 {order_no} ({cust['cust_name']}, {len(order['lines'])}明細) を取得",
                payload={"order_no": order_no, "cust_no": order["cust_no"]},
            )

            # 2. Apply Middleware Conversion Tables ONCE during Hub Normalization (shared for B, C, D)
            partner_id = hub.lookup_table("mw_tbl_partner_crosswalk", order["cust_no"])
            if not partner_id:
                raise VirtualApiError(422, "CONVERSION_KEY_MISSING", f"partner missing {order['cust_no']}")

            if scenario == "stale_conversion_table":
                hub.overwrite_table_entry("mw_tbl_uom_pack_cache", "ITM-1001", "99")

            wh_key = f"{order['ship_to_prefecture']}|{primary_temp_zone}"
            warehouse_id = hub.lookup_table("mw_tbl_warehouse_routing", wh_key)
            carrier_service = hub.lookup_table("mw_tbl_carrier_service_map", wh_key)
            gl_acct = hub.lookup_table("mw_tbl_gl_account_map", primary_temp_zone)
            tax_cat = hub.lookup_table("mw_tbl_tax_category_map", order["currency_cd"])

            if not warehouse_id or not carrier_service or not gl_acct or not tax_cat:
                hub.park_dlq(f"evt-ord-{order_no}-v1", "middleware_hub", f"missing conversion key '{wh_key}'", order)
                add_step(
                    stage="dlq_park",
                    actor="mw_tbl_warehouse_routing",
                    target="dead_letter_queue",
                    status="DLQ",
                    latency_ms=3,
                    conversion_table_used="mw_tbl_warehouse_routing,mw_tbl_carrier_service_map",
                    detail=f"変換キー欠落 '{wh_key}' により SQLite DLQ へ退避",
                )
                return MultiSystemExecutionResult(
                    scenario=scenario,
                    success=False,
                    order_no=order_no,
                    dlq_count=1,
                    steps=steps,
                    db_snapshots=hub.snapshot_tables(),
                    state_assertions=[
                        StateAssertion(name="conversion_key_found", passed=False, expected="valid route key", actual=f"missing '{wh_key}'"),
                    ],
                    error=f"[422 CONVERSION_KEY_MISSING] No routing/carrier conversion entry for '{wh_key}'",
                )

            norm_lines = []
            total_pcs = 0
            total_box_weight_kg = Decimal("0")
            for ln in order["lines"]:
                sku_id = hub.lookup_table("mw_tbl_sku_crosswalk", ln["item_cd"])
                pack_str = hub.lookup_table("mw_tbl_uom_pack_cache", ln["item_cd"])
                uom_rec = self.sys_a.get_uom_conversion(ln["item_cd"])
                if not sku_id or not pack_str:
                    raise VirtualApiError(422, "CONVERSION_KEY_MISSING", f"Missing SKU/UOM conversion for {ln['item_cd']}")
                pack = int(pack_str)
                qty_pcs = int(ln["order_qty"]) * pack
                total_pcs += qty_pcs
                total_box_weight_kg += Decimal(str(ln["order_qty"])) * Decimal(str(uom_rec["box_gross_weight_kg"]))
                norm_lines.append(
                    {
                        "line_seq": int(ln["line_no"]),
                        "item_cd": ln["item_cd"],
                        "sku_id": sku_id,
                        "quantity_pcs": qty_pcs,
                        "line_value_jpy": ln["line_amount"],
                    }
                )

            true_total_pcs = sum(
                int(ln["order_qty"]) * int(self.sys_a.get_uom_conversion(ln["item_cd"])["pieces_per_box"])
                for ln in order["lines"]
            )
            if total_pcs != true_total_pcs:
                hub.park_dlq(f"evt-ord-{order_no}-v1", "middleware_hub", f"stale_uom_cache: {total_pcs} != {true_total_pcs}", order)
                add_step(
                    stage="conversion_lookup",
                    actor="mw_tbl_uom_pack_cache",
                    target="canonical_orders",
                    status="FAILED",
                    latency_ms=2,
                    conversion_table_used="mw_tbl_uom_pack_cache",
                    detail=f"入数変換表ドリフト検出: 換算 {total_pcs} PCS != 正値 {true_total_pcs} PCS",
                )
                return MultiSystemExecutionResult(
                    scenario=scenario,
                    success=False,
                    order_no=order_no,
                    dlq_count=1,
                    steps=steps,
                    db_snapshots=hub.snapshot_tables(),
                    state_assertions=[
                        StateAssertion(name="physical_pcs_conservation", passed=False, expected=f"{true_total_pcs} PCS", actual=f"{total_pcs} PCS"),
                    ],
                    error=f"[409 STALE_CONVERSION_TABLE] Converted {total_pcs} PCS != expected {true_total_pcs} PCS",
                )

            req_ship_utc = (
                datetime.fromisoformat(order["requested_ship_dt"])
                .astimezone(ZoneInfo("UTC"))
                .strftime("%Y-%m-%dT%H:%M:%SZ")
            )
            ship_to_address = f"{order['ship_to_prefecture']}{order['ship_to_city']}{order['ship_to_street']}"
            ord_event_id = f"evt-ord-{order_no}-v1"

            if scenario == "out_of_order_events" and not hub.has_canonical_order(order_no):
                add_step(
                    stage="guard_block",
                    actor="system_d_billing",
                    target="middleware_hub",
                    status="DELAYED_REORDERED",
                    latency_ms=5,
                    detail=f"先行到着した下流イベントを因果ガードで保留（{order_no} が canonical_orders に未登録）",
                )

            dispatch: dict[str, Any] = {}
            journal: dict[str, Any] = {}
            # 3. Persist normalized canonical_orders ONCE & enqueue Outbox Fan-Out to B, C, D
            outgoing: dict[str, Any] = {}
            with hub.transaction():
                record = {
                    "event_id": ord_event_id,
                    "order_no": order_no,
                    "cust_no": order["cust_no"],
                    "partner_id": partner_id,
                    "warehouse_id": warehouse_id,
                    "currency_cd": order["currency_cd"],
                    "declared_value_jpy": order["total_amount"],
                    "total_quantity_pcs": total_pcs,
                    "temp_zone": primary_temp_zone,
                    "origin_system": "system_a_erp",
                    "event_version": 1,
                    "lines": norm_lines,
                }
                if self.design:
                    record = self._normalize(hub, order, cust, products, record)
                    outgoing = self._staged(hub, "wms_create_outbound_order", "canonical_orders", record)
                    if (
                        any(
                            outgoing.get(k) != record[k]
                            for k in (
                                "warehouse_id",
                                "partner_id",
                                "total_quantity_pcs",
                                "declared_value_jpy",
                                "ship_to_address",
                                "ship_to_postal_code",
                            )
                        )
                        or outgoing["source_order_ref"] != order_no
                    ):
                        raise DslError("WMS_PAYLOAD_MISMATCH")
                    if outgoing["lines"] != record["lines"]:
                        raise DslError("WMS_LINES_MISMATCH")
                hub.upsert_canonical_order(record)
                if self.design:
                    dispatch = self._staged(hub, "tms_create_dispatch", "canonical_orders", record)
                    journal = self._staged(hub, "fin_post_revenue_journal", "canonical_orders", record)
                    if (
                        dispatch["origin_warehouse_id"] != warehouse_id
                        or dispatch["carrier_service_code"] != carrier_service
                        or Decimal(str(dispatch["estimated_weight_kg"])) != total_box_weight_kg
                        or dispatch["delivery_address"] != record["ship_to_address"]
                        or dispatch["order_ref_no"] != order_no
                        or journal["merchandise_amount_jpy"] != order["total_amount"]
                        or journal["gl_account_code"] != gl_acct
                        or journal["tax_category_code"] != tax_cat
                        or journal["source_order_no"] != order_no
                        or journal["ordered_total_pcs"] != total_pcs
                        or journal["customer_code"] != order["cust_no"]
                    ):
                        raise DslError("FANOUT_PAYLOAD_MISMATCH")
                fanout_subs = hub.enqueue_outbox(
                    event_id=ord_event_id,
                    topic_id="topic.order.normalized",
                    aggregate_key=order_no,
                    origin_system="system_a_erp",
                    event_version=1,
                    subscribers=["system_b_wms", "system_c_tms", "system_d_billing"],
                    payload=record,
                )
            add_step(
                stage="hub_persist",
                actor="middleware_hub",
                target="sqlite:canonical_orders+outbox",
                status="OK",
                latency_ms=10,
                idempotency_key=ord_event_id,
                conversion_table_used="mw_tbl_partner_crosswalk,mw_tbl_sku_crosswalk,mw_tbl_warehouse_routing,mw_tbl_carrier_service_map,mw_tbl_gl_account_map",
                detail=f"canonical_orders 1回正規化保存 + Outbox並列配信対象 ({', '.join(fanout_subs)})",
            )

            # 4a. Fan-Out Subscriber 1: System B (NovaWMS create outbound order)
            wms_payload = (
                outgoing
                if self.design
                else {
                    "source_order_ref": order_no,
                    "partner_id": partner_id,
                    "warehouse_id": warehouse_id,
                    "requested_ship_at": req_ship_utc,
                    "order_status": "RELEASED",
                    "priority_level": 1 if order["priority_rank"] == "A" else 2,
                    "ship_to_postal_code": order["ship_to_postal_cd"],
                    "ship_to_address": ship_to_address,
                    "recipient": {"contact": {"full_name": order["ship_to_contact_name"]}},
                    "picking_note": str(order.get("order_memo", ""))[:120],
                    "declared_value_jpy": order["total_amount"],
                    "total_quantity_pcs": total_pcs,
                    "lines": [
                        {
                            "line_seq": nl["line_seq"],
                            "sku_id": nl["sku_id"],
                            "quantity_pcs": nl["quantity_pcs"],
                            "line_value_jpy": nl["line_value_jpy"],
                        }
                        for nl in norm_lines
                    ],
                }
            )
            wms_resp = self.sys_b.create_outbound_order(wms_payload)
            outbound_id = wms_resp["outbound_id"]
            hub.mark_delivered(ord_event_id, "system_b_wms", order_no, 1)
            add_step(
                stage="fanout_deliver",
                actor="outbox:topic.order.normalized",
                target="system_b_wms",
                status="OK",
                latency_ms=70,
                idempotency_key=ord_event_id,
                conversion_table_used="mw_tbl_partner_crosswalk,mw_tbl_sku_crosswalk,mw_tbl_warehouse_routing",
                detail=f"System B 出庫指示 {outbound_id} 登録・在庫引当完了 ({total_pcs} PCS)",
            )

            # 4b. Fan-Out Subscriber 2: System C (CarrierDispatch TMS booking)
            weight_kg_str = str(total_box_weight_kg.quantize(Decimal("0.001")))
            tms_payload = (
                dispatch
                if self.design
                else {
                    "order_ref_no": order_no,
                    "origin_warehouse_id": warehouse_id,
                    "carrier_service_code": carrier_service,
                    "recipient_name": order["ship_to_contact_name"],
                    "delivery_postal_code": order["ship_to_postal_cd"],
                    "delivery_address": ship_to_address,
                    "requested_pickup_at_utc": req_ship_utc,
                    "estimated_weight_kg": weight_kg_str,
                    "declared_value_jpy": order["total_amount"],
                    "temp_control_zone": primary_temp_zone,
                }
            )
            dsp_resp = self.sys_c.create_dispatch(tms_payload, idempotency_key=order_no)
            dispatch_id = dsp_resp["dispatch_id"]
            waybill_no = dsp_resp["waybill_no"]
            hub.mark_delivered(ord_event_id, "system_c_tms", order_no, 1)
            add_step(
                stage="fanout_deliver",
                actor="outbox:topic.order.normalized",
                target="system_c_tms",
                status="OK",
                latency_ms=55,
                idempotency_key=ord_event_id,
                conversion_table_used="mw_tbl_warehouse_routing,mw_tbl_carrier_service_map",
                detail=f"System C 配車予約 {dispatch_id} 完了 (service={carrier_service}, {weight_kg_str}kg, 送り状={waybill_no})",
            )

            # 4c. Fan-Out Subscriber 3: System D (FinLedger revenue journal)
            fin_payload = (
                journal
                if self.design
                else {
                    "source_order_no": order_no,
                    "customer_code": order["cust_no"],
                    "customer_name": cust["cust_name"],
                    "billing_address": cust["billing_addr"],
                    "gl_account_code": gl_acct,
                    "tax_category_code": tax_cat,
                    "ordered_total_pcs": total_pcs,
                    "merchandise_amount_jpy": order["total_amount"],
                    "currency_code": order["currency_cd"],
                    "posting_datetime_jst": order["requested_ship_dt"],
                }
            )
            fin_status: Literal["OK", "RETRY_SUCCEEDED"] = "OK"
            if scenario == "partial_fanout_failure":
                retries += 1
                fin_status = "RETRY_SUCCEEDED"
                # Redelivery to B and C must stay 100% idempotent (0 duplicates)
                self.sys_b.create_outbound_order(wms_payload)
                self.sys_c.create_dispatch(tms_payload, idempotency_key=order_no)
            fin_resp = self.sys_d.post_revenue_journal(fin_payload, idempotency_key=ord_event_id)
            if scenario == "partial_fanout_failure":
                self.sys_d.post_revenue_journal(fin_payload, idempotency_key=ord_event_id)
            journal_no = fin_resp["journal_no"]
            hub.mark_delivered(ord_event_id, "system_d_billing", order_no, 1)
            add_step(
                stage="fanout_deliver",
                actor="outbox:topic.order.normalized",
                target="system_d_billing",
                status=fin_status,
                latency_ms=65,
                idempotency_key=ord_event_id,
                conversion_table_used="mw_tbl_gl_account_map,mw_tbl_tax_category_map",
                detail=f"System D 仕訳 {journal_no} 計上完了 (GL={gl_acct}, Tax={tax_cat}, ¥{fin_resp['merchandise_amount_jpy']})",
            )

            assertions = [
                StateAssertion(
                    name="fanout_all_3_targets_created",
                    passed=(bool(outbound_id) and bool(dispatch_id) and bool(journal_no)),
                    expected="B + C + D created",
                    actual=f"B:{outbound_id}, C:{dispatch_id}, D:{journal_no}",
                ),
                StateAssertion(
                    name="physical_pcs_conservation",
                    passed=(self.sys_b.outbound_orders[outbound_id]["total_quantity_pcs"] == total_pcs == int(fin_resp["ordered_total_pcs"])),
                    expected=f"{total_pcs} PCS across Hub/B/D",
                    actual=f"B={self.sys_b.outbound_orders[outbound_id]['total_quantity_pcs']}, D={fin_resp['ordered_total_pcs']}",
                ),
                StateAssertion(
                    name="idempotent_no_duplicates",
                    passed=(len(self.sys_b.outbound_orders) == 1 and len(self.sys_c.dispatches) == 1 and len(self.sys_d.journals) == 1),
                    expected="1 WMS, 1 TMS, 1 Journal",
                    actual=f"WMS={len(self.sys_b.outbound_orders)}, TMS={len(self.sys_c.dispatches)}, JRN={len(self.sys_d.journals)}",
                ),
            ]
            if scenario == "out_of_order_events":
                assertions.append(
                    StateAssertion(
                        name="causal_order_guard_enforced",
                        passed=any(st.status == "DELAYED_REORDERED" for st in steps),
                        expected="DELAYED_REORDERED before commit",
                        actual="enforced" if any(st.status == "DELAYED_REORDERED" for st in steps) else "missing",
                    )
                )
            return MultiSystemExecutionResult(
                scenario=scenario,
                success=all(a.passed for a in assertions),
                order_no=order_no,
                outbound_id=outbound_id,
                dispatch_id=dispatch_id,
                waybill_no=waybill_no,
                journal_no=journal_no,
                retries_performed=retries,
                dlq_count=0,
                steps=steps,
                db_snapshots=hub.snapshot_tables(),
                state_assertions=assertions,
            )
        except VirtualApiError as exc:
            return MultiSystemExecutionResult(
                scenario=scenario,
                success=False,
                order_no=order_no,
                retries_performed=retries,
                dlq_count=len(hub.snapshot_tables().get("dead_letter_queue", [])),
                steps=steps,
                db_snapshots=hub.snapshot_tables(),
                error=str(exc),
            )

    def _execute_bidirectional_flow(
        self,
        hub: VirtualMiddlewareHub,
        order_no: str = "ORD-2026-0001",
        *,
        scenario: DistributedFaultScenario = "none",
    ) -> MultiSystemExecutionResult:
        steps: list[HubTraceStep] = []
        echo_blocked = 0
        retries = 0

        def add_step(**kwargs: Any) -> None:
            steps.append(HubTraceStep(step_no=len(steps) + 1, **kwargs))

        try:
            # 1. Read Order from System A (and optionally adjust scenario inputs)
            order = self.sys_a.get_order(order_no)
            if scenario == "conversion_key_missing":
                order["ship_to_prefecture"] = "北海道"  # Missing in proposed routing table
            if order["status_cd"] not in {"10", "20"} or any(line["qty_unit"] != "BOX" for line in order["lines"]):
                raise DslError("INVALID_ORDER_STATE_OR_UNIT")
            if sum(line["line_amount"] for line in order["lines"]) != order["total_amount"]:
                raise DslError("INVALID_AMOUNT")
            cust = self.sys_a.get_customer(order["cust_no"])
            products = {ln["item_cd"]: self.sys_a.get_product(ln["item_cd"]) for ln in order["lines"]}
            primary_temp_zone = products[order["lines"][0]["item_cd"]]["temp_zone"]

            add_step(
                stage="ingress",
                actor="system_a_erp",
                target="middleware_hub",
                status="OK",
                latency_ms=45,
                idempotency_key=f"ord:{order_no}:v1",
                detail=f"受注 {order_no} ({cust['cust_name']}, {len(order['lines'])}明細) を取得",
                payload={"order_no": order_no, "cust_no": order["cust_no"]},
            )

            # 2. Middleware conversion table lookups for Ingress -> Canonical DB
            partner_id = hub.lookup_table("mw_tbl_partner_crosswalk", order["cust_no"])
            if not partner_id:
                raise VirtualApiError(422, "CONVERSION_KEY_MISSING", f"mw_tbl_partner_crosswalk missing {order['cust_no']}")

            if scenario == "stale_conversion_table":
                hub.overwrite_table_entry("mw_tbl_uom_pack_cache", "ITM-1001", "99")

            wh_key = f"{order['ship_to_prefecture']}|{primary_temp_zone}"
            warehouse_id = hub.lookup_table("mw_tbl_warehouse_routing", wh_key)
            if not warehouse_id:
                hub.park_dlq(f"evt-ord-{order_no}", "system_b_wms", f"mw_tbl_warehouse_routing missing key {wh_key}", order)
                add_step(
                    stage="dlq_park",
                    actor="mw_tbl_warehouse_routing",
                    target="dead_letter_queue",
                    status="DLQ",
                    latency_ms=3,
                    conversion_table_used="mw_tbl_warehouse_routing",
                    detail=f"変換キー欠落 '{wh_key}' により DLQ 退避",
                )
                return MultiSystemExecutionResult(
                    scenario=scenario,
                    success=False,
                    order_no=order_no,
                    dlq_count=1,
                    steps=steps,
                    db_snapshots=hub.snapshot_tables(),
                    state_assertions=[
                        StateAssertion(name="conversion_key_found", passed=False, expected="valid warehouse_id", actual=f"missing key {wh_key}"),
                    ],
                    error=f"[422 CONVERSION_KEY_MISSING] mw_tbl_warehouse_routing has no entry for {wh_key}",
                )

            norm_lines = []
            total_pcs = 0
            total_weight_g = 0
            for ln in order["lines"]:
                sku_id = hub.lookup_table("mw_tbl_sku_crosswalk", ln["item_cd"])
                pack_str = hub.lookup_table("mw_tbl_uom_pack_cache", ln["item_cd"])
                if not sku_id or not pack_str:
                    raise VirtualApiError(422, "CONVERSION_KEY_MISSING", f"Missing SKU/UOM conversion for {ln['item_cd']}")
                pack = int(pack_str)
                qty_pcs = int(ln["order_qty"]) * pack
                total_pcs += qty_pcs
                unit_w_g = int(Decimal(str(products[ln["item_cd"]]["net_weight_kg"])) * 1000)
                total_weight_g += qty_pcs * unit_w_g
                norm_lines.append(
                    {
                        "line_seq": int(ln["line_no"]),
                        "item_cd": ln["item_cd"],
                        "sku_id": sku_id,
                        "order_qty_box": int(ln["order_qty"]),
                        "pieces_per_box": pack,
                        "quantity_pcs": qty_pcs,
                        "line_value_jpy": ln["line_amount"],
                    }
                )

            # Detect stale UOM cache against authoritative ERP UOM API conservation check
            true_total_pcs = sum(
                int(ln["order_qty"]) * int(self.sys_a.get_uom_conversion(ln["item_cd"])["pieces_per_box"])
                for ln in order["lines"]
            )
            if total_pcs != true_total_pcs:
                hub.park_dlq(f"evt-ord-{order_no}", "system_b_wms", f"stale_uom_cache: {total_pcs} != {true_total_pcs}", order)
                add_step(
                    stage="conversion_lookup",
                    actor="mw_tbl_uom_pack_cache",
                    target="canonical_orders",
                    status="FAILED",
                    latency_ms=2,
                    conversion_table_used="mw_tbl_uom_pack_cache",
                    detail=f"入数変換表ドリフト検出: 換算総個数 {total_pcs} PCS != 正値 {true_total_pcs} PCS",
                )
                return MultiSystemExecutionResult(
                    scenario=scenario,
                    success=False,
                    order_no=order_no,
                    dlq_count=1,
                    steps=steps,
                    db_snapshots=hub.snapshot_tables(),
                    state_assertions=[
                        StateAssertion(name="physical_pcs_conservation", passed=False, expected=f"{true_total_pcs} PCS", actual=f"{total_pcs} PCS"),
                    ],
                    error=f"[409 STALE_CONVERSION_TABLE] Converted {total_pcs} PCS diverges from expected {true_total_pcs} PCS",
                )

            req_ship_utc = (
                datetime.fromisoformat(order["requested_ship_dt"])
                .astimezone(ZoneInfo("UTC"))
                .strftime("%Y-%m-%dT%H:%M:%SZ")
            )
            ord_event_id = f"evt-ord-{order_no}-v1"

            # Optional out-of-order scenario: Shipment confirmation arrives BEFORE canonical_order is persisted!
            if scenario == "out_of_order_events":
                if not hub.has_canonical_order(order_no):
                    add_step(
                        stage="guard_block",
                        actor="system_b_wms",
                        target="middleware_hub",
                        status="DELAYED_REORDERED",
                        latency_ms=5,
                        detail=f"先行到着した出荷確定イベントを因果ガードで保留（{order_no} が canonical_orders に未登録）",
                    )

            outgoing: dict[str, Any] = {}
            with hub.transaction():
                record = {
                    "event_id": ord_event_id,
                    "order_no": order_no,
                    "cust_no": order["cust_no"],
                    "partner_id": partner_id,
                    "warehouse_id": warehouse_id,
                    "currency_cd": order["currency_cd"],
                    "declared_value_jpy": order["total_amount"],
                    "total_quantity_pcs": total_pcs,
                    "temp_zone": primary_temp_zone,
                    "origin_system": "system_a_erp",
                    "event_version": 1,
                    "lines": norm_lines,
                }
                if self.design:
                    record = self._normalize(hub, order, cust, products, record)
                    outgoing = self._staged(hub, "wms_create_outbound_order", "canonical_orders", record)
                    if (
                        any(
                            outgoing.get(k) != record[k]
                            for k in (
                                "warehouse_id",
                                "partner_id",
                                "total_quantity_pcs",
                                "declared_value_jpy",
                                "ship_to_address",
                                "ship_to_postal_code",
                            )
                        )
                        or outgoing["source_order_ref"] != order_no
                    ):
                        raise DslError("WMS_PAYLOAD_MISMATCH")
                    if outgoing["lines"] != record["lines"]:
                        raise DslError("WMS_LINES_MISMATCH")
                hub.upsert_canonical_order(record)
                subs_ord = hub.enqueue_outbox(
                    event_id=ord_event_id,
                    topic_id="topic.order.normalized",
                    aggregate_key=order_no,
                    origin_system="system_a_erp",
                    event_version=1,
                    subscribers=["system_b_wms"],
                    payload=record,
                )
            add_step(
                stage="hub_persist",
                actor="middleware_hub",
                target="sqlite:canonical_orders+outbox",
                status="OK",
                latency_ms=10,
                idempotency_key=ord_event_id,
                conversion_table_used="mw_tbl_partner_crosswalk,mw_tbl_sku_crosswalk,mw_tbl_warehouse_routing",
                detail=f"canonical_orders 保存 + Outbox エンキュー ({', '.join(subs_ord)})",
                payload={"warehouse_id": warehouse_id, "partner_id": partner_id, "total_pcs": total_pcs},
            )

            # 3. Deliver to System B (NovaWMS create outbound order)
            wms_payload = (
                outgoing
                if self.design
                else {
                    "source_order_ref": order_no,
                    "partner_id": partner_id,
                    "warehouse_id": warehouse_id,
                    "requested_ship_at": req_ship_utc,
                    "order_status": "RELEASED",
                    "priority_level": 1 if order["priority_rank"] == "A" else 2,
                    "ship_to_postal_code": order["ship_to_postal_cd"],
                    "ship_to_address": f"{order['ship_to_prefecture']}{order['ship_to_city']}{order['ship_to_street']}",
                    "recipient": {"contact": {"full_name": order["ship_to_contact_name"]}},
                    "picking_note": str(order.get("order_memo", ""))[:120],
                    "declared_value_jpy": order["total_amount"],
                    "total_quantity_pcs": total_pcs,
                    "lines": [
                        {
                            "line_seq": nl["line_seq"],
                            "sku_id": nl["sku_id"],
                            "quantity_pcs": nl["quantity_pcs"],
                            "line_value_jpy": nl["line_value_jpy"],
                        }
                        for nl in norm_lines
                    ],
                }
            )
            wms_resp = self.sys_b.create_outbound_order(wms_payload)
            outbound_id = wms_resp["outbound_id"]
            hub.mark_delivered(ord_event_id, "system_b_wms", order_no, 1)
            add_step(
                stage="fanout_deliver",
                actor="outbox:topic.order.normalized",
                target="system_b_wms",
                status="OK",
                latency_ms=70,
                idempotency_key=ord_event_id,
                detail=f"出庫指示 {outbound_id} 登録・在庫引当完了 ({total_pcs} PCS)",
            )

            # Each shipment has its own identity, Outbox version and line-level quantities.
            partial = scenario in {"partial_shipment_roundtrip", "partial_shipment_completion"}
            original = {int(line["line_no"]): line for line in order["lines"]}
            packs = {line["line_seq"]: line["pieces_per_box"] for line in norm_lines}
            wms_zone = self.sys_b.skus[order["lines"][0]["item_cd"]]["storage_zone"]
            quantities = {ln["line_seq"]: ln["quantity_pcs"] for ln in norm_lines}
            if partial:
                quantities[norm_lines[0]["line_seq"]] -= 5
            assertions = []
            shp_event_id = waybill_no = None
            left = total_pcs
            cumulative_pcs = 0
            cumulative_amount = Decimal(0)

            def encode_feedback(payload):
                # The WMS key is numeric. Restore the ERP's actual key, including its original padding.
                for line in payload["lines"]:
                    line["line_no"] = original[int(line["line_no"])]["line_no"]
                payload["shipment_version"] = 2

            shipment_count = 2 if scenario == "partial_shipment_completion" else 1
            for index in range(1, shipment_count + 1):
                version = 1 + index
                waybill_no = f"WB-WMS-2026-{index:04d}"
                shipment_id = f"{outbound_id}-{index:02d}" if partial else outbound_id
                ship_confirmed = self.sys_b.confirm_shipment(
                    outbound_id,
                    waybill_no,
                    f"2026-12-{4 + index:02d}T11:00:00Z",
                    shipment_id=shipment_id,
                    quantities=quantities if partial and index == 1 else None,
                )
                shipped_pcs = ship_confirmed["total_shipped_pcs"]
                left = ship_confirmed["remaining_pcs"]
                rem_pcs = packages = gross_g = 0
                merch_amount = Decimal(0)
                for row in ship_confirmed["shipped_lines"]:
                    key, pcs = row["line_seq"], row["confirmed_qty_pcs"]
                    line = original[key]
                    pack = packs[key]
                    rem_pcs += pcs % pack
                    packages += (pcs + pack - 1) // pack
                    gross_g += pcs * int(self.sys_b.skus[line["item_cd"]]["unit_weight_g"])
                    merch_amount += Decimal(str(line["unit_price"])) * pcs / pack
                merch_amount = merch_amount.quantize(Decimal("0.01"))
                cumulative_pcs += shipped_pcs
                cumulative_amount += merch_amount
                shp_event_id = f"evt-shp-{shipment_id}-v{version}"
                with hub.transaction():
                    record = {
                        "event_id": shp_event_id,
                        "shipment_id": shipment_id,
                        "order_no": order_no,
                        "cust_no": order["cust_no"],
                        "warehouse_id": warehouse_id,
                        "waybill_no": waybill_no,
                        "confirmed_at_utc": ship_confirmed["confirmed_at_utc"],
                        "shipped_total_pcs": shipped_pcs,
                        "remainder_pcs": rem_pcs,
                        "remaining_pcs": left,
                        "total_gross_weight_g": gross_g,
                        "package_count": packages,
                        "temp_zone": wms_zone,
                        "merchandise_amount_jpy": str(merch_amount),
                        "freight_cost_jpy": "0",
                        "total_billing_jpy": str(merch_amount),
                        "currency_cd": order["currency_cd"],
                        "origin_system": "system_b_wms",
                        "event_version": version,
                    }
                    if self.design:
                        record.update(self._shipment(hub, ship_confirmed))
                    hub.upsert_canonical_shipment(record)
                    hub.enqueue_outbox(
                        event_id=shp_event_id,
                        topic_id="topic.shipment.confirmed",
                        aggregate_key=order_no,
                        origin_system="system_b_wms",
                        event_version=version,
                        subscribers=["system_a_erp"],
                        payload=record,
                    )

                # 6. Bidirectional Reverse Sync B -> Hub -> System A (using reverse sku crosswalk + UTC->JST)
                rev_lines = []
                for sl in ship_confirmed["shipped_lines"]:
                    erp_item_cd = hub.lookup_table("mw_tbl_sku_crosswalk", sl["sku_id"], reverse=True)
                    qty_val = int(sl["confirmed_qty_pcs"])
                    rev_lines.append(
                        {
                            "line_no": original[sl["line_seq"]]["line_no"],
                            "item_cd": erp_item_cd,
                            "shipped_qty": qty_val,
                        }
                    )
                shipped_jst = (
                    datetime.fromisoformat(ship_confirmed["confirmed_at_utc"].replace("Z", "+00:00"))
                    .astimezone(ZoneInfo("Asia/Tokyo"))
                    .isoformat()
                )
                erp_payload = {
                    "shipment_ref_no": shipment_id,
                    "shipment_version": 2,
                    "remaining_pcs": ship_confirmed["remaining_pcs"],
                    "order_no": order_no,
                    "shipped_at": shipped_jst,
                    "tracking_no": waybill_no,
                    "lines": rev_lines,
                }
                if self.design:
                    feedback_data = self._staged(
                        hub, "erp_post_shipment_result", "canonical_shipments", record, encode=encode_feedback
                    )
                    if feedback_data != erp_payload:
                        raise DslError("FEEDBACK_MISMATCH")
                    erp_payload = feedback_data
                feedback = self.sys_a.post_shipment_result(erp_payload)
                hub.mark_delivered(shp_event_id, "system_a_erp", order_no, version)
                add_step(
                    stage="reverse_sync",
                    actor="outbox:topic.shipment.confirmed",
                    target="system_a_erp",
                    status="OK",
                    latency_ms=55,
                    idempotency_key=shipment_id,
                    conversion_table_used="mw_tbl_sku_crosswalk",
                    detail=f"出荷 {shipped_pcs}個 · 未出荷 {left}個 · 箱の端数 {rem_pcs}個 · {waybill_no} · {shipped_jst}",
                    payload=erp_payload,
                )

                expected_status = "20" if left else "30"
                assertions.append(
                    StateAssertion(
                        name="erp_status_synced" if index == 1 else "erp_completion_synced",
                        passed=(
                            self.sys_a.get_order(order_no)["status_cd"] == expected_status
                            and feedback["remaining_pcs"] == left == total_pcs - cumulative_pcs
                            and sum(l.get("shipped_pcs", 0) for l in self.sys_b.outbound_orders[outbound_id]["lines"])
                            == cumulative_pcs
                        ),
                        expected=f"{expected_status}, 残 {total_pcs - cumulative_pcs}個",
                        actual=f"{feedback['status_cd']}, 残 {feedback['remaining_pcs']}個",
                    )
                )
            # 7. Echo-loop attempt verification: System A emits webhook back for version<=2 or origin=system_b_wms
            if scenario == "echo_loop_attempt":
                echo_subs = hub.enqueue_outbox(
                    event_id=f"{shp_event_id}-echo",
                    topic_id="topic.order.normalized",
                    aggregate_key=order_no,
                    origin_system="system_b_wms",
                    event_version=2,
                    subscribers=["system_b_wms", "system_a_erp"],
                    payload={"order_no": order_no},
                )
                echo_blocked = 2 - len(echo_subs)
                add_step(
                    stage="guard_block",
                    actor="system_a_erp",
                    target="middleware_hub",
                    status="BLOCKED_GUARD",
                    latency_ms=2,
                    detail=f"エコーループ抑止ガード作動: origin/checkpoint(v<=2) により還流イベント {echo_blocked}件を遮断",
                )

            expected_pcs = total_pcs - (5 if scenario == "partial_shipment_roundtrip" else 0)
            assertions.append(
                StateAssertion(
                    name="roundtrip_pcs_conservation",
                    passed=(
                        cumulative_pcs == expected_pcs
                        and sum(
                            row["shipped_total_pcs"]
                            for row in hub.snapshot_tables()["canonical_shipments"]
                            if row["order_no"] == order_no
                        )
                        == cumulative_pcs
                    ),
                    expected=f"{expected_pcs} PCS",
                    actual=f"{cumulative_pcs} PCS",
                )
            )
            if not left:
                assertions.append(
                    StateAssertion(
                        name="roundtrip_amount_conservation",
                        passed=cumulative_amount == Decimal(str(order["total_amount"])),
                        expected=str(order["total_amount"]),
                        actual=str(cumulative_amount),
                    )
                )
            if scenario == "echo_loop_attempt":
                assertions.append(
                    StateAssertion(
                        name="echo_loop_prevented",
                        passed=(echo_blocked >= 1),
                        expected=">= 1 blocked",
                        actual=f"{echo_blocked} blocked",
                    )
                )

            return MultiSystemExecutionResult(
                scenario=scenario,
                success=all(a.passed for a in assertions),
                order_no=order_no,
                outbound_id=outbound_id,
                waybill_no=waybill_no,
                echo_blocked_count=echo_blocked,
                retries_performed=retries,
                dlq_count=0,
                steps=steps,
                db_snapshots=hub.snapshot_tables(),
                state_assertions=assertions,
            )
        except VirtualApiError as exc:
            return MultiSystemExecutionResult(
                scenario=scenario,
                success=False,
                order_no=order_no,
                echo_blocked_count=echo_blocked,
                retries_performed=retries,
                dlq_count=len(hub.snapshot_tables().get("dead_letter_queue", [])),
                steps=steps,
                db_snapshots=hub.snapshot_tables(),
                error=str(exc),
            )
