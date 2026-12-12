from __future__ import annotations

import json
from hashlib import sha256
from pathlib import Path
from typing import Any

from kakudo.tabulens.paths import RESULT_DIR
from kakudo.tabulens.files import save_json

EXPLORATION_DIR = RESULT_DIR / "_explorations"


def _exploration_path(workbook_id: str, sheet_name: str) -> Path:
    safe_sheet = sheet_name.replace("/", "_")
    return EXPLORATION_DIR / f"{workbook_id}__{safe_sheet}.json"


def _table_fingerprint(rows) -> str | None:
    if rows is None:
        return None
    text = json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(text.encode("utf-8")).hexdigest()


def save_exploration_result(workbook_id: str, sheet_name: str, payload: dict[str, Any], source_rows) -> Path:
    path = _exploration_path(workbook_id, sheet_name)
    save_json(path, {"table_fingerprint": _table_fingerprint(source_rows), "result": payload})
    return path


def load_exploration_result(workbook_id: str, sheet_name: str, source_rows) -> dict[str, Any] | None:
    path = _exploration_path(workbook_id, sheet_name)
    if not path.exists():
        return None
    saved = json.loads(path.read_text(encoding="utf-8"))
    if saved.get("table_fingerprint") == _table_fingerprint(source_rows):
        return saved.get("result")
    return None
