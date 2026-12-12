"""Run a prediction on a private snapshot supplied by the case service."""

import csv
import json
from pathlib import Path
import sys

from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import DocumentError

from . import dependency_versions
from .contracts import PredictionSettings


def _evaluate(request):
    versions = dependency_versions()
    missing = [name for name in ("pandas", "scikit-learn") if versions[name] is None]
    if missing:
        return {"failure": "prediction_dependencies_missing", "dependencies": missing}
    from .evaluate import EvaluationFailed, evaluate

    settings = PredictionSettings.model_validate_json(json.dumps(request["settings"], allow_nan=False))
    csv.field_size_limit(MAX_PAYLOAD_BYTES)
    with Path(request["snapshot"]).open(encoding="utf-8", newline="") as source:
        text = source.read()
    try:
        result = evaluate(text, settings, request.get("source_issues"))
    except EvaluationFailed as error:
        return {"failure": str(error)}
    if result["data"] is not None:
        result["data"]["summary"]["dependency_versions"] = versions
    return result


def _spreadsheet(request):
    if dependency_versions()["openpyxl"] is None:
        return {"failure": "prediction_dependencies_missing", "dependencies": ["openpyxl"]}
    from .spreadsheet import snapshot_sheet

    try:
        return snapshot_sheet(Path(request["snapshot"]), Path(request["target"]), request["sheet_name"],
                              request["remaining"], request["utc_offset"])
    except DocumentError as error:
        return {"document_error": error.code, "details": error.details}


def _write_result(path: Path, result: dict) -> bool:
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    remaining = MAX_PAYLOAD_BYTES
    with path.open("wb") as target:
        for chunk in encoder.iterencode(result):
            data = chunk.encode()
            if len(data) > remaining:
                return False
            target.write(data)
            remaining -= len(data)
    return True


def main(operation):
    paths = json.load(sys.stdin)
    request = json.loads(Path(paths["request"]).read_bytes())
    action = {"prediction": _evaluate, "spreadsheet": _spreadsheet}[operation]
    if not _write_result(Path(paths["result"]), action(request)):
        print(json.dumps({"failure": f"{operation}_result_too_large"}))
        return
    print("{}")


if __name__ == "__main__":
    main(sys.argv[1])
