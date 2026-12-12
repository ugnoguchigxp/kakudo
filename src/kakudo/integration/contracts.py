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


def validate_wire(fields: list[FieldSpec], payload: dict[str, Any]) -> None:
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
        walk(field, payload, field.json_path.removeprefix("$.").split("."), "$")
