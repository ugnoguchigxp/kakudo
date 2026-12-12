from __future__ import annotations

from pathlib import Path

import pandas as pd
from fastapi import HTTPException

from kakudo.tabulens.models.schemas import ColumnInfo, SheetInfo
from kakudo.tabulens.paths import CASE_TABLE_DIR, UPLOAD_DIR


def resolve_workbook_path(workbook_id: str) -> Path | None:
    for ext in [".xlsx", ".csv"]:
        file_path = UPLOAD_DIR / f"{workbook_id}{ext}"
        if file_path.exists():
            return file_path
    case_table = CASE_TABLE_DIR / f"{workbook_id}.csv"
    return case_table if case_table.is_file() else None


def read_excel_sheet(workbook, sheet_name: str) -> pd.DataFrame:
    # Preserve cells stored as text, including identifiers with leading zeroes.
    return pd.read_excel(workbook, sheet_name=sheet_name, dtype=object, keep_default_na=False, na_values=[""]).infer_objects()


def load_workbook_sheet(file_path: Path, sheet_name: str) -> pd.DataFrame:
    if file_path.suffix == ".xlsx":
        return read_excel_sheet(file_path, sheet_name)
    if sheet_name not in {"CSV Data", "Sheet1"}:
        raise ValueError("指定したシートが見つかりません。")
    if file_path.parent == CASE_TABLE_DIR:
        table = pd.read_csv(file_path, dtype=str, keep_default_na=False, na_values=[""])
        table.columns = table.columns.str.strip()
        return table
    return pd.read_csv(file_path)


def require_sheet(workbook_id: str, sheet_name: str, source_rows=None) -> pd.DataFrame:
    path = resolve_workbook_path(workbook_id)
    if path is None:
        raise HTTPException(404, "ブックが見つかりません。ファイルを開き直してください。")
    try:
        table = load_workbook_sheet(path, sheet_name)
    except ValueError as error:
        raise HTTPException(404, "指定したシートが見つかりません。") from error
    if source_rows is not None:
        return pd.DataFrame.from_records(source_rows)
    return table


def dataframe_records(table: pd.DataFrame) -> list[dict]:
    clean = table.replace([float("inf"), float("-inf")], pd.NA).astype(object)
    return clean.where(clean.notna(), None).to_dict(orient="records")


def sheet_info(table: pd.DataFrame, name: str, display_name: str | None = None) -> SheetInfo:
    columns = [ColumnInfo(name=str(key), inferred_type=str(values.dtype), missing_count=int(values.isna().sum()))
               for key, values in table.items()]
    return SheetInfo(name=name, display_name=display_name, row_count=len(table), columns=columns,
                     preview_rows=dataframe_records(table.head(10)))
