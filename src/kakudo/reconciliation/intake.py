"""Read source exports, preserving physical row locations and exact fixed-point units."""

from collections import defaultdict
import csv
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_EVEN, localcontext
from functools import lru_cache
from hashlib import sha256
from io import StringIO
import json
import re

import yaml

from kakudo.integration.dsl import DslNode, execute_dsl
from kakudo.ledger import _LedgerLoader
from kakudo.mapping.jsonio import decode_json

from .models import InputFile, Issue, Key, Posting, Profile, QuantityRule, Row, Side, Sides, Trace, parse_time


REQUIRED_COLUMNS = ("record_id", "site", "order_id", "item", "quantity", "unit", "occurred_at", "posted_at")
OPTIONAL_COLUMNS = ("event_id", "reversal_of", "reversible")
TRACE_COLUMNS = ("kind", "event_id", "mes_record_id", "at")
TRACE_OPTIONAL_COLUMNS = ("erp_record_id", "retryable", "allocated_quantity", "allocation_unit")
QUANTITY = re.compile(r"[+-]?(?:[0-9]{1,12}(?:\.[0-9]{1,9})?|\.[0-9]{1,9})")


@dataclass
class Source:
    side: Side
    file: InputFile
    rows: list[Row]
    postings: list[Posting]
    records: int
    outside_site: int
    after_cutoff: int
    issues: list[Issue]


@dataclass
class Prepared:
    profile: Profile
    profile_file: InputFile
    sources: tuple[Source, Source]
    trace_file: InputFile | None
    traces: list[Trace]
    trace_issues: list[Issue]

    @property
    def issues(self) -> list[Issue]:
        return [*self.sources[0].issues, *self.sources[1].issues, *self.trace_issues]


def digest(file: InputFile) -> str:
    return sha256(file.text.removeprefix("\ufeff").encode("utf-8")).hexdigest()


def load_profile(file: InputFile) -> Profile:
    try:
        return Profile.model_validate(yaml.load(file.text, Loader=_LedgerLoader))
    except (ValueError, yaml.YAMLError) as error:
        raise ValueError(f"{file.name}: {error}") from error


def api_rows(source: InputFile, required: tuple[str, ...], aliases: dict[str, str], optional: tuple[str, ...]):
    records = decode_json(source.text, source.name)
    if not isinstance(records, list):
        raise ValueError(f"{source.name}: 明細を配列で返してください。")
    columns = {column: aliases.get(column, column) for column in (*required, *optional)}
    if len(columns) != len(set(columns.values())):
        raise ValueError(f"{source.name}: 同じAPI項目を複数の項目に割り当てています。")
    for index, item in enumerate(records, 1):
        if not isinstance(item, dict):
            yield index, {}, False
            continue
        fields = {}
        valid = all(columns[field] in item for field in required)
        for column, name in columns.items():
            value = item.get(name)
            if isinstance(value, str):
                fields[column] = value.strip()
            elif isinstance(value, bool) and column in ("reversible", "retryable"):
                fields[column] = str(value).lower()
            elif value is not None:
                valid = False
            else:
                fields[column] = ""
        yield index, fields, valid


def rows(file: InputFile, required: tuple[str, ...], aliases: dict[str, str], optional: tuple[str, ...] = ()):
    if file.kind == "api":
        yield from api_rows(file, required, aliases, optional)
        return
    reader = csv.reader(StringIO(file.text.removeprefix("\ufeff"), newline=""), strict=True)
    try:
        header = [name.strip() for name in next(reader, [])]
        if not header or "" in header or len(header) != len(set(header)):
            raise ValueError(f"{file.name}: CSVの列見出しが空欄または重複しています。")
        names = [aliases.get(column, column) for column in required]
        if len(names) != len(set(names)) or any(name not in header for name in names):
            raise ValueError(f"{file.name}: 必須列の対応を確認してください（{', '.join(names)}）。")
        columns = {column: source for column, source in aliases.items() if source in header}
        missing_aliases = sorted(set(aliases.values()) - set(header))
        if missing_aliases:
            raise ValueError(f"{file.name}: 対応表の列が見つかりません（{', '.join(missing_aliases)}）。")
        # Two different meanings cannot be read from the same input column.
        effective = [columns.get(column, column) for column in (*required, *optional)
                     if columns.get(column, column) in header]
        if len(effective) != len(set(effective)):
            raise ValueError(f"{file.name}: 同じ列を複数の項目に割り当てています。")
        while True:
            line = reader.line_num + 1
            record = next(reader, None)
            if record is None:
                break
            if not any(cell.strip() for cell in record):
                continue
            # CSV rows may be shorter or longer than the header; extra or missing cells are ignored here.
            fields = {name: value.strip() for name, value in zip(header, record, strict=False)}
            fields.update({column: fields.get(name, "") for column, name in columns.items()})
            yield line, fields, len(record) == len(header)
    except csv.Error as error:
        raise ValueError(f"{file.name} {reader.line_num}行: CSVを読み取れません。{error}") from error


def malformed_row(source: InputFile) -> str:
    if source.kind == "api":
        return "APIの明細項目またはデータ形式を確認してください。数量は文字列で指定します。"
    return "列数が見出しと一致しません。"


def required_field(fields: dict[str, str], name: str) -> str:
    value = fields.get(name, "")
    if not value or len(value) > 160:
        raise ValueError(f"{name} の値を確認してください。")
    return value


def flag(value: str) -> bool:
    if value.lower() in ("", "false", "0"):
        return False
    if value.lower() in ("true", "1"):
        return True
    raise ValueError("真偽値には true または false を指定してください。")


@lru_cache(maxsize=128)
def conversion(unit: str, base: str, factor: Decimal) -> DslNode:
    return DslNode(op="ConvertUnit", args=[DslNode(op="Copy", field_id="quantity")],
                   from_unit=unit, to_unit=base, factor=format(factor, "f"), target_type="decimal")


def quantity_ticks(quantity: str, unit: str, rule: QuantityRule, *, reversal: bool) -> tuple[int, bool]:
    if not QUANTITY.fullmatch(quantity):
        raise ValueError("数量は固定小数点の数値を指定してください。")
    value = Decimal(quantity)
    if (reversal and value >= 0) or (not reversal and value <= 0):
        raise ValueError("実績は正、元伝票を参照する取消は負の数量を指定してください。")
    factor = Decimal(1) if unit == rule.base else rule.factors.get(unit)
    if factor is None:
        raise ValueError(f"{unit} から {rule.base} への換算係数が未登録です。")
    with localcontext() as context:
        context.prec = 40
        converted = Decimal(execute_dsl(conversion(unit, rule.base, factor), {"quantity": quantity}))
        scaled = converted.scaleb(rule.scale)
        integer = scaled.to_integral_value(rounding=ROUND_HALF_EVEN)
    rounded = scaled != integer
    if rounded and rule.rounding == "exact":
        raise ValueError("換算後の数量を指定された小数桁で正確に表せません。")
    if abs(integer) > 10**15:
        raise ValueError("換算後の数量が対応範囲を超えています。")
    return int(integer), rounded


def source_rows(file: InputFile, side: Side, profile: Profile):
    extract = getattr(profile, side)
    movements: list[Row] = []
    issues: list[Issue] = []
    records = outside_site = after_cutoff = 0
    for line, fields, valid_width in rows(file, REQUIRED_COLUMNS, extract.columns, OPTIONAL_COLUMNS):
        records += 1
        key = None
        try:
            if not valid_width:
                raise ValueError(malformed_row(file))
            site = required_field(fields, "site")
            site = extract.site_codes.get(site, site)
            if site != profile.site:
                outside_site += 1
                continue
            order, item = required_field(fields, "order_id"), required_field(fields, "item")
            key = Key(site, extract.order_codes.get(order, order), extract.item_codes.get(item, item))
            occurred_at = parse_time(fields["occurred_at"])
            posted_at = parse_time(fields["posted_at"])
            if posted_at > profile.as_of:
                after_cutoff += 1
                continue
            if posted_at < occurred_at:
                raise ValueError("登録時刻が発生時刻より前です。")
            record_id = required_field(fields, "record_id")
            quantity, unit = required_field(fields, "quantity"), required_field(fields, "unit")
            event_id, reversal_of = fields.get("event_id", ""), fields.get("reversal_of", "")
            if max(len(event_id), len(reversal_of)) > 160:
                raise ValueError("イベントIDまたは取消元の識別子が長すぎます。")
            reversible = flag(fields.get("reversible", ""))
        except ValueError as error:
            issues.append(Issue(side, file.name, line, "row", str(error), key))
            continue
        try:
            ticks, rounded = quantity_ticks(quantity, unit, profile.unit(key.item), reversal=bool(reversal_of))
        except ValueError as error:
            ticks, rounded = None, False
            issues.append(Issue(side, file.name, line, "quantity", str(error), key))
        movements.append(Row(side, file.name, line, record_id, key, quantity, unit,
                             occurred_at, posted_at, event_id, reversal_of, reversible, ticks, rounded))
    return movements, issues, records, outside_site, after_cutoff


def prepare_source(file: InputFile, side: Side, profile: Profile) -> Source:
    movements, issues, records, outside_site, after_cutoff = source_rows(file, side, profile)
    by_id = defaultdict(list)
    for row in movements:
        by_id[row.record_id].append(row)
    originals = {name: members[0] for name, members in by_id.items()
                 if len(members) == 1 and not members[0].reversal_of}
    in_period = {row.ref for row in movements
                 if profile.period_start <= row.occurred_at < profile.period_end}
    included = set()
    reversals = defaultdict(list)

    def warn(row: Row, code: str, message: str, key: Key | None = None):
        issues.append(Issue(side, file.name, row.line, code, message, key or row.key))

    for row in movements:
        if not row.reversal_of:
            if row.ref in in_period:
                included.add(row.ref)
                if len(by_id[row.record_id]) > 1:
                    warn(row, "duplicate_row", "同じ明細IDが抽出内に複数あります。元の登録件数を確認してください。")
            continue
        original = originals.get(row.reversal_of)
        if original and original.ref not in in_period and original.key == row.key:
            continue
        if original or row.occurred_at >= profile.period_start:
            included.add(row.ref)
        else:
            continue
        if original is None:
            warn(row, "reversal_target", "取消元の明細を一意に参照できません。")
            continue
        if (original.key != row.key or row.posted_at < original.posted_at
                or row.occurred_at < original.occurred_at or len(by_id[row.record_id]) > 1):
            warn(row, "reversal_target", "取消元と拠点・指図・品目・時刻・明細IDの関係を確認してください。")
            if original.key != row.key and original.ref in in_period:
                warn(row, "reversal_target", "別の指図・品目にこの明細を参照する取消があります。", original.key)
            continue
        reversals[original.ref].append(row)

    # Context rows from outside the period only contribute when needed by a reviewable movement.
    quantities = {row.line for row in movements if row.ref in included}
    issues = [issue for issue in issues if issue.code != "quantity" or issue.line in quantities]
    postings = []
    for original in originals.values():
        if original.ref not in in_period or original.ticks is None:
            continue
        corrections = tuple(reversals[original.ref])
        if any(row.ticks is None for row in corrections):
            continue
        net = original.ticks + sum(row.ticks for row in corrections)
        if net < 0:
            warn(original, "over_reversal", "取消数量の合計が元の実績数量を超えています。")
            continue
        postings.append(Posting(original, net, corrections))

    return Source(side, file, [row for row in movements if row.ref in included],
                  postings, records, outside_site, after_cutoff, issues)


def read_trace(file: InputFile, profile: Profile) -> tuple[list[Trace], list[Issue]]:
    traces, issues = [], []
    for line, fields, valid_width in rows(file, TRACE_COLUMNS, {}, TRACE_OPTIONAL_COLUMNS):
        try:
            if not valid_width:
                raise ValueError(malformed_row(file))
            at = parse_time(fields["at"])
            if at > profile.as_of:
                continue
            kind = required_field(fields, "kind")
            if kind not in ("sent", "posted", "rejected"):
                raise ValueError("ログ種別は sent、posted、rejected のいずれかを指定してください。")
            target = required_field(fields, "erp_record_id") if kind == "posted" else ""
            quantity, unit = fields.get("allocated_quantity", ""), fields.get("allocation_unit", "")
            if bool(quantity) != bool(unit) or (quantity and kind != "posted"):
                raise ValueError("登録数量を使う場合は posted ログに数量と単位の両方を指定してください。")
            traces.append(Trace(file.name, line, kind, required_field(fields, "event_id"),
                                required_field(fields, "mes_record_id"), target, at,
                                flag(fields.get("retryable", "")), quantity, unit))
        except ValueError as error:
            issues.append(Issue("trace", file.name, line, "trace_row", str(error)))
    return traces, issues


def prepare(profile_file: InputFile, erp: InputFile, mes: InputFile, trace: InputFile | None = None) -> Prepared:
    profile = load_profile(profile_file)
    traces, trace_issues = read_trace(trace, profile) if trace else ([], [])
    erp_side, mes_side = Sides
    sources = (prepare_source(erp, erp_side, profile), prepare_source(mes, mes_side, profile))
    return Prepared(profile, profile_file, sources, trace, traces, trace_issues)


def prepare_api(settings: dict, exports: dict) -> Prepared:
    """Normalize snapshots from the read APIs using the same rules as CSV imports."""
    if not isinstance(settings, dict) or not isinstance(exports, dict):
        raise ValueError("APIの照合条件と取得結果を確認してください。")
    as_of = parse_time(settings.get("as_of"))
    profile = dict(settings)
    sources = {}
    for key, label in (("erp", "ERP API"), ("mes", "MES API"), ("trace", "送受信履歴API")):
        response = exports.get(key)
        if key == "trace" and response is None:
            continue
        if (not isinstance(response, dict) or response.get("source") != key
                or response.get("site") != profile.get("site") or parse_time(response.get("as_of")) != as_of
                or not isinstance(response.get("items"), list)):
            raise ValueError(f"{label}の取得結果が照合条件と一致しません。")
        if key in Sides:
            extract = profile.get(key, {})
            if not isinstance(extract, dict):
                raise ValueError(f"{label}の収録範囲を確認してください。")
            profile[key] = {**extract, "coverage_start": response.get("coverage_start"),
                            "coverage_through": response.get("coverage_through")}
        sources[key] = InputFile(label, json.dumps(response["items"], ensure_ascii=False, sort_keys=True, allow_nan=False), "api")
    return prepare(InputFile("IFプロファイル", json.dumps(profile, ensure_ascii=False, sort_keys=True, allow_nan=False)),
                   sources["erp"], sources["mes"], sources.get("trace"))
