"""Per-receiver immutable requests and receipts in the virtual hub's SQLite transaction."""

from __future__ import annotations

import json
from collections import Counter
from typing import Any
from .contracts import fingerprint
from .dsl import DslError
from .simulator import VirtualApiError
from .split_shipments import SPLIT_SHIPMENT_TOPIC, PreparedSplitShipment


class DeliveryDeferred(DslError):
    """A prepared message is waiting for an upstream receipt."""


class DeliveryJournal:
    def __init__(self, hub: Any):
        self.hub = hub
        self.db = hub.conn
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS virtual_receivers (
            subscriber TEXT PRIMARY KEY, snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS frozen_orders (
            order_no TEXT PRIMARY KEY, basis TEXT NOT NULL, snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS split_fanout (
            order_no TEXT PRIMARY KEY, digest TEXT NOT NULL, snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS delivery_requests (
            event_id TEXT NOT NULL, subscriber TEXT NOT NULL, idempotency_key TEXT NOT NULL,
            digest TEXT NOT NULL, body TEXT NOT NULL, receipt TEXT,
            PRIMARY KEY(event_id,subscriber), UNIQUE(subscriber,idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS delivery_audit (
            event_id TEXT, subscriber TEXT, action TEXT, detail TEXT,
            at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        """)

    # Only embedded virtual receivers share the test database. External adapters
    # manage their own durable state and idempotency. Never deserialize code.
    _fields = {
        "system_a_erp": ("orders", "inventory", "_shipment_inputs", "_shipped", "shipments_by_ref"),
        "system_b_wms": (
            "balances",
            "outbound_orders",
            "outbound_by_ref",
            "_received",
            "_shipments",
            "allocations",
        ),
        "system_c_tms": ("dispatches", "dispatch_by_shipment", "_received"),
        "system_d_billing": ("journals", "journals_by_event", "_received", "duplicate_blocked"),
    }

    def restore(self, receivers):
        self.receivers = receivers
        for name in receivers:
            self.refresh(name)

    def refresh(self, name):
        obj = getattr(self, "receivers", {}).get(name)
        if obj is None:
            return
        row = self.db.execute("SELECT snapshot FROM virtual_receivers WHERE subscriber=?", (name,)).fetchone()
        if row:
            data = json.loads(row[0])
            for field in self._fields[name]:
                value = data[field]
                if field == "_shipped":
                    value = Counter({tuple(key): count for key, count in value})
                setattr(obj, field, value)

    def persist(self, name):
        obj = getattr(self, "receivers", {}).get(name)
        if obj is not None:
            data = {k: getattr(obj, k) for k in self._fields[name]}
            if "_shipped" in data:
                data["_shipped"] = list(data["_shipped"].items())
            self.db.execute(
                "INSERT OR REPLACE INTO virtual_receivers VALUES (?,?)",
                (name, json.dumps(data, ensure_ascii=False)),
            )

    def ingress(self, order: dict, basis: str) -> dict:
        row = self.db.execute("SELECT * FROM frozen_orders WHERE order_no=?", (order["order_no"],)).fetchone()
        if not row:
            return order
        saved = json.loads(row["snapshot"])
        # The reverse leg can have been committed before its ACK was lost.
        current = dict(order)
        if (
            current["status_cd"] == "30"
            and self.db.execute(
                "SELECT 1 FROM outbox_events WHERE aggregate_key=? AND subscriber='system_a_erp'",
                (order["order_no"],),
            ).fetchone()
        ):
            current["status_cd"] = saved["status_cd"]
        if row["basis"] != basis or fingerprint(saved) != fingerprint(current):
            raise DslError("REPLAY_CONFLICT order or design changed")
        return saved

    def freeze(self, order: dict, basis: str) -> None:
        self.db.execute(
            "INSERT OR IGNORE INTO frozen_orders VALUES (?,?,?)",
            (order["order_no"], basis, json.dumps(order, ensure_ascii=False)),
        )
        self.ingress(order, basis)

    def freeze_split(self, order_no: str, partitions: list[dict]) -> None:
        self.db.execute(
            "INSERT INTO split_fanout VALUES (?,?,?)",
            (order_no, fingerprint([order_no, partitions]), json.dumps(partitions, ensure_ascii=False)),
        )

    def load_split(self, order_no: str) -> list[dict]:
        row = self.db.execute("SELECT * FROM split_fanout WHERE order_no=?", (order_no,)).fetchone()
        if row is None:
            return []
        partitions = json.loads(row["snapshot"])
        if fingerprint([order_no, partitions]) != row["digest"]:
            raise DslError("CORRUPT_SPLIT")
        return partitions

    def prepare(self, event: str, subscriber: str, key: str, body: dict) -> None:
        if not self.db.in_transaction:
            raise RuntimeError("Prepare within the order/outbox transaction")
        digest = fingerprint([event, subscriber, key, body])
        self.db.execute(
            "INSERT OR IGNORE INTO delivery_requests VALUES (?,?,?,?,?,NULL)",
            (event, subscriber, key, digest, json.dumps(body, ensure_ascii=False)),
        )
        row = self.db.execute(
            "SELECT * FROM delivery_requests WHERE event_id=? AND subscriber=?", (event, subscriber)
        ).fetchone()
        if not row or row["digest"] != digest or row["idempotency_key"] != key:
            raise DslError("REPLAY_CONFLICT changed request")

    def audit(self, event, subscriber, action, detail):
        self.db.execute(
            "INSERT INTO delivery_audit(event_id,subscriber,action,detail) VALUES (?,?,?,?)",
            (event, subscriber, action, detail),
        )

    def _receipt(self, row) -> dict | None:
        if row is None or row["receipt"] is None:
            return None
        receipt = json.loads(row["receipt"])
        verified = self.db.execute(
            "SELECT detail FROM delivery_audit WHERE event_id=? AND subscriber=? AND action='RECEIVED'",
            (row["event_id"], row["subscriber"]),
        ).fetchone()
        if row["status"] != "DELIVERED" or not verified or verified[0] != fingerprint(receipt):
            raise DslError("CORRUPT_RECEIPT")
        return receipt

    def _request(self, event, subscriber):
        return self.db.execute(
            """SELECT * FROM delivery_requests JOIN outbox_events USING(event_id,subscriber)
            WHERE event_id=? AND subscriber=?""",
            (event, subscriber),
        ).fetchone()

    @staticmethod
    def _verified_body(row) -> dict:
        body = json.loads(row["body"])
        if fingerprint([row["event_id"], row["subscriber"], row["idempotency_key"], body]) != row["digest"]:
            raise DslError("CORRUPT_REQUEST")
        return body

    def split_shipments(self, order_no: str) -> list[PreparedSplitShipment]:
        rows = self.db.execute(
            """SELECT * FROM delivery_requests JOIN outbox_events USING(event_id,subscriber)
            WHERE topic_id=? AND aggregate_key=? AND subscriber='system_b_wms' ORDER BY event_version""",
            (SPLIT_SHIPMENT_TOPIC, order_no),
        )
        plans = []
        for sequence, row in enumerate(rows, 1):
            plan = PreparedSplitShipment.model_validate(self._verified_body(row))
            if (plan.shipment.sequence, plan.event, plan.request["order_no"]) != (sequence, row["event_id"], order_no):
                raise DslError("CORRUPT_SPLIT_SHIPMENT")
            plans.append(plan)
        return plans

    def received(self, event, subscriber):
        return self._receipt(self._request(event, subscriber))

    def _shipment_predecessor(self, row, version):
        return self.db.execute(
            """SELECT requests.*, events.status FROM delivery_requests AS requests
            JOIN outbox_events AS events USING(event_id, subscriber)
            WHERE events.topic_id=? AND events.subscriber='system_a_erp'
                AND events.aggregate_key=? AND events.event_version=?""",
            (row["topic_id"], row["aggregate_key"], version),
        ).fetchone()

    def _missing_dependencies(self, row) -> list[str]:
        if row["topic_id"] == "topic.order.normalized":
            upstream = {
                "system_c_tms": ("system_b_wms",),
                "system_d_billing": ("system_b_wms", "system_c_tms"),
            }.get(row["subscriber"], ())
            return [
                name for name in upstream
                if self._receipt(self._request(row["event_id"], name)) is None
            ]
        if row["topic_id"] == "topic.shipment.confirmed" and row["subscriber"] == "system_a_erp":
            order = self.db.execute(
                "SELECT event_id FROM canonical_orders WHERE order_no=?", (row["aggregate_key"],),
            ).fetchone()
            if order is None or self._receipt(self._request(order["event_id"], "system_b_wms")) is None:
                return ["system_b_wms"]
            if row["event_version"] > 2:
                if self._receipt(self._shipment_predecessor(row, row["event_version"] - 1)) is None:
                    return [f"shipment:v{row['event_version'] - 1}"]
        if row["topic_id"] == SPLIT_SHIPMENT_TOPIC:
            if row["subscriber"] == "system_a_erp":
                return [] if self.received(row["event_id"], "system_b_wms") is not None else ["shipment WMS receipt"]
            order_event = self._verified_body(row)["partition_event"]
            missing = [
                name for name in ("system_b_wms", "system_c_tms", "system_d_billing")
                if self.received(order_event, name) is None
            ]
            previous = row["event_version"] - 1
            if previous and self._receipt(self._shipment_predecessor(row, previous)) is None:
                missing.append(f"split shipment:{previous}")
            return missing
        return []

    def deferred_then_received(self, event: str, subscriber: str) -> bool:
        actions = [
            row[0] for row in self.db.execute(
                "SELECT action FROM delivery_audit WHERE event_id=? AND subscriber=? ORDER BY rowid",
                (event, subscriber),
            )
        ]
        return (
            "DEFERRED" in actions and actions.count("RECEIVED") == 1
            and actions.index("DEFERRED") < actions.index("RECEIVED")
            and self._receipt(self._request(event, subscriber)) is not None
        )

    def send(self, event, subscriber, adapter, *, max_attempts=3):
        """Each adapter receives its saved wire request, never the upstream event payload."""
        with self.hub.transaction():
            row = self._request(event, subscriber)
            if not row or row["status"] == "DLQ":
                raise DslError(f"MANUAL_REVIEW_REQUIRED {subscriber}")
            body = self._verified_body(row)
            # Another process may have committed a receipt after this runner
            # opened the database. Read embedded receiver state under the same lock.
            self.refresh(subscriber)
            if (receipt := self._receipt(row)) is not None:
                return receipt
            if row["status"] != "PENDING":
                raise DslError("MISSING_RECEIPT")
            if missing := self._missing_dependencies(row):
                error = DeliveryDeferred(f"WAITING_FOR_RECEIPT {', '.join(missing)}")
                self.audit(event, subscriber, "DEFERRED", str(error))
            else:
                try:
                    reply = adapter(body, row["idempotency_key"])
                except (VirtualApiError, ConnectionError, TimeoutError) as exc:
                    error = exc
                    if row["attempts"] + 1 >= max_attempts or (
                        isinstance(exc, VirtualApiError) and exc.status_code == 409
                    ):
                        self.hub.park_dlq(event, subscriber, str(exc), body)
                    else:
                        self.db.execute(
                            "UPDATE outbox_events SET attempts=attempts+1 WHERE event_id=? AND subscriber=?",
                            (event, subscriber),
                        )
                    self.audit(event, subscriber, "FAILED", str(exc))
                else:
                    self.db.execute(
                        "UPDATE delivery_requests SET receipt=? WHERE event_id=? AND subscriber=?",
                        (json.dumps(reply, ensure_ascii=False), event, subscriber),
                    )
                    self.hub.mark_delivered(event, subscriber, row["aggregate_key"], row["event_version"])
                    self.audit(event, subscriber, "RECEIVED", fingerprint(reply))
                    return reply
                finally:
                    self.persist(subscriber)
        # Commit hold or failure evidence before reporting it to the caller.
        raise error

    def summaries(self):
        return [
            dict(row)
            for row in self.db.execute("""
            SELECT event_id,subscriber,idempotency_key,digest,receipt IS NOT NULL AS received
            FROM delivery_requests ORDER BY rowid""")
        ]
