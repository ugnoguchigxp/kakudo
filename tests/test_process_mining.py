import csv
import json
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

from kakudo.ledger import Fact, load_ledger
from kakudo.process_mining import analyze
from kakudo.process_mining.cli import render_markdown


ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "examples" / "business-process-mining"
MANIFEST = DEMO / "analysis.yaml"
RECEIVED = "2026-11-04T16:00:00+09:00"
DUE = "2026-11-05T12:00:00+09:00"
SHIPPED = "2026-11-05T01:00:00Z"


def _order(id, received=RECEIVED, due=DUE, amount=120000, mode="single"):
    return id, received, due, amount, mode


def _received(id, when=RECEIVED):
    return id + "-received", id, "ORDER_CREATED", when, ""


def _shipped(id, when=SHIPPED):
    return id + "-shipped", id, "SHIPMENT_CONFIRMED", when, "shipment-1"


def _write_csv(root, file, fields, records):
    with (root / file).open("w", encoding="utf-8", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(fields)
        writer.writerows(records)


def _input(root, *, orders, erp=(), approval=(), wms=(), erp_sequence=False):
    config = yaml.safe_load(MANIFEST.read_text())
    order_config = config["orders"]
    order_config["file"] = "orders.csv"
    _write_csv(root, "orders.csv", [column for key, column in order_config.items() if key != "file"], orders)
    for source, records in [("erp", erp), ("approval", approval), ("wms", wms)]:
        spec = config["sources"][source]
        spec["file"] = source + ".csv"
        columns = ["event_id", "order_id", "activity", "occurred_at", "instance_id"]
        if source == "erp" and erp_sequence:
            spec["columns"]["sequence"] = "seq"
            columns.append("sequence")
        _write_csv(root, spec["file"], [spec["columns"][column] for column in columns], records)
    manifest = root / "analysis.yaml"
    manifest.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True), encoding="utf-8")
    return manifest


def _cases(result):
    return {case["id"]: case for case in result["cases"]}


def test_pairs_stages_by_execution_and_uses_recorded_time(tmp_path):
    path = _input(
        tmp_path,
        orders=[_order("A"), _order("B")],
        erp=[
            ("transfer-end", "A", "WMS_REQUEST_COMPLETED", "2026-11-05T08:05:10+09:00", "transfer"),
            _received("A"),
            ("transfer-start", "A", "WMS_REQUEST_STARTED", "2026-11-05T08:05:00+09:00", "transfer"),
            _received("B"),
        ],
        approval=[
            ("grant", "A", "APPROVED", "2026-11-05T08:02:00+09:00", "retry"),
            ("request", "A", "REQUESTED", "2026-11-04T18:00:00+09:00", "retry"),
            ("start", "A", "STARTED", "2026-11-05T08:00:00+09:00", "retry"),
            ("initial", "A", "REQUESTED", "2026-11-04T17:00:00+09:00", "initial"),
            ("initial-start", "A", "STARTED", "2026-11-04T17:10:00+09:00", "initial"),
            ("return", "A", "RETURNED", "2026-11-04T17:20:00+09:00", "initial"),
            ("b-initial", "B", "REQUESTED", "2026-11-04T18:00:00+09:00", "request"),
            ("b-granted", "B", "APPROVED", "2026-11-05T08:02:00+09:00", "request"),
        ],
        wms=[_shipped("A"), _shipped("B")],
    )
    result = analyze(path)
    a, b = _cases(result).values()
    first, retry = a["stages"]["approval"]
    assert (first["instance_id"], first["seconds"], first["work_seconds"]) == ("initial", 600, None)
    assert (retry["instance_id"], retry["seconds"], retry["work_seconds"]) == ("retry", 50_400, 120)
    assert a["stages"]["transfer"][0]["seconds"] == 10
    assert a["lead_seconds"] == 18 * 3600
    assert a["route"] == ("order_received", "approval_returned", "approval_granted", "shipped")
    assert a["approval"]["event_keys"] == ["approval:grant", "wms:A-shipped"]
    evidence = next(item for item in a["events"] if item["key"] == "approval:grant")
    assert evidence["row"] == {"source": "approval", "line": 2}
    assert evidence["occurred_at"] == "2026-11-04T23:02:00+00:00"
    assert evidence["original_time"] == "2026-11-05T08:02:00+09:00"
    assert b["approval"]["status"] == "compliant"
    assert b["stages"]["approval"][0]["seconds"] is None
    assert b["stages"]["approval"][0]["elapsed_seconds"] == 50_520
    measured = next(stage for stage in result["stages"] if stage["id"] == "approval")
    assert (measured["measured_orders"], measured["duration"]["samples"]) == (1, 2)


def test_rule_uses_approval_coverage_and_due_date_uses_confirmed_open_orders(tmp_path):
    early = "2026-11-01T16:00:00+09:00"
    path = _input(
        tmp_path,
        orders=[
            _order("early", received=early),
            _order("absent", amount=100000),
            _order("tied"),
            _order("late"),
            _order("equal", due="2026-12-01T00:00:00+09:00"),
            _order("cancelled"),
            _order("multiple"),
            _order("unknown_amount", amount=""),
        ],
        erp=[
            _received("early", early), _received("absent"), _received("tied"), _received("late"),
            _received("equal"), _received("cancelled"), _received("multiple"), _received("unknown_amount"),
            ("cancel", "cancelled", "ORDER_CANCELLED", "2026-11-04T18:00:00+09:00", ""),
        ],
        approval=[("grant", "tied", "APPROVED", "2026-11-05T10:00:00+09:00", "one")],
        wms=[
            _shipped("early", "2026-11-01T12:00:00Z"), _shipped("absent"),
            _shipped("tied"), _shipped("unknown_amount"), _shipped("multiple"),
            ("part-2", "multiple", "SHIPMENT_CONFIRMED", "2026-11-05T03:00:00Z", "shipment-2"),
        ],
    )
    cases = _cases(analyze(path))
    assert cases["early"]["approval"]["reason"] == "approval_coverage_incomplete"
    assert cases["early"]["route_reason"] == "milestone_coverage_incomplete"
    assert cases["absent"]["approval"]["status"] == "violation"
    assert cases["tied"]["approval"]["reason"] == "approval_shipping_order"
    assert cases["tied"]["route_reason"] == "milestone_order_uncertain"
    assert cases["late"]["deadline_reason"] == "open_after_deadline"
    assert cases["late"]["approval"]["status"] == "pending"
    assert cases["equal"]["deadline"] == "pending"
    assert cases["cancelled"]["deadline"] == "excluded"
    assert cases["multiple"]["state_reason"] == "multiple_shipments"
    assert cases["unknown_amount"]["approval"]["reason"] == "missing_order_amount"
    assert cases["unknown_amount"]["deadline"] == "on_time"


def test_only_explicit_source_sequence_resolves_equal_timestamps(tmp_path):
    time = "2026-11-04T17:00:00+09:00"
    path = _input(
        tmp_path,
        orders=[_order("A"), _order("B")],
        erp=[
            (*_received("A"), 1), (*_received("B"), 1),
            ("a-end", "A", "ADDRESS_CONFIRMED", time, "first", 3),
            ("a-start", "A", "ADDRESS_RETURNED", time, "first", 2),
            ("b-end", "B", "ADDRESS_CONFIRMED", time, "first", ""),
            ("b-start", "B", "ADDRESS_RETURNED", time, "first", ""),
        ],
        wms=[_shipped("A"), _shipped("B")],
        erp_sequence=True,
    )
    a, b = _cases(analyze(path)).values()
    assert a["route"] == ("order_received", "address_returned", "address_confirmed", "shipped")
    assert a["stages"]["address"][0]["seconds"] == 0
    assert b["route_reason"] == "milestone_order_uncertain"
    assert b["stages"]["address"][0]["status"] == "uncertain_interval"


def test_duplicates_conflicts_and_missing_coverage_do_not_look_like_open_orders(tmp_path):
    path = _input(
        tmp_path,
        orders=[_order("duplicate"), _order("one"), _order("two"), _order("uncovered")],
        erp=[_received(id) for id in ("duplicate", "one", "two", "uncovered")],
        wms=[
            _shipped("duplicate"), _shipped("duplicate", "2026-11-05T10:00:00+09:00"),
            ("conflict", "one", "SHIPMENT_CONFIRMED", SHIPPED, "shipment-1"),
            ("conflict", "two", "SHIPMENT_CONFIRMED", SHIPPED, "shipment-1"),
            _shipped("unmatched"),
        ],
    )
    config = yaml.safe_load(path.read_text())
    config["sources"]["wms"].pop("coverage")
    path.write_text(yaml.safe_dump(config, allow_unicode=True), encoding="utf-8")
    result = analyze(path)
    cases = _cases(result)
    counts = result["inputs"]["wms"]["counts"]
    assert counts == {"read": 5, "accepted": 1, "duplicate": 1, "conflicting": 2, "unmatched": 1}
    assert cases["duplicate"]["deadline"] == "on_time"
    assert {issue["order_id"] for issue in result["issues"]} == {"one", "two"}
    for id in ("one", "two", "uncovered"):
        assert cases[id]["state"] == "unknown"
        assert cases[id]["deadline"] == "unknown"


def test_tracks_repeated_edges_separately_from_order_count(tmp_path):
    path = _input(
        tmp_path, orders=[_order("repeat")],
        erp=[_received("repeat"),
            ("first", "repeat", "STOCK_CHECK_REQUESTED", "2026-11-04T16:01:00+09:00", "stock-1"),
            ("second", "repeat", "STOCK_CHECK_REQUESTED", "2026-11-04T16:11:00+09:00", "stock-2")],
        wms=[_shipped("repeat"),
            ("answer1", "repeat", "STOCK_CHECK_ANSWERED", "2026-11-04T07:05:00Z", "stock-1"),
            ("answer2", "repeat", "STOCK_CHECK_ANSWERED", "2026-11-04T07:13:00Z", "stock-2")],
    )
    report = analyze(path)
    edge = next(edge for edge in report["flow"]["transitions"] if edge["from"] == "stock_check_requested")
    assert edge == {"from": "stock_check_requested", "to": "stock_check_answered", "orders": 1, "occurrences": 2}
    stage = next(stage for stage in report["stages"] if stage["id"] == "inventory")
    assert stage["measured_orders"] == 1
    assert stage["duration"] == {"samples": 2, "p50_seconds": 180, "p90_seconds": 240}


def test_rejects_ambiguous_input_config_and_reports_bad_timestamps(tmp_path):
    path = _input(
        tmp_path, orders=[_order("bracket")], erp=[_received("bracket")],
        wms=[_shipped("bracket", "2026-11-05T10:00:00")],
    )
    report = analyze(path)
    assert report["issues"] == [{"code": "invalid", "row": {"source": "wms", "line": 2}, "order_id": "bracket"}]
    assert report["cases"][0]["deadline"] == "unknown"
    path.write_text(path.read_text() + "\nname: duplicate\n", encoding="utf-8")
    with pytest.raises(ValueError, match="repeated YAML key"):
        analyze(path)


def test_shifted_approval_columns_leave_compliance_undecided(tmp_path):
    path = _input(
        tmp_path, orders=[_order("A")], erp=[_received("A")], wms=[_shipped("A")],
        approval=[("A", "APPROVED", "2026-11-05T08:02:00+09:00", "approval-1")],
    )
    report = analyze(path)
    assert report["issues"] == [{"code": "invalid", "row": {"source": "approval", "line": 2}, "order_id": None}]
    assert report["cases"][0]["approval"]["status"] == "unknown"
    assert report["cases"][0]["approval"]["reason"] == "approval_records_uncertain"
    assert report["cases"][0]["deadline"] == "on_time"


def test_stage_counts_use_events_within_the_order_timeline(tmp_path):
    path = _input(
        tmp_path, orders=[
            _order("before", due="2026-11-04T21:00:00+09:00"),
            _order("tied", due="2026-11-04T21:00:00+09:00"),
        ],
        erp=[
            _received("before"), _received("tied"),
            ("before-start", "before", "ADDRESS_RETURNED", "2026-11-03T16:00:00+09:00", "earlier"),
            ("before-end", "before", "ADDRESS_CONFIRMED", "2026-11-03T17:00:00+09:00", "earlier"),
            ("tied-start", "tied", "ADDRESS_RETURNED", "2026-11-05T10:00:00+09:00", "uncertain"),
        ],
        wms=[_shipped("before"), _shipped("tied")],
    )
    report = analyze(path)
    stage = next(item for item in report["stages"] if item["id"] == "address")
    assert report["summary"]["deadlines"] == {"late": 2}
    assert stage["order_ids"] == []
    assert stage["late_orders"] == 0
    for case in report["cases"]:
        assert any(event["activity"] == "address_returned" for event in case["events"])


@pytest.mark.parametrize("start", [20261101, "20261101", "2026-11-01T00:00:00"])
def test_period_requires_a_timestamp_with_a_utc_offset(tmp_path, start):
    path = _input(tmp_path, orders=[_order("A")])
    config = yaml.safe_load(path.read_text(encoding="utf-8"))
    config["period"]["start"] = start
    path.write_text(yaml.safe_dump(config, allow_unicode=True), encoding="utf-8")
    with pytest.raises(ValueError, match="ISO 8601 timestamp with a UTC offset"):
        analyze(path)


def test_markdown_preserves_a_half_microsecond_median(tmp_path):
    start = "2026-11-04T17:00:00+09:00"
    path = _input(
        tmp_path,
        orders=[_order("A"), _order("B")],
        erp=[
            (*_received("A"), 1), (*_received("B"), 1),
            ("a-start", "A", "ADDRESS_RETURNED", start, "first", 2),
            ("a-end", "A", "ADDRESS_CONFIRMED", start, "first", 3),
            ("b-start", "B", "ADDRESS_RETURNED", start, "first", 2),
            ("b-end", "B", "ADDRESS_CONFIRMED", "2026-11-04T17:00:00.000001+09:00", "first", 3),
        ],
        wms=[_shipped("A"), _shipped("B")],
        erp_sequence=True,
    )
    assert "0.0000005秒" in render_markdown(analyze(path))


def test_synthetic_ground_truth_and_ledger_evidence_through_cli():
    run = subprocess.run(
        [sys.executable, "-m", "kakudo", "process-mining", str(MANIFEST), "--format", "json"],
        cwd=ROOT, check=True, capture_output=True, text=True,
    )
    report = json.loads(run.stdout)
    summary = report["summary"]
    assert (summary["orders"], summary["input_events"], summary["accepted_events"]) == (800, 10_000, 9_996)
    assert summary["deadlines"] == {"late": 74, "on_time": 722, "pending": 1, "unknown": 1, "excluded": 2}
    assert summary["approvals"] == {"not_required": 602, "compliant": 191, "unknown": 2, "violation": 2, "pending": 1, "excluded": 2}
    assert report["flow"]["observed_orders"] == 793
    assert [len(variant["order_ids"]) for variant in report["flow"]["variants"]] == [432, 186, 105, 60, 5, 5]
    assert [(stage["id"], stage["late_orders"], stage["duration"]["p50_seconds"]) for stage in report["stages"]] == [
        ("address", 31, 19_200), ("inventory", 22, 16_500), ("approval", 13, 50_400), ("transfer", 19, 10),
    ]
    approval_stage = next(stage for stage in report["stages"] if stage["id"] == "approval")
    assert approval_stage["deadline_known"] == 191
    assert "ORD-0797" not in approval_stage["order_ids"]
    assert _cases(report)["ORD-0798"]["state_reason"] == "shipping_records_uncertain"

    ledger = load_ledger(DEMO / "ledger.yaml")
    fact = next(item for item in ledger.entries if isinstance(item, Fact))
    assert fact.evidence[0].version == report["run_id"]
    assert fact.measurement.value == report["stages"][0]["duration"]["p50_seconds"]
    assert [item.decision_id for item in ledger.reassessments()] == ["D-001"]
