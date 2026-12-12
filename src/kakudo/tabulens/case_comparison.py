"""Open and record a registered problem prediction in the TabuLens workbook."""

import asyncio
from dataclasses import replace
from functools import partial
from importlib.metadata import version
import os
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory
from typing import cast

from kakudo.mcp.contracts import Contract
from kakudo.problem.contracts import CheckEditedPrediction, CheckProblem, PredictionCheck, ReadProblem
from kakudo.problem.service import ProblemService, ProblemStore
from kakudo.project_store import open_store
from kakudo.rfp.contracts import LocalId, RecordId

from .comparison import ComparisonSheet, SheetEdits, WorkbookComparisonSource, prepare_comparison
from .errors import AnalysisInputError
from .models.schemas import WorkbookUploadResponse
from .paths import CASE_TABLE_DIR


class CaseViewRequest(Contract):
    case_id: RecordId
    check_id: LocalId | None = None
    execution_id: RecordId | None = None
    include_workbook: bool = False


class CaseRunRequest(CheckProblem):
    include_workbook: bool = False


class CaseEditRequest(CheckProblem):
    document_version_id: RecordId
    edits: SheetEdits


class CaseComparisonError(AnalysisInputError):
    def __init__(self, message, status=422):
        super().__init__(message)
        self.status = status


def case_failure(result):
    reason = (result.data or {}).get("reason")
    if reason in {"case_not_found", "record_not_found"}:
        return CaseComparisonError("案件または保存結果が見つかりません。案件のリンクを確認してください。", 404)
    if reason == "prediction_dependencies_missing":
        return CaseComparisonError("予測検証には Kakudo の追加機能 prediction が必要です。", 503)
    if reason == "prediction_source_replaced":
        return CaseComparisonError("検証条件が参照している資料が更新されています。案件側で検証条件を確認してください。", 409)
    if result.status in {"conflict", "running"}:
        return CaseComparisonError("案件が更新されたか、検証が実行中です。最新の案件を開いて確認してください。", 409)
    return CaseComparisonError(f"案件の予測検証を完了できませんでした（{reason or result.status}）。")


def _service():
    from kakudo.mcp.config import HostConfiguration
    from kakudo.mcp.rfp_tools import engine_revision
    from kakudo.mcp.server import run_worker

    checkout = Path(__file__).resolve().parents[3]
    node = Path(os.environ.get("KAKUDO_DEMO_NODE") or shutil.which("node") or sys.executable)
    config = HostConfiguration(checkout, node, None, {})
    return ProblemService(config, engine_revision(checkout, version("kakudo")), run_worker=partial(run_worker, config))


def _open_workbook(document, document_version_id):
    from .services.workbook_loader import load_workbook_sheet, sheet_info
    from kakudo.tabular_prediction.table import table_records

    table_records(document["text"])
    CASE_TABLE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    destination = CASE_TABLE_DIR / f"{document_version_id}.csv"
    if not destination.is_file():
        with TemporaryDirectory(dir=CASE_TABLE_DIR) as directory:
            staged = Path(directory) / "table.csv"
            staged.write_bytes(document["text"].encode("utf-8"))
            staged.replace(destination)
    sheet = sheet_info(load_workbook_sheet(destination, "CSV Data"), "CSV Data", document["label"])
    return WorkbookUploadResponse(workbook_id=document_version_id, sheets=[sheet]).model_dump(mode="json")


def _report(case_id, execution_id, record, reference):
    return {"result": record["result"], "settings": record["input"],
            "source": {"name": reference["label"], "sheet_name": "CSV Data"},
            "case": {"case_id": case_id, "check_id": record["check_id"], "execution_id": execution_id,
                     "case_version_id": record["case_version_id"], "document_version_ids": record["document_version_ids"],
                     "engine_version": record["engine_version"], "recorded_at": record["recorded_at"]}}


def _case_view(request, version_id, state, executions, *, pinned_record=None, draft=None):
    case_id = request.case_id
    checks = {key: check for key, check in state["checks"].items() if check["operation"] == "prediction"}
    documents = state["documents"]
    check_id = request.check_id or next(iter(checks), None)
    check = checks.get(check_id)
    with open_store() as projects:
        store = ProblemStore(projects)
        name = projects.project(case_id)["name"]
        result = {"case_id": case_id, "case_name": name, "case_version_id": version_id,
                  "checks": [{"id": key, "document": documents[item["document_id"]]["label"],
                              "execution_id": executions.get(key)} for key, item in checks.items()],
                  "check_id": check_id, "settings": check, "historical": pinned_record is not None}
        if check is None:
            return result
        # checks.get(None) is always None, so a found check means check_id is set.
        assert check_id is not None
        reference = documents[check["document_id"]]
        result["document"] = reference
        history = store.prediction_history(case_id, check_id)
        result["history"] = history
        current_execution = executions.get(check_id)
        execution_id = current_execution
        if execution_id is None and draft is None:
            # Older engine revisions remain readable without reusing them for a new check.
            execution_id = next((item["execution_id"] for item in history if item["case_version_id"] == version_id), None)
        if execution_id:
            record = pinned_record or store.record(case_id, execution_id, store.kind("execution"))
            result["report"] = _report(case_id, execution_id, record, reference)
            result["report_current"] = current_execution is not None and pinned_record is None
        if draft is not None:
            result["draft"] = {"result": draft, "settings": check,
                               "source": {"name": reference["label"], "sheet_name": "CSV Data", "edited_sheets": [reference["label"]]}}
        if not request.include_workbook:
            return result
        document = store.record(case_id, reference["document_version_id"], store.kind("document"))

    try:
        result["workbook"] = _open_workbook(document, reference["document_version_id"])
    except ModuleNotFoundError as error:
        if error.name not in {"numpy", "pandas"}:
            raise
        result["workbook_error"] = "資料を表として開くには、Kakudo の追加機能 prediction が必要です。"
    except (ValueError, OSError):
        result["workbook_error"] = "案件の資料を表で開けませんでした。列名や表の形式を確認してください。"
    return result


def _saved_case(request):
    with open_store() as projects:
        store = ProblemStore(projects)
        record = store.record(request.case_id, request.execution_id, store.kind("execution"))
        if record["input"]["operation"] != "prediction" or request.check_id not in (None, record["check_id"]):
            raise CaseComparisonError("指定した予測検証の保存結果が見つかりません。", 404)
        version_id = record["case_version_id"]
        version, _ = store.version(request.case_id, version_id)
    request = request.model_copy(update={"check_id": record["check_id"]})
    return _case_view(request, version_id, version["state"], {request.check_id: request.execution_id}, pinned_record=record)


async def open_case(request: CaseViewRequest | CaseRunRequest):
    if isinstance(request, CaseViewRequest) and request.execution_id is not None:
        return await asyncio.to_thread(_saved_case, request)
    service = _service()
    head = await service.call("kakudo_problem_read", ReadProblem(case_id=request.case_id))
    if head.status != "complete":
        raise case_failure(head)
    # A "complete" result always carries data (Result.data_matches_status).
    assert head.data is not None
    state = cast(dict, head.data["state"])
    version_id = head.data["case_version_id"]
    executions = cast(dict, head.data["executions"])
    if isinstance(request, CaseRunRequest):
        if request.case_version_id != version_id:
            raise CaseComparisonError("案件の版が変わりました。最新の案件を開いてください。", 409)
        if state["checks"].get(request.check_id, {}).get("operation") != "prediction":
            raise CaseComparisonError("案件の予測検証が見つかりません。", 404)
        check = CheckProblem.model_validate(request.model_dump(include=set(CheckProblem.model_fields)))
        checked = await service.call("kakudo_problem_check", check)
        if not (execution_id := (checked.data or {}).get("execution_id")):
            raise case_failure(checked)
        executions[request.check_id] = execution_id
    return await asyncio.to_thread(_case_view, request, version_id, state, executions)


def _edited_snapshot(request):
    case_id = request.case_id
    with open_store() as projects:
        store = ProblemStore(projects)
        _, state = store.version(case_id, request.case_version_id)
        check = state.checks.get(request.check_id)
        if not isinstance(check, PredictionCheck):
            raise CaseComparisonError("案件の予測検証が見つかりません。", 404)
        reference = state.documents[check.document_id]
        if reference.document_version_id != request.document_version_id:
            raise CaseComparisonError("編集中の表と案件に登録された資料版が異なります。", 409)
        document = store.record(case_id, reference.document_version_id, store.kind("document"))

    _open_workbook(document, reference.document_version_id)
    source = WorkbookComparisonSource(kind="workbook", workbook_id=reference.document_version_id,
                                     training_sheet=ComparisonSheet(name="CSV Data", edits=request.edits))
    snapshot, _ = prepare_comparison(source, check)
    provenance = document.get("source", {})
    suffix = "（表で編集）"
    label = reference.label.removesuffix(suffix)[:160 - len(suffix)] + suffix
    return replace(snapshot, label=label, source={
        "kind": "tabulens", "based_on_document_version_id": reference.document_version_id,
        **{key: provenance[key] for key in ("sheet_name", "uncached_formulas", "cell_errors") if key in provenance},
    })


async def record_edited_case(request: CaseEditRequest):
    snapshot = await asyncio.to_thread(_edited_snapshot, request)
    service = _service()
    check_request = CheckEditedPrediction(case_id=request.case_id, case_version_id=request.case_version_id,
                                          check_id=request.check_id, request_id=request.request_id,
                                          document_version_id=request.document_version_id, snapshot_sha256=snapshot.sha256)
    checked = await service.call("kakudo_problem_check_edited_table", check_request, edited_table=snapshot)
    result = checked.data or {}
    view = CaseViewRequest(case_id=request.case_id, check_id=request.check_id, include_workbook=True)
    if execution_id := result.get("execution_id"):
        saved = await asyncio.to_thread(_saved_case, view.model_copy(update={"execution_id": execution_id}))
        saved["historical"] = False
        saved["report_current"] = True
        return saved
    if draft := result.get("preview"):
        with open_store() as projects:
            store = ProblemStore(projects)
            version, _ = store.version(request.case_id, request.case_version_id)
        return await asyncio.to_thread(_case_view, view, request.case_version_id, version["state"], {}, draft=draft)
    raise case_failure(checked)
