"""Read JSON input without losing duplicate keys or invalid numbers."""

import json
from pathlib import Path
from typing import Any


def load_json(path: Path, *, parse_float=None) -> Any:
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"{path.name}: duplicated JSON key {key!r}")
            result[key] = value
        return result

    def invalid(value):
        raise ValueError(f"{path.name}: invalid JSON number {value}")

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=pairs,
                      parse_constant=invalid, parse_float=parse_float)
