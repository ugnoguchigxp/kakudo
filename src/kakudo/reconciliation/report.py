"""Run reconciliation, record reproducible inputs, and export the review data."""

from collections import Counter, defaultdict
import csv
from dataclasses import asdict
from hashlib import sha256
from io import StringIO
import json
from time import monotonic

from kakudo.mapping.jsonio import decode_json

from .evidence import index_traces
from .intake import Prepared, digest
from .matching import Group
from .models import InputFile, Issue, Key, QuantityRule, Row, Sides, parse_time
from .review import Scope, analyze, eligible_operations, plans


SCHEMA = "kakudo.reconciliation.v1"


def hash_value(value) -> str:
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def file_identity(file: InputFile) -> dict:
    return {"file": file.name, "sha256": digest(file), "kind": file.kind}


def scope_fields(data: Prepared) -> dict:
    profile = data.profile
    return {"name": profile.name, "version": profile.version, "site": profile.site,
            "period_start": profile.period_start.isoformat(), "period_end": profile.period_end.isoformat(),
            "as_of": profile.as_of.isoformat(), "delay_minutes": profile.delay_minutes}


def summary(data: Prepared, issues: list[Issue]) -> dict:
    profile = data.profile
    inputs = {}
    for source in data.sources:
        extract = getattr(profile, source.side)
        inputs[source.side] = {**file_identity(source.file),
                               "records": source.records, "selected_rows": len(source.rows),
                               "postings": len(source.postings), "outside_site": source.outside_site,
                               "after_cutoff": source.after_cutoff, "complete": profile.complete(source.side),
                               "coverage_start": extract.coverage_start.isoformat(),
                               "coverage_through": extract.coverage_through.isoformat()}
    inputs["profile"] = file_identity(data.profile_file)
    if data.trace_file:
        inputs["trace"] = {**file_identity(data.trace_file), "records": len(data.traces)}
    run_id = hash_value({key: value["sha256"] for key, value in inputs.items()})
    rules = profile.model_dump(mode="json", exclude={
        "period_start": True, "period_end": True, "as_of": True,
        "erp": {"coverage_start", "coverage_through"}, "mes": {"coverage_start", "coverage_through"},
    })
    return {"schema_version": SCHEMA, "run_id": run_id, "rules_sha256": hash_value(rules),
            "scope": scope_fields(data), "inputs": inputs, "issues": [asdict(issue) for issue in issues]}


def preflight(data: Prepared) -> dict:
    _, issues = index_traces([row for source in data.sources for row in source.rows], data.traces, data.profile)
    return summary(data, [*data.issues, *issues])


def group_payload(group: Group, unit: QuantityRule) -> dict:
    return {"basis": group.basis, "erp": [row.ref for row in group.erp], "mes": [row.ref for row in group.mes],
            "difference": unit.display(group.delta)}


def row_payload(row: Row, unit: QuantityRule, redundant: set[str]) -> dict:
    return {"ref": row.ref, "record_id": row.record_id, "side": row.side, "file": row.file, "line": row.line,
            "occurred_at": row.occurred_at.isoformat(), "posted_at": row.posted_at.isoformat(),
            "quantity": row.quantity, "unit": row.unit, "converted": unit.display(row.ticks),
            "rounded": row.rounded, "event_id": row.event_id, "reversal_of": row.reversal_of,
            "reversible": row.reversible, "redundant": row.record_id in redundant and row.side == "erp"}


def reconcile(data: Prepared, previous: dict | None = None) -> dict:
    profile = data.profile
    all_rows = [row for source in data.sources for row in source.rows]
    traces, trace_issues = index_traces(all_rows, data.traces, profile)
    issues = [*data.issues, *trace_issues]
    report = summary(data, issues)
    case_rows, case_postings, case_issues = defaultdict(list), defaultdict(list), defaultdict(list)
    global_issues = [issue for issue in issues if issue.key is None]
    for row in all_rows:
        case_rows[row.key].append(row)
    for source in data.sources:
        for posting in source.postings:
            case_postings[(posting.row.key, source.side)].append(posting)
    for issue in issues:
        if issue.key:
            case_issues[issue.key].append(issue)

    cases, pending_repairs = [], []
    deadline = monotonic() + profile.search.timeout_seconds
    for key in sorted(case_rows.keys() | case_issues.keys()):
        local_issues = [*case_issues[key], *global_issues]
        scope = Scope(key, tuple(case_postings[key, "erp"]), tuple(case_postings[key, "mes"]),
                      tuple(traces.get(key, ())), bool(local_issues))
        result = analyze(scope, profile, deadline)
        unit = profile.unit(key.item)
        missing_totals = {issue.source for issue in local_issues}
        erp, mes = (None if side in missing_totals else total for side, total in zip(Sides, scope.total, strict=True))
        difference = None if erp is None or mes is None else erp - mes
        redundant = set(result.receipts.redundant) if result.receipts else set()
        case = {
            "id": hash_value(asdict(key))[:20], **asdict(key), "status": result.status,
            "quantity_unit": unit.base, "tolerance": format(unit.tolerance, "f"),
            "quantity_rule": unit.model_dump(mode="json"),
            "totals": {"erp": unit.display(erp), "mes": unit.display(mes), "difference": unit.display(difference)},
            "rows": [row_payload(row, unit, redundant) for row in case_rows[key]],
            "confirmed": [group_payload(group, unit) for group in result.confirmed],
            "components": [{"refs": component.refs, "status": component.status,
                            "choices": [[group_payload(group, unit) for group in choice]
                                        for choice in component.choices]} for component in result.components],
            "findings": [asdict(finding) for finding in result.findings],
            "unmatched": result.unmatched,
            "trace": [{**{field: value for field, value in asdict(log).items() if field != "allocated_ticks"},
                       "at": log.at.isoformat(), "allocated": unit.display(log.allocated_ticks)}
                      for log in scope.traces],
            "repairs": [],
        }
        cases.append(case)
        operations = eligible_operations(scope, result, profile)
        if operations:
            pending_repairs.append((case, scope, operations))
    # Finish matching the observed data before simulations use the remaining search time.
    for case, scope, operations in pending_repairs:
        case["repairs"] = plans(scope, operations, profile, deadline)
    report["cases"] = cases
    report["counts"] = dict(Counter(case["status"] for case in cases))
    if previous is not None:
        report["comparison"] = compare(previous, report)
    return report


def read_previous(file: InputFile | None) -> dict | None:
    if file is None:
        return None
    previous = decode_json(file.text.removeprefix("\ufeff"), file.name)
    if not isinstance(previous, dict):
        raise ValueError("前回の照合結果JSONを確認してください。")
    return previous


def compare(previous: dict, current: dict) -> dict:
    try:
        if previous["schema_version"] != SCHEMA or not isinstance(previous["cases"], list):
            raise ValueError
        scope = previous["scope"]
        compatible = all(scope[field] == current["scope"][field] for field in ("name", "site")) and all(
            parse_time(scope[field]) == parse_time(current["scope"][field]) for field in ("period_start", "period_end"))
        ordered = parse_time(scope["as_of"]) <= parse_time(current["scope"]["as_of"])
        past_id = previous["run_id"]
        if not isinstance(past_id, str) or not past_id:
            raise ValueError
        before = {case["id"]: (case["status"], case["totals"]["difference"], case["quantity_unit"],
                               case["order_id"], case["item"]) for case in previous["cases"]}
        if len(before) != len(previous["cases"]) or any(
            not isinstance(key, str) or not isinstance(status, str) or not isinstance(unit, str)
            or (delta is not None and not isinstance(delta, str))
            or not isinstance(order, str) or not isinstance(item, str)
            for key, (status, delta, unit, order, item) in before.items()
        ):
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        raise ValueError("前回の照合結果JSONを確認してください。") from error
    if not compatible:
        raise ValueError("前回の結果と今回のIF・拠点・対象期間をそろえてください。")
    if not ordered:
        raise ValueError("今回の基準時点より後の結果は比較できません。")
    after = {case["id"]: case for case in current["cases"]}
    rules_changed = previous.get("rules_sha256") != current["rules_sha256"]
    changes = []
    for case_id in sorted(before.keys() | after.keys()):
        old_status, old_delta, old_unit, old_order, old_item = before.get(case_id, (None,) * 5)
        case = after.get(case_id)
        status, delta, unit = ((case["status"], case["totals"]["difference"], case["quantity_unit"])
                               if case else (None, None, None))
        if (old_status, old_delta, old_unit) == (status, delta, unit):
            continue
        change = "new" if old_status is None else "unobserved" if status is None else (
            "resolved" if status == "matched" and old_status != "matched" and not rules_changed else "changed")
        changes.append({"case_id": case_id, "order_id": case["order_id"] if case else old_order,
                        "item": case["item"] if case else old_item,
                        "change": change, "before_status": old_status, "after_status": status,
                        "before_difference": old_delta, "after_difference": delta, "before_unit": old_unit,
                        "after_unit": unit})
    return {"previous_run": past_id, "previous_as_of": scope["as_of"],
            "rules_changed": rules_changed, "changes": changes}


def csv_cell(value):
    # Quoted CSV fields can still be interpreted as formulas by spreadsheet applications.
    if isinstance(value, str) and value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def exceptions_csv(report: dict) -> str:
    output = StringIO(newline="")
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(("case_id", "site", "order_id", "item", "status", "reason", "erp_quantity", "mes_quantity",
                     "difference", "unit", "source_refs", "evidence_lines", "message", "next_step"))
    for case in report["cases"]:
        if case["status"] == "matched":
            continue
        findings = case["findings"] or [{"code": case["status"], "refs": (), "evidence": (), "message": "", "next": ""}]
        for finding in findings:
            writer.writerow((*[csv_cell(case[key]) for key in ("id", "site", "order_id", "item", "status")],
                             finding["code"], *(case["totals"][key] for key in ("erp", "mes", "difference")),
                             csv_cell(case["quantity_unit"]), " ".join(finding["refs"]),
                             " ".join(str(line) for line in finding["evidence"]), csv_cell(finding["message"]),
                             csv_cell(finding["next"])))
    for issue in report["issues"]:
        key = issue["key"] or {}
        writer.writerow(("", *[csv_cell(key.get(field)) for field in ("site", "order_id", "item")],
                         "input_issue", issue["code"], "", "", "", "", csv_cell(f"{issue['file']}:{issue['line']}"),
                         "", csv_cell(issue["message"]), ""))
    return output.getvalue()
