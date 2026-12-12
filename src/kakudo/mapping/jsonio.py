"""Read JSON input without losing duplicate keys or invalid numbers."""

import json
from decimal import Decimal
from pathlib import Path
from typing import Any, cast


def fixed_point(value: Decimal) -> str:
    if not value.is_finite():
        raise ValueError("expected a finite JSON number")
    # Scientific notation can expand to a much larger value than its source text.
    digits = value.as_tuple()
    exponent = cast(int, digits.exponent)  # finite, so the exponent is an int
    if max(len(digits.digits), value.adjusted() + 1, -exponent + 1) > 4300:
        raise ValueError("number exceeds the supported fixed-point size")
    return format(value, "f")


def decode_json(raw: str, name: str, *, parse_float=None) -> Any:
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"{name}: duplicated JSON key {key!r}")
            result[key] = value
        return result

    def invalid(value):
        raise ValueError(f"{name}: invalid JSON number {value}")

    try:
        return json.loads(raw, object_pairs_hook=pairs, parse_constant=invalid, parse_float=parse_float)
    except ArithmeticError as error:
        raise ValueError(f"{name}: invalid JSON number") from error


def load_json(path: Path, *, parse_float=None) -> Any:
    return decode_json(path.read_text(encoding="utf-8"), path.name, parse_float=parse_float)
