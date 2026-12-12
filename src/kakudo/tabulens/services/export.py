import json
from pathlib import Path

import pandas as pd

from .workbook_formula_store import write_formula_metadata_sheet


def _rows(values: dict, label: str) -> pd.DataFrame:
    return pd.DataFrame([
        {label: key, "value": json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else value}
        for key, value in values.items()
    ], columns=[label, "value"])


def write_result_workbook(path: Path, table: pd.DataFrame, workbook_id: str, sheet: str,
                          exploration: dict | None, metrics: dict | None = None) -> None:
    evaluation = (exploration or {}).get("evaluation")
    with pd.ExcelWriter(path, engine="openpyxl") as writer:
        table.to_excel(writer, sheet_name="results", index=False)
        if metrics is not None:
            _rows(metrics, "metric").to_excel(writer, sheet_name="metrics", index=False)
        _rows(evaluation or {"evaluation_not_available": True}, "key").to_excel(writer, sheet_name="evaluation", index=False)
        write_formula_metadata_sheet(writer, workbook_id, sheet)
