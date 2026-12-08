import csv
from dataclasses import replace
from datetime import datetime
from decimal import Decimal
from io import StringIO
from itertools import combinations
import json
from pathlib import Path
import sqlite3
from time import monotonic

import pytest
import yaml

from kakudo.reconciliation.intake import OPTIONAL_COLUMNS, REQUIRED_COLUMNS, prepare, prepare_api, quantity_ticks
from kakudo.reconciliation.matching import Group, resolve
from kakudo.reconciliation.models import InputFile, Key, Posting, QuantityRule, Row
from kakudo.reconciliation import matching, report as report_module
from kakudo.reconciliation.report import exceptions_csv, preflight, read_previous, reconcile


SAMPLE = Path(__file__).resolve().parents[1] / "examples/transaction-reconciliation/sample"
POST_COLUMNS = (*REQUIRED_COLUMNS, *OPTIONAL_COLUMNS)
TRACE_COLUMNS = ("kind", "event_id", "mes_record_id", "erp_record_id", "at", "retryable",
                 "allocated_quantity", "allocation_unit")


def at(clock):
    return f"2026-12-07T{clock}:00+09:00"


def csv_file(name, columns, records):
    output = StringIO()
    writer = csv.DictWriter(output, fieldnames=columns)
    writer.writeheader()
    writer.writerows(records)
    return InputFile(name, output.getvalue())


def record(name, quantity, *, event="", order="MO-01", occurred="09:20", posted="09:21", **fields):
    return {"record_id": name, "site": "A", "order_id": order, "item": "A-17", "quantity": quantity,
            "unit": "個", "occurred_at": at(occurred), "posted_at": at(posted), "event_id": event, **fields}


def receipt(source, target, amount, *, clock="09:23", event="EV-1"):
    return {"kind": "posted", "event_id": event, "mes_record_id": source, "erp_record_id": target,
            "at": at(clock), "allocated_quantity": amount, "allocation_unit": "個"}


def profile_at(clock="10:00"):
    profile = yaml.safe_load((SAMPLE / "profile.yaml").read_text())
    profile["as_of"] = at(clock)
    for side in ("erp", "mes"):
        profile[side]["coverage_through"] = at(clock)
    return profile


def build(erp, mes, history=None, profile=None):
    return prepare(InputFile("profile.yaml", yaml.safe_dump(profile or profile_at(), allow_unicode=True)),
                   csv_file("erp.csv", POST_COLUMNS, erp), csv_file("mes.csv", POST_COLUMNS, mes),
                   csv_file("trace.csv", TRACE_COLUMNS, history) if history is not None else None)


def sample():
    return prepare(*(InputFile.read(SAMPLE / filename) for filename in ("profile.yaml", "erp.csv", "mes.csv", "trace.csv")))


def test_exact_conversion_and_explicit_rounding():
    unit = QuantityRule(base="個", scale=2, factors={"箱": Decimal("2.25")})
    assert quantity_ticks("0.4", "箱", unit, reversal=False) == (90, False)
    assert quantity_ticks("-0.4", "箱", unit, reversal=True) == (-90, False)
    with pytest.raises(ValueError, match="正確に表せません"):
        quantity_ticks("0.1", "箱", unit, reversal=False)
    assert quantity_ticks("0.1", "箱", unit.model_copy(update={"rounding": "half_even"}), reversal=False) == (22, True)
    with pytest.raises(ValueError, match="換算係数"):
        quantity_ticks("1", "kg", unit, reversal=False)
    with pytest.raises(ValueError, match="固定小数点"):
        quantity_ticks("1e-1000000", "箱", unit, reversal=False)


def test_input_mapping_and_posting_cutoff():
    policy = profile_at()
    policy["mes"]["columns"] = {"record_id": "id", "item": "product"}
    policy["mes"]["item_codes"] = {"MES-A17": "A-17"}
    mes = record("M-1", 10, event="EV-1")
    mes["id"], mes["product"] = mes.pop("record_id"), "MES-A17"
    del mes["item"]
    columns = tuple({"record_id": "id", "item": "product"}.get(name, name) for name in POST_COLUMNS)
    data = prepare(InputFile("profile.yaml", yaml.safe_dump(policy, allow_unicode=True)),
                   csv_file("erp.csv", POST_COLUMNS, [record("E-1", 10, event="EV-1", posted="10:01")]),
                   csv_file("mes.csv", columns, [mes]))
    preview = preflight(data)
    assert preview["inputs"]["erp"]["after_cutoff"] == 1
    assert preview["inputs"]["mes"]["postings"] == 1
    [case] = reconcile(data)["cases"]
    assert case["item"] == "A-17"
    assert case["totals"] == {"erp": "0", "mes": "10", "difference": "-10"}
    assert case["status"] == "unmatched"


def test_malformed_rows_keep_physical_line_and_block_confirmation():
    erp = record("E-1\n次の行", 10, event="EV-1")
    unknown_unit = record("E-2", 10, unit="未登録")
    report = reconcile(build([erp, unknown_unit], [record("M-1", 10, event="EV-1")]))
    [issue] = report["issues"]
    assert (issue["source"], issue["line"], issue["code"]) == ("erp", 4, "quantity")
    [case] = report["cases"]
    assert case["status"] == "input_issue"
    assert case["confirmed"] == []
    assert case["totals"] == {"erp": None, "mes": "10", "difference": None}


def test_sample_platform_reconciliation_preserves_observations_and_plans():
    data = sample()
    report = reconcile(data)
    assert preflight(data)["run_id"] == report["run_id"]
    assert not report["issues"]
    cases = {case["order_id"]: case for case in report["cases"]}
    assert [case["status"] for case in cases.values()] == ["duplicate", "ambiguous", "waiting", "matched", "missing"]
    duplicate = cases["MO-2401"]
    assert duplicate["totals"] == {"erp": "160", "mes": "100", "difference": "60"}
    assert duplicate["confirmed"][0]["erp"] == ["erp:2"]
    assert duplicate["unmatched"] == ("erp:3",)
    [cancel] = duplicate["repairs"]
    assert cancel["actions"][0]["record_id"] == "E-782"
    assert cancel["after"] == "0"
    assert cancel["after_status"] == "matched"
    ambiguous = cases["MO-2402"]
    assert ambiguous["confirmed"] == []
    [component] = ambiguous["components"]
    assert len(component["choices"]) == 2
    assert {tuple(choice[0]["mes"]) for choice in component["choices"]} == {("mes:4", "mes:5"), ("mes:4", "mes:6")}
    assert not ambiguous["repairs"]
    assert cases["MO-2403"]["findings"][0]["deadline"] == at("10:12")
    [retry] = cases["MO-2405"]["repairs"]
    assert retry["actions"][0]["kind"] == "replay"
    assert retry["after_status"] == "matched"
    assert "MO-2401" in exceptions_csv(report)
    assert "MO-2404" not in exceptions_csv(report)


def test_api_snapshots_use_the_same_rules_and_source_coverage_as_csv():
    profile = profile_at()
    erp, mes = [record("E-1", "40", event="EV-1")], [record("M-1", "40", event="EV-1")]
    sources = {
        side: {"source": side, "site": "A", "as_of": at("10:00"), "coverage_start": at("09:00"),
               "coverage_through": at("10:00"), "items": items}
        for side, items in (("erp", erp), ("mes", mes))
    }
    report = reconcile(prepare_api(profile, sources))
    [case] = report["cases"]
    [csv_case] = reconcile(build(erp, mes, profile=profile))["cases"]
    assert case["status"] == csv_case["status"] == "matched"
    assert case["totals"] == csv_case["totals"]
    assert report["inputs"]["erp"]["kind"] == "api"
    assert case["rows"][0]["file"] == "ERP API"
    assert case["rows"][0]["line"] == 1

    sources["erp"]["coverage_through"] = at("09:40")
    assert reconcile(prepare_api(profile, sources))["cases"][0]["status"] == "scope_incomplete"
    assert profile["erp"]["coverage_through"] == at("10:00")
    sources["erp"]["as_of"] = at("09:59")
    with pytest.raises(ValueError, match="取得結果が照合条件"):
        prepare_api(profile, sources)


def test_malformed_api_quantity_is_flagged_at_its_record():
    sources = {
        side: {"source": side, "site": "A", "as_of": at("10:00"), "coverage_start": at("09:00"),
               "coverage_through": at("10:00"), "items": [record(side, amount, event="EV-1")]}
        for side, amount in (("erp", 10.0), ("mes", "10"))
    }
    result = reconcile(prepare_api(profile_at(), sources))
    [issue] = result["issues"]
    assert (issue["file"], issue["line"]) == ("ERP API", 1)
    assert result["cases"][0]["status"] == "input_issue"


def test_registered_split_is_distinct_from_double_posting_and_requires_quantities():
    mes = [record("M-1", 100, event="EV-1")]
    erp = [record("E-1", 40), record("E-2", 60, posted="09:22", reversible="true")]
    trace = [receipt("M-1", "E-1", 40), receipt("M-1", "E-2", 60)]
    [case] = reconcile(build(erp, mes, trace))["cases"]
    assert case["status"] == "matched"
    assert case["confirmed"][0]["erp"] == ["erp:2", "erp:3"]
    assert not case["repairs"]
    erp = [record("E-1", 100), record("E-2", 100, posted="09:22", reversible="true")]
    trace = [receipt("M-1", "E-1", 100), receipt("M-1", "E-2", 100)]
    for row in trace:
        for field in ("allocated_quantity", "allocation_unit"):
            del row[field]
    [case] = reconcile(build(erp, mes, trace))["cases"]
    assert case["status"] == "difference"
    assert not case["repairs"]


@pytest.mark.parametrize(("posted", "original"), [("0.7", "1.4"), ("1", "1")])
def test_rounded_receipts_cannot_prove_a_duplicate_or_support_cancellation(posted, original):
    policy = profile_at()
    policy["default_unit"]["rounding"] = "half_even"
    erp = [record("E-1", posted), record("E-2", posted, posted="09:22", reversible="true")]
    mes = [record("M-1", original, event="EV-1")]
    trace = [receipt("M-1", "E-1", "0.7"), receipt("M-1", "E-2", "0.7")]
    [case] = reconcile(build(erp, mes, trace, policy))["cases"]
    assert case["status"] == "difference"
    assert not any(finding["code"] == "duplicate" for finding in case["findings"])
    assert not case["repairs"]
    assert all(log["allocation_rounded"] for log in case["trace"])


def test_conflicting_event_ids_for_the_same_mes_row_prevent_replay():
    trace = [{"kind": "sent", "event_id": "EV-1", "mes_record_id": "M-1", "at": at("09:22")},
             {"kind": "rejected", "event_id": "EV-2", "mes_record_id": "M-1", "at": at("09:23"), "retryable": "true"}]
    data = build([], [record("M-1", 40)], trace)
    assert {issue["line"] for issue in preflight(data)["issues"]} == {2, 3}
    [case] = reconcile(data)["cases"]
    assert case["status"] == "input_issue" and not case["repairs"]


def test_shared_event_id_spanning_two_orders_is_not_confirmed_per_order():
    data = build([record("E-1", 20, event="EV-1", order="MO-1"), record("E-2", 40, event="EV-1", order="MO-2")],
                 [record("M-1", 20, event="EV-1", order="MO-1"), record("M-2", 40, event="EV-1", order="MO-2")])
    result = reconcile(data)
    assert len(result["issues"]) == 4
    assert all(case["status"] == "input_issue" and not case["confirmed"] for case in result["cases"])


def test_opposite_differences_are_visible_when_sql_totals_balance():
    erp = [record("E-1", 40, event="EV-1"), record("E-2", 60, event="EV-2")]
    mes = [record("M-1", 60, event="EV-1"), record("M-2", 40, event="EV-2")]
    with sqlite3.connect(":memory:") as sql:
        sql.execute("CREATE TABLE movement (side, order_id, quantity INTEGER)")
        for side, rows in (("erp", erp), ("mes", mes)):
            sql.executemany("INSERT INTO movement VALUES (?, ?, ?)",
                            [(side, row["order_id"], row["quantity"]) for row in rows])
        [(_, aggregate)] = sql.execute("SELECT order_id, SUM(CASE side WHEN 'erp' THEN quantity ELSE -quantity END) "
                                      "FROM movement GROUP BY order_id").fetchall()
    assert aggregate == 0
    [case] = reconcile(build(erp, mes))["cases"]
    assert case["status"] == "difference"
    assert {group["difference"] for group in case["confirmed"]} == {"-20", "20"}


def test_allocated_event_differences_remain_visible_inside_a_balanced_aggregate():
    erp = [record("E-1", 100)]
    mes = [record("M-1", 40, event="EV-1"), record("M-2", 60, event="EV-2")]
    trace = [receipt("M-1", "E-1", 60), receipt("M-2", "E-1", 40, event="EV-2")]
    [case] = reconcile(build(erp, mes, trace))["cases"]
    assert case["status"] == "difference"
    assert case["totals"]["difference"] == "0"
    assert [finding["refs"] for finding in case["findings"]] == [("mes:2", "erp:2"), ("mes:3", "erp:2")]


def test_exclusive_selection_agrees_with_exhaustive_search():
    moment = datetime.fromisoformat(at("09:20"))

    def posting(side, line, quantity):
        row = Row(side, side, line, str(line), Key("A", "O", "P"), str(quantity), "個",
                  moment, moment, ticks=quantity)
        return Posting(row, quantity)

    a, b = posting("erp", 1, 100), posting("erp", 2, 60)
    split, first, second = posting("mes", 1, 40), posting("mes", 2, 60), posting("mes", 3, 60)
    candidates = [Group((a,), (split, first), "quantity"), Group((a,), (split, second), "quantity"),
                  Group((b,), (first,), "quantity")]
    refs = tuple(sorted({ref for group in candidates for ref in group.refs}))
    result = resolve(refs, candidates, monotonic() + 5)
    [selected] = result.choices
    best = max(sum(group.explained for group in subset)
               for size in range(len(candidates) + 1) for subset in combinations(candidates, size)
               if all(not set(left.refs).intersection(right.refs) for left, right in combinations(subset, 2)))
    assert result.status == "suggested"
    assert sum(group.explained for group in selected) == best == 160
    assert resolve(refs, candidates, monotonic() - 1).status == "limited"


def test_candidate_limit_leaves_the_whole_conflict_unconfirmed():
    policy = profile_at()
    policy["search"] = {"max_candidates": 1}
    report = reconcile(build([record("E-1", 10)], [record("M-1", 10), record("M-2", 10)], profile=policy))
    [case] = report["cases"]
    assert case["status"] == "limited"
    assert not case["confirmed"] and not case["repairs"]
    assert case["components"][0]["refs"] == ("erp:2", "mes:2", "mes:3")


def test_resending_does_not_reset_the_observed_delivery_deadline():
    mes = [record("M-1", 40, event="EV-1")]
    trace = [{"kind": "sent", "mes_record_id": "M-1", "event_id": "EV-1", "at": at(clock)}
             for clock in ("09:21", "09:58")]
    [case] = reconcile(build([], mes, trace))["cases"]
    assert case["status"] == "missing"
    assert case["findings"][0]["evidence"] == (2, 3)
    assert not case["repairs"]


def test_incomplete_coverage_and_unapproved_cancellation_do_not_offer_repairs():
    policy = profile_at()
    policy["erp"]["coverage_through"] = at("09:30")
    erp = [record("E-1", 40, reversible="false"), record("E-2", 40, posted="09:22", reversible="false")]
    mes = [record("M-1", 40, event="EV-1")]
    trace = [receipt("M-1", "E-1", 40), receipt("M-1", "E-2", 40)]
    [provisional] = reconcile(build(erp, mes, trace, policy))["cases"]
    assert provisional["status"] == "scope_incomplete" and not provisional["repairs"]
    [complete] = reconcile(build(erp, mes, trace))["cases"]
    assert complete["status"] == "duplicate" and not complete["repairs"]


def test_trace_requires_unique_source_and_repeated_extract_rows_are_not_duplicate_postings():
    erp = [record("E-1", 40), record("E-1", 40)]
    mes = [record("M-1", 40, event="EV-1")]
    report = reconcile(build(erp, mes, [receipt("M-1", "E-1", 40)]))
    assert {issue["code"] for issue in report["issues"]} == {"duplicate_row", "trace_reference"}
    [case] = report["cases"]
    assert case["status"] == "input_issue"
    assert case["totals"]["erp"] is None and not case["repairs"]


def test_post_cutoff_cancellation_reconciles_on_next_snapshot_and_can_be_compared():
    before = reconcile(sample())
    data = sample()
    after_erp = replace(data.sources[0].file, text=data.sources[0].file.text +
                        "E-783,A,MO-2401,A-17,-60,個," + at("10:03") + "," + at("10:04") + ",,E-782,false\n")
    pending = reconcile(prepare(data.profile_file, after_erp, data.sources[1].file, data.trace_file))
    assert pending["cases"][0]["status"] == "duplicate"
    profile = InputFile("profile-after.yaml", yaml.safe_dump(profile_at("10:12"), allow_unicode=True))
    after = reconcile(prepare(profile, after_erp, data.sources[1].file, data.trace_file), before)
    duplicate = after["cases"][0]
    assert duplicate["status"] == "matched"
    assert duplicate["totals"]["difference"] == "0"
    assert duplicate["rows"][-1]["record_id"] == "M-042"
    assert any(row["record_id"] == "E-783" and row["reversal_of"] == "E-782" for row in duplicate["rows"])
    changes = {change["order_id"]: change for change in after["comparison"]["changes"]}
    assert changes["MO-2401"]["change"] == "resolved"
    assert changes["MO-2403"]["after_status"] == "missing"
    assert not after["comparison"]["rules_changed"]


def test_repair_simulation_cannot_use_search_time_before_later_observed_cases(monkeypatch):
    erp = [record("E-1", 40, order="MO-1"),
           record("E-2", 40, order="MO-1", posted="09:22", reversible="true"),
           record("E-3", 50, order="MO-2")]
    mes = [record("M-1", 40, order="MO-1", event="EV-1"), record("M-2", 50, order="MO-2")]
    trace = [receipt("M-1", "E-1", 40), receipt("M-1", "E-2", 40)]
    clock = [0.0]
    simulate = report_module.plans

    def slow_simulation(scope, operations, profile, deadline):
        clock[0] = deadline + 1
        return simulate(scope, operations, profile, deadline)

    monkeypatch.setattr(report_module, "monotonic", lambda: clock[0])
    monkeypatch.setattr(matching, "monotonic", lambda: clock[0])
    monkeypatch.setattr(report_module, "plans", slow_simulation)
    result = reconcile(build(erp, mes, trace))
    assert result["cases"][0]["repairs"][0]["after_status"] == "matched"
    assert result["cases"][1]["status"] == "suggested"


def test_previous_snapshot_decoding_accepts_bom_and_rejects_invalid_root():
    before = reconcile(sample())
    previous = read_previous(InputFile("previous.json", "\ufeff" + json.dumps(before, ensure_ascii=False)))
    assert reconcile(sample(), previous)["comparison"]["changes"] == []
    with pytest.raises(ValueError, match="前回の照合結果"):
        read_previous(InputFile("previous.json", "[]"))
