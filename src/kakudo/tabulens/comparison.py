"""Prepare the sheets selected in TabuLens for Kakudo's prediction evaluator."""

from collections.abc import Iterable
import csv
from datetime import datetime
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, model_validator

from kakudo.mcp.contracts import SHORT_TEXT, Contract
from kakudo.project_store import MAX_PAYLOAD_BYTES
from kakudo.rfp.documents import ImportedDocument, utf8_document
from kakudo.tabulens.errors import AnalysisInputError
from kakudo.tabulens.models.schemas import EditedRows, ResourceId
from kakudo.tabular_prediction.contracts import PredictionSettings, TimeSplit

UtcOffset = Annotated[str, Field(pattern=r"^[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00)$")]
SheetName = Annotated[SHORT_TEXT, StringConstraints(strip_whitespace=False)]


class SheetEdits(Contract):
    columns: list[SHORT_TEXT]
    rows: EditedRows


class ComparisonSheet(Contract):
    name: SheetName
    edits: SheetEdits | None = None


class AnswerSheet(ComparisonSheet):
    id_column: SHORT_TEXT
    label_column: SHORT_TEXT
    label_time_column: SHORT_TEXT | None = None

    @model_validator(mode="after")
    def distinct_columns(self):
        columns = [name for name in (self.id_column, self.label_column, self.label_time_column) if name]
        if len(set(columns)) != len(columns):
            raise AnalysisInputError("答え合わせには、行 ID、結果、確定時刻にそれぞれ別の列を指定してください。")
        return self


class WorkbookComparisonSource(Contract):
    kind: Literal["workbook"]
    workbook_id: ResourceId
    training_sheet: ComparisonSheet
    evaluation_sheet: ComparisonSheet | None = None
    answer_sheet: AnswerSheet | None = None
    utc_offset: UtcOffset | None = None

    @model_validator(mode="after")
    def distinct_sheets(self):
        if self.answer_sheet and not self.evaluation_sheet:
            raise AnalysisInputError("答え合わせのシートと照合する最終評価のシートを指定してください。")
        names = [sheet.name for sheet in (self.training_sheet, self.evaluation_sheet, self.answer_sheet) if sheet]
        if len(set(names)) != len(names):
            raise AnalysisInputError("教師データ、最終評価、答え合わせにはそれぞれ別のシートを指定してください。")
        return self


def _cell_text(value, offset):
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value).lower()
    text = str(value).strip()
    if offset and text:
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return text
        if parsed.tzinfo is None:
            return parsed.isoformat() + offset
    return text


def _require_columns(sheet, headings, required):
    missing = required.difference(headings)
    if missing:
        raise AnalysisInputError(f"「{sheet}」に検証に必要な列がありません（{'、'.join(sorted(missing))}）。")


_FORMULA_ERRORS = {"#REF!", "#VALUE!", "#DIV/0!", "#NAME?", "#N/A", "#NUM!", "#NULL!", "#CIRC!", "#PREDICT_ERR"}


def _read_rows(path, target, sheet, required, time_columns, utc_offset, *, optional=()):
    columns = required.union(optional)
    if sheet.edits is not None:
        headings = sheet.edits.columns
        if len(set(headings)) != len(headings) or "" in headings:
            raise AnalysisInputError(f"「{sheet.name}」の列名に重複や空欄があります。")
        _require_columns(sheet.name, headings, required)
        offset = utc_offset if path.suffix == ".xlsx" else None
        rows = []
        for line, row in enumerate(sheet.edits.rows, 2):
            values = {name: _cell_text(row.get(name), offset if name in time_columns else None)
                      for name in headings if name in columns}
            if broken := [name for name, value in values.items() if value in _FORMULA_ERRORS]:
                raise AnalysisInputError(f"「{sheet.name}」の{line}行目のセルにエラー値があります（{'、'.join(broken)}）。")
            rows.append((line, values))
        return rows

    if path.suffix == ".xlsx":
        from kakudo.tabular_prediction.spreadsheet import snapshot_sheet

        issues = snapshot_sheet(path, target, sheet.name, MAX_PAYLOAD_BYTES, utc_offset)
        for key, message in (("uncached_formulas", "計算結果が保存されていない数式があります。Excelで再計算して保存してください。"),
                             ("cell_errors", "検証に使う列にExcelのエラー値があります。")):
            if affected := columns.intersection(issues[key]):
                raise AnalysisInputError(f"「{sheet.name}」の{'、'.join(sorted(affected))}。{message}")
        path = target

    from kakudo.tabular_prediction.table import InputRequired, table_records

    document = utf8_document(sheet.name, path.read_bytes(), {}, MAX_PAYLOAD_BYTES)
    try:
        headings, records = table_records(document.text)
        _require_columns(sheet.name, headings, required)
        positions = {name: index for index, name in enumerate(headings) if name in columns}
        return [(line, {name: values[index].strip() for name, index in positions.items()}) for line, values in records]
    except InputRequired as error:
        line = error.issue.get("line", 1)
        raise AnalysisInputError(f"「{sheet.name}」の{line}行目の列名と値を確認してください。") from error


def _by_id(rows, sheet, column):
    indexed = {}
    for line, row in rows:
        key = row[column]
        if not key:
            raise AnalysisInputError(f"「{sheet}」の{line}行目で行 ID（{column}）が空欄です。")
        if key in indexed:
            raise AnalysisInputError(f"「{sheet}」の{line}行目で行 ID「{key}」が重複しています。")
        indexed[key] = (line, row)
    return indexed


def _join_answers(evaluation, actuals, evaluation_name, answers, settings):
    for key, (line, row) in evaluation.items():
        if key not in actuals:
            raise AnalysisInputError(f"「{evaluation_name}」の{line}行目の行 ID「{key}」が「{answers.name}」にありません。")
        answer_line, answer = actuals[key]
        if not answer[answers.label_column]:
            raise AnalysisInputError(f"「{answers.name}」の{answer_line}行目で結果（{answers.label_column}）が空欄です。")
        row[settings.label_column] = answer[answers.label_column]
        if isinstance(settings.split, TimeSplit) and answers.label_time_column:
            row[settings.split.label_time_column] = answer[answers.label_time_column]
    if extra := next((key for key in actuals if key not in evaluation), None):
        line, _ = actuals[extra]
        raise AnalysisInputError(f"「{answers.name}」の{line}行目の行 ID「{extra}」が「{evaluation_name}」にありません。")


def _comparison_document(rows: Iterable, columns, metadata) -> ImportedDocument:
    ordered = sorted(columns)
    output = StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(ordered)
    writer.writerows([row.get(column, "") for column in ordered] for _, row in rows)
    return utf8_document("TabuLens", output.getvalue().encode("utf-8"), metadata, MAX_PAYLOAD_BYTES)


def prepare_comparison(source: WorkbookComparisonSource, settings: PredictionSettings) -> tuple[ImportedDocument, set[str] | None]:
    from kakudo.tabulens.services.workbook_loader import resolve_workbook_path

    path = resolve_workbook_path(source.workbook_id)
    if path is None:
        raise AnalysisInputError("ブックが見つかりません。ファイルを開き直してください。")
    if path.suffix == ".xlsx":
        from kakudo.tabular_prediction.spreadsheet import worksheet_names

        names = worksheet_names(path)
    else:
        names = ["CSV Data"]
    sheets = [sheet for sheet in (source.training_sheet, source.evaluation_sheet, source.answer_sheet) if sheet]
    for sheet in sheets:
        if sheet.name not in names:
            raise AnalysisInputError(f"「{sheet.name}」がブックに見つかりません。")

    required = settings.required_columns()
    split = settings.split
    time_columns = {split.time_column, split.label_time_column} if isinstance(split, TimeSplit) else set()
    metadata = {"workbook_id": source.workbook_id, "sheet_name": source.training_sheet.name,
                "utc_offset": source.utc_offset, "edited_sheets": [sheet.name for sheet in sheets if sheet.edits is not None]}
    with TemporaryDirectory(prefix="kakudo-comparison-") as directory:
        target = Path(directory) / "sheet.csv"
        final = source.evaluation_sheet
        training_columns = settings.required_columns(include_baseline=final is None)
        training = _read_rows(path, target, source.training_sheet, training_columns, time_columns, source.utc_offset,
                              optional=required - training_columns)
        if final is None:
            return _comparison_document(training, required, metadata), None

        metadata["evaluation_sheet"] = final.name
        evaluation_columns = required.copy()
        answers = source.answer_sheet
        if answers:
            evaluation_columns.remove(settings.label_column)
            if isinstance(split, TimeSplit) and answers.label_time_column:
                evaluation_columns.remove(split.label_time_column)
        test_rows = _read_rows(path, target, final, evaluation_columns, time_columns, source.utc_offset)
        training_ids = _by_id(training, source.training_sheet.name, settings.row_id_column)
        test_ids = _by_id(test_rows, final.name, settings.row_id_column)
        if not test_ids:
            raise AnalysisInputError(f"「{final.name}」に最終評価に使える行がありません。")
        if overlap := next((key for key in test_ids if key in training_ids), None):
            line, _ = test_ids[overlap]
            raise AnalysisInputError(f"「{final.name}」の{line}行目の行 ID「{overlap}」が教師データと重複しています。")
        if answers:
            metadata["answer_sheet"] = answers.name
            answer_columns = {answers.id_column, answers.label_column}
            answer_times = set()
            if isinstance(split, TimeSplit) and answers.label_time_column:
                answer_columns.add(answers.label_time_column)
                answer_times.add(answers.label_time_column)
            answer_rows = _read_rows(path, target, answers, answer_columns, answer_times, source.utc_offset)
            _join_answers(test_ids, _by_id(answer_rows, answers.name, answers.id_column), final.name, answers, settings)

    return _comparison_document([*training, *test_rows], required, metadata), set(test_ids)
