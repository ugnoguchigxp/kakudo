"""Contract checks shared by compilation, replay and the virtual adapters."""

from __future__ import annotations

import hashlib
import json
from datetime import date, datetime
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from .dsl import DslError, DslNode
from .schema import FieldSpec


def fingerprint(value: Any) -> str:
    serialized = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(serialized.encode()).hexdigest()


def dependencies(node: DslNode):
    if node.field_id:
        yield node.field_id
    for arg in node.args:
        yield from dependencies(arg)


def validate_wire(fields: list[FieldSpec], payload: Any) -> None:
    """Validate every declared leaf, including each occurrence inside arrays."""

    def check(field: FieldSpec, value: Any, path: str) -> None:
        if value is None and field.nullable:
            return
        if field.enum_values is not None and not any(
            type(value) is type(v) and value == v for v in field.enum_values
        ):
            raise DslError(f"UNKNOWN_ENUM {path}: {value!r}")
        if field.is_numeric:
            allowed = (int,) if field.data_type == "integer" else (int, float)
            if type(value) not in allowed:
                raise DslError(f"INVALID_TYPE {path}: expected {field.data_type}")
            number = Decimal(str(value))
            if (
                not number.is_finite()
                or (field.minimum is not None and number < Decimal(str(field.minimum)))
                or (field.maximum is not None and number > Decimal(str(field.maximum)))
            ):
                raise DslError(f"OUT_OF_RANGE {path}")
            for constraint in field.constraints:
                if constraint.startswith("multipleOf="):
                    increment = Decimal(constraint.split("=", 1)[1])
                    if not increment.is_finite() or increment <= 0 or number % increment:
                        raise DslError(f"INVALID_MULTIPLE {path}")
            if field.scale is not None and (number * (10**field.scale)) % 1:
                raise DslError(f"PRECISION_OVERFLOW {path}")
            if field.precision is not None and abs(number) >= Decimal(10) ** (field.precision - (field.scale or 0)):
                raise DslError(f"PRECISION_OVERFLOW {path}")
        elif field.data_type in {"string", "datetime", "date"}:
            if not isinstance(value, str):
                raise DslError(f"INVALID_TYPE {path}: expected string")
            if (field.max_length is not None and len(value) > field.max_length) or len(value) < (
                field.min_length or 0
            ):
                raise DslError(f"INVALID_LENGTH {path}")
            if field.data_type == "date":
                try:
                    date.fromisoformat(value)
                except ValueError as exc:
                    raise DslError(f"INVALID_DATE {path}") from exc
            if field.data_type == "datetime":
                try:
                    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
                    if instant.tzinfo is None or (
                        field.timezone
                        and instant.astimezone(ZoneInfo(field.timezone)).utcoffset() != instant.utcoffset()
                    ):
                        raise ValueError
                except ValueError as exc:
                    raise DslError(f"INVALID_DATETIME {path}") from exc
        elif field.data_type == "boolean" and type(value) is not bool:
            raise DslError(f"INVALID_TYPE {path}: expected boolean")
        elif value is None:
            raise DslError(f"NULL_VALUE {path}")

    def walk(field: FieldSpec, current: Any, parts: list[str], path: str) -> None:
        if not parts:
            check(field, current, path)
            return
        name = parts[0].removesuffix("[*]")
        path += "." + name
        if not isinstance(current, dict) or name not in current:
            if field.required:
                raise DslError(f"MISSING_REQUIRED {path}")
            return
        child = current[name]
        if parts[0].endswith("[*]"):
            if not isinstance(child, list) or (field.required and not child):
                raise DslError(f"INVALID_ARRAY {path}")
            for j, row in enumerate(child):
                walk(field, row, parts[1:], f"{path}[{j}]")
        else:
            walk(field, child, parts[1:], path)

    for field in fields:
        parts = field.json_path.split(".")
        if parts[0] == "$[*]":
            # The root is the collection itself, not an object with a "$" key.
            # A required leaf applies to each row, not to the number of rows.
            if not isinstance(payload, list):
                raise DslError("INVALID_ARRAY $")
            for index, row in enumerate(payload):
                walk(field, row, parts[1:], f"$[{index}]")
        else:
            walk(field, payload, parts[1:] if parts[0] == "$" else parts, "$")


# Independent business oracle for the bundled order interface. It is never
# derived from a selected candidate or used as evidence for a user project.
ORDER_CODES: dict[str, dict[str, Any]] = {
    "order_status": {"10": "DRAFT", "20": "RELEASED", "30": "SHIPPED", "90": "CANCELLED"},
    "priority_level": {"A": 1, "B": 2, "C": 3},
}


def validate_order_codes(order: dict, target: dict) -> None:
    for key, source in (("order_status", "status_cd"), ("priority_level", "priority_rank")):
        expected = ORDER_CODES[key].get(order[source])
        if expected is None or type(target.get(key)) is not type(expected) or target[key] != expected:
            raise DslError(f"ORDER_CONSERVATION {key}")


# Wire contract of the local virtual adapters, independent of the plan's bindings.
READ_ROUTES = {
    "erp_get_order": ("/api/v1/orders/{order_no}", "path", "order_no"),
    "erp_get_order_lines": ("/api/v1/orders/{order_no}/lines", "path", "order_no"),
    "erp_get_customer": ("/api/v1/customers/{cust_no}", "path", "cust_no"),
    "erp_get_product": ("/api/v1/products/{item_cd}", "path", "item_cd"),
    "erp_get_uom_conversion": ("/api/v1/products/{item_cd}/uom-conversions", "path", "item_cd"),
    "wms_lookup_partner": ("/wms/v2/partners", "query", "external_code"),
    "wms_lookup_sku": ("/wms/v2/skus", "query", "erp_item_code"),
}


def check_read(flow: Any, step: Any, name: str, value: Any) -> None:
    api = step.api_id
    validate_read_request(
        step,
        name,
        value,
        flow.parameter_contracts.get(api, []),
        flow.parameter_locations.get(api, {}),
        bool(flow.parameter_contracts or flow.parameter_locations),
    )
    if step.step_kind == "aux_lookup" and step.input_bindings != [name]:
        raise DslError(f"INVALID_LOOKUP {api} {name}")


def validate_read_request(step, name, value, fields, locations, declared=True):
    api = step.api_id
    path, location, key = READ_ROUTES[api]
    system = "system_a_erp" if api.startswith("erp_") else "system_b_wms"
    if (
        (step.system_id, step.method, step.path, name) != (system, "GET", path, key)
        or not isinstance(value, str)
        or not value.strip()
        or (
            declared
            and (
                len(fields) != 1
                or fields[0].name != key
                or not fields[0].required
                or fields[0].data_type != "string"
                or fields[0].system_id != step.system_id
                or fields[0].api_id != api
                or fields[0].direction != "param"
                or locations.get(name) != location
            )
        )
    ):
        raise DslError(f"INVALID_LOOKUP {api} {location}.{name}")
    validate_wire(fields, {name: value})
