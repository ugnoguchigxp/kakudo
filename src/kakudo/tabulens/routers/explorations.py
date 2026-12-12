from __future__ import annotations

from fastapi import APIRouter, HTTPException

from kakudo.tabulens.errors import analysis_error_message
from kakudo.tabulens.models.schemas import ExplorationRequest, ExplorationResponse
from kakudo.tabulens.services.exploration_store import save_exploration_result
from kakudo.tabulens.services.exploration import run_exploration
from kakudo.tabulens.services.workbook_loader import require_sheet

router = APIRouter()


@router.post("/run", response_model=ExplorationResponse)
async def run_exploration_api(request: ExplorationRequest):
    try:
        df = require_sheet(request.workbook_id, request.sheet_name, request.source_rows)
        data_profile, target_feasibility, model_sweep, evaluation = run_exploration(df, request)
        response = ExplorationResponse(
            workbook_id=request.workbook_id,
            sheet_name=request.sheet_name,
            data_profile=data_profile,
            target_feasibility=target_feasibility,
            model_sweep=model_sweep,
            evaluation=evaluation,
        )
        save_exploration_result(
            workbook_id=request.workbook_id,
            sheet_name=request.sheet_name,
            payload=response.model_dump(mode="json"),
            source_rows=request.source_rows,
        )
        return response
    except HTTPException:
        raise
    except ValueError as error:
        raise HTTPException(422, analysis_error_message(error, "探索を実行できませんでした。目的列と説明変数を確認してください。")) from error
