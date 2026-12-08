"""Stdio interface to the production reconciliation engine."""

import json
from pathlib import Path
import sys


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from kakudo.reconciliation.intake import prepare, prepare_api
from kakudo.reconciliation.models import InputFile
from kakudo.reconciliation.report import exceptions_csv, preflight, read_previous, reconcile


SAMPLE = Path(__file__).resolve().parent / "sample"


def upload(request: dict, field: str, *, optional: bool = False) -> InputFile | None:
    value = request.get(field)
    if value is None and optional:
        return None
    if not isinstance(value, dict) or not isinstance(value.get("name"), str) or not isinstance(value.get("text"), str):
        raise ValueError(f"{field} のファイルを指定してください。")
    name = value["name"].strip()
    if not name or len(name) > 255 or any(char in name for char in ("/", "\\", "\x00", "\n", "\r")):
        raise ValueError(f"{field} のファイル名を確認してください。")
    return InputFile(name, value["text"])


def handle(action: str, request: dict) -> dict:
    if not isinstance(request, dict):
        raise ValueError("入力ファイルを確認してください。")
    if action == "sample":
        data = prepare(*(InputFile.read(SAMPLE / name) for name in ("profile.yaml", "erp.csv", "mes.csv", "trace.csv")))
        previous = None
    elif action == "api-run":
        data = prepare_api(request.get("profile"), request.get("extracts"))
        previous = request.get("previous")
    else:
        data = prepare(upload(request, "profile"), upload(request, "erp"), upload(request, "mes"),
                       upload(request, "trace", optional=True))
        if action == "preflight":
            return preflight(data)
        previous = read_previous(upload(request, "previous", optional=True))
    report = reconcile(data, previous)
    return {"report": report, "csv": exceptions_csv(report)}


if __name__ == "__main__":
    try:
        print(json.dumps({"result": handle(sys.argv[1], json.load(sys.stdin))}, ensure_ascii=False, allow_nan=False))
    except (OSError, OverflowError, ValueError) as error:
        print(json.dumps({"error": str(error), "status": 422}, ensure_ascii=False))
