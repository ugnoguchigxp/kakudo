"""Use the existing local worker protocol for snapshots and assessments."""

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from kakudo.mcp.contracts import ToolFailure
from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import DocumentError, import_document, import_documents, read_registered_file, utf8_document
from kakudo.tabular_prediction.contracts import PredictionSettings

from .contracts import SpreadsheetDocument

PREDICTION_SECONDS = 100


class PredictionUnavailable(Exception):
    def __init__(self, reason: str, **details):
        super().__init__(reason)
        self.details = {"reason": reason, **details}


class PredictionWorker:
    def __init__(self, run_worker):
        self.run_worker = run_worker
        self.slot = asyncio.Semaphore(1)

    @asynccontextmanager
    async def reserve_prediction(self):
        try:
            async with asyncio.timeout(PREDICTION_SECONDS), self.slot:
                yield
        except TimeoutError as error:
            raise PredictionUnavailable("prediction_timed_out") from error

    @staticmethod
    def _write_request(path, payload):
        path.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")

    @staticmethod
    def _read_result(operation, path):
        try:
            with path.open("rb") as file:
                contents = file.read(MAX_PAYLOAD_BYTES + 1)
            if len(contents) > MAX_PAYLOAD_BYTES:
                raise PredictionUnavailable(f"{operation}_result_too_large")
            result = json.loads(contents)
        except (OSError, ValueError) as error:
            raise PredictionUnavailable(f"{operation}_worker_failed", detail="invalid_result") from error
        if not isinstance(result, dict):
            raise PredictionUnavailable(f"{operation}_worker_failed", detail="invalid_result")
        return result

    async def _run(self, operation, workspace, payload):
        request_path = workspace / "request.json"
        result_path = workspace / "result.json"
        await asyncio.to_thread(self._write_request, request_path, payload)
        try:
            receipt = await self.run_worker([sys.executable, "-m", "kakudo.tabular_prediction.worker", operation],
                                            {"request": str(request_path), "result": str(result_path)}, PREDICTION_SECONDS)
        except ToolFailure as error:
            raise PredictionUnavailable(f"{operation}_worker_failed", detail=str(error)) from error
        result = receipt if "failure" in receipt else await asyncio.to_thread(self._read_result, operation, result_path)
        if "failure" in result:
            raise PredictionUnavailable(result["failure"], **{key: value for key, value in result.items() if key != "failure"})
        return result

    async def evaluate(self, check, table):
        with TemporaryDirectory(prefix="kakudo-prediction-") as directory:
            workspace = Path(directory)
            snapshot = workspace / "table.csv"
            await asyncio.to_thread(snapshot.write_text, table["text"], encoding="utf-8", newline="")
            source = table.get("source", {})
            return await self._run("prediction", workspace, {
                "snapshot": str(snapshot),
                "settings": check.model_dump(mode="json", include=set(PredictionSettings.model_fields)),
                "source_issues": {key: source.get(key, {}) for key in ("uncached_formulas", "cell_errors")},
            })

    async def import_sources(self, sources, roots):
        if not any(isinstance(source, SpreadsheetDocument) for source in sources):
            return await asyncio.to_thread(import_documents, sources, roots)

        documents = []
        remaining = MAX_PAYLOAD_BYTES
        try:
            async with asyncio.timeout(PREDICTION_SECONDS):
                for source in sources:
                    if isinstance(source, SpreadsheetDocument):
                        document = await self._import_sheet(source, roots, remaining)
                    else:
                        document = await asyncio.to_thread(import_document, source, roots, remaining=remaining)
                    documents.append(document)
                    remaining -= document.byte_count
        except TimeoutError as error:
            raise PredictionUnavailable("spreadsheet_timed_out") from error
        return documents

    async def _import_sheet(self, source, roots, remaining):
        if Path(source.relative_path).suffix.lower() != ".xlsx":
            raise DocumentError("spreadsheet_requires_xlsx")
        workbook = await asyncio.to_thread(read_registered_file, source, roots, remaining)
        with TemporaryDirectory(prefix="kakudo-spreadsheet-") as directory:
            workspace = Path(directory)
            snapshot = workspace / "source.xlsx"
            target = workspace / "sheet.csv"
            async with self.slot:
                await asyncio.to_thread(snapshot.write_bytes, workbook)
                result = await self._run("spreadsheet", workspace, {
                    "snapshot": str(snapshot), "target": str(target), "sheet_name": source.sheet_name,
                    "remaining": remaining, "utc_offset": source.utc_offset,
                })
            if "document_error" in result:
                raise DocumentError(result["document_error"], **result.get("details", {}))
            with target.open("rb") as file:
                normalized = file.read(remaining + 1)
        origin = {"kind": "spreadsheet", "import_root_id": source.import_root_id,
                  "relative_path": source.relative_path, "original_sha256": source.sha256,
                  "sheet_name": source.sheet_name, "utc_offset": source.utc_offset, **result}
        return utf8_document(source.label, normalized, origin, remaining)
