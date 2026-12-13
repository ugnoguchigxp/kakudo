"""Public execution and replay of the reviewed counterexamples."""

import json
from copy import deepcopy
from pathlib import Path
import pytest
from kakudo.integration import MultiSystemOrchestrator, VirtualApiError, load_middleware_catalog
from kakudo.integration.topology import TopologyResult

ROOT = Path(__file__).parents[1] / "examples/semantic-integration"
ORDER = "ORD-2026-0001"
LOAD_TABLE = json.loads((ROOT / "benchmark/mixed-load.json").read_text())


@pytest.fixture(scope="module")
def examples():
    return json.loads((ROOT / "artifacts/scenarios-summary.json").read_text())["scenarios"]


def build(examples, mode, **kwargs):
    options = examples[mode]["comparison"]["report"]["topologies"]
    plan = TopologyResult.model_validate(
        deepcopy(next(t for t in options if t["topology"] == "canonical_hub_outbox"))
    )
    catalog = load_middleware_catalog(
        ROOT / "specs/middleware-hub-v1.yaml", scope="bidirectional" if mode == "bidirectional" else None
    )
    return MultiSystemOrchestrator(catalog, design=plan, **kwargs)


@pytest.mark.parametrize("mode", ["bidirectional", "four_system"])
@pytest.mark.parametrize(
    "case",
    [
        "numeric",
        "collision",
        "order_dt",
        "offset",
        "priority_level",
        "order_status",
        "draft",
        "pack",
        "unknown_mix",
    ],
)
def test_stop_before_writes(examples, mode, case):
    orch = build(examples, mode)
    order = orch.sys_a.orders[ORDER]
    if case == "numeric":
        order["lines"][0]["line_no"] = 10
    if case == "collision":
        order["lines"][1]["line_no"] = "10"
    if case == "order_dt":
        del order["order_dt"]
    if case == "offset":
        order["requested_ship_dt"] = "2026-12-06T15:00:00+00:00"
    if case == "draft":
        order["status_cd"] = "10"
    if case == "pack":
        orch.sys_a.uom_conversions["ITM-1001"]["pieces_per_box"] = 10
        orch.sys_a.uom_conversions["ITM-1002"]["pieces_per_box"] = 9
    if case == "unknown_mix":
        orch.catalog.mixed_load_rules = {}
    if case in {"priority_level", "order_status"}:
        c = next(v for k, v in orch.design.links[0].selected_mappings.items() if k.endswith("." + case))
        c.dsl.mapping.update(
            {"A": 3, "C": 1} if case == "priority_level" else {"10": "RELEASED", "20": "DRAFT"}
        )
    before = deepcopy(orch.sys_b.balances)
    result = orch.execute_bidirectional() if mode == "bidirectional" else orch.execute_end_to_end()
    assert not result.success and result.error
    if case=="pack":
        assert "換算36個、ERP基準30個" in result.error and "換算12個、ERP基準18個" in result.error
    assert before == orch.sys_b.balances and not orch.sys_b.outbound_orders
    assert not orch.sys_c.dispatches and not orch.sys_d.journals and not orch.sys_a.shipments_by_ref


def test_route_is_order_independent(examples):
    a = build(examples, "four_system")
    b = build(examples, "four_system")
    b.sys_a.orders[ORDER]["lines"].reverse()
    assert a.execute_end_to_end().success
    assert b.execute_end_to_end().success
    assert a.sys_c.dispatches == b.sys_c.dispatches and a.sys_d.journals == b.sys_d.journals


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("lost_zone", ["AMBIENT", "CHILLED"])
def test_mixed_order_split_and_reopen_after_one_lost_ack(examples, tmp_path, reverse, lost_zone):
    state = str(tmp_path / "split.sqlite")
    orch = build(examples, "four_system", db_path=state)
    orch.catalog = orch.catalog.model_validate({
        **orch.catalog.model_dump(), "split_load_rules": [LOAD_TABLE["split_rule"]],
    })
    if reverse:
        orch.sys_a.orders[ORDER]["lines"].reverse()
    dispatch = orch.sys_c.create_dispatch

    def lose_one(payload, **kwargs):
        receipt = dispatch(payload, **kwargs)
        if payload["temp_control_zone"] == lost_zone:
            raise TimeoutError("ACK lost")
        return receipt

    orch.sys_c.create_dispatch = lose_one
    first = orch.execute_end_to_end()
    assert not first.success and f"{lost_zone} ACK lost" in first.error
    assert len(first.db_snapshots["outbox_events"]) == 6
    assert [len(r) for r in (orch.sys_b.outbound_orders, orch.sys_c.dispatches, orch.sys_d.journals)] == [2, 2, 1]

    retry = build(examples, "four_system", db_path=state)
    retry.catalog = orch.catalog
    # The prepared split and receipts remain usable when reference lookups disappear.
    retry.sys_a.products.clear()
    for _ in range(2):
        run = retry.execute_end_to_end()
        assert run.success, run.error
        rows = {p.zone: p for p in run.partitions}
        assert len({p.event_id for p in run.partitions}) == 2
        for wanted in LOAD_TABLE["expected"]["split"]:
            p = rows[wanted["zone"]]
            assert {k: getattr(p, k) for k in wanted} == wanted
            assert p.reference == p.wire_requests["system_b_wms"]["source_order_ref"]
            assert p.warehouse == "WH-TOKYO-01" and p.tax_category == "TAX-10"
            assert p.receipts["system_d_billing"]["gl_account_code"] == p.account
        assert all(len(p.receipts) == 3 for p in run.partitions)
        assert all(r["status"] == "DELIVERED" for r in run.db_snapshots["outbox_events"])
        assert [len(r) for r in (retry.sys_b.outbound_orders, retry.sys_c.dispatches, retry.sys_d.journals)] == [2, 2, 2]


@pytest.mark.parametrize("fault", ["rule_unresolved", "warehouse", "stock"])
def test_split_checks_every_partition_before_preparing_a_write(examples, fault):
    orch = build(examples, "four_system")
    orch.catalog = orch.catalog.model_validate({
        **orch.catalog.model_dump(), "split_load_rules": [LOAD_TABLE["split_rule"]],
    })
    rule = orch.catalog.split_load_rules[0]
    if fault == "rule_unresolved":
        rule.unresolved = ["税区分"]
    if fault == "warehouse":
        rule.routes["CHILLED"].warehouse = "unknown"
    if fault == "stock":
        orch.sys_b.balances["SKU-7002"]["free_to_allocate_pcs"] = 11
    result = orch.execute_end_to_end()
    assert not result.success and not result.partitions
    assert not result.db_snapshots["delivery_requests"] and not result.db_snapshots["canonical_orders"]
    assert not (orch.sys_b.outbound_orders or orch.sys_c.dispatches or orch.sys_d.journals)


def test_split_concurrent_resume_refreshes_receiver_state(examples, tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    state = str(tmp_path / "split.sqlite")
    first = build(examples, "four_system", db_path=state)
    catalog = first.catalog.model_validate({
        **first.catalog.model_dump(), "split_load_rules": [LOAD_TABLE["split_rule"]],
    })
    first.catalog = catalog

    def offline(*args, **kwargs):
        raise ConnectionError("offline")

    first.sys_c.create_dispatch = offline
    assert not first.execute_end_to_end().success

    def resume():
        instance = build(examples, "four_system", db_path=state)
        instance.catalog = catalog
        return instance.execute_end_to_end()

    with ThreadPoolExecutor(max_workers=2) as pool:
        one, two = list(pool.map(lambda _: resume(), range(2)))
    assert one.success and two.success, (one.error, two.error)
    assert [p.receipts for p in one.partitions] == [p.receipts for p in two.partitions]
    assert sum(r["action"] == "RECEIVED" for r in two.db_snapshots["delivery_audit"]) == 6


@pytest.mark.parametrize(
    ("mode", "receiver_name", "method", "expected"),
    [
        ("four_system", "sys_d", "post_revenue_journal", [
            ("system_d_billing", "DEFERRED"), ("system_b_wms", "RECEIVED"),
            ("system_c_tms", "RECEIVED"), ("system_d_billing", "RECEIVED"),
        ]),
        ("bidirectional", "sys_a", "post_shipment_result", [
            ("system_b_wms", "FAILED"), ("system_a_erp", "DEFERRED"),
            ("system_b_wms", "RECEIVED"), ("system_a_erp", "RECEIVED"),
        ]),
    ],
)
def test_real_early_delivery_waits_and_is_not_sent_again_when_reopened(
    examples, tmp_path, monkeypatch, mode, receiver_name, method, expected,
):
    path = str(tmp_path / "order.sqlite")
    orch = build(examples, mode, db_path=path)
    reverse = mode == "bidirectional"
    calls = []

    def track(instance):
        receiver = getattr(instance, receiver_name)
        original = getattr(receiver, method)

        def observed(*args, **kwargs):
            calls.append(args[0])
            return original(*args, **kwargs)

        monkeypatch.setattr(receiver, method, observed)

    track(orch)
    run = orch.execute_bidirectional if reverse else orch.execute_end_to_end
    first = run(scenario="out_of_order_events")
    assert first.success, first.error
    assert len(calls) == 1
    assert [(row["subscriber"], row["action"]) for row in first.db_snapshots["delivery_audit"]] == expected
    target = expected[-1][0]
    delivered = next(row for row in first.db_snapshots["outbox_events"] if row["subscriber"] == target)
    assert delivered["status"] == "DELIVERED" and delivered["attempts"] == 1
    delayed = next(step for step in first.steps if step.status == "DELAYED_REORDERED")
    assert delayed.payload["event_id"] == delivered["event_id"] and "system_b_wms" in delayed.detail

    reopened = build(examples, mode, db_path=path)
    track(reopened)
    run = reopened.execute_bidirectional if reverse else reopened.execute_end_to_end
    replay = run(scenario="out_of_order_events")
    assert replay.success and len(calls) == 1
    assert replay.db_snapshots["delivery_audit"] == first.db_snapshots["delivery_audit"]


@pytest.mark.parametrize("mode", ["four_system", "bidirectional"])
def test_out_of_order_scenario_detects_a_missing_dispatch_guard(examples, monkeypatch, mode):
    from kakudo.integration.delivery import DeliveryJournal

    monkeypatch.setattr(DeliveryJournal, "_missing_dependencies", lambda self, row: [])
    orch = build(examples, mode)
    run = orch.execute_bidirectional if mode == "bidirectional" else orch.execute_end_to_end
    outcome = run(scenario="out_of_order_events")
    assert not outcome.success and "PREMATURE_UPDATE" in outcome.error
    assert not any(step.status == "DELAYED_REORDERED" for step in outcome.steps)


@pytest.mark.parametrize("mode", ["four_system", "bidirectional"])
def test_reopen_after_lost_ack(examples, tmp_path, mode):
    path = tmp_path / "db.sqlite"
    orch = build(examples, mode, db_path=str(path))
    reverse = mode == "bidirectional"
    receiver, op = (orch.sys_a, "post_shipment_result") if reverse else (orch.sys_c, "create_dispatch")
    original = getattr(receiver, op)

    def lose(*args, **kwargs):
        original(*args, **kwargs)
        raise VirtualApiError(504, "ACK_LOST", "after delivery")

    setattr(receiver, op, lose)
    first = orch.execute_bidirectional() if reverse else orch.execute_end_to_end()
    assert not first.success and "ACK_LOST" in first.error
    setattr(receiver, op, original)
    retry = build(
        examples,
        mode,
        db_path=str(path),
        sys_a=orch.sys_a,
        sys_b=orch.sys_b,
        sys_c=orch.sys_c,
        sys_d=orch.sys_d,
    )
    for _ in range(2):
        result = retry.execute_bidirectional() if reverse else retry.execute_end_to_end()
        assert result.success, result.error
        assert all(e["status"] == "DELIVERED" for e in result.db_snapshots["outbox_events"])
        assert len(retry.sys_b.outbound_orders) == 1
        if reverse:
            assert len(orch.sys_a.shipments_by_ref) == 1 and sum(orch.sys_a._shipped.values()) == 48
        else:
            assert len(orch.sys_c.dispatches) == len(orch.sys_d.journals) == 1


@pytest.mark.parametrize("mode", ["bidirectional", "four_system"])
def test_new_receivers_from_disk_after_interruption(examples, tmp_path, mode):
    database = str(tmp_path / "embedded.sqlite")
    orig = build(examples, mode, db_path=database)

    def interrupt(fn):
        def lose(*args, **kw):
            reply = fn(*args, **kw)
            if mode == "four_system" or reply["remaining_pcs"] == 0:
                raise TimeoutError("lost")
            return reply

        return lose

    orig.sys_c.create_dispatch = interrupt(orig.sys_c.create_dispatch)
    orig.sys_a.post_shipment_result = interrupt(orig.sys_a.post_shipment_result)

    def run(orch):
        if mode == "bidirectional":
            return orch.execute_bidirectional(scenario="partial_shipment_completion")
        return orch.execute_end_to_end()

    assert "lost" in run(orig).error
    for _ in range(2):
        retry = build(examples, mode, db_path=database)
        result = run(retry)
        assert result.success, (result.error, result.state_assertions)
        assert len(retry.sys_b.outbound_orders) == 1
        assert all(r["received"] for r in result.db_snapshots["delivery_requests"])
        if mode == "bidirectional":
            assert len(retry.sys_a.shipments_by_ref) == 2 and sum(retry.sys_a._shipped.values()) == 48
            assert any("$.shipment_version" in r for r in result.contract_trace.values())
        else:
            assert len(retry.sys_c.dispatches) == len(retry.sys_d.journals) == 1


def test_explicit_dlq_recovery_and_conflict(examples, tmp_path):
    database = str(tmp_path / "dlq.sqlite")
    orch = build(examples, "four_system", db_path=database)

    def down(*args, **kwargs):
        raise TimeoutError("outage")

    orch.sys_c.create_dispatch = down
    for _ in range(3):
        assert not orch.execute_end_to_end().success
    retry = build(examples, "four_system", db_path=database)
    pending = retry.execute_end_to_end()
    assert not pending.success and "MANUAL_REVIEW_REQUIRED" in pending.error
    item = next(r for r in pending.db_snapshots["outbox_events"] if r["status"] == "DLQ")
    assert not retry.sys_c.dispatches and not retry.sys_d.journals
    with pytest.raises(ValueError):
        retry.retry_parked(item["event_id"], "system_c_tms", actor=" ")
    assert retry.retry_parked(item["event_id"], "system_c_tms", actor="手動復旧")
    ok = retry.execute_end_to_end()
    assert ok.success and any(r["detail"] == "手動復旧" for r in ok.db_snapshots["delivery_audit"])
    retry.catalog.routing_revision = "changed"
    assert "REPLAY_CONFLICT" in retry.execute_end_to_end().error


def test_hybrid_and_incomplete_direct(examples):
    options = examples["four_system"]["comparison"]["report"]["topologies"]
    catalog = load_middleware_catalog(ROOT / "specs/middleware-hub-v1.yaml")
    for name in ("hybrid_hub", "direct_mesh"):
        plan = TopologyResult.model_validate(next(t for t in options if t["topology"] == name))
        orch = MultiSystemOrchestrator(catalog, design=plan)
        result = orch.execute_end_to_end()
        if name == "direct_mesh":
            assert not result.success and "INCOMPLETE_LINK" in result.error and not orch.sys_b.outbound_orders
        else:
            assert result.success, result.error
            assert "L1_a_to_b" in result.requests and "H1_hub_to_b" not in result.requests
            assert result.requests["L1_a_to_b"]["total_quantity_pcs"] == 48


def test_range_costs_filter_dominated_ineligible_shared_work():
    from kakudo.integration import compare_cost_ranges

    options = [
        dict(id=k, verified=True, age_ms=10, work=["common", "common", k], latency_ms=2) for k in "abcd"
    ]
    costs = {
        k: dict(source="synthetic", setup=[x] * 3, monthly=[y] * 3)
        for k, x, y in [("common", 1, 1), ("a", 40, 8), ("b", 64, 4), ("c", 52, 7)]
    }
    info = compare_cost_ranges(options, costs, 6, 2, 10)
    assert info["central"]["options"][0]["hours"] == 95
    assert info["central"]["crossings"] == [dict(a="a", b="b", months=6)]
    assert info["central"]["recommended"] == info["robust"] == ["a", "b"]
    costs["a"]["monthly"] = [7, 8, 11]
    assert not compare_cost_ranges(options, costs, 6)["robust"]
    assert not compare_cost_ranges(options, costs, 6, freshness_ms=9)["central"]["recommended"]
    assert not compare_cost_ranges(options, {}, 6)["central"]["recommended"]


def test_corrupt_receipt_cannot_be_replayed(examples, tmp_path):
    import sqlite3

    database = str(tmp_path / "receipt.sqlite")
    assert build(examples, "four_system", db_path=database).execute_end_to_end().success
    db = sqlite3.connect(database)
    with db:
        db.execute("UPDATE delivery_requests SET receipt='{}' WHERE subscriber='system_b_wms'")
    db.close()
    replay = build(examples, "four_system", db_path=database).execute_end_to_end()
    assert not replay.success and "CORRUPT_RECEIPT" in replay.error
