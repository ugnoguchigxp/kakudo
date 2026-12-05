"""Stateful virtual ERP/WMS systems, fault injector, and deterministic integration executor."""

from __future__ import annotations

import copy
from typing import Any, Literal

from pydantic import Field

from .dsl import DslError, execute_dsl
from .planner import IntegrationFlow
from .schema import IntegrationModel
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
                "net_weight_kg": "0.250",
                "temp_zone": "AMBIENT",
                "base_unit_cd": "PCS",
            },
            "ITM-1002": {
                "item_cd": "ITM-1002",
                "item_name": "産業用冷却モジュール",
                "net_weight_kg": "1.200",
                "temp_zone": "CHILLED",
                "base_unit_cd": "PCS",
            },
            "ITM-NO-UOM": {
                "item_cd": "ITM-NO-UOM",
                "item_name": "特注試作モジュール（入数未登録）",
                "net_weight_kg": "0.800",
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
                "box_gross_weight_kg": "3.200",
            },
            "ITM-1002": {
                "item_cd": "ITM-1002",
                "from_unit": "BOX",
                "to_unit": "PCS",
                "pieces_per_box": 6,
                "box_gross_weight_kg": "7.600",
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
                "total_amount": "84000.00",
                "currency_cd": "JPY",
                "lines": [
                    {
                        "line_no": "0010",
                        "item_cd": "ITM-1001",
                        "order_qty": 3,
                        "qty_unit": "BOX",
                        "unit_price": "18000.00",
                        "line_amount": "54000.00",
                    },
                    {
                        "line_no": "0020",
                        "item_cd": "ITM-1002",
                        "order_qty": 2,
                        "qty_unit": "BOX",
                        "unit_price": "15000.00",
                        "line_amount": "30000.00",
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
                "total_amount": "30000.00",
                "currency_cd": "JPY",
                "lines": [
                    {
                        "line_no": "0010",
                        "item_cd": "ITM-NO-UOM",
                        "order_qty": 4,
                        "qty_unit": "BOX",
                        "unit_price": "7500.00",
                        "line_amount": "30000.00",
                    }
                ],
                "revision_no": 1,
            },
        }
        self.inventory: dict[str, dict[str, int]] = {
            "ITM-1001": {"available_qty": 120, "reserved_qty": 36},
            "ITM-1002": {"available_qty": 60, "reserved_qty": 12},
        }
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

    def post_shipment_result(self, payload: dict[str, Any]) -> dict[str, Any]:
        ref = payload.get("shipment_ref_no")
        order_no = payload.get("order_no")
        if not ref or not order_no:
            raise VirtualApiError(400, "MISSING_REQUIRED", "shipment_ref_no and order_no are required")
        if ref in self.shipments_by_ref:
            return copy.deepcopy(self.shipments_by_ref[ref])
        order = self.orders.get(order_no)
        if not order:
            raise VirtualApiError(404, "ORDER_NOT_FOUND", f"Order {order_no} not found")
        if order["status_cd"] == "90":
            raise VirtualApiError(409, "INVALID_STATE_TRANSITION", "Cannot record shipment for cancelled order")
        order["status_cd"] = "30"
        resp = {"accepted": True, "order_no": order_no, "status_cd": "30", "tracking_no": payload.get("tracking_no")}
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

        ref = payload["source_order_ref"]
        if ref in self.outbound_by_ref:
            existing = self.outbound_orders[self.outbound_by_ref[ref]]
            return {
                "outbound_id": existing["outbound_id"],
                "source_order_ref": ref,
                "order_status": existing["order_status"],
                "created_at_utc": existing["created_at_utc"],
                "idempotent_replay": True,
            }

        # Validate SKU existence and reserve stock
        total_pcs = 0
        for line in payload["lines"]:
            sku_id = line["sku_id"]
            if sku_id not in self.balances:
                raise VirtualApiError(404, "SKU_NOT_FOUND", f"Unknown SKU {sku_id}")
            qty = int(line["quantity_pcs"])
            if qty <= 0:
                raise VirtualApiError(400, "INVALID_QTY", "quantity_pcs must be positive")
            bal = self.balances[sku_id]
            if bal["free_to_allocate_pcs"] < qty:
                raise VirtualApiError(409, "INSUFFICIENT_STOCK", f"Insufficient free stock for {sku_id}")
            total_pcs += qty

        if total_pcs != int(payload["total_quantity_pcs"]):
            raise VirtualApiError(400, "TOTAL_QTY_MISMATCH", "total_quantity_pcs != sum(lines.quantity_pcs)")

        for line in payload["lines"]:
            bal = self.balances[line["sku_id"]]
            bal["allocated_pcs"] += int(line["quantity_pcs"])
            bal["free_to_allocate_pcs"] -= int(line["quantity_pcs"])

        outbound_id = f"OUT-2026-{len(self.outbound_orders) + 1:04d}"
        stored = {
            "outbound_id": outbound_id,
            "created_at_utc": "2026-12-05T07:00:00Z",
            **copy.deepcopy(payload),
        }
        self.outbound_orders[outbound_id] = stored
        self.outbound_by_ref[ref] = outbound_id
        return {
            "outbound_id": outbound_id,
            "source_order_ref": ref,
            "order_status": payload["order_status"],
            "created_at_utc": stored["created_at_utc"],
        }

    def allocate_inventory_non_idempotent(self, outbound_id: str, sku_id: str, qty: int) -> dict[str, Any]:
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

    def confirm_shipment(self, outbound_id: str, waybill_no: str, confirmed_at_utc: str) -> dict[str, Any]:
        order = self.outbound_orders.get(outbound_id)
        if not order:
            raise VirtualApiError(404, "OUTBOUND_NOT_FOUND", outbound_id)
        if order["order_status"] == "CANCELLED":
            raise VirtualApiError(409, "INVALID_STATE_TRANSITION", "Cannot ship cancelled outbound order")
        shipped_lines = []
        if order["order_status"] != "SHIPPED":
            for line in order["lines"]:
                bal = self.balances[line["sku_id"]]
                qty = int(line["quantity_pcs"])
                bal["on_hand_pcs"] -= qty
                bal["allocated_pcs"] -= qty
                shipped_lines.append({"line_seq": line["line_seq"], "sku_id": line["sku_id"], "confirmed_qty_pcs": qty})
            order["order_status"] = "SHIPPED"
            order["waybill_no"] = waybill_no
            order["confirmed_at_utc"] = confirmed_at_utc
        else:
            shipped_lines = [
                {"line_seq": l["line_seq"], "sku_id": l["sku_id"], "confirmed_qty_pcs": int(l["quantity_pcs"])}
                for l in order["lines"]
            ]
        return {
            "outbound_id": outbound_id,
            "source_order_ref": order["source_order_ref"],
            "waybill_no": waybill_no,
            "confirmed_at_utc": confirmed_at_utc,
            "shipped_lines": shipped_lines,
        }

    def cancel_outbound(self, outbound_id: str, reason_code: str) -> dict[str, Any]:
        order = self.outbound_orders.get(outbound_id)
        if not order:
            raise VirtualApiError(404, "OUTBOUND_NOT_FOUND", outbound_id)
        if order["order_status"] == "SHIPPED":
            raise VirtualApiError(409, "ALREADY_SHIPPED", "Cannot cancel already shipped order")
        if order["order_status"] != "CANCELLED":
            for line in order["lines"]:
                bal = self.balances[line["sku_id"]]
                qty = int(line["quantity_pcs"])
                bal["allocated_pcs"] -= qty
                bal["free_to_allocate_pcs"] += qty
            order["order_status"] = "CANCELLED"
            order["cancel_reason"] = reason_code
        return {"outbound_id": outbound_id, "order_status": "CANCELLED"}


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
        steps_trace: list[StepTrace] = []
        assumptions = accepted_assumptions or {}
        cache_uoms: dict[str, int] = {}
        transient_fired: set[str] = set()

        try:
            # 1. Source Read: erp_get_order
            order = self.sys_a.get_order(order_no)
            if fault.scenario == "unknown_product":
                order["lines"][0]["item_cd"] = "ITM-9999-UNKNOWN"
            if fault.scenario == "unknown_unit":
                order["lines"][0]["qty_unit"] = "PALLET"
                raise VirtualApiError(400, "UNKNOWN_UNIT", "Unsupported unit 'PALLET' on order line")
            if fault.scenario == "unknown_status":
                order["status_cd"] = "99"
            if fault.scenario == "null_value":
                order["requested_ship_dt"] = None
            if fault.scenario == "precision_overflow":
                order["total_amount"] = "84000.1234"
            if fault.scenario == "master_mismatch":
                order["cust_no"] = "CUST-9999-UNSYNCED"

            steps_trace.append(
                StepTrace(
                    step_id="step_source_read",
                    api_id="erp_get_order",
                    method="GET",
                    path=f"/api/v1/orders/{order_no}",
                    status_code=200,
                    attempts=1,
                    latency_ms=45,
                    idempotent=True,
                    response_payload={"order_no": order["order_no"], "line_count": len(order["lines"])},
                )
            )

            # Build lookup helper connected to virtual APIs (and fault injector)
            def lookup_fn(api_id: str, key_name: str, key_val: Any, result_field: str) -> Any:
                if fault.scenario == "api_timeout" and api_id in {"wms_lookup_partner", "wms_lookup_sku"}:
                    raise VirtualApiError(504, "GATEWAY_TIMEOUT", f"Timeout calling {api_id}")

                attempts = 1
                if fault.scenario == "transient_503" and api_id not in transient_fired:
                    transient_fired.add(api_id)
                    attempts = 2  # Idempotent retry succeeds

                if api_id == "erp_get_uom_conversion":
                    if fault.scenario == "stale_cache" and fault.stale_cache_pieces_per_box is not None:
                        return fault.stale_cache_pieces_per_box
                    if str(key_val) in cache_uoms:
                        return cache_uoms[str(key_val)]
                    res = self.sys_a.get_uom_conversion(str(key_val))
                    cache_uoms[str(key_val)] = int(res["pieces_per_box"])
                    steps_trace.append(
                        StepTrace(
                            step_id=f"lookup_{api_id}_{key_val}",
                            api_id=api_id,
                            method="GET",
                            path=f"/api/v1/products/{key_val}/uom-conversions",
                            status_code=200,
                            attempts=attempts,
                            latency_ms=25 * attempts,
                            idempotent=True,
                            request_payload={key_name: key_val},
                            response_payload=res,
                        )
                    )
                    return res.get(result_field)

                if api_id == "wms_lookup_partner":
                    res = self.sys_b.lookup_partner(str(key_val))
                    steps_trace.append(
                        StepTrace(
                            step_id=f"lookup_{api_id}_{key_val}",
                            api_id=api_id,
                            method="GET",
                            path=f"/wms/v2/partners?external_code={key_val}",
                            status_code=200,
                            attempts=attempts,
                            latency_ms=25 * attempts,
                            idempotent=True,
                            request_payload={key_name: key_val},
                            response_payload=res,
                        )
                    )
                    return res.get(result_field)

                if api_id == "wms_lookup_sku":
                    res = self.sys_b.lookup_sku(str(key_val))
                    steps_trace.append(
                        StepTrace(
                            step_id=f"lookup_{api_id}_{key_val}",
                            api_id=api_id,
                            method="GET",
                            path=f"/wms/v2/skus?erp_item_code={key_val}",
                            status_code=200,
                            attempts=attempts,
                            latency_ms=25 * attempts,
                            idempotent=True,
                            request_payload={key_name: key_val},
                            response_payload=res,
                        )
                    )
                    return res.get(result_field)
                return None

            # 2. Evaluate header & line DSL transformations deterministically
            payload: dict[str, Any] = {}
            header_ctx = {**order, **assumptions}
            line_mappings: list[tuple[str, MappingCandidate]] = []

            for target_fid, cand in sorted(mappings.items()):
                json_path = target_fid.rsplit(":", 1)[-1]
                if cand.dsl.op == "Reject":
                    continue
                if "[*]." in json_path:
                    line_mappings.append((json_path, cand))
                    continue
                if cand.dsl.op == "Require" and json_path.lstrip("$.") in assumptions:
                    _set_nested(payload, json_path, assumptions[json_path.lstrip("$.")])
                    continue
                if cand.dsl.op == "Require":
                    # Check if a conditional assumption was supplied
                    short = json_path.lstrip("$.")
                    if short in assumptions:
                        _set_nested(payload, json_path, assumptions[short])
                        continue
                    raise DslError(f"Unconfirmed required field {short}: confirmation required")
                val = execute_dsl(cand.dsl, header_ctx, lookup_fn)
                _set_nested(payload, json_path, val)

            lines_out: list[dict[str, Any]] = []
            for line_row in order.get("lines", []):
                line_ctx = {**header_ctx, **line_row}
                out_line: dict[str, Any] = {}
                for json_path, cand in line_mappings:
                    leaf = json_path.split("[*].", 1)[1]
                    out_line[leaf] = execute_dsl(cand.dsl, line_ctx, lookup_fn)
                lines_out.append(out_line)
            payload["lines"] = lines_out

            if fault.scenario == "missing_required":
                payload.pop("warehouse_id", None)
            if fault.scenario == "spec_mismatch":
                self.sys_b.spec_version = "2.1.0"

            # 3. Target write (and duplicate retry / 503 test)
            attempts = 1
            if fault.scenario == "transient_503":
                attempts = 2
            resp = self.sys_b.create_outbound_order(payload)
            if fault.scenario == "duplicate_write":
                # Re-running idempotent create_outbound_order returns same outbound_id without double allocation
                resp2 = self.sys_b.create_outbound_order(payload)
                steps_trace.append(
                    StepTrace(
                        step_id="step_target_write_retry",
                        api_id="wms_create_outbound_order",
                        method="POST",
                        path="/wms/v2/outbound-orders",
                        status_code=201,
                        attempts=1,
                        latency_ms=70,
                        idempotent=True,
                        request_payload={"source_order_ref": payload.get("source_order_ref")},
                        response_payload=resp2,
                    )
                )

            steps_trace.append(
                StepTrace(
                    step_id="step_target_write",
                    api_id="wms_create_outbound_order",
                    method="POST",
                    path="/wms/v2/outbound-orders",
                    status_code=201,
                    attempts=attempts,
                    latency_ms=70 * attempts,
                    idempotent=True,
                    request_payload=payload,
                    response_payload=resp,
                )
            )

            # 4. Business state assertions
            expected_pcs = sum(
                int(l["order_qty"]) * int(self.sys_a.uom_conversions[l["item_cd"]]["pieces_per_box"])
                for l in order["lines"]
            )
            actual_pcs = int(payload["total_quantity_pcs"])
            outbound = self.sys_b.outbound_orders[resp["outbound_id"]]
            assertions = [
                StateAssertion(
                    name="物理数量保存 (BOX * 入数 == total_quantity_pcs)",
                    passed=(expected_pcs == actual_pcs),
                    expected=f"{expected_pcs} PCS",
                    actual=f"{actual_pcs} PCS",
                ),
                StateAssertion(
                    name="明細行の正味個数合計一致",
                    passed=(sum(int(l["quantity_pcs"]) for l in outbound["lines"]) == expected_pcs),
                    expected=f"{expected_pcs} PCS",
                    actual=f"{sum(int(l['quantity_pcs']) for l in outbound['lines'])} PCS",
                ),
                StateAssertion(
                    name="WMS在庫引当反映",
                    passed=all(self.sys_b.balances[l["sku_id"]]["allocated_pcs"] >= int(l["quantity_pcs"]) for l in outbound["lines"]),
                    expected="allocated_pcs >= outbound line qty",
                    actual=str({l["sku_id"]: self.sys_b.balances[l["sku_id"]]["allocated_pcs"] for l in outbound["lines"]}),
                ),
            ]
            return ExecutionResult(
                scenario=fault.scenario,
                success=all(a.passed for a in assertions),
                order_no=order_no,
                outbound_id=resp["outbound_id"],
                steps=steps_trace,
                transformed_payload=payload,
                state_assertions=assertions,
            )

        except (VirtualApiError, DslError) as exc:
            return ExecutionResult(
                scenario=fault.scenario,
                success=False,
                order_no=order_no,
                steps=steps_trace,
                error=str(exc),
            )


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
