from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import joblib
import pandas as pd

from kakudo.tabulens.paths import RESULT_DIR
from kakudo.tabulens.files import save_json


def job_directory(job_id: str) -> Path:
    return RESULT_DIR / job_id


def job_state_path(job_id: str) -> Path:
    return job_directory(job_id) / "state.json"


def job_artifact_path(job_id: str, name: str, suffix: str) -> Path:
    return job_directory(job_id) / f"{name}.{suffix}"


def save_job_state(state: dict[str, Any]) -> None:
    job_id = str(state["job_id"])
    save_json(job_state_path(job_id), _to_jsonable(state))


def load_job_state(job_id: str) -> dict[str, Any] | None:
    state_file = job_state_path(job_id)
    if state_file.exists():
        return json.loads(state_file.read_text(encoding="utf-8"))

    legacy_csv = RESULT_DIR / f"{job_id}.csv"
    legacy_xlsx = RESULT_DIR / f"{job_id}.xlsx"
    if legacy_csv.exists() or legacy_xlsx.exists():
        return {
            "job_id": job_id,
            "status": "completed",
            "result_path": str(legacy_csv if legacy_csv.exists() else legacy_xlsx),
            "result_xlsx_path": str(legacy_xlsx) if legacy_xlsx.exists() else None,
            "metadata": {},
        }
    return None


def save_frame(path: Path, table: pd.DataFrame) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    table.reset_index(drop=True).to_json(path, orient="table", date_format="iso", date_unit="ns", force_ascii=False,
                                         index=False, double_precision=15)


def read_frame(path: Path) -> pd.DataFrame:
    if path.suffix == ".json":
        return pd.read_json(path, orient="table", precise_float=True)
    return pd.read_csv(path)


def save_model_artifacts(job_id: str, artifacts: dict[str, Any], name: str = "model_artifacts") -> Path:
    path = job_artifact_path(job_id, name, "joblib")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    joblib.dump(artifacts, path)
    return path


def load_model_artifacts(job_id: str, name: str = "model_artifacts") -> dict[str, Any] | None:
    path = job_artifact_path(job_id, name, "joblib")
    if not path.exists():
        return None
    payload = joblib.load(path)
    if isinstance(payload, dict):
        return payload
    return None


def _to_jsonable(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(key): _to_jsonable(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_to_jsonable(item) for item in value]
    if isinstance(value, tuple):
        return [_to_jsonable(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    if hasattr(value, "model_dump"):
        try:
            return _to_jsonable(value.model_dump(mode="json"))
        except TypeError:
            return _to_jsonable(value.model_dump())
    if hasattr(value, "value") and type(value).__name__ != "str":
        try:
            return value.value
        except Exception:
            return str(value)
    if isinstance(value, float) and not pd.notna(value):
        return None
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)
