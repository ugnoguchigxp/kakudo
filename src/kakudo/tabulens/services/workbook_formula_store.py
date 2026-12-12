from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pandas as pd

from kakudo.tabulens.paths import UPLOAD_DIR
from kakudo.tabulens.files import save_json


def workbook_formula_metadata_path(workbook_id: str) -> Path:
    return UPLOAD_DIR / f"{workbook_id}.formulas.json"


def save_workbook_formula_metadata(workbook_id: str, metadata: dict[str, Any]) -> Path:
    path = workbook_formula_metadata_path(workbook_id)
    save_json(path, metadata)
    return path


def load_workbook_formula_metadata(workbook_id: str) -> dict[str, Any] | None:
    path = workbook_formula_metadata_path(workbook_id)
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def write_formula_metadata_sheet(writer: pd.ExcelWriter, workbook_id: str, active_sheet: str) -> None:
    metadata = load_workbook_formula_metadata(workbook_id) or {"sheets": []}
    columns = ["workbook_id", "sheet_name", "active_sheet", "address", "formula", "cached_value"]
    rows = [
        [workbook_id, sheet["name"], active_sheet, cell["address"], cell["formula"], cell["cached_value"]]
        for sheet in metadata["sheets"] for cell in sheet["cells"]
    ]
    pd.DataFrame(rows, columns=columns).to_excel(writer, sheet_name="formulas", index=False)
    # These columns describe formulas. The export keeps the original text visible in Excel.
    for row in writer.sheets["formulas"].iter_rows(min_row=2, min_col=5, max_col=6):
        for cell in row:
            if cell.data_type == "f":
                cell.data_type = "s"
