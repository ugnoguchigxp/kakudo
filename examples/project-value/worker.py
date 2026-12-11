"""JSON and NDJSON entry points used by the local demo server."""

import asyncio
import json
import os
from pathlib import Path
import signal
import sqlite3
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from pydantic import TypeAdapter, ValidationError

from kakudo.project_files import inspect_root
from kakudo.project_store import NotFound, StoreError, open_store
from kakudo.project_value import EVALUATION_KIND, EVALUATION_VERSION, IMPROVEMENTS_VERSION
from kakudo.project_value.codex import CodexRunner, select_judge, status
from kakudo.project_value.contracts import Axes, Evaluation, Improvements, JudgeSelection, Profile
from kakudo.project_value.service import JudgeError, evaluate, improvements
from kakudo.project_value.source import SourceError


def send(message):
    print(json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")), flush=True)


def comparison_base(request):
    if request.get("baseline_artifact_id") is None:
        return None
    if not request.get("project_id"):
        raise JudgeError("比較する評価のプロジェクトを確認できません。フォルダを選び直してください。")
    try:
        with open_store() as store:
            artifact = store.get_artifact(str(UUID(request["baseline_artifact_id"])))
        if artifact["project_id"] != request["project_id"] or artifact["kind"] != EVALUATION_KIND:
            raise JudgeError("同じプロジェクトの保存済み評価を比較元に選んでください。")
        return Evaluation.model_validate(artifact["payload"])
    except (NotFound, ValidationError) as error:
        raise JudgeError("比較元の評価を開けませんでした。別の評価を選んでください。") from error


async def handle(action, request):
    if action == "status":
        return status()
    if action == "inspect":
        return inspect_root(request["path"])
    if action == "read":
        schema = {EVALUATION_VERSION: Evaluation, IMPROVEMENTS_VERSION: Improvements}[request["schema_version"]]
        return schema.model_validate(request).model_dump(mode="json")
    if action == "evaluate":
        result = await evaluate(
            request["root"]["path"], Profile.model_validate(request["profile"]),
            select_judge(JudgeSelection.model_validate(request.get("judge", {}))), CodexRunner(),
            identity=request["root"]["identity"], previous=comparison_base(request),
            activity=lambda event: send({"type": "activity", "activity": event.model_dump(mode="json")}),
        )
    elif action == "improvements":
        result = await improvements(
            Evaluation.model_validate(request["evaluation"]), TypeAdapter(Axes).validate_python(request["dimension_keys"]),
            select_judge(JudgeSelection.model_validate(request.get("judge", {}))), CodexRunner(),
        )
    else:
        raise ValueError("Unknown action")
    return result.model_dump(mode="json")


async def serve(action, request):
    task = asyncio.current_task()
    if os.name == "posix":
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        result = await handle(action, request)
        send({"type": "result", "result": result} if action == "evaluate" else {"result": result})
    except asyncio.CancelledError:
        return
    except (JudgeError, SourceError) as error:
        reject(action, str(error), 422)
    except (StoreError, sqlite3.Error):
        reject(action, "プロジェクトの評価記録を読み込めませんでした。", 503)
    except (KeyError, OSError, ValueError, TypeError):
        reject(action, "評価条件または選択したフォルダを確認してください。", 400)


def reject(action, message, status_code):
    if action == "evaluate":
        send({"type": "error", "message": message})
    else:
        send({"error": message, "status": status_code})


if __name__ == "__main__":
    try:
        asyncio.run(serve(sys.argv[1], json.load(sys.stdin)))
    except BrokenPipeError:
        pass
