"""Stateful virtual ERP/WMS systems, fault injector, and deterministic integration executor."""

from __future__ import annotations

import copy
from collections import Counter
from datetime import datetime
from decimal import Decimal
from threading import RLock
from uuid import uuid4

from .contracts import check_read, dependencies, fingerprint, validate_order_codes, validate_wire
from typing import Any, Literal

from pydantic import Field

from .dsl import DslError, execute_dsl
from .planner import IntegrationFlow
from .schema import FieldSpec, IntegrationModel
from .split_shipments import MONEY
from .synthesis import MappingCandidate

FaultScenario = Literal[
    "none",
    "missing_required",
    "unknown_product",
    "master_mismatch",
    "unknown_unit",
    "unknown_status",
    "null_value",
    "precision_overflow",
    "api_timeout",
    "transient_503",
    "duplicate_write",
    "stale_cache",
    "spec_mismatch",
]


class FaultInjector(IntegrationModel):
    scenario: FaultScenario = "none"
    fail_once_apis: list[str] = Field(default_factory=list)
    stale_cache_pieces_per_box: int | None = None


class StepTrace(IntegrationModel):
    step_id: str
    api_id: str
    method: str
    path: str
    status_code: int
    attempts: int
    latency_ms: int
    idempotent: bool
    duplicate_hazard: bool = False
    request_payload: dict[str, Any] = Field(default_factory=dict)
    response_payload: dict[str, Any] = Field(default_factory=dict)
    error: str | None = None


class StateAssertion(IntegrationModel):
    name: str
    passed: bool
    expected: str
    actual: str


class ExecutionResult(IntegrationModel):
    run_id: str = Field(default_factory=lambda: uuid4().hex)
    design_id: str = ""
    field_trace: dict[str, str] = Field(default_factory=dict)
    losses: list[str] = Field(default_factory=list)
    scenario: str
    success: bool
    order_no: str
    outbound_id: str | None = None
    steps: list[StepTrace] = Field(default_factory=list)
    transformed_payload: dict[str, Any] = Field(default_factory=dict)
    state_assertions: list[StateAssertion] = Field(default_factory=list)
    error: str | None = None


class VirtualApiError(RuntimeError):
    def __init__(self, status_code: int, code: str, message: str):
        self.status_code = status_code
        self.code = code
        super().__init__(f"[{status_code} {code}] {message}")


class VirtualSystemA:
    """In-process stateful System A (ApexOrder ERP) simulator."""

    def __init__(self):
        self.customers: dict[str, dict[str, Any]] = {
            "CUST-0001": {
                "cust_no": "CUST-0001",
                "cust_name": "東都テック株式会社",
                "billing_addr": "東京都千代田区丸の内1-1-1 経理センター",
                "default_ship_to_addr": "東京都江東区有明3-5-7 東都物流拠点",
                "postal_cd": "135-0063",
                "tel_no": "03-5555-0100",
                "customer_rank": "A",
            },
            "CUST-0002": {
                "cust_no": "CUST-0002",
                "cust_name": "関西メディカル商事",
                "billing_addr": "大阪府大阪市北区梅田2-2-2 財務部",
                "default_ship_to_addr": "大阪府堺市堺区築港八幡町1-9",
                "postal_cd": "590-0901",
                "tel_no": "06-5555-0200",
                "customer_rank": "B",
            },
        }
        self.products: dict[str, dict[str, Any]] = {
            "ITM-1001": {
                "item_cd": "ITM-1001",
                "item_name": "高密度光学センサーユニット",
                "net_weight_kg": 0.250,
                "temp_zone": "AMBIENT",
                "base_unit_cd": "PCS",
            },
            "ITM-1002": {
                "item_cd": "ITM-1002",
                "item_name": "産業用冷却モジュール",
                "net_weight_kg": 1.200,
                "temp_zone": "CHILLED",
                "base_unit_cd": "PCS",
            },
            "ITM-NO-UOM": {
                "item_cd": "ITM-NO-UOM",
                "item_name": "特注試作モジュール（入数未登録）",
                "net_weight_kg": 0.800,
                "temp_zone": "AMBIENT",
                "base_unit_cd": "PCS",
            },
        }
        self.uom_conversions: dict[str, dict[str, Any]] = {
            "ITM-1001": {
                "item_cd": "ITM-1001",
                "from_unit": "BOX",
                "to_unit": "PCS",
                "pieces_per_box": 12,
                "box_gross_weight_kg": 3.200,
            },
            "ITM-1002": {
                "item_cd": "ITM-1002",
                "from_unit": "BOX",
                "to_unit": "PCS",
                "pieces_per_box": 6,
                "box_gross_weight_kg": 7.600,
            },
        }
        self.orders: dict[str, dict[str, Any]] = {
            "ORD-2026-0001": {
                "order_no": "ORD-2026-0001",
                "cust_no": "CUST-0001",
                "order_dt": "2026-12-05T09:00:00+09:00",
                "requested_ship_dt": "2026-12-06T15:00:00+09:00",
                "status_cd": "20",
                "priority_rank": "A",
                "ship_to_prefecture": "東京都",
                "ship_to_city": "江東区",
                "ship_to_street": "有明3-5-7 第2配送ドック",
                "ship_to_postal_cd": "135-0063",
                "ship_to_contact_name": "佐藤 健太",
                "order_memo": "午前中納品希望・精密機器につき天地無用取扱",
                "total_amount": 84000.00,
                "currency_cd": "JPY",
                "lines": [
                    {
                        "line_no": "0010",
                        "item_cd": "ITM-1001",
                        "order_qty": 3,
                        "qty_unit": "BOX",
                        "unit_price": 18000.00,
                        "line_amount": 54000.00,
                    },
                    {
                        "line_no": "0020",
                        "item_cd": "ITM-1002",
                        "order_qty": 2,
                        "qty_unit": "BOX",
                        "unit_price": 15000.00,
                        "line_amount": 30000.00,
                    },
                ],
                "revision_no": 1,
            },
            "ORD-2026-0002": {
                "order_no": "ORD-2026-0002",
                "cust_no": "CUST-0002",
                "order_dt": "2026-12-05T10:30:00+09:00",
                "requested_ship_dt": "2026-12-07T11:00:00+09:00",
                "status_cd": "20",
                "priority_rank": "B",
                "ship_to_prefecture": "大阪府",
                "ship_to_city": "堺市堺区",
                "ship_to_street": "築港八幡町1-9 検査棟",
                "ship_to_postal_cd": "590-0901",
                "ship_to_contact_name": "高橋 美咲",
                "order_memo": "受領サイン必須",
                "total_amount": 30000.00,
                "currency_cd": "JPY",
                "lines": [
                    {
                        "line_no": "0010",
                        "item_cd": "ITM-NO-UOM",
                        "order_qty": 4,
                        "qty_unit": "BOX",
                        "unit_price": 7500.00,
                        "line_amount": 30000.00,
                    }
                ],
                "revision_no": 1,
            },
        }
        self.inventory: dict[str, dict[str, int]] = {
            "ITM-1001": {"available_qty": 120, "reserved_qty": 36},
            "ITM-1002": {"available_qty": 60, "reserved_qty": 12},
        }
        self._lock = RLock()
        self._shipment_inputs: dict[str, str] = {}
        self._shipped: Counter[tuple[str, str]] = Counter()
        self.shipments_by_ref: dict[str, dict[str, Any]] = {}
        self.created_orders_log: list[str] = []

    def get_customer(self, cust_no: str) -> dict[str, Any]:
        if cust_no not in self.customers:
            raise VirtualApiError(404, "CUSTOMER_NOT_FOUND", f"Unknown customer {cust_no}")
        return copy.deepcopy(self.customers[cust_no])

    def get_product(self, item_cd: str) -> dict[str, Any]:
        if item_cd not in self.products:
            raise VirtualApiError(404, "PRODUCT_NOT_FOUND", f"Unknown product {item_cd}")
        return copy.deepcopy(self.products[item_cd])

    def get_uom_conversion(self, item_cd: str) -> dict[str, Any]:
        if item_cd not in self.uom_conversions:
            raise VirtualApiError(404, "UOM_NOT_FOUND", f"No UOM conversion for {item_cd}")
        return copy.deepcopy(self.uom_conversions[item_cd])

    def get_order(self, order_no: str) -> dict[str, Any]:
        if order_no not in self.orders:
            raise VirtualApiError(404, "ORDER_NOT_FOUND", f"Unknown order {order_no}")
        return copy.deepcopy(self.orders[order_no])

    def get_order_lines(self, order_no: str) -> dict[str, Any]:
        return {"order_no": order_no, "items": self.get_order(order_no)["lines"]}

    def post_shipment_result(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            return self._post_shipment_result(payload)

    def _post_shipment_result(self, payload: dict[str, Any]) -> dict[str, Any]:
        ref = payload.get("shipment_ref_no")
        order_no = payload.get("order_no")
        if not ref or not order_no:
            raise VirtualApiError(400, "MISSING_REQUIRED", "shipment_ref_no and order_no are required")
        digest = fingerprint(payload)
        if ref in self.shipments_by_ref:
            if digest != self._shipment_inputs[ref]:
                raise VirtualApiError(409, "REPLAY_CONFLICT", str(ref))
            return copy.deepcopy(self.shipments_by_ref[ref])
        order = self.orders.get(order_no)
        if not order:
            raise VirtualApiError(404, "ORDER_NOT_FOUND", f"Order {order_no} not found")
        if order["status_cd"] == "90":
            raise VirtualApiError(409, "INVALID_STATE_TRANSITION", "Cannot record shipment for cancelled order")
        if order["status_cd"] == "30":
            raise VirtualApiError(409, "ALREADY_SHIPPED", str(order_no))
        if "lines" not in payload and (
            payload.get("shipment_version") == 2 or "settlement" in payload
            or any(key[0] == order_no for key in self._shipped)
        ):
            raise VirtualApiError(400, "MISSING_REQUIRED", "Missing shipment lines")
        left = 0
        if "lines" in payload:
            planned = {row["line_no"]: row for row in order["lines"]}
            quantities: Counter[tuple[str, str]] = Counter()
            for row in payload["lines"]:
                no = row["line_no"]
                if (
                    no not in planned
                    or row["item_cd"] != planned[no]["item_cd"]
                    or type(row["shipped_qty"]) is not int
                    or row["shipped_qty"] <= 0
                ):
                    raise VirtualApiError(400, "INVALID_SHIPMENT_LINE", str(no))
                quantities[(order_no, no)] += row["shipped_qty"]
            for no, row in planned.items():
                expected = row["order_qty"] * self.get_uom_conversion(row["item_cd"])["pieces_per_box"]
                rest = expected - self._shipped[(order_no, no)] - quantities[(order_no, no)]
                if rest < 0:
                    raise VirtualApiError(409, "EXCESS_SHIPMENT", str(no))
                left += rest
            if not quantities or (left and payload.get("shipment_version") != 2):
                raise VirtualApiError(409, "PARTIAL_REQUIRES_V2", str(ref))
            if "remaining_pcs" in payload and payload["remaining_pcs"] != left:
                raise VirtualApiError(409, "SHIPMENT_MISMATCH", str(ref))
            if "settlement" in payload:
                allocation = payload["settlement"]
                required = (
                    isinstance(allocation, dict)
                    and all(isinstance(allocation.get(key), str) and allocation[key].strip()
                            for key in ("revision", "evidence", "basis"))
                    and isinstance(payload.get("tracking_no"), str) and payload["tracking_no"]
                    and isinstance(payload.get("shipped_at_jst"), str) and payload["shipped_at_jst"]
                    and type(payload.get("remaining_pcs")) is int
                    and payload.get("shipment_version") == 2
                )
                if not required:
                    raise VirtualApiError(400, "MISSING_SPLIT_SETTLEMENT_FIELDS", str(ref))
                for name in MONEY:
                    key = f"{name}_jpy"
                    values = [row.get(key) for row in payload["lines"]]
                    if (
                        any(type(v) is not int or v < 0 for v in values)
                        or type(allocation.get(key)) is not int or sum(values) != allocation[key]
                    ):
                        raise VirtualApiError(409, "SPLIT_SETTLEMENT_AMOUNT_MISMATCH", key)
                if len(quantities) != len(payload["lines"]):
                    raise VirtualApiError(409, "DUPLICATE_SHIPMENT_LINE", str(ref))
            self._shipped.update(quantities)
        if not left:
            order["status_cd"] = "30"
        self._shipment_inputs[ref] = digest
        resp = {
            "accepted": True,
            "order_no": order_no,
            "status_cd": order["status_cd"],
            "remaining_pcs": left,
            "tracking_no": payload.get("tracking_no"),
        }
        if "settlement" in payload:
            resp.update({key: payload[key] for key in ("lines", "settlement", "shipped_at_jst")})
            resp["shipment_ref_no"] = ref
            resp = copy.deepcopy(resp)
        self.shipments_by_ref[ref] = resp
        return copy.deepcopy(resp)

    def patch_order(self, order_no: str, payload: dict[str, Any]) -> dict[str, Any]:
        order = self.orders.get(order_no)
        if not order:
            raise VirtualApiError(404, "ORDER_NOT_FOUND", order_no)
        if order["status_cd"] in {"30", "90"}:
            raise VirtualApiError(409, "ORDER_LOCKED", "Cannot amend shipped/cancelled order")
        order["requested_ship_dt"] = payload["requested_ship_dt"]
        if "order_memo" in payload:
            order["order_memo"] = payload["order_memo"]
        order["revision_no"] = order.get("revision_no", 1) + 1
        return {"order_no": order_no, "revision_no": order["revision_no"]}

    def cancel_order(self, order_no: str, reason_cd: str) -> dict[str, Any]:
        with self._lock:
            return self._cancel_order(order_no, reason_cd)

    def _cancel_order(self, order_no: str, reason_cd: str) -> dict[str, Any]:
        order = self.orders.get(order_no)
        if not order:
            raise VirtualApiError(404, "ORDER_NOT_FOUND", order_no)
        if order["status_cd"] == "30":
            raise VirtualApiError(409, "ALREADY_SHIPPED", "Cannot cancel shipped order")
        order["status_cd"] = "90"
        order["cancel_reason_cd"] = reason_cd
        return {"order_no": order_no, "status_cd": "90"}

    def create_order_non_idempotent(self, payload: dict[str, Any]) -> dict[str, Any]:
        new_no = f"ORD-2026-{9000 + len(self.created_orders_log):04d}"
        self.created_orders_log.append(new_no)
        self.orders[new_no] = {**payload, "order_no": new_no, "status_cd": "20"}
        return copy.deepcopy(self.orders[new_no])


class VirtualSystemB:
    """In-process stateful System B (NovaWMS Logistics) simulator."""

    def __init__(self, *, spec_version: str = "2.0.0"):
        self.spec_version = spec_version
        self.partners: dict[str, dict[str, Any]] = {
            "CUST-0001": {
                "partner_id": "PRT-9001",
                "external_code": "CUST-0001",
                "partner_name": "東都テック株式会社",
                "default_warehouse_id": "WH-TOKYO-01",
            },
            "CUST-0002": {
                "partner_id": "PRT-9002",
                "external_code": "CUST-0002",
                "partner_name": "関西メディカル商事",
                "default_warehouse_id": "WH-OSAKA-01",
            },
        }
        self.skus: dict[str, dict[str, Any]] = {
            "ITM-1001": {
                "sku_id": "SKU-7001",
                "erp_item_code": "ITM-1001",
                "sku_name": "高密度光学センサーユニット",
                "storage_zone": "DRY",
                "unit_weight_g": 250,
            },
            "ITM-1002": {
                "sku_id": "SKU-7002",
                "erp_item_code": "ITM-1002",
                "sku_name": "産業用冷却モジュール",
                "storage_zone": "COOL",
                "unit_weight_g": 1200,
            },
        }
        self.warehouses: dict[str, dict[str, Any]] = {
            "WH-TOKYO-01": {"warehouse_id": "WH-TOKYO-01", "warehouse_name": "東京湾岸DC", "active_flag": True},
            "WH-OSAKA-01": {"warehouse_id": "WH-OSAKA-01", "warehouse_name": "大阪南港DC", "active_flag": True},
        }
        self.balances: dict[str, dict[str, int]] = {
            "SKU-7001": {"on_hand_pcs": 200, "allocated_pcs": 0, "free_to_allocate_pcs": 200},
            "SKU-7002": {"on_hand_pcs": 100, "allocated_pcs": 0, "free_to_allocate_pcs": 100},
        }
        self.outbound_orders: dict[str, dict[str, Any]] = {}
        self.outbound_by_ref: dict[str, str] = {}
        self._lock = RLock()
        self._received: dict[str, str] = {}
        self._shipments: dict[str, tuple[str, dict[str, Any]]] = {}
        self.allocations: list[dict[str, Any]] = []

    def lookup_partner(self, external_code: str) -> dict[str, Any]:
        if external_code not in self.partners:
            raise VirtualApiError(404, "PARTNER_NOT_FOUND", f"No partner mapped for {external_code}")
        return copy.deepcopy(self.partners[external_code])

    def upsert_partner(self, payload: dict[str, Any]) -> dict[str, Any]:
        ext = payload["external_code"]
        if ext in self.partners:
            self.partners[ext].update(payload)
        else:
            self.partners[ext] = {
                "partner_id": f"PRT-{9000 + len(self.partners) + 1}",
                "default_warehouse_id": "WH-TOKYO-01",
                **payload,
            }
        return copy.deepcopy(self.partners[ext])

    def lookup_sku(self, erp_item_code: str) -> dict[str, Any]:
        if erp_item_code not in self.skus:
            raise VirtualApiError(404, "SKU_NOT_FOUND", f"No SKU mapped for {erp_item_code}")
        return copy.deepcopy(self.skus[erp_item_code])

    def upsert_sku(self, payload: dict[str, Any]) -> dict[str, Any]:
        code = payload["erp_item_code"]
        if code in self.skus:
            self.skus[code].update(payload)
        else:
            sku_id = f"SKU-{7000 + len(self.skus) + 1}"
            self.skus[code] = {"sku_id": sku_id, **payload}
            self.balances[sku_id] = {"on_hand_pcs": 100, "allocated_pcs": 0, "free_to_allocate_pcs": 100}
        return copy.deepcopy(self.skus[code])

    def create_outbound_order(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            return self._create_outbound(payload)

    def check_outbound_batch(self, payloads: list[dict[str, Any]]) -> None:
        """Check all pending partitions against the same stock before dispatching any."""
        with self._lock:
            if len({row["source_order_ref"] for row in payloads}) != len(payloads):
                raise VirtualApiError(409, "REPLAY_CONFLICT", "Duplicate split reference")
            total: Counter[str] = Counter()
            for payload in payloads:
                _, requested = self._validate_outbound(payload)
                total.update(requested)
            self._check_available(total)

    def _check_available(self, requested: Counter[str]) -> None:
        for sku_id, qty in requested.items():
            if self.balances[sku_id]["free_to_allocate_pcs"] < qty:
                raise VirtualApiError(409, "INSUFFICIENT_STOCK", f"Insufficient free stock for {sku_id}")

    def _validate_outbound(self, payload: dict[str, Any]) -> tuple[dict[str, Any] | None, Counter[str]]:
        if self.spec_version != "2.0.0" and "erp_order_reference" not in payload:
            raise VirtualApiError(400, "SPEC_VERSION_MISMATCH", "v2.1 requires erp_order_reference and carrier_service_code")

        required = [
            "source_order_ref", "partner_id", "warehouse_id", "requested_ship_at",
            "order_status", "priority_level", "ship_to_postal_code", "ship_to_address",
            "recipient", "declared_value_jpy", "total_quantity_pcs", "lines",
        ]
        for key in required:
            if key not in payload:
                raise VirtualApiError(400, "MISSING_REQUIRED", f"Missing required field: {key}")
            if payload[key] is None:
                raise VirtualApiError(400, "NULL_VALUE", f"Field {key} cannot be null")

        if payload["order_status"] not in {"DRAFT", "RELEASED", "SHIPPED", "CANCELLED"}:
            raise VirtualApiError(400, "UNKNOWN_STATUS", f"Invalid order_status {payload['order_status']!r}")
        if payload["warehouse_id"] not in self.warehouses:
            raise VirtualApiError(404, "WAREHOUSE_NOT_FOUND", f"Unknown warehouse {payload['warehouse_id']}")

        val_str = str(payload["declared_value_jpy"])
        if "." in val_str and len(val_str.split(".", 1)[1]) > 2:
            raise VirtualApiError(400, "PRECISION_OVERFLOW", f"declared_value_jpy exceeds scale 2: {val_str}")

        if payload["order_status"] in {"CANCELLED", "SHIPPED"}:
            raise VirtualApiError(409, "INVALID_STATE_TRANSITION", "Order cannot be allocated")
        if not isinstance(payload["lines"], list) or not payload["lines"]:
            raise VirtualApiError(400, "INVALID_LINES", "Empty lines")
        if type(payload["total_quantity_pcs"]) is not int or type(payload["declared_value_jpy"]) not in (float, int):
            raise VirtualApiError(400, "INVALID_TYPE", "Expected JSON numbers")
        ref = payload["source_order_ref"]
        if ref in self.outbound_by_ref:
            if self._received[ref] != fingerprint(payload):
                raise VirtualApiError(409, "REPLAY_CONFLICT", "Same reference with different business content")
            existing = self.outbound_orders[self.outbound_by_ref[ref]]
            return {
                "outbound_id": existing["outbound_id"],
                "source_order_ref": ref,
                "order_status": existing["order_status"],
                "created_at_utc": existing["created_at_utc"],
                "idempotent_replay": True,
            }, Counter()

        # Validate SKU existence and reserve stock
        total_pcs = 0
        requested: Counter[str] = Counter()
        seen: set[int] = set()
        for line in payload["lines"]:
            if not isinstance(line, dict) or not all(
                k in line for k in ("line_seq", "sku_id", "quantity_pcs", "line_value_jpy")
            ):
                raise VirtualApiError(400, "MISSING_REQUIRED", "Invalid detail")
            seq = line["line_seq"]
            if type(seq) is not int or not 1 <= seq <= 9999 or seq in seen:
                raise VirtualApiError(400, "INVALID_LINE_KEY", "Invalid or duplicate sequence")
            seen.add(seq)
            if (
                type(line["quantity_pcs"]) is not int
                or line["quantity_pcs"] > 1000000
                or type(line["line_value_jpy"]) not in (int, float)
            ):
                raise VirtualApiError(400, "INVALID_DETAIL", "Invalid quantity or amount")
            sku_id = line["sku_id"]
            if sku_id not in self.balances:
                raise VirtualApiError(404, "SKU_NOT_FOUND", f"Unknown SKU {sku_id}")
            qty = int(line["quantity_pcs"])
            if qty <= 0:
                raise VirtualApiError(400, "INVALID_QTY", "quantity_pcs must be positive")
            requested[sku_id] += qty
            total_pcs += qty

        if total_pcs != int(payload["total_quantity_pcs"]):
            raise VirtualApiError(400, "TOTAL_QTY_MISMATCH", "total_quantity_pcs != sum(lines.quantity_pcs)")

        return None, requested

    def _create_outbound(self, payload: dict[str, Any]) -> dict[str, Any]:
        replay, requested = self._validate_outbound(payload)
        if replay is not None:
            return replay
        self._check_available(requested)
        for sku_id, qty in requested.items():
            bal = self.balances[sku_id]
            bal["allocated_pcs"] += qty
            bal["free_to_allocate_pcs"] -= qty

        ref = payload["source_order_ref"]
        outbound_id = f"OUT-2026-{len(self.outbound_orders) + 1:04d}"
        stored = {
            "outbound_id": outbound_id,
            "created_at_utc": "2026-12-05T07:00:00Z",
            **copy.deepcopy(payload),
        }
        self.outbound_orders[outbound_id] = stored
        self.outbound_by_ref[ref] = outbound_id
        self._received[ref] = fingerprint(payload)
        return {
            "outbound_id": outbound_id,
            "source_order_ref": ref,
            "order_status": payload["order_status"],
            "created_at_utc": stored["created_at_utc"],
        }

    def allocate_inventory_non_idempotent(self, outbound_id: str, sku_id: str, qty: int) -> dict[str, Any]:
        with self._lock:
            return self._allocate_inventory_non_idempotent(outbound_id, sku_id, qty)

    def _allocate_inventory_non_idempotent(self, outbound_id: str, sku_id: str, qty: int) -> dict[str, Any]:
        if type(qty) is not int or qty <= 0:
            raise VirtualApiError(400, "INVALID_QTY", str(qty))
        bal = self.balances.get(sku_id)
        if bal is None or outbound_id not in self.outbound_orders:
            raise VirtualApiError(404, "NOT_FOUND", "Unknown outbound or SKU")
        if bal["free_to_allocate_pcs"] < qty:
            raise VirtualApiError(409, "INSUFFICIENT_STOCK", "Not enough free stock")
        bal["allocated_pcs"] += qty
        bal["free_to_allocate_pcs"] -= qty
        alloc_id = f"ALC-{len(self.allocations) + 1:04d}"
        self.allocations.append({"allocation_id": alloc_id, "outbound_id": outbound_id, "sku_id": sku_id, "qty": qty})
        return {"allocation_id": alloc_id, "remaining_free_pcs": bal["free_to_allocate_pcs"]}

    def confirm_shipment(
        self,
        outbound_id: str,
        waybill_no: str,
        confirmed_at_utc: str,
        *,
        shipment_id: str | None = None,
        quantities: dict[int, int] | None = None,
    ) -> dict[str, Any]:
        """One immutable confirmation per shipment, possibly many per order."""
        with self._lock:
            order = self.outbound_orders.get(outbound_id)
            if not order:
                raise VirtualApiError(404, "OUTBOUND_NOT_FOUND", outbound_id)
            if not waybill_no or not isinstance(confirmed_at_utc, str):
                raise VirtualApiError(400, "MISSING_REQUIRED", "Missing shipment information")
            try:
                instant = datetime.fromisoformat(confirmed_at_utc.replace("Z", "+00:00"))
                if (offset := instant.utcoffset()) is None or offset.total_seconds() != 0:
                    raise ValueError
            except ValueError as exc:
                raise VirtualApiError(400, "INVALID_DATETIME", confirmed_at_utc) from exc
            ref = shipment_id or outbound_id
            digest = fingerprint([outbound_id, waybill_no, confirmed_at_utc, quantities])
            if ref in self._shipments:
                old, stored = self._shipments[ref]
                if digest != old:
                    raise VirtualApiError(409, "REPLAY_CONFLICT", ref)
                return copy.deepcopy(stored)
            if order["order_status"] not in {"RELEASED", "PARTIALLY_SHIPPED"}:
                raise VirtualApiError(409, "INVALID_STATE_TRANSITION", outbound_id)
            if quantities is not None and not shipment_id:
                raise VirtualApiError(409, "PARTIAL_REQUIRES_ID", outbound_id)
            lines = {line["line_seq"]: line for line in order["lines"]}
            remaining = {k: v["quantity_pcs"] - v.get("shipped_pcs", 0) for k, v in lines.items()}
            amounts = quantities if quantities is not None else {k: v for k, v in remaining.items() if v}
            if not amounts or any(
                k not in lines or type(q) is not int or not 0 < q <= remaining[k] for k, q in amounts.items()
            ):
                raise VirtualApiError(409, "INVALID_SHIPPED_QUANTITY", ref)
            shipped = []
            for k, q in amounts.items():
                line = lines[k]
                balance = self.balances[line["sku_id"]]
                balance["on_hand_pcs"] -= q
                balance["allocated_pcs"] -= q
                line["shipped_pcs"] = line.get("shipped_pcs", 0) + q
                shipped.append({"line_seq": k, "sku_id": line["sku_id"], "confirmed_qty_pcs": q})
            left = sum(remaining.values()) - sum(amounts.values())
            if not left:
                order.update(order_status="SHIPPED", waybill_no=waybill_no, confirmed_at_utc=confirmed_at_utc)
            reply = {
                "outbound_id": outbound_id,
                "shipment_id": ref,
                "source_order_ref": order["source_order_ref"],
                "waybill_no": waybill_no,
                "confirmed_at_utc": confirmed_at_utc,
                "shipped_lines": shipped,
                "total_shipped_pcs": sum(amounts.values()),
                "remaining_pcs": left,
            }
            self._shipments[ref] = (digest, copy.deepcopy(reply))
            return reply

    def cancel_outbound(self, outbound_id: str, reason_code: str) -> dict[str, Any]:
        with self._lock:
            return self._cancel_outbound(outbound_id, reason_code)

    def _cancel_outbound(self, outbound_id: str, reason_code: str) -> dict[str, Any]:
        order = self.outbound_orders.get(outbound_id)
        if not order:
            raise VirtualApiError(404, "OUTBOUND_NOT_FOUND", outbound_id)
        if order["order_status"] == "SHIPPED":
            raise VirtualApiError(409, "ALREADY_SHIPPED", "Cannot cancel already shipped order")
        if order["order_status"] != "CANCELLED":
            for line in order["lines"]:
                bal = self.balances[line["sku_id"]]
                qty = int(line["quantity_pcs"]) - line.get("shipped_pcs", 0)
                bal["allocated_pcs"] -= qty
                bal["free_to_allocate_pcs"] += qty
            order["order_status"] = "CANCELLED"
            order["cancel_reason"] = reason_code
        return {"outbound_id": outbound_id, "order_status": "CANCELLED"}


# Older saved plans don't contain source contracts. Check the virtual ERP's
# essential wire fields even on replay; new plans additionally use their full schema.
_ERP_REQUIRED = [
    FieldSpec(
        field_id=f"system_a_erp:erp_get_order:response:$.{path}",
        system_id="system_a_erp",
        api_id="erp_get_order",
        direction="response",
        name=path,
        json_path=f"$.{path}",
        data_type="datetime" if path.endswith("_dt") else "string",
        required=True,
        timezone="Asia/Tokyo" if path.endswith("_dt") else None,
        min_length=1,
    )
    for path in (
        "order_no",
        "order_dt",
        "requested_ship_dt",
        "status_cd",
        "priority_rank",
        "cust_no",
        "ship_to_prefecture",
        "ship_to_city",
        "ship_to_street",
        "ship_to_contact_name",
        "ship_to_postal_cd",
        "lines[*].line_no",
        "lines[*].item_cd",
    )
]


def _check_order_values(order: dict[str, Any], order_no: str) -> None:
    """Apply the virtual ERP's order invariants before any warehouse write."""
    validate_wire(_ERP_REQUIRED, order)
    if order["order_no"] != order_no:
        raise DslError("ORDER_KEY_MISMATCH")
    if (
        order["currency_cd"] != "JPY"
        or order["status_cd"] != "20"
        or order["priority_rank"] not in {"A", "B", "C"}
    ):
        raise DslError("INVALID_ORDER_STATE_OR_UNIT")

    def amount(value: Any) -> Decimal:
        if type(value) not in (int, float):
            raise DslError("INVALID_AMOUNT_TYPE")
        number = Decimal(str(value))
        exponent = number.as_tuple().exponent
        if not isinstance(exponent, int) or exponent < -2 or number < 0:
            raise DslError("INVALID_AMOUNT")
        return number

    total = Decimal(0)
    line_numbers = set()
    for line in order["lines"]:
        key = line["line_no"]
        if len(key) > 6 or not key.isascii() or not key.isdecimal() or int(key) <= 0:
            raise DslError("INVALID_LINE_KEY")
        if int(key) in line_numbers:
            raise DslError("DUPLICATE_OR_EMPTY_LINES")
        line_numbers.add(int(key))
        qty = line["order_qty"]
        if line["qty_unit"] != "BOX" or type(qty) is not int or not 1 <= qty <= 10000:
            raise DslError("INVALID_ORDER_QUANTITY")
        subtotal = amount(line["line_amount"])
        if amount(line["unit_price"]) * qty != subtotal:
            raise DslError("INVALID_LINE_AMOUNT")
        total += subtotal
    if not line_numbers or amount(order["total_amount"]) != total:
        raise DslError("INVALID_AMOUNT")


def _checked_items(order: dict[str, Any], details: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
    """Index the auxiliary response only after checking its order and key cardinality."""
    if details["order_no"] != order["order_no"] or len(details["items"]) != len(order["lines"]):
        raise DslError("LINE_KEY_MISMATCH")
    expected = {(row["line_no"], row["item_cd"]): row for row in order["lines"]}
    items = {}
    for row in details["items"]:
        key = (row["line_no"], row["item_cd"])
        if key not in expected or key in items:
            raise DslError("LINE_KEY_MISMATCH")
        if any(
            type(row.get(k)) is not type(expected[key][k]) or row.get(k) != expected[key][k]
            for k in ("order_qty", "qty_unit", "unit_price", "line_amount")
        ):
            raise DslError("LINE_VALUE_MISMATCH")
        items[key] = row
    return items


def _set_nested(target: dict[str, Any], json_path: str, value: Any) -> None:
    path = json_path.lstrip("$.")
    parts = path.split(".")
    curr = target
    for p in parts[:-1]:
        curr = curr.setdefault(p, {})
    curr[parts[-1]] = value


class IntegrationExecutor:
    """Executes a compiled IntegrationFlow + DSL mappings against virtual ERP/WMS systems."""

    def __init__(self, sys_a: VirtualSystemA, sys_b: VirtualSystemB):
        self.sys_a = sys_a
        self.sys_b = sys_b

    def execute_order_to_outbound(
        self,
        flow: IntegrationFlow,
        mappings: dict[str, MappingCandidate],
        order_no: str,
        *,
        accepted_assumptions: dict[str, Any] | None = None,
        fault: FaultInjector | None = None,
    ) -> ExecutionResult:
        fault = fault or FaultInjector()
        steps: list[StepTrace] = []
        assumptions = accepted_assumptions or {}
        trace: dict[str, str] = {}
        api_steps = {s.api_id: s for s in flow.steps}

        def record(api: str, request: dict, response: dict, *, status: int = 200, attempts: int = 1) -> None:
            step = api_steps[api]
            validate_wire(flow.response_contracts.get(api, []), response)
            steps.append(
                StepTrace(
                    step_id=step.step_id,
                    api_id=api,
                    method=step.method,
                    path=step.path,
                    request_payload=request,
                    response_payload=response,
                    status_code=status,
                    attempts=attempts,
                    latency_ms=step.estimated_latency_ms * attempts,
                    idempotent=step.idempotent,
                )
            )

        losses: list[str] = []

        def result(ok: bool, **kwargs: Any) -> ExecutionResult:
            return ExecutionResult(
                success=ok,
                order_no=order_no,
                scenario=fault.scenario,
                steps=steps,
                design_id=flow.design_id,
                field_trace=trace,
                losses=losses,
                **kwargs,
            )

        try:
            if not flow.executable or flow.missing_permissions or flow.unmet_preconditions:
                raise DslError("NOT_EXECUTABLE: " + ", ".join(flow.missing_permissions + flow.unmet_preconditions))
            if not flow.design_id or flow.design_id != flow.signature(mappings):
                raise DslError("DESIGN_MISMATCH: flow or mappings changed")
            if len(api_steps) != len(flow.steps):
                raise DslError("AMBIGUOUS_API")
            # Source and target contracts are stored separately from auxiliary responses.
            # Check both the wire contracts and the physical adapter before any pre-sync side effect.
            for step in flow.steps:
                contract = flow.response_contracts.get(step.api_id, [])
                if step.api_id == "erp_get_order":
                    contract = flow.source_contract
                elif step.api_id == "wms_create_outbound_order":
                    contract = [*contract, *flow.target_contract]
                adapter = {
                    "erp": "system_a_erp",
                    "wms": "system_b_wms",
                    "canonical": "kakudo_mediator",
                }.get(step.api_id.partition("_")[0])
                if step.system_id != adapter or any(
                    f.system_id != step.system_id or f.api_id != step.api_id for f in contract
                ):
                    raise DslError("SYSTEM_MISMATCH")
            if (
                not flow.steps
                or flow.steps[-1].api_id != "wms_create_outbound_order"
                or "erp_get_order" not in api_steps
            ):
                raise DslError("UNSUPPORTED_FLOW")
            seen = set()
            for step in flow.steps:
                if not set(step.depends_on) <= seen or step.step_id in seen:
                    raise DslError("INVALID_DEPENDENCY")
                seen.add(step.step_id)
            check_read(flow, api_steps["erp_get_order"], "order_no", order_no)
            order = self.sys_a.get_order(order_no)
            if fault.scenario == "unknown_product":
                order["lines"][0]["item_cd"] = "ITM-9999-UNKNOWN"
            if fault.scenario == "unknown_unit":
                order["lines"][0]["qty_unit"] = "PALLET"
            if fault.scenario == "unknown_status":
                order["status_cd"] = "99"
            if fault.scenario == "null_value":
                order["requested_ship_dt"] = None
            if fault.scenario == "precision_overflow":
                order["total_amount"] = 84000.1234
            if fault.scenario == "master_mismatch":
                order["cust_no"] = "CUST-9999-UNSYNCED"
            record("erp_get_order", {"order_no": order_no}, order)
            if any(row.get("qty_unit") != "BOX" for row in order["lines"]):
                raise VirtualApiError(400, "UNKNOWN_UNIT", "Expected BOX")
            validate_wire(flow.source_contract, order)
            if order["status_cd"] not in {"10", "20"}:
                raise VirtualApiError(409, "INVALID_STATE_TRANSITION", "Order is not open")
            _check_order_values(order, order_no)
            header = {f"system_a_erp:erp_get_order:response:$.{k}": v for k, v in order.items() if k != "lines"}

            def key(row):
                return (row["line_no"], row["item_cd"])

            rows = {
                key(row): {f"system_a_erp:erp_get_order:response:$.lines[*].{k}": v for k, v in row.items()}
                for row in order["lines"]
            }
            if not rows or len(rows) != len(order["lines"]):
                raise DslError("DUPLICATE_OR_EMPTY_LINES")
            if "erp_get_order_lines" in api_steps:
                check_read(flow, api_steps["erp_get_order_lines"], "order_no", order_no)
                details = self.sys_a.get_order_lines(order_no)
                record("erp_get_order_lines", {"order_no": order_no}, details)
                extra = _checked_items(order, details)
                for k, row in extra.items():
                    rows[k].update(
                        {f"system_a_erp:erp_get_order_lines:response:$.items[*].{n}": v for n, v in row.items()}
                    )
            header["$.lines[*]"] = list(rows.values())
            header["$.items[*]"] = list(rows.values())
            cache: dict[tuple[str, str], dict] = {}
            retried = set()
            lookups = {
                "erp_get_uom_conversion": self.sys_a.get_uom_conversion,
                "wms_lookup_partner": self.sys_b.lookup_partner,
                "wms_lookup_sku": self.sys_b.lookup_sku,
                "erp_get_customer": self.sys_a.get_customer,
                "erp_get_product": self.sys_a.get_product,
            }

            def lookup(api: str, name: str, value: Any, field: str) -> Any:
                if api not in lookups or api not in api_steps:
                    raise DslError(f"UNPLANNED_LOOKUP {api}")
                check_read(flow, api_steps[api], name, value)
                if fault.scenario == "api_timeout" and api.startswith("wms_"):
                    raise VirtualApiError(504, "GATEWAY_TIMEOUT", api)
                cache_key = (api, str(value))
                if cache_key not in cache:
                    attempts = 1
                    if fault.scenario == "transient_503" and api not in retried:
                        attempts = 2
                        retried.add(api)
                    answer = lookups[api](str(value))
                    if api == "erp_get_uom_conversion" and (
                        answer.get("item_cd") != value
                        or (answer.get("from_unit"), answer.get("to_unit")) != ("BOX", "PCS")
                    ):
                        raise DslError("INVALID_CONVERSION")
                    if api == "erp_get_uom_conversion" and fault.scenario == "stale_cache":
                        answer["pieces_per_box"] = fault.stale_cache_pieces_per_box or 99
                    cache[cache_key] = answer
                    record(api, {name: value}, answer, attempts=attempts)
                return cache[cache_key].get(field)

            def evaluate(fid: str, candidate: MappingCandidate, ctx: dict) -> Any:
                if fid != candidate.target_field_id or not candidate.hard_valid:
                    raise DslError(f"INVALID_MAPPING {fid}")
                trace[fid] = candidate.candidate_id
                short = fid.rsplit(":$.", 1)[-1]
                if candidate.requires_confirmation or candidate.dsl.op == "Require":
                    if fid not in assumptions and short not in assumptions:
                        raise DslError(f"CONFIRMATION_REQUIRED {fid}")
                    approved = assumptions.get(fid, assumptions.get(short))
                    if candidate.dsl.op == "Require":
                        return approved
                    value = execute_dsl(candidate.dsl, ctx, lookup)
                    if approved != value:
                        raise DslError(f"ASSUMPTION_MISMATCH {fid}")
                    return value
                return execute_dsl(candidate.dsl, ctx, lookup)

            payload: dict[str, Any] = {"lines": [{} for _ in rows]}
            for fid, candidate in sorted(mappings.items()):
                if candidate.dsl.op == "Reject":
                    continue
                if not fid.startswith("system_b_wms:wms_create_outbound_order:request:$."):
                    raise DslError(f"UNBOUND_TARGET {fid}")
                path = fid.rsplit(":", 1)[-1]
                # Resolve nested inputs through the selected API, never by a leaf name.
                for dep in dependencies(candidate.dsl):
                    if dep.startswith("system_a_erp:erp_get_customer:response:$."):
                        header[dep] = lookup("erp_get_customer", "cust_no", order["cust_no"], dep.rsplit(".", 1)[-1])
                if "[*]." in path:
                    if not path.startswith("$.lines[*]."):
                        raise DslError(f"UNBOUND_ARRAY {path}")
                    for row, out in zip(rows.values(), payload["lines"], strict=True):
                        _set_nested(out, path.split("[*].", 1)[1], evaluate(fid, candidate, {**header, **row}))
                else:
                    _set_nested(payload, path, evaluate(fid, candidate, header))

            if fault.scenario == "missing_required":
                payload.pop("warehouse_id", None)
            if fault.scenario == "spec_mismatch":
                self.sys_b.spec_version = "2.1.0"
            if "canonical_semantic_model" in api_steps:
                canonical = copy.deepcopy(payload)
                record("canonical_semantic_model", {"order_no": order_no}, canonical)
                payload = canonical
            validate_wire(flow.target_contract, payload)
            validate_order_codes(order, payload)
            expected = []
            for line, out in zip(order["lines"], payload["lines"], strict=True):
                qty = line["order_qty"] * self.sys_a.get_uom_conversion(line["item_cd"])["pieces_per_box"]
                expected.append(qty)
                if (
                    out["quantity_pcs"] != qty
                    or out["sku_id"] != self.sys_b.lookup_sku(line["item_cd"])["sku_id"]
                    or out["line_seq"] != int(line["line_no"])
                    or out["line_value_jpy"] != line["line_amount"]
                ):
                    raise DslError(f"LINE_CONSERVATION {line['line_no']}")
            actual_date = datetime.fromisoformat(payload["requested_ship_at"].replace("Z", "+00:00"))
            if (
                not isinstance(order["requested_ship_dt"], str)
                or actual_date != datetime.fromisoformat(order["requested_ship_dt"])
                or payload["ship_to_postal_code"] != order["ship_to_postal_cd"]
                or payload["recipient"]["contact"]["full_name"] != order["ship_to_contact_name"]
                or sum(expected) != payload["total_quantity_pcs"]
                or payload["source_order_ref"] != order_no
                or payload["declared_value_jpy"] != order["total_amount"]
                or payload["partner_id"] != self.sys_b.lookup_partner(order["cust_no"])["partner_id"]
                or payload["ship_to_address"]
                != "".join(order[f"ship_to_{k}"] for k in ("prefecture", "city", "street"))
            ):
                raise DslError("ORDER_CONSERVATION")
            if "picking_note" in payload and len(payload["picking_note"]) < len(
                order.get("order_memo") or ""
            ):
                losses.append("$.picking_note の文字切り詰めを確認してください")
            # Stage the already-held local master snapshots only after all reads
            # and projected business values have passed validation.
            for step in flow.steps:
                if step.step_kind == "pre_sync":
                    if step.api_id == "wms_upsert_partner":
                        for code, partner in list(self.sys_b.partners.items()):
                            record(step.api_id, {"external_code": code}, self.sys_b.upsert_partner(partner))
                    elif step.api_id == "wms_upsert_sku":
                        for code, sku in list(self.sys_b.skus.items()):
                            record(step.api_id, {"erp_item_code": code}, self.sys_b.upsert_sku(sku))
                    else:
                        raise DslError(f"UNSUPPORTED_STEP {step.step_id}")

            if set(api_steps) - {"wms_create_outbound_order"} != {s.api_id for s in steps}:
                raise DslError("UNEXECUTED_STEP")
            resp = self.sys_b.create_outbound_order(payload)
            record(
                "wms_create_outbound_order",
                payload,
                resp,
                status=201,
                attempts=2 if fault.scenario == "transient_503" else 1,
            )
            if fault.scenario == "duplicate_write":
                repeat = self.sys_b.create_outbound_order(payload)
                record("wms_create_outbound_order", payload, repeat)
            stored = self.sys_b.outbound_orders[resp["outbound_id"]]
            assertions = [
                StateAssertion(
                    name="物理数量保存",
                    passed=stored["total_quantity_pcs"] == sum(expected),
                    expected=str(sum(expected)),
                    actual=str(stored["total_quantity_pcs"]),
                ),
                StateAssertion(
                    name="明細行ごとの数量",
                    passed=[l["quantity_pcs"] for l in stored["lines"]] == expected,
                    expected=str(expected),
                    actual=str([l["quantity_pcs"] for l in stored["lines"]]),
                ),
                StateAssertion(
                    name="WMS在庫引当反映",
                    passed=all(
                        bal["on_hand_pcs"] == bal["allocated_pcs"] + bal["free_to_allocate_pcs"]
                        and bal["free_to_allocate_pcs"] >= 0
                        for bal in self.sys_b.balances.values()
                    ),
                    expected="在庫＝引当済＋引当可能",
                    actual=str(self.sys_b.balances),
                ),
            ]
            return result(
                all(a.passed for a in assertions),
                outbound_id=resp["outbound_id"],
                transformed_payload=payload,
                state_assertions=assertions,
            )
        except (VirtualApiError, DslError, ValueError, KeyError, TypeError, ArithmeticError, IndexError) as exc:
            return result(False, error=str(exc))


def create_fastapi_app(sys_a: VirtualSystemA | None = None, sys_b: VirtualSystemB | None = None):
    """Optional FastAPI mock server wrapper when fastapi is installed."""
    from fastapi import FastAPI, HTTPException

    sa = sys_a or VirtualSystemA()
    sb = sys_b or VirtualSystemB()
    app = FastAPI(title="Kakudo Virtual ERP/WMS Simulator")

    @app.get("/api/v1/orders/{order_no}")
    def api_get_order(order_no: str):
        try:
            return sa.get_order(order_no)
        except VirtualApiError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.get("/api/v1/products/{item_cd}/uom-conversions")
    def api_get_uom(item_cd: str):
        try:
            return sa.get_uom_conversion(item_cd)
        except VirtualApiError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.get("/wms/v2/partners")
    def wms_partner(external_code: str):
        try:
            return sb.lookup_partner(external_code)
        except VirtualApiError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.get("/wms/v2/skus")
    def wms_sku(erp_item_code: str):
        try:
            return sb.lookup_sku(erp_item_code)
        except VirtualApiError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    @app.post("/wms/v2/outbound-orders")
    def wms_outbound(payload: dict[str, Any]):
        try:
            return sb.create_outbound_order(payload)
        except VirtualApiError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    return app
