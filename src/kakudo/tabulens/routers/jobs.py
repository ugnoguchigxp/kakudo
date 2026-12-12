from __future__ import annotations

import math
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from fastapi import APIRouter, HTTPException, Response

from kakudo.tabulens.errors import analysis_error_message
from kakudo.tabulens.paths import RESULT_DIR
from kakudo.tabulens.models.schemas import BoundarySnapshot, JobRequest, JobResponse, ResourceId
from kakudo.tabulens.services.job_store import (
    job_artifact_path, load_job_state, read_frame, save_frame, save_job_state,
)
from kakudo.tabulens.services.exploration_store import load_exploration_result
from kakudo.tabulens.services.export import write_result_workbook
from kakudo.tabulens.services.ml.boundary import build_boundary_snapshot
from kakudo.tabulens.services.ml.classifier import run_analysis
from kakudo.tabulens.services.workbook_loader import dataframe_records, require_sheet

router = APIRouter()

@router.post("/run", response_model=JobResponse)
async def create_job(request: JobRequest):
    try:
        source_df = require_sheet(request.workbook_id, request.sheet_name, request.source_rows)
        result_df, metadata = run_analysis(
            source_df,
            request.mapping.feature_columns,
            request.mapping.label_column,
            algorithm=request.algorithm,
            preprocessing=request.preprocessing.model_dump(),
            run_cleansing=request.run_cleansing,
            run_feature_selection=request.run_feature_selection,
            run_ml=request.run_ml,
        )

        job_id = str(uuid.uuid4())
        table_path = job_artifact_path(job_id, "current", "json")
        save_frame(table_path, result_df)
        source_path = job_artifact_path(job_id, "source", "json")
        save_frame(source_path, source_df)
        safe_metadata = _to_json_safe(metadata)

        state = {
            "job_id": job_id,
            "status": "completed",
            "workbook_id": request.workbook_id,
            "sheet_name": request.sheet_name,
            "source_path": str(source_path),
            "request": request.model_dump(mode="json", exclude={"source_rows"}),
            "metadata": safe_metadata,
            "result_path": str(table_path),
            "exploration": load_exploration_result(request.workbook_id, request.sheet_name, request.source_rows),
        }
        save_job_state(state)
        return JobResponse(job_id=job_id, status="completed", metadata=safe_metadata)
    except ValueError as error:
        raise HTTPException(422, analysis_error_message(error, "前処理を実行できませんでした。列と設定を確認してください。")) from error


@router.get("/{job_id}")
async def get_job(job_id: ResourceId):
    state = _get_job_state(job_id)
    return {
        "job_id": job_id,
        "status": state.get("status", "completed"),
        "metadata": state.get("metadata", {}),
    }


@router.get("/{job_id}/rows")
async def get_job_rows(job_id: ResourceId):
    state = _get_job_state(job_id)
    result_path = _resolve_result_path(state)
    if result_path is None or not result_path.exists():
        raise HTTPException(status_code=404, detail="前処理の実行記録が見つかりません。")
    return dataframe_records(read_frame(result_path))


@router.get("/{job_id}/boundary", response_model=BoundarySnapshot)
async def get_job_boundary(job_id: ResourceId):
    state = _get_job_state(job_id)
    request_payload = state.get("request", {})
    try:
        request = JobRequest.model_validate(request_payload)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="保存された分析条件を読み込めませんでした。前処理をやり直してください。") from exc
    source_df = read_frame(Path(state["source_path"]))
    result_path = _resolve_result_path(state)
    if result_path is None:
        raise HTTPException(404, "前処理の結果が見つかりません。")
    result_df = read_frame(result_path)
    try:
        snapshot = build_boundary_snapshot(
            job_id=str(state.get("job_id", job_id)),
            source_df=source_df,
            result_df=result_df,
            request=request,
        )
        return snapshot
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=analysis_error_message(exc, "境界グラフを作成できませんでした。説明変数と目的列を確認してください。")) from exc


@router.get("/{job_id}/export.xlsx")
async def export_job(job_id: ResourceId):
    state = _get_job_state(job_id)
    path = _resolve_result_path(state)
    if path is None:
        raise HTTPException(404, "前処理の結果が見つかりません。")
    workbook_id, sheet_name = state["workbook_id"], state["sheet_name"]
    with TemporaryDirectory() as directory:
        export_path = Path(directory) / "analysis.xlsx"
        write_result_workbook(export_path, read_frame(path), workbook_id, sheet_name, state.get("exploration"))
        return Response(export_path.read_bytes(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": f'attachment; filename="{job_id}-analysis.xlsx"'})


def _get_job_state(job_id: str) -> dict[str, Any]:
    state = load_job_state(job_id)
    if state is None or "workflow_id" in state:
        raise HTTPException(status_code=404, detail="前処理の実行記録が見つかりません。")
    return state


def _resolve_result_path(state: dict[str, Any]) -> Path | None:
    result_path = state.get("result_path")
    if isinstance(result_path, str):
        path = Path(result_path)
        if path.exists():
            return path
    job_id = str(state["job_id"])
    fallback = RESULT_DIR / job_id / "current.csv"
    if fallback.exists():
        state["result_path"] = str(fallback)
        return fallback
    return None


def _to_json_safe(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(key): _to_json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_to_json_safe(item) for item in value]
    if hasattr(value, "item"):
        try:
            return _to_json_safe(value.item())
        except Exception:
            return str(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)
