"""Run the local TabuLens browser workflow with Kakudo's prediction engine."""

import asyncio
from base64 import b64decode
from binascii import Error as Base64Error
import csv
import json
import os
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, ValidationError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from kakudo.mcp.contracts import Contract, SHORT_TEXT
from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import DocumentError, utf8_document
from kakudo.rfp.store import CaseError
from kakudo.tabulens.comparison import UtcOffset, WorkbookComparisonSource, prepare_comparison
from kakudo.tabulens.errors import AnalysisInputError
from kakudo.tabular_prediction import dependency_versions
from kakudo.tabular_prediction.contracts import PredictionSettings

EXAMPLE = ROOT / "examples" / "workflow-delay"
SAMPLE = EXAMPLE / "prediction-approval.csv"
SAMPLE_SETTINGS = EXAMPLE / "prediction-settings.json"


class SampleSource(Contract):
    kind: Literal["sample"]


class UploadedSource(Contract):
    kind: Literal["upload"]
    name: Annotated[str, Field(min_length=1, max_length=1024)]
    contents: str
    sheet_name: Annotated[SHORT_TEXT, StringConstraints(strip_whitespace=False)] | None = None
    utc_offset: UtcOffset | None = None


class InspectRequest(Contract):
    source: Annotated[SampleSource | UploadedSource, Field(discriminator="kind")]


class EvaluateRequest(Contract):
    source: Annotated[SampleSource | UploadedSource | WorkbookComparisonSource, Field(discriminator="kind")]
    settings: PredictionSettings


class BrowserError(ValueError):
    def __init__(self, message, status=422):
        super().__init__(message)
        self.status = status


DOCUMENT_ERRORS = {
    "invalid_utf8": "CSVをUTF-8で保存し直してください。",
    "document_is_empty": "ファイルにデータがありません。",
    "document_too_large": "表データが64 MiBを超えています。必要な列や行を含むファイルに分けてください。",
    "document_batch_too_large": "表データが64 MiBを超えています。必要な列や行を含むファイルに分けてください。",
    "invalid_spreadsheet": "Excelファイルを開けませんでした。.xlsx形式で保存し直してください。",
    "spreadsheet_expansion_too_large": "Excelファイルの展開サイズが64 MiBを超えています。対象シートをCSVに書き出してください。",
    "spreadsheet_sheet_not_found": "指定したシートが見つかりません。",
    "spreadsheet_sheet_is_not_table": "データがあるワークシートを選んでください。",
    "invalid_spreadsheet_header": "シートの1行目に重複や空欄のない列名を付けてください。",
    "spreadsheet_row_exceeds_header": "列名のない列に値があります。シートの1行目を確認してください。",
    "spreadsheet_snapshot_too_large": "変換後の表が64 MiBを超えています。対象シートを分けてください。",
}

VALIDATION_ERRORS = {
    "selection_from, test_from, and test_until must be in chronological order": "候補選定の開始、最終評価の開始、最終評価の終了を時系列順に指定してください。",
    "decision time and outcome time need distinct columns": "判断時刻と結果の確定時刻には別の列を指定してください。",
    "selection and test groups must be distinct": "候補選定と最終評価のグループは重複のないように指定してください。",
    "the outcome and its recording time need distinct columns": "結果とその確定時刻には別の列を指定してください。",
    "outcome columns cannot be used to identify, split, rank, or predict rows": "結果とその確定時刻の列は、結果側の指定欄に使ってください。",
    "the row identifier cannot be a feature": "行を識別する列を説明変数から外してください。",
}


def document_error(error):
    message = DOCUMENT_ERRORS.get(error.code, "表データを読み取れませんでした。")
    row = error.details.get("row")
    return f"{message}（{row}行目）" if row is not None and row != 1 else message


def input_error(issue):
    reason = issue["reason"]
    if reason == "invalid_csv_header":
        return "1行目に重複や空欄のない列名を付けてください。"
    if reason == "invalid_csv_row_width":
        return f"CSVの{issue['line']}行目の列数が1行目と異なります。"
    return f"CSVの{issue.get('line', 1)}行目付近を読み取れませんでした。"


def source_bytes(source: UploadedSource) -> bytes:
    if len(source.contents) > 4 * ((MAX_PAYLOAD_BYTES + 2) // 3):
        raise DocumentError("document_too_large")
    try:
        data = b64decode(source.contents, validate=True)
    except (Base64Error, ValueError) as error:
        raise BrowserError("ファイルの内容を読み取れませんでした。") from error
    if len(data) > MAX_PAYLOAD_BYTES:
        raise DocumentError("document_too_large")
    return data


def preview(document):
    from kakudo.tabular_prediction.table import InputRequired, table_records

    csv.field_size_limit(MAX_PAYLOAD_BYTES)
    rows = []
    count = 0
    try:
        headings, records = table_records(document.text)
        if len(headings) > 2000 or any(len(heading) > 160 for heading in headings):
            raise BrowserError("画面では列名は160文字まで、列数は2,000列まで扱えます。")
        for count, (_, row) in enumerate(records, 1):
            if count <= 6:
                values = [cell.strip() for cell in row[:12]]
                rows.append([value if len(value) <= 120 else value[:119] + "…" for value in values])
    except InputRequired as error:
        raise BrowserError(input_error(error.issue)) from error
    return {"headings": headings, "rows": rows, "row_count": count}


def score(document, settings, versions, *, expected_test_ids=None):
    from kakudo.tabular_prediction.evaluate import EvaluationFailed, evaluate

    csv.field_size_limit(MAX_PAYLOAD_BYTES)
    try:
        result = evaluate(document.text, settings, document.source, expected_test_ids=expected_test_ids)
    except EvaluationFailed as error:
        raise BrowserError("候補モデルを評価できませんでした。学習に使える行と入力列を確認してください。") from error
    if result["data"] is not None:
        result["data"]["summary"]["dependency_versions"] = versions
    return {"result": result, "source": {"name": document.label, "sha256": document.sha256, **document.source},
            "settings": settings.model_dump(mode="json")}


def read_workbook(source, data, settings, versions):
    from kakudo.tabular_prediction.spreadsheet import snapshot_sheet, worksheet_names

    with TemporaryDirectory(prefix="kakudo-tabulens-") as directory:
        workbook = Path(directory) / "source.xlsx"
        target = Path(directory) / "table.csv"
        workbook.write_bytes(data)
        sheets = worksheet_names(workbook) if settings is None else []
        sheet = source.sheet_name
        if sheet is None:
            if not sheets:
                raise BrowserError("Excelのワークシートを選んでください。")
            sheet = sheets[0]
        selection = {"name": source.name, "sheets": sheets, "sheet_name": sheet}
        try:
            issues = snapshot_sheet(workbook, target, sheet, MAX_PAYLOAD_BYTES, source.utc_offset)
            origin = {"sheet_name": sheet, "utc_offset": source.utc_offset, **issues}
            document = utf8_document(source.name, target.read_bytes(), origin, MAX_PAYLOAD_BYTES)
            if settings is not None:
                return score(document, settings, versions)
            return {**selection, "table": preview(document)}
        except (DocumentError, BrowserError) as error:
            if settings is not None:
                raise
            message = document_error(error) if isinstance(error, DocumentError) else str(error)
            return {**selection, "table": None, "notice": message}


def read_uploaded_table(action, raw):
    versions = dependency_versions()
    request_type = EvaluateRequest if action == "evaluate" else InspectRequest
    request = request_type.model_validate_json(raw)
    settings = request.settings if isinstance(request, EvaluateRequest) else None
    source = request.source
    if any(versions[name] is None for name in ("pandas", "scikit-learn")):
        raise BrowserError("予測検証を使うには、KakudoのPython環境に prediction extra を追加してください。", 503)
    if isinstance(source, WorkbookComparisonSource):
        csv.field_size_limit(MAX_PAYLOAD_BYTES)
        try:
            document, expected_test_ids = prepare_comparison(source, settings)
        except ModuleNotFoundError as error:
            if error.name != "openpyxl":
                raise
            raise BrowserError("Excelを読むには、KakudoのPython環境に prediction extra を追加してください。", 503) from error
        return score(document, settings, versions, expected_test_ids=expected_test_ids)
    if isinstance(source, SampleSource):
        document = utf8_document(SAMPLE.name, SAMPLE.read_bytes(), {}, MAX_PAYLOAD_BYTES)
        if settings is None:
            return {"name": SAMPLE.name, "table": preview(document), "settings": json.loads(SAMPLE_SETTINGS.read_bytes())}
    elif source.name.lower().endswith(".csv"):
        document = utf8_document(source.name, source_bytes(source), {}, MAX_PAYLOAD_BYTES)
    elif source.name.lower().endswith(".xlsx"):
        if versions["openpyxl"] is None:
            raise BrowserError("Excelを読むには、KakudoのPython環境に prediction extra を追加してください。", 503)
        return read_workbook(source, source_bytes(source), settings, versions)
    else:
        raise BrowserError("UTF-8のCSVまたはExcel（.xlsx）を選んでください。")
    if settings is not None:
        return score(document, settings, versions)
    return {"name": document.label, "table": preview(document)}


async def run_case(action, raw):
    from kakudo.tabulens.case_comparison import CaseComparisonError, CaseRunRequest, CaseViewRequest, case_failure, open_case

    # A disconnected browser can terminate this worker while a saved check is running.
    # Let the existing service release its claim and stop its subprocess on cancellation.
    loop = asyncio.get_running_loop()
    if os.name != "nt":
        loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    request = (CaseRunRequest if action == "run-case" else CaseViewRequest).model_validate_json(raw)
    try:
        return await open_case(request)
    except CaseComparisonError as error:
        raise BrowserError(str(error), error.status) from error
    except CaseError as error:
        failure = case_failure(error.result)
        raise BrowserError(str(failure), failure.status) from error
    except ModuleNotFoundError as error:
        raise BrowserError("案件を開くには、Kakudo の追加機能 mcp が必要です。", 503) from error


def main(action, raw):
    try:
        if action in {"case", "run-case"}:
            result = asyncio.run(run_case(action, raw))
        else:
            result = read_uploaded_table(action, raw)
        return {"result": result}
    except BrowserError as error:
        return {"error": str(error), "status": error.status}
    except AnalysisInputError as error:
        return {"error": str(error), "status": 422}
    except DocumentError as error:
        return {"error": document_error(error), "status": 422}
    except ValidationError as error:
        issue = error.errors(include_input=False)[0]
        input_error = issue.get("ctx", {}).get("error")
        if isinstance(input_error, AnalysisInputError):
            return {"error": str(input_error), "status": 422}
        field = ".".join(map(str, issue["loc"]))
        reason = issue["msg"].removeprefix("Value error, ")
        message = VALIDATION_ERRORS.get(reason, f"入力や検証条件を確認してください（{field or '設定'}）。")
        return {"error": message, "status": 422}


if __name__ == "__main__":
    result = main(sys.argv[1], sys.stdin.buffer.read())
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8"))
