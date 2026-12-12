from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from zipfile import BadZipFile, ZipFile

import pandas as pd
from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from openpyxl import load_workbook

from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import DocumentError
from kakudo.rfp.store import CaseError
from kakudo.tabulens.case_comparison import CaseComparisonError, CaseEditRequest, case_failure, record_edited_case
from kakudo.tabulens.errors import AnalysisInputError
from kakudo.tabulens.models.schemas import (
    ResourceId, SheetProfileResponse, SheetRowsResponse,
    WorkbookFormulaMetadataResponse, WorkbookUploadResponse,
)
from kakudo.tabulens.paths import UPLOAD_DIR
from kakudo.tabulens.services.workbook_formula_store import (
    load_workbook_formula_metadata, save_workbook_formula_metadata,
)
from kakudo.tabulens.services.workbook_loader import (
    dataframe_records, load_workbook_sheet, read_excel_sheet, require_sheet, resolve_workbook_path, sheet_info,
)

router = APIRouter()


@router.post("/record-case-comparison")
async def record_case_comparison(request: CaseEditRequest):
    try:
        return await record_edited_case(request)
    except CaseComparisonError as error:
        raise HTTPException(error.status, str(error)) from error
    except CaseError as error:
        failure = case_failure(error.result)
        raise HTTPException(failure.status, str(failure)) from error
    except AnalysisInputError as error:
        raise HTTPException(422, str(error)) from error
    except DocumentError as error:
        raise HTTPException(422, "編集した表を案件の資料として保存できませんでした。表のサイズと内容を確認してください。") from error
    except ModuleNotFoundError as error:
        raise HTTPException(503, "案件に記録するには、Kakudo の追加機能 mcp が必要です。") from error


@router.post("/upload", response_model=WorkbookUploadResponse)
async def upload_workbook(file: UploadFile = File(...)):
    return import_workbook(await file.read(MAX_PAYLOAD_BYTES + 1), file.filename or "")


def import_workbook(content: bytes, filename: str) -> WorkbookUploadResponse:
    extension = Path(filename).suffix.lower()
    if extension not in {".xlsx", ".csv"}:
        raise HTTPException(415, "Excel（.xlsx）または UTF-8 の CSV ファイルを選んでください。")
    if len(content) > MAX_PAYLOAD_BYTES:
        raise HTTPException(413, "64 MiB 以下のファイルを選んでください。")
    workbook_id = str(uuid4())
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    with TemporaryDirectory(dir=UPLOAD_DIR) as directory:
        staged = Path(directory) / f"{workbook_id}{extension}"
        staged.write_bytes(content)
        try:
            if extension == ".xlsx":
                with ZipFile(staged) as archive:
                    if sum(info.file_size for info in archive.infolist()) > MAX_PAYLOAD_BYTES:
                        raise HTTPException(413, "Excel の展開後のサイズが64 MiBを超えています。必要なシートを分けてください。")
            workbook = _read_workbook(staged, workbook_id)
            formulas = _extract_formula_metadata(staged) if extension == ".xlsx" else []
        except (BadZipFile, ValueError, UnicodeError, KeyError, TypeError) as error:
            raise HTTPException(422, "ファイルを読み込めませんでした。形式と内容を確認してください。") from error
        destination = UPLOAD_DIR / staged.name
        staged.rename(destination)
        try:
            save_workbook_formula_metadata(workbook_id, {"workbook_id": workbook_id, "sheets": formulas})
        except (OSError, ValueError):
            destination.unlink(missing_ok=True)
            raise
    return workbook


@router.get("/{workbook_id}", response_model=WorkbookUploadResponse)
def get_workbook(workbook_id: ResourceId):
    path = resolve_workbook_path(workbook_id)
    if path is None:
        raise HTTPException(404, "ブックが見つかりません。ファイルを開き直してください。")
    return _read_workbook(path, workbook_id)


@router.get("/{workbook_id}/sheets/{sheet_name}/preview")
def preview_sheet(workbook_id: ResourceId, sheet_name: str):
    table = require_sheet(workbook_id, sheet_name)
    return {"workbook_id": workbook_id, "sheet_name": sheet_name, "preview_rows": dataframe_records(table.head(10))}


@router.get("/{workbook_id}/formulas", response_model=WorkbookFormulaMetadataResponse)
def workbook_formulas(workbook_id: ResourceId):
    metadata = load_workbook_formula_metadata(workbook_id)
    if metadata is not None:
        return WorkbookFormulaMetadataResponse.model_validate(metadata)
    path = resolve_workbook_path(workbook_id)
    if path is None:
        raise HTTPException(404, "ブックが見つかりません。ファイルを開き直してください。")
    metadata = {"workbook_id": workbook_id, "sheets": _extract_formula_metadata(path) if path.suffix == ".xlsx" else []}
    save_workbook_formula_metadata(workbook_id, metadata)
    return WorkbookFormulaMetadataResponse.model_validate(metadata)


@router.get("/{workbook_id}/sheets/{sheet_name}/rows", response_model=SheetRowsResponse)
def sheet_rows(
    workbook_id: ResourceId,
    sheet_name: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=10_000),
):
    table = require_sheet(workbook_id, sheet_name)
    return SheetRowsResponse(workbook_id=workbook_id, sheet_name=sheet_name, offset=offset, limit=limit,
                             row_count=len(table), rows=dataframe_records(table.iloc[offset:offset + limit]))


@router.get("/{workbook_id}/sheets/{sheet_name}/profile", response_model=SheetProfileResponse)
def sheet_profile(workbook_id: ResourceId, sheet_name: str):
    table = require_sheet(workbook_id, sheet_name)
    row_count, column_count = table.shape
    missing_rate = float(table.isna().mean().mean()) if row_count and column_count else 0.0
    return SheetProfileResponse(workbook_id=workbook_id, sheet_name=sheet_name, row_count=row_count,
                                column_count=column_count, missing_rate_overall=missing_rate)


def _read_workbook(path, workbook_id):
    if path.suffix == ".xlsx":
        with pd.ExcelFile(path, engine="openpyxl") as excel:
            sheets = [sheet_info(read_excel_sheet(excel, name), name) for name in excel.sheet_names]
    else:
        sheets = [sheet_info(load_workbook_sheet(path, "CSV Data"), "CSV Data", display_name="CSV データ")]
    return WorkbookUploadResponse(workbook_id=workbook_id, sheets=sheets)


def _extract_formula_metadata(path):
    sheets = []
    with (
        closing(load_workbook(path, read_only=True, data_only=False, keep_links=False)) as raw,
        closing(load_workbook(path, read_only=True, data_only=True, keep_links=False)) as cached,
    ):
        for sheet in raw.worksheets:
            cached_sheet = cached[sheet.title]
            sheet.reset_dimensions()
            cached_sheet.reset_dimensions()
            cells = []
            for inputs, values in zip(sheet.iter_rows(), cached_sheet.iter_rows(), strict=True):
                for formula, value in zip(inputs, values, strict=True):
                    if formula.data_type == "f" and isinstance(formula.value, str):
                        cells.append({"address": formula.coordinate, "formula": formula.value, "cached_value": value.value})
            sheets.append({"name": sheet.title, "cells": cells})
    return sheets
