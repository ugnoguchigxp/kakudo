"""Exercise the published problem tools through the MCP handlers in process."""

import asyncio
import csv
from datetime import UTC, datetime
from hashlib import sha256
from importlib.util import find_spec
from io import BytesIO, StringIO
import json
from pathlib import Path
import shutil
from uuid import uuid4
from xml.etree import ElementTree
from zipfile import ZipFile

import pytest

pytest.importorskip("mcp")

from mcp import types

from kakudo.mcp.server import create_server
from kakudo.mcp.config import load_config
from kakudo.problem.service import ProblemStore

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples/workflow-delay"
CONCERN = "受注処理が遅い。連携を速くするとよいか。"
CONFIRMATION = '17時までに出荷指示を出す。承認を維持する。\n{"value":true,"unit":"boolean"}'


def id_():
    return str(uuid4())


def doc(label, text):
    return {"kind": "text", "label": label, "text": text}


def cite(source, line=1):
    return {"document_version_id": source["document_version_id"], "start_line": line, "end_line": line}


class Tools:
    def __init__(self, path):
        self.config_path = path
        self.config = load_config(path)
        self.handlers = create_server(self.config, clock=lambda: datetime(2026, 12, 11, tzinfo=UTC)).request_handlers

    async def raw(self, name, arguments):
        request = types.CallToolRequest(params=types.CallToolRequestParams(name=name, arguments=arguments))
        return (await self.handlers[types.CallToolRequest](request)).root

    async def call(self, operation, **arguments):
        result = await self.raw(f"kakudo_problem_{operation}", arguments)
        assert not result.isError, result.content
        assert json.loads(result.content[0].text) == result.structuredContent
        assert result.structuredContent["schemaVersion"] == "kakudo.mcp.problem.v1"
        return result.structuredContent

    async def create(self, request_id=None):
        response = await self.call("create", name="受注から出荷指示", concern=doc("相談", CONCERN),
                                   request_id=request_id or id_())
        assert response["status"] == "complete"
        return response["data"]

    async def update(self, case, request_id=None, **changes):
        return await self.call("update", case_id=case["case_id"], base_case_version_id=case["case_version_id"],
                               request_id=request_id or id_(), changes_json=json.dumps(changes, ensure_ascii=False))

    async def advance(self, case, **changes):
        response = await self.update(case, **changes)
        assert response["status"] == "complete", response
        return response["data"]

    async def check(self, case, check_id):
        return await self.call("check", case_id=case["case_id"], case_version_id=case["case_version_id"],
                               check_id=check_id, request_id=id_())

    async def compare(self, case, workflow_check_id="timeline", **selection):
        return await self.call("compare", case_id=case["case_id"], case_version_id=case["case_version_id"],
                               workflow_check_id=workflow_check_id, request_id=id_(), **selection)


@pytest.fixture
def tools(tmp_path, monkeypatch):
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path / "records"))
    imports = tmp_path / "imports"
    imports.mkdir()
    path = tmp_path / "host.json"
    path.write_text(json.dumps({"kakudoRoot": str(ROOT), "nodePath": shutil.which("node"),
                                "importRoots": [{"id": "evidence", "root": str(imports)}]}))
    return Tools(path)


def option(name, stage, interval, low=1200):
    return {"id": name, "statement": f"{stage}の短縮を試す", "hypothesis_ids": [name],
            "trial_acceptance": "承認を保ち、締切超過と差し戻し件数を記録する。",
            "reduction": {"stage": stage, "interval": interval, "low_seconds": low, "high_seconds": 1500,
                          "basis": "試作できる幅として置いた仮定", "question_id": "trial-capacity"}}


async def setup_case(tools, log, *, low=1200, confirmation=CONFIRMATION):
    case = await tools.advance(await tools.create(), documents=[
        {"document": doc("現場ログ", log)},
        {"document": doc("責任者の回答", confirmation)},
    ])
    workflow, answer = case["documents"]
    case = await tools.advance(case, goal_id="deadline", goals=[{
        "id": "deadline", "question": "締切超過を減らすため、どこを先に試すか",
        "metric": "late_cases", "required_checks": ["approval_file"], "confirmation": cite(answer),
    }], hypotheses=[
        {"id": "approval", "statement": "承認待ちが締切に影響する", "refuted_if": "短縮しても超過が残る"},
        {"id": "integration", "statement": "連携の処理時間が締切に影響する", "refuted_if": "短縮しても超過が残る"},
        {"id": "other", "statement": "その他の区間も候補に残す", "unknown_other": True},
    ], questions=[{"id": "trial-capacity", "question": "業務を保ったまま短縮できる時間は何分か", "confirm_with": "業務責任者"}],
        options=[option("approval", "approval", "waiting", low), option("integration", "integration", "processing")],
        checks=[{"id": "timeline", "operation": "workflow", "document_id": workflow["document_id"],
                 "stages": ["approval", "integration"]},
                {"id": "approval_file", "operation": "observation", "source": cite(answer, 2),
                 "method": "業務責任者が記録した承認維持条件を読み取る。", "unit": "boolean", "target": True,
                 "relation": "eq"}])
    return case, workflow, answer


def prediction_document(tools, name, contents):
    path = tools.config.import_roots["evidence"].path / name
    path.write_bytes(contents)
    return {"kind": "file", "label": "優先確認時点の注文", "import_root_id": "evidence",
            "relative_path": name, "sha256": sha256(contents).hexdigest()}


async def setup_prediction_case(tools, document):
    conditions = (EXAMPLES / "prediction-conditions.md").read_text()
    case, workflow, confirmation = await setup_case(
        tools, (EXAMPLES / "approval.csv").read_text(), confirmation=CONFIRMATION + "\n" + conditions)
    case = await tools.advance(case, documents=[{"document": document}])
    data_source = case["documents"][0]
    settings = json.loads((EXAMPLES / "prediction-settings.json").read_text())
    check = {**settings, "id": "predict-deadline", "operation": "prediction",
             "document_id": data_source["document_id"], "confirmation": {**cite(confirmation, 5), "end_line": 7},
             "hypothesis_id": "approval", "option_id": "approval"}
    guarded_option = {**option("approval", "approval", "waiting"), "required_checks": [check["id"]]}
    case = await tools.advance(case, checks=[check], options=[guarded_option])
    return case, data_source, confirmation, workflow


def improved_current_ranks():
    reader = csv.DictReader(StringIO((EXAMPLES / "prediction-approval.csv").read_text()))
    buffer = StringIO(newline="")
    writer = csv.DictWriter(buffer, fieldnames=reader.fieldnames)
    writer.writeheader()
    for row in reader:
        if row["review_date"].startswith("2026-11"):
            row["current_review_rank"] = str(100 - int(row["approval_wait_minutes"]))
        writer.writerow(row)
    return buffer.getvalue().encode()


def test_prediction_schema_and_option_binding(tools):
    async def run():
        request = types.ReadResourceRequest(params=types.ReadResourceRequestParams(uri="kakudo://problem/update-schema"))
        definition = (await tools.handlers[types.ReadResourceRequest](request)).root.contents[0]
        schema = json.loads(definition.text)
        assert schema["$defs"]["PredictionCheck"]["properties"]["operation"]["const"] == "prediction"
        assert schema["$defs"]["SpreadsheetDocument"]["properties"]["kind"]["const"] == "spreadsheet"

        document = prediction_document(tools, "orders.csv", (EXAMPLES / "prediction-approval.csv").read_bytes())
        case, _, _, _ = await setup_prediction_case(tools, document)
        wrong_option = {**option("integration", "integration", "processing"), "required_checks": ["predict-deadline"]}
        result = await tools.update(case, options=[wrong_option])
        assert result["status"] == "failed" and result["data"]["reason"] == "invalid_required_check"

        other = await tools.create()
        source = (await tools.advance(other, documents=[{"document": document}]))["documents"][0]
        current = await tools.call("read", case_id=case["case_id"])
        check = current["data"]["state"]["checks"]["predict-deadline"]
        result = await tools.update(case, checks=[{**check, "document_id": source["document_id"]}])
        assert result["status"] == "failed" and result["data"]["reason"] == "unknown_document"

    asyncio.run(run())


def test_prediction_returns_to_the_same_case_and_a_revised_log_rechecks_its_trial(tools, monkeypatch):
    pytest.importorskip("pandas")
    pytest.importorskip("sklearn")
    from kakudo.problem.prediction import PredictionWorker

    worker_runs = 0
    original = PredictionWorker.evaluate

    async def count_run(self, check, table):
        nonlocal worker_runs
        worker_runs += 1
        return await original(self, check, table)

    monkeypatch.setattr(PredictionWorker, "evaluate", count_run)

    async def run():
        document = prediction_document(tools, "orders.csv", (EXAMPLES / "prediction-approval.csv").read_bytes())
        case, dataset, confirmation, _ = await setup_prediction_case(tools, document)
        await tools.check(case, "timeline")
        await tools.check(case, "approval_file")
        waiting = await tools.compare(case)
        guarded = next(row for row in waiting["data"]["options"] if row["option_id"] == "approval")
        assert any(issue["reason"] == "required_check_missing" for issue in guarded["blockers"])

        args = {"case_id": case["case_id"], "case_version_id": case["case_version_id"], "check_id": "predict-deadline"}
        request_ids = [id_(), id_()]
        runs = await asyncio.gather(*(tools.call("check", **args, request_id=token) for token in request_ids))
        checked, other = runs
        assert worker_runs == 1
        assert sorted(result["data"]["reused"] for result in runs) == [False, True]
        execution_id = checked["data"]["execution_id"]
        assert checked["data"]["verdict"] == "verified" and other["data"]["execution_id"] == execution_id
        assert await tools.call("check", **args, request_id=request_ids[0]) == checked
        scored = checked["data"]["result"]["evaluation"]
        assert (scored["baseline_hits"], scored["prediction_hits"], scored["additional_hits"]) == (1, 3, 2)
        assert dataset["document_version_id"] in checked["provenance"]["document_version_ids"]
        historical = await tools.call("read", case_id=case["case_id"], execution_id=execution_id)
        assert len(historical["data"]["result"]["data"]["traces"]) == 2
        comparison = await tools.compare(case)
        assert comparison["data"]["preferred_trial_id"] == "approval"
        assert comparison["provenance"]["executions"]["predict-deadline"] == execution_id

        case = await tools.advance(case, decisions=[{
            "id": "trial-choice", "statement": "責任者が承認待ちの短縮を試す。", "option_id": "approval",
            "comparison_id": comparison["data"]["comparison_id"], "citation": cite(confirmation, 5),
        }], documents=[{"document": doc("試行中の実測", '{"value":1,"unit":"cases"}')}])
        observation = case["documents"][0]
        case = await tools.advance(case, checks=[{
            "id": "trial-outcome", "operation": "observation", "source": cite(observation),
            "method": "試行中に実際に出荷指示が遅れた注文を数えた。", "unit": "cases", "relation": "le", "target": 1,
        }])
        measured = await tools.check(case, "trial-outcome")
        assert measured["data"]["result"]["value"] == 1

        changed = prediction_document(tools, "orders.csv", improved_current_ranks())
        case = await tools.advance(case, documents=[{"document_id": dataset["document_id"], "document": changed}])
        assert case["recheck_ids"] == ["predict-deadline"]
        assert case["reassessments"][0]["changed_check_ids"] == ["predict-deadline"]
        checked = await tools.check(case, "predict-deadline")
        assert checked["data"]["verdict"] == "failed"
        assert checked["data"]["result"]["evaluation"]["additional_hits"] == 0
        revised = await tools.compare(case)
        guarded = next(row for row in revised["data"]["options"] if row["option_id"] == "approval")
        assert guarded["status"] == "excluded"
        assert any(issue["reason"] == "required_check_failed" for issue in guarded["blockers"])
        assert await tools.call("read", case_id=case["case_id"], execution_id=execution_id) == historical

        incomplete = prediction_document(tools, "orders.csv", improved_current_ranks().replace(b",order_route,", b",other,", 1))
        case = await tools.advance(case, documents=[{"document_id": dataset["document_id"], "document": incomplete}])
        result = await tools.check(case, "predict-deadline")
        assert result["status"] == "needs_input"
        assert result["missingInputs"][0]["columns"] == ["order_route"]

    asyncio.run(run())


def _approval_workbook(openpyxl, *, cache_formula, with_chart=False):
    workbook = openpyxl.Workbook()
    workbook.active.title = "説明"
    sheet = workbook.create_sheet(" 受注確認 ")
    reader = csv.reader(StringIO((EXAMPLES / "prediction-approval.csv").read_text()))
    sheet.append(next(reader))
    for order, review_time, day, rank, minutes, route, late, reported in reader:
        sheet.append([order, datetime.fromisoformat(review_time).replace(tzinfo=None), day, int(rank), int(minutes),
                      route, int(late), datetime.fromisoformat(reported).replace(tzinfo=None)])
    sheet["E2"] = "=4+4"
    if with_chart:
        chart = openpyxl.chart.BarChart()
        chart.add_data(openpyxl.chart.Reference(sheet, min_col=4, min_row=1, max_row=5), titles_from_data=True)
        workbook.create_chartsheet("集計グラフ").add_chart(chart)
    original = BytesIO()
    workbook.save(original)
    workbook.close()
    if not cache_formula:
        return original.getvalue()

    cached = BytesIO()
    with ZipFile(original) as source, ZipFile(cached, "w") as target:
        for member in source.infolist():
            data = source.read(member)
            if member.filename == "xl/worksheets/sheet2.xml":
                xml = ElementTree.fromstring(data)
                cell = xml.find(".//{*}c[@r='E2']/{*}v")
                assert cell is not None
                cell.text = "8"
                data = ElementTree.tostring(xml)
            target.writestr(member, data)
    return cached.getvalue()


def test_spreadsheet_snapshot_has_the_same_evaluation_as_csv_and_records_its_source(tools):
    pytest.importorskip("sklearn")
    openpyxl = pytest.importorskip("openpyxl")

    async def run():
        original = (EXAMPLES / "prediction-approval.csv").read_bytes()
        case, data_source, _, _ = await setup_prediction_case(tools, prediction_document(tools, "orders.csv", original))
        reference = await tools.check(case, "predict-deadline")
        workbook = _approval_workbook(openpyxl, cache_formula=True)
        spreadsheet = {**prediction_document(tools, "orders.xlsx", workbook),
                       "kind": "spreadsheet", "sheet_name": " 受注確認 ", "utc_offset": "+09:00"}
        case = await tools.advance(case, documents=[{"document_id": data_source["document_id"], "document": spreadsheet}])
        source = case["documents"][0]
        (tools.config.import_roots["evidence"].path / "orders.xlsx").unlink()
        checked = await tools.check(case, "predict-deadline")
        assert checked["status"] == "complete"
        assert checked["data"]["result"]["evaluation"] == reference["data"]["result"]["evaluation"]
        snapshot = await tools.call("read_source", case_id=case["case_id"], document_version_id=source["document_version_id"])
        assert snapshot["data"]["text"].encode() == original
        assert snapshot["data"]["source"]["original_sha256"] == sha256(workbook).hexdigest()
        assert snapshot["data"]["source"]["sheet_name"] == " 受注確認 "

        workbook = _approval_workbook(openpyxl, cache_formula=False)
        spreadsheet.update(prediction_document(tools, "orders.xlsx", workbook), kind="spreadsheet")
        case = await tools.advance(case, documents=[{"document_id": data_source["document_id"], "document": spreadsheet}])
        missing = await tools.check(case, "predict-deadline")
        assert missing["status"] == "needs_input"
        assert missing["missingInputs"][0]["reason"] == "missing_cached_formula_values"
        assert missing["missingInputs"][0]["columns"] == {"approval_wait_minutes": 1}

    asyncio.run(run())


def test_grouped_regression_returns_an_evaluation_to_the_case(tools):
    pytest.importorskip("sklearn")

    async def run():
        rows = [f"{lot}-{units},{lot},{units},{2 * units + 5},{2 * units + 8}"
                for lot in ("train", "select", "test") for units in range(4)]
        data = ("id,lot,units,hours,current_estimate\n" + "\n".join(rows)).encode()
        case = await tools.create()
        table, conditions = (await tools.advance(case, documents=[
            {"document": prediction_document(tools, "hours.csv", data)},
            {"document": doc("評価条件", "予定台数と現行見積もりは事前に確定する。未評価ロットで誤差を1人時以上減らす。")},
        ]))["documents"]
        case = await tools.call("read", case_id=case["case_id"])
        case = await tools.advance(case["data"], checks=[{
            "operation": "prediction", "id": "estimate-hours", "document_id": table["document_id"],
            "confirmation": cite(conditions), "row_id_column": "id", "label_column": "hours",
            "features": {"units": "numeric"},
            "split": {"kind": "group", "group_column": "lot", "selection_groups": ["select"], "test_groups": ["test"]},
            "evaluation": {"kind": "regression", "unit": "人時", "baseline_column": "current_estimate",
                           "minimum_mae_improvement": 1.0},
        }])
        checked = await tools.check(case, "estimate-hours")
        assert checked["data"]["verdict"] == "verified"
        assert checked["data"]["result"]["evaluation"]["mae_improvement"] == pytest.approx(3)
        saved = await tools.call("read", case_id=case["case_id"], execution_id=checked["data"]["execution_id"])
        trace, = saved["data"]["result"]["data"]["traces"]
        assert (trace["column"], trace["value"], trace["rows"]) == ("lot", "test", 4)

    asyncio.run(run())


@pytest.mark.parametrize(("change", "reason"), [
    ({"relative_path": "../orders.xlsx"}, "invalid_import_path"),
    ({"sha256": "0" * 64}, "document_hash_mismatch"),
    ({"sheet_name": "未登録のシート"}, "spreadsheet_sheet_not_found"),
    ({"sheet_name": "集計グラフ"}, "spreadsheet_sheet_is_not_table"),
])
def test_spreadsheet_intake_checks_file_and_sheet_before_creating_a_version(tools, change, reason):
    openpyxl = pytest.importorskip("openpyxl")

    async def run():
        case = await tools.create()
        workbook = _approval_workbook(openpyxl, cache_formula=False, with_chart=True)
        spreadsheet = {**prediction_document(tools, "orders.xlsx", workbook), "kind": "spreadsheet",
                       "sheet_name": " 受注確認 ", **change}
        result = await tools.update(case, documents=[{"document": spreadsheet}])
        assert result["status"] == "failed" and result["data"]["reason"] == reason
        head = await tools.call("read", case_id=case["case_id"])
        assert head["data"]["case_version_id"] == case["case_version_id"]

    asyncio.run(run())


@pytest.mark.parametrize("condition", ["many-batches", "long-unused-note"])
def test_prediction_keeps_large_inputs_and_details_within_the_case_storage(tools, monkeypatch, condition):
    pytest.importorskip("sklearn")
    from kakudo.mcp import server

    async def run():
        reader = csv.DictReader(StringIO((EXAMPLES / "prediction-approval.csv").read_text()))
        buffer = StringIO(newline="")
        writer = csv.DictWriter(buffer, fieldnames=[*reader.fieldnames, "note"])
        writer.writeheader()
        for index, row in enumerate(reader):
            repeats = 32 if condition == "many-batches" and row["review_date"].startswith("2026-11") else 1
            for copy in range(repeats):
                note = "x" * (csv.field_size_limit() + 1) if condition == "long-unused-note" and index == 0 else ""
                writer.writerow({**row, "order_id": f"{row['order_id']}-{copy}",
                                 "review_date": f"{row['review_date']}-{copy}", "note": note})

        dataset = prediction_document(tools, "orders.csv", buffer.getvalue().encode())
        case, _, _, _ = await setup_prediction_case(tools, dataset)
        if condition == "many-batches":
            monkeypatch.setattr(server, "RESULT_LIMIT", 8192)
        checked = await tools.check(case, "predict-deadline")
        assert checked["data"]["verdict"] == "verified"
        args = {"case_id": case["case_id"], "execution_id": checked["data"]["execution_id"], "max_bytes": 2048}
        pages = []
        cursor = 0
        while cursor is not None:
            response = await tools.call("read", **args, cursor=cursor)
            pages.append(response["data"]["text"])
            cursor = response["data"]["next_cursor"]
        report = json.loads("".join(pages))
        expected_batches = 64 if condition == "many-batches" else 2
        assert len(report["result"]["data"]["traces"]) == expected_batches
        if condition == "many-batches":
            assert sum(len(page.encode()) for page in pages) > 8192

    asyncio.run(run())


def test_prediction_releases_a_timed_out_request_for_retry(tools, monkeypatch):
    pytest.importorskip("sklearn")
    import kakudo.problem.prediction as host_prediction

    async def run():
        document = prediction_document(tools, "orders.csv", (EXAMPLES / "prediction-approval.csv").read_bytes())
        case, _, _, _ = await setup_prediction_case(tools, document)
        args = {"case_id": case["case_id"], "case_version_id": case["case_version_id"],
                "check_id": "predict-deadline", "request_id": id_()}
        with monkeypatch.context() as patch:
            patch.setattr(host_prediction, "PREDICTION_SECONDS", 0.001)
            failure = await tools.call("check", **args)
        assert failure["status"] == "failed" and failure["data"]["reason"] == "prediction_timed_out"
        pending = await tools.call("read", case_id=case["case_id"])
        assert "predict-deadline" in pending["data"]["recheck_ids"]
        assert "predict-deadline" not in pending["data"]["executions"]
        checked = await tools.call("check", **args)
        assert checked["data"]["verdict"] == "verified"

    asyncio.run(run())


def test_updating_the_table_during_prediction_keeps_the_result_on_the_original_version(tools, monkeypatch):
    pytest.importorskip("sklearn")
    from kakudo.problem.prediction import PredictionWorker

    async def run():
        reached_worker = asyncio.Event()
        resume_worker = asyncio.Event()
        original = PredictionWorker._run

        async def wait_for_update(self, operation, workspace, payload):
            reached_worker.set()
            await resume_worker.wait()
            return await original(self, operation, workspace, payload)

        monkeypatch.setattr(PredictionWorker, "_run", wait_for_update)
        document = prediction_document(tools, "orders.csv", (EXAMPLES / "prediction-approval.csv").read_bytes())
        case, dataset, _, _ = await setup_prediction_case(tools, document)
        prediction = asyncio.create_task(tools.check(case, "predict-deadline"))
        try:
            await asyncio.wait_for(reached_worker.wait(), timeout=10)
            changed = prediction_document(tools, "orders.csv", improved_current_ranks())
            newer = await tools.advance(case, documents=[{"document_id": dataset["document_id"], "document": changed}])
        finally:
            resume_worker.set()
        checked = await prediction
        assert checked["data"]["case_version_id"] == case["case_version_id"]
        assert checked["data"]["result"]["evaluation"]["additional_hits"] == 2
        head = await tools.call("read", case_id=case["case_id"])
        assert head["data"]["case_version_id"] == newer["case_version_id"]
        assert "predict-deadline" in head["data"]["recheck_ids"]
        assert "predict-deadline" not in head["data"]["executions"]

    asyncio.run(run())


@pytest.mark.skipif(find_spec("sklearn") is not None, reason="requires an environment without the prediction extra")
def test_missing_prediction_dependencies_do_not_block_existing_checks(tools):
    async def run():
        document = prediction_document(tools, "orders.csv", (EXAMPLES / "prediction-approval.csv").read_bytes())
        case, _, _, _ = await setup_prediction_case(tools, document)
        unavailable = await tools.check(case, "predict-deadline")
        assert unavailable["status"] == "failed"
        assert unavailable["data"]["reason"] == "prediction_dependencies_missing"
        assert "scikit-learn" in unavailable["data"]["dependencies"]
        timeline = await tools.check(case, "timeline")
        assert timeline["data"]["verdict"] == "measured"

    asyncio.run(run())


@pytest.mark.parametrize("file, preferred", [("approval.csv", "approval"), ("integration.csv", "integration"),
                                             ("missing-start.csv", None)])
def test_same_consultation_leads_to_evidence_dependent_trials(tools, file, preferred):
    async def exercise():
        log = (EXAMPLES / file).read_text()
        case, workflow, _ = await setup_case(tools, log)
        check = await tools.check(case, "timeline")
        assert check["provenance"]["document_version_ids"] == [workflow["document_version_id"]]
        observed = await tools.check(case, "approval_file")
        assert observed["data"]["verdict"] == "verified"
        report = await tools.compare(case)
        assert report["data"]["preferred_trial_id"] == preferred
        traces = await tools.call("read", case_id=case["case_id"], execution_id=check["data"]["execution_id"])
        assert traces["data"]["result"]["data"]["summary"]["observed_late_cases"] == 1
        if preferred is None:
            assert report["status"] == "conditional"
            assert report["data"]["compared_cases"] == 1 and report["data"]["excluded_cases"] == 1
            assert report["missingInputs"][0]["diagnostic_counts"] == {"timestamp_missing": 1}
        else:
            assert report["status"] == "complete" and report["data"]["baseline"] == 1
            assert {item["option_id"]: item["projection"]["metric_range"]["worst"]
                    for item in report["data"]["options"]}[preferred] == 0

    asyncio.run(exercise())


def test_additional_observation_updates_only_dependent_checks_and_decision(tools):
    async def exercise():
        first, workflow, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        measured = await tools.check(first, "timeline")
        approval = await tools.check(first, "approval_file")
        old = (await tools.compare(first))["data"]
        assert old["preferred_trial_id"] == "approval"
        recorded = await tools.advance(first, decisions=[{
            "id": "first-trial", "statement": "承認待ち短縮を試す", "comparison_id": old["comparison_id"],
            "option_id": "approval", "citation": cite(answer),
        }])
        assert recorded["reassessments"] == []
        revised = await tools.advance(recorded, documents=[{
            "document_id": workflow["document_id"], "document": doc("時刻補正後のログ", (EXAMPLES / "integration.csv").read_text()),
        }])
        assert revised["recheck_ids"] == ["timeline"]
        assert revised["reused_executions"] == {"approval_file": approval["data"]["execution_id"]}
        review, = revised["reassessments"]
        assert review["decision_id"] == "first-trial" and review["changed_check_ids"] == ["timeline"]

        resumed = Tools(tools.config_path)
        current = await resumed.call("read", case_id=first["case_id"])
        assert current["data"]["case_version_id"] == revised["case_version_id"]
        assert current["data"]["last_comparison_id"] == old["comparison_id"]
        check = await resumed.check(revised, "timeline")
        assert check["data"]["execution_id"] != measured["data"]["execution_id"]
        new = (await resumed.compare(revised))["data"]
        assert new["preferred_trial_id"] == "integration" and new["promotion"] == "current"
        historic = await resumed.call("read", case_id=first["case_id"], comparison_id=old["comparison_id"])
        assert historic["data"]["result"]["data"]["preferred_trial_id"] == "approval"
        source = await resumed.call("read_source", case_id=first["case_id"],
                                    document_version_id=workflow["document_version_id"], start_line=2, end_line=2)
        assert source["data"]["text"] == (EXAMPLES / "approval.csv").read_text().splitlines(keepends=True)[1]
        observed = await resumed.call("read", case_id=first["case_id"], execution_id=measured["data"]["execution_id"],
                                      cursor=0, max_bytes=80)
        assert observed["data"]["next_cursor"] is not None
        assert (await resumed.call("read", case_id=first["case_id"]))["data"]["current_comparison_id"] == new["comparison_id"]
        replacement = await resumed.advance(revised, decisions=[{
            "id": "later-trial", "supersedes": "first-trial", "comparison_id": new["comparison_id"],
            "option_id": "integration", "citation": cite(answer), "statement": "連携処理を先に試す",
        }])
        assert replacement["reassessments"] == []

    asyncio.run(exercise())


def test_a_new_trial_cannot_use_a_comparison_whose_evidence_changed(tools):
    async def exercise():
        first, workflow, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        comparison = (await tools.compare(first))["data"]
        trial = {"id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": comparison["comparison_id"],
                 "option_id": "approval", "citation": cite(answer)}
        documents = [{"document_id": workflow["document_id"],
                      "document": doc("訂正したログ", (EXAMPLES / "integration.csv").read_text())}]
        blocked = await tools.update(first, documents=documents, decisions=[trial])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "comparison_requires_refresh"
        assert blocked["data"]["comparison_id"] == comparison["comparison_id"]
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["case_version_id"] == first["case_version_id"]
        assert current["state"]["documents"][workflow["document_id"]] == workflow
        assert not current["state"]["decisions"]

        revised = await tools.advance(first, documents=documents)
        await tools.check(revised, "timeline")
        blocked = await tools.update(revised, decisions=[trial])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "comparison_requires_refresh"

    asyncio.run(exercise())


def test_comparison_survives_unrelated_updates_and_tracks_the_decision_source(tools):
    async def exercise():
        first, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        comparison = (await tools.compare(first))["data"]
        noted = await tools.advance(first, documents=[{"document": doc("試行の承認", "承認待ちの短縮を試してよい。")}])
        source, = noted["documents"]
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["comparison_status"] == "current"
        assert current["current_comparison_id"] == comparison["comparison_id"]
        trial = {"id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": comparison["comparison_id"],
                 "option_id": "approval", "citation": cite(source)}
        recorded = await tools.advance(noted, decisions=[trial])
        assert recorded["reassessments"] == []
        revised = await tools.advance(recorded, documents=[{"document_id": source["document_id"],
                                              "document": doc("試行の承認の訂正", "試行の承認を取り消す。")}])
        issue, = revised["reassessments"]
        assert issue["decision_id"] == "trial" and issue["reason"] == "decision_source_replaced"
        current = (await tools.call("read", case_id=first["case_id"]))["data"]
        assert current["current_comparison_id"] == comparison["comparison_id"]
        assert current["reassessments"] == [issue]
        blocked = await tools.update(revised, decisions=[{**trial, "id": "again"}])
        assert blocked["status"] == "conflict" and blocked["data"]["reason"] == "decision_source_replaced"

    asyncio.run(exercise())


def test_range_and_observation_guard(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text(), low=0)
        await tools.check(first, "timeline")
        pending = await tools.compare(first)
        assert pending["status"] == "conditional"
        assert pending["missingInputs"][0]["reason"] == "required_check_missing"
        await tools.check(first, "approval_file")
        compared = await tools.compare(first)
        assert compared["data"]["preferred_trial_id"] is None
        boundary, = compared["data"]["important_inputs"]
        assert boundary["option_id"] == "approval" and boundary["minimum_reduction_seconds"] == 1080
        assert (boundary["other_reduction_low_seconds"], boundary["other_reduction_high_seconds"]) == (1200, 1500)
        single = await tools.compare(first, option_ids=["approval"])
        first_improvement, = single["data"]["important_inputs"]
        assert first_improvement["other_option_id"] is None
        assert first_improvement["minimum_reduction_seconds"] == 1080
        revised = await tools.advance(first, documents=[{"document_id": answer["document_id"],
            "document": doc("責任者の訂正", CONFIRMATION.replace('true', 'false'))}])
        assert revised["recheck_ids"] == ["approval_file"]
        assert (await tools.check(revised, "approval_file"))["data"]["verdict"] == "needs_input"
        result = await tools.compare(revised)
        assert result["data"]["preferred_trial_id"] is None
        fresh, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text(),
                                       confirmation=CONFIRMATION.replace('true', 'false'))
        await tools.check(fresh, "timeline")
        assert (await tools.check(fresh, "approval_file"))["data"]["verdict"] == "failed"
        result = await tools.compare(fresh)
        assert {item["status"] for item in result["data"]["options"]} == {"excluded"}

    asyncio.run(exercise())


def test_questions_omit_crossings_between_options_that_cannot_be_best(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        small_wait = option("approval", "approval", "waiting", low=1)
        small_wait["reduction"]["high_seconds"] = 4
        small_processing = option("integration", "integration", "processing", low=1)
        small_processing["reduction"]["high_seconds"] = 3
        fixed_wait = {**small_wait, "id": "known", "reduction": {
            **small_wait["reduction"], "low_seconds": 20, "high_seconds": 20,
        }}
        case = await tools.advance(first, goal_id="elapsed", goals=[{
            "id": "elapsed", "question": "経過時間をどこから短くするか", "metric": "elapsed_seconds",
            "required_checks": ["approval_file"], "confirmation": cite(answer),
        }], options=[small_wait, small_processing, fixed_wait])
        await tools.check(case, "timeline")
        await tools.check(case, "approval_file")
        compared = (await tools.compare(case))["data"]
        assert compared["preferred_trial_id"] == "known"
        assert compared["boundaries"]
        assert compared["important_inputs"] == []

    asyncio.run(exercise())


def test_case_reads_summaries_and_comparison_loads_only_the_selected_workflow(tools, monkeypatch):
    loaded = []
    record_text = ProblemStore.record_text
    executions = ProblemStore.executions

    def read_record(store, case_id, record_id, kind):
        if kind == store.kind("execution"):
            loaded.append(record_id)
        return record_text(store, case_id, record_id, kind)

    def read_summaries(store, *args, **kwargs):
        records = executions(store, *args, **kwargs)
        assert all("traces" not in (record["result"]["data"] or {}) for _, record in records)
        return records

    monkeypatch.setattr(ProblemStore, "record_text", read_record)
    monkeypatch.setattr(ProblemStore, "executions", read_summaries)

    async def exercise():
        first, _, _ = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        added = await tools.advance(first, documents=[{"document": doc("別期間のログ", (EXAMPLES / "integration.csv").read_text())}])
        alternate, = added["documents"]
        case = await tools.advance(added, checks=[{
            "id": "alternate", "operation": "workflow", "document_id": alternate["document_id"],
            "stages": ["approval", "integration"],
        }])
        original = await tools.check(case, "timeline")
        other = await tools.check(case, "alternate")
        await tools.check(case, "approval_file")
        summary = await tools.check(case, "timeline")
        assert summary["data"]["reused"] and summary["data"]["result"] == original["data"]["result"]
        await tools.call("read", case_id=case["case_id"])
        assert loaded == []
        compared = await tools.compare(case, workflow_check_id="alternate")
        assert compared["data"]["preferred_trial_id"] == "integration"
        assert loaded == [other["data"]["execution_id"]]

    asyncio.run(exercise())


def test_request_replay_conflicting_updates_and_case_isolation(tools):
    async def exercise():
        request_id = id_()
        first, replay = await tools.create(request_id), await tools.create(request_id)
        assert first == replay
        conflict = await tools.call("create", name="別の相談", concern=doc("別の相談", CONCERN), request_id=request_id)
        assert conflict["status"] == "conflict"
        args = {"id": "other", "statement": "未知の原因も候補に残す", "unknown_other": True}
        advanced = await tools.advance(first, hypotheses=[args])
        refused = await tools.update(first, hypotheses=[args])
        assert refused["status"] == "conflict" and refused["data"]["case_version_id"] == advanced["case_version_id"]
        second = await tools.create()
        crossing = await tools.call("read_source", case_id=second["case_id"],
                                    document_version_id=first["concern"]["document_version_id"])
        assert crossing["status"] == "failed" and crossing["data"]["reason"] == "record_not_found"
        rfp = await tools.raw("kakudo_rfp_read", {"case_id": first["case_id"]})
        assert rfp.structuredContent["data"]["reason"] == "case_not_found"

    asyncio.run(exercise())


def test_changing_the_goal_revisits_the_decision_and_reuses_observations(tools):
    async def exercise():
        first, _, answer = await setup_case(tools, (EXAMPLES / "approval.csv").read_text())
        await tools.check(first, "timeline")
        await tools.check(first, "approval_file")
        compared = (await tools.compare(first))["data"]
        recorded = await tools.advance(first, decisions=[{
            "id": "trial", "statement": "承認待ち短縮を試す", "comparison_id": compared["comparison_id"],
            "option_id": "approval", "citation": cite(answer),
        }], documents=[{"document": doc("目的の再確認", "対象全体の経過時間の合計を減らすことを優先する。")}])
        new_goal = {"id": "elapsed", "question": "全件の経過時間を短くするには何を試すか",
                    "metric": "elapsed_seconds", "required_checks": ["approval_file"],
                    "confirmation": cite(recorded["documents"][0])}
        request = id_()
        revised = await tools.advance(recorded, request_id=request, goals=[new_goal], goal_id="elapsed")
        assert revised["recheck_ids"] == []
        issue, = revised["reassessments"]
        assert (issue["decision_id"], issue["previous_goal_id"], issue["current_goal_id"]) == ("trial", "deadline", "elapsed")
        assert issue["changed_check_ids"] == []
        comparison = await tools.compare(revised)
        assert comparison["data"]["metric"] == "elapsed_seconds" and comparison["data"]["baseline"] == 3780
        cleared = await tools.advance(revised, goal_id=None)
        assert (await tools.compare(cleared))["missingInputs"][0]["reason"] == "choose_a_goal"

    asyncio.run(exercise())
