from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from kakudo.tabulens.errors import analysis_error_message
from kakudo.tabulens.paths import RESULT_DIR
from kakudo.tabulens.models.schemas import (
    BoundarySnapshot,
    ModelWorkflowRequest,
    ModelWorkflowResponse, ResourceId,
    WorkflowPredictItem,
    WorkflowPredictRequest,
    WorkflowPredictResponse,
    WorkflowMetrics,
    WorkflowRowsResponse,
)
from kakudo.tabulens.services.exploration_store import load_exploration_result
from kakudo.tabulens.services.export import write_result_workbook
from kakudo.tabulens.services.job_store import (
    job_artifact_path,
    load_job_state,
    load_model_artifacts,
    read_frame,
    save_frame,
    save_job_state,
    save_model_artifacts,
)
from kakudo.tabulens.services.ml.boundary import build_boundary_snapshot
from kakudo.tabulens.services.ml.model_workflows import run_model_workflow
from kakudo.tabulens.services.workbook_loader import dataframe_records

router = APIRouter()


@router.post("/run", response_model=ModelWorkflowResponse)
async def run_workflow(request: ModelWorkflowRequest):
    try:
        if not request.source_job_id:
            raise HTTPException(status_code=400, detail="モデル学習の前に前処理を実行してください。")
        source_df, source_metadata, exploration_result, request = _load_workflow_source(request)
        workflow_id = str(uuid.uuid4())
        workflow_result = run_model_workflow(source_df, request, workflow_id)
        workflow_result.metadata.update(source_metadata)
        artifact_path = None
        if workflow_result.model_artifacts is not None:
            artifact_path = save_model_artifacts(workflow_id, workflow_result.model_artifacts)

        table_path = job_artifact_path(workflow_id, "results", "json")
        save_frame(table_path, workflow_result.result_df)
        source_path = job_artifact_path(workflow_id, "source", "json")
        save_frame(source_path, source_df)
        export_path = job_artifact_path(workflow_id, "workflow_export", "xlsx")
        write_result_workbook(export_path, workflow_result.result_df, request.workbook_id, request.sheet_name,
                              exploration_result, workflow_result.metrics)

        state = {
            "job_id": workflow_id,
            "workflow_id": workflow_id,
            "status": "completed",
            "workbook_id": request.workbook_id,
            "sheet_name": request.sheet_name,
            "source_job_id": request.source_job_id,
            "source_kind": source_metadata.get("source_kind", "workbook"),
            "use_case": request.use_case.value,
            "source_path": str(source_path),
            "request": request.model_dump(mode="json", exclude={"source_rows"}),
            "metadata": workflow_result.metadata,
            "metrics": workflow_result.metrics,
            "exploration_available": exploration_result is not None,
            "result_path": str(table_path),
            "export_xlsx_path": str(export_path),
            "model_artifact_path": str(artifact_path) if artifact_path else None,
        }
        save_job_state(state)

        return ModelWorkflowResponse(
            workflow_id=workflow_id,
            status="completed",
            use_case=request.use_case,
            rows=dataframe_records(workflow_result.result_df),
            metrics=WorkflowMetrics(values=workflow_result.metrics),
            metadata=workflow_result.metadata,
        )
    except HTTPException:
        raise
    except ValueError as error:
        raise HTTPException(422, analysis_error_message(error, "学習を実行できませんでした。データの件数、列、学習条件を確認してください。")) from error


@router.get("/{workflow_id}", response_model=ModelWorkflowResponse)
async def get_workflow(workflow_id: ResourceId):
    state = _get_workflow_state(workflow_id)
    result_df = read_frame(_resolve_result_path(state))
    return ModelWorkflowResponse(
        workflow_id=workflow_id,
        status=state.get("status", "completed"),
        use_case=state.get("use_case", "classification"),
        rows=dataframe_records(result_df),
        metrics=WorkflowMetrics(values=state.get("metrics", {})),
        metadata=state.get("metadata", {}),
    )


@router.get("/{workflow_id}/rows", response_model=WorkflowRowsResponse)
async def get_workflow_rows(workflow_id: ResourceId):
    state = _get_workflow_state(workflow_id)
    result_df = read_frame(_resolve_result_path(state))
    return WorkflowRowsResponse(workflow_id=workflow_id, rows=dataframe_records(result_df))


@router.get("/{workflow_id}/metrics", response_model=WorkflowMetrics)
async def get_workflow_metrics(workflow_id: ResourceId):
    state = _get_workflow_state(workflow_id)
    return WorkflowMetrics(values=state.get("metrics", {}))


@router.get("/{workflow_id}/boundary", response_model=BoundarySnapshot)
async def get_workflow_boundary(workflow_id: ResourceId):
    state = _get_workflow_state(workflow_id)
    request = ModelWorkflowRequest.model_validate(state["request"])
    if request.use_case.value not in {"classification", "clustering"}:
        raise HTTPException(status_code=400, detail="境界グラフには、分類またはクラスタリングの結果が必要です。")

    source_df = read_frame(Path(state["source_path"]))
    result_df = read_frame(_resolve_result_path(state))
    feature_columns = [column for column in request.mapping.feature_columns if column and column != request.mapping.label_column]
    if len(feature_columns) < 2:
        raise HTTPException(status_code=400, detail="境界グラフを表示するには説明変数を2列以上選んでください。")
    if request.use_case.value == "classification" and not request.mapping.label_column:
        raise HTTPException(status_code=400, detail="境界グラフを表示するには目的列を指定してください。")
    try:
        snapshot = build_boundary_snapshot(
            job_id=workflow_id,
            source_df=source_df,
            result_df=result_df,
            request=request,
        )
        return snapshot
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=analysis_error_message(exc, "境界グラフを作成できませんでした。説明変数と目的列を確認してください。")) from exc


@router.get("/{workflow_id}/export.xlsx")
async def export_workflow(workflow_id: ResourceId):
    state = _get_workflow_state(workflow_id)
    export_path = state.get("export_xlsx_path")
    if not export_path:
        raise HTTPException(status_code=404, detail="Excel に出力する学習結果が見つかりません。")
    path = Path(str(export_path))
    if not path.exists():
        raise HTTPException(status_code=404, detail="Excel に出力する学習結果が見つかりません。")
    return FileResponse(
        path,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename=f"{workflow_id}-workflow.xlsx",
    )


@router.post("/{workflow_id}/predict", response_model=WorkflowPredictResponse)
async def predict_workflow(workflow_id: ResourceId, request: WorkflowPredictRequest):
    state = _get_workflow_state(workflow_id)
    if not request.rows:
        return WorkflowPredictResponse(workflow_id=workflow_id, predictions=[], metadata={})

    artifacts = load_model_artifacts(workflow_id)
    if artifacts is None:
        raise HTTPException(status_code=409, detail="この分析の学習済みモデルがありません。")

    feature_columns = artifacts.get("feature_columns") or []
    if not isinstance(feature_columns, list) or len(feature_columns) == 0:
        raise HTTPException(status_code=409, detail="学習済みモデルに説明変数の記録がありません。")

    input_df = pd.DataFrame(request.rows)
    missing_columns = [column for column in feature_columns if column not in input_df.columns]
    if missing_columns:
        raise HTTPException(status_code=400, detail=f"予測に必要な説明変数がありません（{'、'.join(missing_columns)}）。")

    preprocessor = artifacts.get("preprocessor")
    model = artifacts.get("model")
    if preprocessor is None or model is None:
        raise HTTPException(status_code=409, detail="学習済みモデルまたは前処理の記録が見つかりません。")

    transformed = preprocessor.transform(input_df[feature_columns].copy())
    predicted = model.predict(transformed)
    confidence: np.ndarray | None = None
    if hasattr(model, "predict_proba"):
        confidence = np.max(model.predict_proba(transformed), axis=1)

    predictions: list[WorkflowPredictItem] = []
    for index, value in enumerate(predicted):
        score = float(confidence[index]) if confidence is not None else None
        predictions.append(WorkflowPredictItem(value=value.item() if hasattr(value, "item") else value, confidence=score))

    return WorkflowPredictResponse(
        workflow_id=workflow_id,
        predictions=predictions,
        metadata={
            "task_type": artifacts.get("task_type"),
            "feature_columns": feature_columns,
            "algorithm": artifacts.get("algorithm"),
            "source_workbook_id": state.get("workbook_id"),
        },
    )


def _load_workflow_source(request: ModelWorkflowRequest):
    # run_workflow rejects a request without source_job_id before calling this.
    assert request.source_job_id is not None
    state = load_job_state(request.source_job_id)
    if state is None or "workflow_id" in state:
        raise HTTPException(404, "前処理の結果が見つかりません。前処理をやり直してください。")
    if state.get("workbook_id") != request.workbook_id or state.get("sheet_name") != request.sheet_name:
        raise HTTPException(409, "選んだブックまたはシートの前処理を実行してください。")
    result_path = Path(state["result_path"])
    if not result_path.is_file():
        raise HTTPException(404, "前処理の結果が見つかりません。前処理をやり直してください。")

    if request.source_rows is None:
        source = read_frame(result_path)
        exploration = state.get("exploration")
    else:
        source = pd.DataFrame.from_records(request.source_rows)
        exploration = load_exploration_result(request.workbook_id, request.sheet_name, request.source_rows)
    mapping = request.mapping.model_copy(deep=True)
    mapping.feature_columns = [name for name in mapping.feature_columns if name in source.columns]
    if mapping.label_column not in source.columns:
        mapping.label_column = None
    resolved = request.model_copy(update={"mapping": mapping})
    return source, {"source_kind": "prepare_job", "source_job_id": request.source_job_id}, exploration, resolved


def _get_workflow_state(workflow_id: str) -> dict[str, Any]:
    state = load_job_state(workflow_id)
    if state is None or "workflow_id" not in state:
        raise HTTPException(status_code=404, detail="学習の実行記録が見つかりません。")
    return state


def _resolve_result_path(state: dict[str, Any]) -> Path:
    result_path = state.get("result_path")
    if isinstance(result_path, str) and Path(result_path).exists():
        return Path(result_path)
    fallback = RESULT_DIR / str(state["workflow_id"]) / "results.csv"
    if fallback.exists():
        state["result_path"] = str(fallback)
        return fallback
    raise HTTPException(status_code=404, detail="学習結果が見つかりません。")
