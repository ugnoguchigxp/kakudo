"""Regression checks for design execution and review, including the published examples."""

import json
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path

import pytest

from kakudo.integration import (
    CandidateSynthesizer,
    DslNode,
    FaultInjector,
    HybridRetriever,
    IntegrationExecutor,
    RuriSnapshotProvider,
    VirtualApiError,
    VirtualSystemA,
    VirtualSystemB,
    generate_architecture_candidates,
    load_openapi_system,
    optimize_mapping_cpsat,
)
from kakudo.integration.benchmark import _score_mappings

DEMO = Path(__file__).resolve().parents[1] / "examples/semantic-integration"
ORDER = "ORD-2026-0001"
WAREHOUSE = {"warehouse_id": "WH-TOKYO-01"}


@pytest.fixture(scope="module")
def design():
    def read(stem):
        base = DEMO / "specs"
        return load_openapi_system(base / f"{stem}.openapi.yaml", base / f"{stem}.semantics.yaml")

    a, b = read("system-a-erp-v1"), read("system-b-wms-v1")
    source, target = a.get_api("erp_get_order"), b.get_api("wms_create_outbound_order")
    apis = {api.api_id: api for api in a.apis + b.apis}
    retrieved = HybridRetriever(
        shortlist_k=15, top_k=8, ruri=RuriSnapshotProvider(DEMO / "benchmark/ruri-snapshot.json")
    ).retrieve(
        [f for api in a.apis if api.access_mode == "read" for f in api.response_fields],
        target.request_fields,
        apis,
        known_conversions={("BOX", "PCS")},
    )
    pool = CandidateSynthesizer().synthesize(a, b, source, target, retrieved).candidates
    opt = optimize_mapping_cpsat(target.request_fields, pool, apis)
    plans = generate_architecture_candidates(source, target, target.request_fields, opt, apis, candidates=pool)
    return a, target, apis, pool, opt, plans


def run_order(design, *, a=None, b=None, fault=None, flow=None):
    opt, plans = design[-2:]
    return IntegrationExecutor(a or VirtualSystemA(), b or VirtualSystemB()).execute_order_to_outbound(
        flow or plans[1].flow, opt.selected_mappings, ORDER, accepted_assumptions=WAREHOUSE, fault=fault
    )


def test_selected_flow_and_wire_types(design):
    direct, master = design[-1][:2]
    assert not direct.flow.executable
    assert not run_order(design, flow=direct.flow).success
    res = run_order(design)
    assert res.success
    assert {s.step_id for s in res.steps} == {s.step_id for s in master.flow.steps}
    assert res.transformed_payload["declared_value_jpy"] == 84000
    assert [x["line_value_jpy"] for x in res.transformed_payload["lines"]] == [54000, 30000]
    broken = master.flow.model_copy(update={"steps": master.flow.steps[1:]})
    assert not run_order(design, flow=broken).success


def test_reject_before_writes(design):
    for invalid in ("unit", "cancelled", "stale", "overflow"):
        a, b = VirtualSystemA(), VirtualSystemB()
        order = a.orders[ORDER]
        fault = None
        if invalid == "unit":
            order["lines"][0]["qty_unit"] = "PALLET"
        elif invalid == "cancelled":
            order["status_cd"] = "90"
        elif invalid == "overflow":
            order["lines"][0]["order_qty"] = 10000
            a.uom_conversions["ITM-1001"]["pieces_per_box"] = 101
        else:
            fault = FaultInjector(scenario="stale_cache", stale_cache_pieces_per_box=10)
        before = deepcopy(b.balances)
        result = run_order(design, a=a, b=b, fault=fault)
        assert not result.success and not b.outbound_orders, invalid
        assert before == b.balances


def test_atomic_allocation_and_replay(design):
    b = VirtualSystemB()
    payload = run_order(design).transformed_payload
    payload["lines"] = [dict(payload["lines"][0], line_seq=index, quantity_pcs=108) for index in (10, 20)]
    payload["total_quantity_pcs"] = 216
    with pytest.raises(VirtualApiError, match="INSUFFICIENT_STOCK"):
        b.create_outbound_order(payload)
    assert b.balances["SKU-7001"]["free_to_allocate_pcs"] == 200
    payload["lines"].pop()
    payload["total_quantity_pcs"] = 108

    def submit(ref):
        try:
            return b.create_outbound_order(dict(payload, source_order_ref=ref))["source_order_ref"]
        except VirtualApiError as exc:
            assert exc.code == "INSUFFICIENT_STOCK"

    with ThreadPoolExecutor(2) as pool:
        (winner,) = filter(None, pool.map(submit, ["ONE", "TWO"]))
    assert b.balances["SKU-7001"]["free_to_allocate_pcs"] == 92
    assert b.create_outbound_order(dict(payload, source_order_ref=winner))["idempotent_replay"]
    with pytest.raises(VirtualApiError, match="CONFLICT"):
        b.create_outbound_order(dict(payload, source_order_ref=winner, priority_level=2))


def test_broken_transform_reduces_score(design):
    fields, selected = design[1].request_fields, design[-2].selected_mappings
    truth = json.loads((DEMO / "benchmark/ground_truth.json").read_text())["target_expectations"]
    base = _score_mappings(fields, selected, truth)
    for leaf in ("quantity_pcs", "total_quantity_pcs", "ship_to_address"):
        key = next(k for k in selected if k.endswith("." + leaf))
        wrong = selected[key].model_copy(
            update={"dsl": DslNode(op="Copy", field_id=selected[key].source_field_ids[0])}
        )
        assert _score_mappings(fields, {**selected, key: wrong}, truth)["f1"] < base["f1"]


def test_partial_and_replay(design):
    a, b = VirtualSystemA(), VirtualSystemB()
    out = run_order(design, a=a, b=b).outbound_id
    assert out

    def send(ref, qty):
        return b.confirm_shipment(out, ref, "2026-12-05T11:00:00Z", shipment_id=ref, quantities=qty)

    def feedback(ref, qty):
        return a.post_shipment_result(
            {
                "shipment_ref_no": ref,
                "shipment_version": 2,
                "order_no": ORDER,
                "lines": [
                    {
                        "line_no": f"{k:04d}",
                        "item_cd": a.orders[ORDER]["lines"][k // 10 - 1]["item_cd"],
                        "shipped_qty": v,
                    }
                    for k, v in qty.items()
                ],
            }
        )

    first = {10: 31, 20: 12}
    for _ in range(2):
        assert send("part1", first)["remaining_pcs"] == 5
        assert feedback("part1", first)["remaining_pcs"] == 5
    assert a.orders[ORDER]["status_cd"] == "20"
    assert b.balances["SKU-7001"]["allocated_pcs"] == 5
    assert b.balances["SKU-7001"]["on_hand_pcs"] == 169
    with pytest.raises(VirtualApiError, match="CONFLICT"):
        send("part1", {10: 5})
    assert send("part2", {10: 5})["remaining_pcs"] == 0
    assert feedback("part2", {10: 5})["status_cd"] == "30"
    assert b.balances["SKU-7001"]["on_hand_pcs"] == 164


def test_outbox_recovery(tmp_path):
    from kakudo.integration import VirtualMiddlewareHub, load_middleware_catalog

    catalog = load_middleware_catalog(DEMO / "specs/middleware-hub-v1.yaml")
    db = str(tmp_path / "hub.db")
    args = dict(
        event_id="evt",
        topic_id="orders",
        aggregate_key="1",
        origin_system="a",
        event_version=1,
        subscribers=["b"],
        payload={"pcs": 48},
    )
    with VirtualMiddlewareHub(catalog, db) as hub:
        with pytest.raises(RuntimeError), hub.transaction():
            hub.enqueue_outbox(**args)
            raise RuntimeError
        assert not hub.pending("b")
        assert hub.enqueue_outbox(**args) == ["b"]
        assert not hub.enqueue_outbox(**args)
        with pytest.raises(VirtualApiError, match="CONFLICT"):
            hub.enqueue_outbox(**dict(args, payload={"pcs": 60}))
    with VirtualMiddlewareHub(catalog, db) as hub:

        def fail(*_args):
            raise TimeoutError

        assert hub.deliver_pending("b", fail, max_attempts=1) == 0
        assert hub.retry_parked("evt", "b")
        seen = []
        assert hub.deliver_pending("b", lambda event, payload: seen.append((event, payload))) == 1
        assert not hub.pending("b")
        assert seen == [("evt", {"pcs": 48})]


def test_policy_calibration_thresholds_and_margin(design):
    from kakudo.integration.review import (
        Calibration,
        Observation,
        SelectionPolicy,
        assess_candidates,
        calibration_group,
        summarize_review,
    )

    fields = [design[1].request_fields[i].model_copy(update={"required": i < 2}) for i in range(5)]
    template = next(c for c in design[3] if c.dsl.op == "Copy" and c.hard_valid and not c.requires_confirmation)
    pool = []
    observations = []
    for j, (target, pct) in enumerate([(0, 99.8), (1, 97), (2, 92), (3, 98), (3, 97)]):
        c = template.model_copy(
            update={
                "candidate_id": str(j),
                "semantic_score": 9700 - j * 600,
                "source_field_ids": [str(j)],
                "target_field_id": fields[target].field_id,
                "dsl": DslNode(op="Copy", field_id=str(j)),
            }
        )
        pool.append(c)
        group = calibration_group(c, 2 if j == 4 else 1, 600 if target == 3 else None)
        observations.extend(
            Observation(family=str(n % 5), target=str(n), correct=n < pct * 5, group=group) for n in range(500)
        )
    calibration = Calibration(version="test", generator="g", observations=observations)

    def assess(policy, cal=calibration, family="new"):
        selected, reviews = assess_candidates(
            fields, pool, policy, basis="x", generator="g", family=family, calibration=cal
        )
        return summarize_review(reviews, {c.target_field_id: c for c in selected}), reviews

    for mode, expected in [("coverage", 3), ("balanced", 2), ("precision", 1)]:
        counts, review = assess(SelectionPolicy(mode=mode))
        assert counts["automatic"] == expected and counts["covered"] == min(expected, 2)
        assert counts["none"] == 1
        assert review[fields[3].field_id]["candidates"][0]["reason"] == "次点と僅差"
    assert assess(SelectionPolicy(), None)[0]["automatic"] == 0
    assert assess(SelectionPolicy(), family="0")[0]["automatic"] == 0
    assert assess(SelectionPolicy(), calibration.model_copy(update={"generator": "other"}))[0]["automatic"] == 0
    for threshold, expected in [(96.99, 2), (97, 2), (97.01, 1)]:
        assert assess(SelectionPolicy(minimum_pct=threshold))[0]["automatic"] == expected
    group = observations[-1].group
    for gap, expected in ((0, 2), (1.99, 2), (2, 3)):
        other = [o for o in observations if o.group != group] + [
            Observation(family=str(n % 5), target=str(n), correct=n < round(9800 - gap * 100), group=group)
            for n in range(10000)
        ]
        assert (
            assess(SelectionPolicy(), Calibration(version="test", generator="g", observations=other))[0]["automatic"]
            == expected
        )


def test_compare_costs():
    from kakudo.integration import compare_costs

    rows = [
        {"id": key, "setup": a, "monthly": b, "latency_ms": latency}
        for key, a, b, latency in [("direct", 40, 8, 220), ("hub", 64, 4, 190), ("hybrid", 52, 7, 140)]
    ]
    assert compare_costs(rows, 5)["recommended"] == ["direct"]
    assert compare_costs(rows, 6)["recommended"] == ["direct", "hub"]
    assert compare_costs(rows, 7)["recommended"] == ["hub"]
    assert compare_costs(rows, 6, 180)["recommended"] == ["hybrid"]
    assert compare_costs(rows, 6, 140)["recommended"] == ["hybrid"]
    assert not compare_costs(rows, 6, 139)["recommended"]
    assert compare_costs([dict(rows[0], blockers=["unapproved"]), *rows[1:]], 5)["recommended"] == ["hub"]


def test_proofs_and_guards(design):
    from kakudo.integration import FormalVerifier

    a, t, _, _, opt, _ = design
    suite = FormalVerifier().verify_design(a.field_index(), t.request_fields, opt)
    proofs = {p.property_name: p for p in suite.proofs}
    assert proofs["unit_conservation"].status == "COUNTEREXAMPLE"
    assert "10000" in proofs["unit_conservation"].assumptions[0]
    assert proofs["guarded_unit_conservation"].status == "PROVEN"
    assert proofs["aggregate_unit_conservation"].status == "PROVEN"
    total = next(f for f in t.request_fields if f.name == "total_quantity_pcs")
    node = opt.selected_mappings[total.field_id].dsl
    for mutation in [{"array_path": "$.other[*]"}, {"agg_op": "count"}, {"args": node.args[0].args[:1]}]:
        assert (
            FormalVerifier().verify_dsl_unit_ast(a.field_index(), total, node.model_copy(update=mutation)).status
            != "PROVEN"
        )


def test_cross_process_save_reload_pin_approve_and_revoke(tmp_path, monkeypatch):
    import runpy
    import subprocess
    import sys

    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    worker = runpy.run_path(str(DEMO / "worker.py"))
    plan = worker["reoptimize"]
    run = worker["execute"]

    def ref(item):
        return {k: item[k] for k in ("design_id", "artifact_id", "project_id")}

    o = plan({})
    ids = ref(o)
    with monkeypatch.context() as patch:

        def no_retrieval(*args, **kwargs):
            pytest.fail("Saved designs must execute without retrieval")

        patch.setattr(worker["HybridRetriever"], "retrieve", no_retrieval)
        assert not run(ids)["success"]
        assert run(dict(ids, assumptions=WAREHOUSE))["success"]
    assert o["review"]["counts"]["automatic"] == 0 and o["adoption"] == "HOLD"
    with pytest.raises(ValueError):
        run({})
    with pytest.raises(ValueError):
        run(dict(ids, project_id=plan({})["project_id"]))
    fid = next(k for k in o["review"]["fields"] if k.endswith("[*].quantity_pcs"))
    first, second, excluded = o["review"]["fields"][fid]["candidates"][:3]
    assert first["base_score"] == 65.14 and first["adjustment"] == 16
    assert (first["score"], second["score"], excluded["score"]) == (81.14, 81.12, 65.14)
    assert first["confidence"]["pct"] is None and first["score_gap"] == 0.02
    with pytest.raises(ValueError):
        plan(dict(ids, policy={"pins": {fid: excluded["candidate_id"]}}))
    pinned = plan(dict(ids, policy={"pins": {fid: second["candidate_id"]}}))
    assert pinned["selected_mappings"][fid]["candidate_id"] == second["candidate_id"]
    assert pinned["design_id"] != o["design_id"] and "erp_get_order_lines" in pinned["used_apis"]
    res = json.loads(
        subprocess.check_output(
            [sys.executable, str(DEMO / "worker.py"), "execute"],
            input=json.dumps(dict(ref(pinned), assumptions=WAREHOUSE)).encode(),
        )
    )["result"]
    assert res["success"] and res["field_trace"][fid] == second["candidate_id"]
    assert res["design_id"] == pinned["design_id"] and res["adoption"] == "HOLD"
    restored = plan(dict(ref(pinned), policy={}))
    assert restored["selected_mappings"] == o["selected_mappings"]
    d = {
        "target": fid,
        "candidate_id": first["candidate_id"],
        "revision": first["revision"],
        "answer": "受注明細の箱数を利用",
        "evidence": "仕様 2.3",
        "reviewer": "担当者",
    }
    approved = plan(dict(ref(restored), decision=d))
    assert approved["review"]["counts"]["confirmed"] == 1
    assert approved["history"][-1]["design_id"] == restored["design_id"]
    assert plan(dict(ref(approved), reload=True))["history"] == approved["history"]
    from kakudo.integration import load_and_execute_bundle

    for ext in ("yaml", "json"):
        exported = tmp_path / ("saved." + ext)
        exported.write_text(plan(dict(ref(approved), export=ext))["text"])
        replay = load_and_execute_bundle(
            exported, VirtualSystemA(), VirtualSystemB(), ORDER, accepted_assumptions=WAREHOUSE
        )
        assert replay.success and replay.design_id == approved["design_id"]
    assert plan(dict(ref(approved), version="v2"))["review"]["counts"]["confirmed"] == 0
    revoked = plan(dict(ref(approved), decision=dict(d, revoked=True)))
    assert revoked["review"]["counts"]["confirmed"] == 0 and len(revoked["history"]) == 2
    with pytest.raises(ValueError):
        plan(dict(ref(approved), decision=dict(d, revision="stale")))


def test_hub_projects_selected_dsl_and_fails_closed():
    from kakudo.integration import (
        MultiSystemOrchestrator,
        default_bidirectional_hub_links,
        default_four_system_hub_links,
        load_middleware_catalog,
        optimize_topology_cpsat,
    )

    root = DEMO / "specs"
    catalog = load_middleware_catalog(root / "middleware-hub-v1.yaml")
    systems = {catalog.hub_id: catalog.to_hub_system_spec()}
    for name in ("a-erp", "b-wms", "c-tms", "d-billing"):
        system = load_openapi_system(
            root / f"system-{name}-v1.openapi.yaml", root / f"system-{name}-v1.semantics.yaml"
        )
        systems[system.system_id] = system

    def plan(links):
        return optimize_topology_cpsat(
            systems,
            links,
            catalog,
            verify_with_z3=False,
            ruri=RuriSnapshotProvider(DEMO / "benchmark/ruri-snapshot.json"),
        )

    opt = plan(default_four_system_hub_links())
    result = MultiSystemOrchestrator(catalog, design=opt).execute_end_to_end()
    assert result.success and result.design_id == opt.signature()
    for link in opt.links:
        assert result.field_trace[link.link_id] == {k: v.candidate_id for k, v in link.selected_mappings.items()}
    assert result.requests["H2_hub_to_c"]["estimated_weight_kg"] == 24.8
    assert result.requests["H2_hub_to_c"]["delivery_address"] == "東京都江東区有明3-5-7 第2配送ドック"
    assert result.requests["H1_hub_to_b"]["ship_to_address"] == result.requests["H2_hub_to_c"]["delivery_address"]
    wh = next(c for k, c in opt.links[0].selected_mappings.items() if k.endswith(".warehouse_id"))
    source = wh.dsl.args[0]
    assert source.field_id.endswith(".ship_to_prefecture")
    source.field_id = source.field_id.replace("ship_to_prefecture", "ship_to_city")
    orch = MultiSystemOrchestrator(catalog, design=opt)
    failed = orch.execute_end_to_end()
    assert not failed.success and not orch.sys_b.outbound_orders and not failed.db_snapshots["canonical_orders"]
    assert failed.design_id != result.design_id
    bi = plan(default_bidirectional_hub_links())
    res = MultiSystemOrchestrator(catalog, design=bi).execute_bidirectional(scenario="partial_shipment_roundtrip")
    assert res.success
    shipment = res.requests["B2_b_to_hub"]
    assert shipment["remaining_pcs"] == 5 and shipment["shipped_total_pcs"] == 43
    assert shipment["shipment_id"].endswith("-01") and shipment["lines"][0]["item_cd"] == "ITM-1001"
    assert res.requests["B3_hub_to_a"]["shipped_at"].endswith("+09:00")
    from decimal import Decimal

    complete = MultiSystemOrchestrator(catalog, design=bi)
    completed = complete.execute_bidirectional(scenario="partial_shipment_completion")
    assert completed.success, completed.error or completed.state_assertions
    shipments = sorted(completed.db_snapshots["canonical_shipments"], key=lambda r: r["event_version"])
    assert [(r["shipped_total_pcs"], r["remainder_pcs"]) for r in shipments] == [(43, 7), (5, 5)]
    assert sum(Decimal(r["total_billing_jpy"]) for r in shipments) == Decimal("84000")
    assert [r["remaining_pcs"] for r in shipments] == [5, 0]
    assert [s.payload["remaining_pcs"] for s in completed.steps if s.stage == "reverse_sync"] == [5, 0]
    assert complete.sys_b.balances["SKU-7001"]["allocated_pcs"] == 0
    assert complete.sys_a.orders[ORDER]["status_cd"] == "30"
    assert len(complete.sys_a.shipments_by_ref) == 2
    assert completed.requests["B3_hub_to_a"] == [s.payload for s in completed.steps if s.stage == "reverse_sync"][-1]
    assert completed.requests["B3_hub_to_a"]["lines"] == [
        {"line_no": "0010", "item_cd": "ITM-1001", "shipped_qty": 5}
    ]
    assert all(row["status"] == "DELIVERED" for row in completed.db_snapshots["outbox_events"])


def test_blind_and_human_scoring_require_evidence_and_separate_families():
    from pydantic import ValidationError

    from benchmarks.semantic_integration_quality import TARGETS, Evaluation, evaluate

    args = dict(
        version="synthetic-test",
        development_families=["dev"],
        calibration_families=list("abcde"),
        held_out=[],
        comparisons=[],
    )
    assert set(evaluate(Evaluation.model_validate_json(json.dumps(args)))["gates"].values()) == {"unmeasured"}
    for i, shape in enumerate(["unidirectional", "bidirectional", "four_system"]):
        args["held_out"] += [
            {
                "family": "held" + str(i),
                "shape": shape,
                "target": str(j),
                "required": j < 20,
                "correct": ["right"],
                "ranked": ["right"],
                "confidence": {"right": 99.9},
                "predictions": {mode: {"selected": "right"} for mode in TARGETS},
            }
            for j in range(35)
        ]
        args["comparisons"].append(
            dict(
                family="test" + str(i),
                case_id=str(i),
                shape=shape,
                candidates=["ok", "blocked"],
                authorized_anonymous=True,
                includes_preparation_and_report=True,
                evidence_ref="synthetic",
                key={"adoptable_candidate_ids": ["ok"], "decisions": {"approve": 1}, "confirmations": {"manual": 1}},
                records=[
                    dict(
                        method=m,
                        participant=m,
                        order=1,
                        preparation_seconds=20,
                        review_seconds=t,
                        reused_design=False,
                        answers={"approve": 1, "manual": 1},
                        adopted_candidate_ids=["ok"],
                    )
                    for m, t in [("manual", 80), ("kakudo", 60)]
                ],
            )
        )
    scored = evaluate(Evaluation.model_validate_json(json.dumps(args)))
    assert scored["median_time_ratio"] == 0.8 and set(scored["gates"].values()) == {"pass"}
    args["held_out"][0]["predictions"]["precision"]["critical_error"] = True
    args["comparisons"][0]["records"][1]["adopted_candidate_ids"] = ["blocked"]
    assert set(evaluate(Evaluation.model_validate_json(json.dumps(args)))["gates"].values()) == {"fail"}
    args["held_out"][0]["family"] = "a"
    with pytest.raises(ValidationError):
        Evaluation.model_validate_json(json.dumps(args))


def test_replaying_bundle_rejects_stale_data(tmp_path):
    from kakudo.integration import load_and_execute_bundle

    raw = json.loads((DEMO / "artifacts/integration-design.json").read_text())
    for altered in (dict(raw, schema_version=1), dict(raw, design_id="other"), dict(raw, assumptions={})):
        file = tmp_path / "design.json"
        file.write_text(json.dumps(altered))
        b = VirtualSystemB()
        with pytest.raises(ValueError):
            load_and_execute_bundle(file, VirtualSystemA(), b, ORDER, accepted_assumptions=WAREHOUSE)
        assert not b.outbound_orders


def test_network_reoptimization_preserves_the_customer_code(tmp_path, monkeypatch):
    import runpy

    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    worker = runpy.run_path(str(DEMO / "worker.py"))
    plan = worker["reoptimize"]

    def ref(item):
        return {k: item[k] for k in ("design_id", "artifact_id", "project_id")}

    o = plan({"scenario": "four_system", "link_id": "H3_hub_to_d", "policy": {"mode": "precision"}})
    assert o["review"]["threshold"] == 99
    from kakudo.integration import execute_network_bundle

    systems, _, catalog, _ = worker["_network_context"]("four_system")
    for ext in ("json", "yaml"):
        path = tmp_path / ("plan." + ext)
        path.write_text(plan(dict(ref(o), export=ext))["text"])
        replayed = execute_network_bundle(path, dict(reversed(list(systems.items()))), catalog)
        assert replayed["success"] and replayed["design_id"] == o["design_id"]
        assert replayed["requests"]["H3_hub_to_d"]["customer_code"] == "CUST-0001"
        with pytest.raises(ValueError, match="参照表"):
            execute_network_bundle(path, systems, catalog.model_copy(update={"version": "changed"}))
    import subprocess
    import sys

    replay = subprocess.run(
        [sys.executable, "-I", "-B", str(DEMO / "worker.py"), "execute"],
        input=json.dumps(ref(o)),
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(replay.stdout)["result"]["success"]
    result = worker["execute"](ref(o))
    assert result["success"] and result["requests"]["H3_hub_to_d"]["customer_code"] == "CUST-0001"
    alt = plan(dict(ref(o), link_id="H0_a_to_hub", policy={"mode": "coverage"}))
    assert alt["review"]["threshold"] == 90
    assert plan(dict(ref(alt), reload=True, link_id="H3_hub_to_d"))["review"]["threshold"] == 99
    uniform = plan(dict(ref(alt), project_policy={"mode": "coverage", "minimum_pct": 91}, apply_to_all_links=True))
    assert {link["review"]["threshold"] for link in uniform["network"]["links"]} == {91}
    strict = plan(dict(ref(o), preview=False))
    assert not any(l["selected_mappings"] for l in strict["network"]["links"])
    assert not worker["execute"](ref(strict))["success"]


def test_model_documents_are_bound_to_snapshot_inputs(design):
    a, t, apis, _, _, _ = design
    sf = next(f for f in a.get_api("erp_get_order").response_fields if f.name == "order_qty")
    tf = next(f for f in t.request_fields if f.name == "quantity_pcs")
    retriever = HybridRetriever(ruri=RuriSnapshotProvider(DEMO / "benchmark/ruri-snapshot.json"))

    def get(field):
        return retriever.retrieve([field], [tf], apis).candidates_by_target[tf.field_id][0]

    assert get(sf).embedding_score is not None
    changed = get(sf.model_copy(update={"ja_definition": "変更後の別の意味"}))
    assert changed.embedding_score is None and changed.reranker_score is None


def test_wire_boundaries_and_component_authorization(design):
    from kakudo.integration import SelectionPolicy, select_review
    from kakudo.integration.contracts import validate_wire
    from kakudo.integration.dsl import DslError, execute_dsl

    _, target, apis, pool, opt, _ = design
    contract = target.request_fields
    quantity = next(f for f in contract if f.name == "quantity_pcs")
    node = opt.selected_mappings[quantity.field_id].dsl
    inp = {node.args[0].field_id: 10000, node.args[1].args[0].field_id: "ITEM"}
    for pack in (100, 101):
        value = execute_dsl(node, inp, lambda *_args, pack=pack: pack)
        sample = {"lines": [{"quantity_pcs": value}]}
        assert value == 10000 * pack
        if pack == 100:
            validate_wire([quantity], sample)
        else:
            with pytest.raises(DslError, match="OUT_OF_RANGE"):
                validate_wire([quantity], sample)
    payload = run_order(design).transformed_payload
    with pytest.raises(DslError, match="INVALID_TYPE"):
        validate_wire(contract, dict(payload, declared_value_jpy="84000"))
    with pytest.raises(DslError, match="INVALID_DATETIME"):
        validate_wire(contract, dict(payload, requested_ship_at="2026-12-06T15:00:00+09:00"))
    for length in (120, 121):
        source = VirtualSystemA()
        source.orders[ORDER]["order_memo"] = "あ" * length
        assert len(run_order(design, a=source).transformed_payload["picking_note"]) == 120
    strict, review = select_review(contract, pool, apis, SelectionPolicy(), preview=False)
    assert not strict.selected_mappings and len(review["missing"]) == 15
    no_budget, _ = select_review(contract, pool, apis, SelectionPolicy(max_api_budget=0))
    assert not no_budget.used_apis
    no_permissions, _ = select_review(contract, pool, apis, SelectionPolicy(), available_permissions=set())
    assert all(not apis[name].required_permissions for name in no_permissions.used_apis)


def test_ack_loss_retry_orders_versions_and_deduplicates_receivers(tmp_path, design):
    from kakudo.integration import VirtualMiddlewareHub, load_middleware_catalog

    catalog = load_middleware_catalog(DEMO / "specs/middleware-hub-v1.yaml")
    db = str(tmp_path / "queue.sqlite")
    payload = run_order(design).transformed_payload
    receiver = VirtualSystemB()

    def enqueue(hub, n):
        hub.enqueue_outbox(
            event_id=f"e{n}",
            topic_id="topic",
            aggregate_key=ORDER,
            origin_system="a",
            event_version=n,
            subscribers=["warehouse"],
            payload=payload,
        )

    with VirtualMiddlewareHub(catalog, db) as hub:
        enqueue(hub, 2)
        enqueue(hub, 1)
        assert [e["event_id"] for e in hub.pending("warehouse")] == ["e1"]

        def lost(_event, request):
            receiver.create_outbound_order(request)
            raise ConnectionError("after commit")

        assert not hub.deliver_pending("warehouse", lost)
    with VirtualMiddlewareHub(catalog, db) as hub:

        def send(_event, request):
            assert receiver.create_outbound_order(request)["idempotent_replay"]

        assert hub.deliver_pending("warehouse", send) == 1
        assert [e["event_id"] for e in hub.pending("warehouse")] == ["e2"]
        assert hub.deliver_pending("warehouse", send) == 1
        assert not hub.pending("warehouse")
    assert len(receiver.outbound_orders) == 1 and receiver.balances["SKU-7001"]["allocated_pcs"] == 36


def test_generated_design_run_and_review_identifiers():
    from kakudo.integration.planner import ArchitecturePlan
    from kakudo.integration.topology import TopologyResult

    raw = (DEMO / "simulation-data.js").read_text().split(" = ", 1)[1]
    data, _ = json.JSONDecoder().raw_decode(raw)
    scenarios = data["scenarios"]
    assert scenarios == json.loads((DEMO / "artifacts/scenarios-summary.json").read_text())["scenarios"]
    assert set(scenarios) == {"unidirectional", "bidirectional", "four_system"}
    for sc in scenarios.values():
        for link in sc["links"]:
            assert {k: v["selected_id"] for k, v in link["review"]["fields"].items() if v["selected_id"]} == {
                k: v["candidate_id"] for k, v in link["selected_mappings"].items()
            }
            assert not link["review"]["counts"]["automatic"]
    uni = scenarios["unidirectional"]
    assert len(uni["comparison"]["plans"]) == 5
    for raw_plan in uni["comparison"]["plans"]:
        plan = ArchitecturePlan.model_validate(raw_plan)
        name = plan.flow.architecture
        runs = uni["plan_executions"][name]
        assert len(runs) == 13
        assert {r["scenario"] for r in runs if r["success"]} == (
            set() if name == "direct" else {"none", "transient_503", "duplicate_write"}
        )
        for run in runs:
            assert run["design_id"] == plan.flow.signature(plan.selected_mappings)
            if run["success"]:
                assert run["field_trace"] == {k: c.candidate_id for k, c in plan.selected_mappings.items()}
                assert run["transformed_payload"]["total_quantity_pcs"] == 48

    for scenario, size in [("bidirectional", 7), ("four_system", 5)]:
        sc = scenarios[scenario]
        options = sc["comparison"]["report"]["topologies"]
        hub = TopologyResult.model_validate(next(x for x in options if x["topology"] == "canonical_hub_outbox"))
        assert not sc["comparison"]["report"]["cost_comparison"]["recommended"]
        assert len(sc["executions"]) == size
        for run in sc["executions"]:
            assert run["design_id"] == hub.signature()
            assert run["success"] == (run["scenario"] not in {"stale_conversion_table", "conversion_key_missing"})
            if run["success"]:
                assert run["field_trace"] == {
                    l.link_id: {k: c.candidate_id for k, c in l.selected_mappings.items()} for l in hub.links
                }
                for step in run["steps"]:
                    if step["stage"] == "reverse_sync":
                        assert step["payload"]["lines"][0]["line_no"] == "0010"


def test_worker_applies_independent_calibration_to_new_reviews_only(tmp_path, monkeypatch):
    import runpy

    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("KAKUDO_INTEGRATION_CALIBRATION", raising=False)
    worker = runpy.run_path(str(DEMO / "worker.py"))
    plan = worker["reoptimize"]
    draft = plan({})
    ref = {key: draft[key] for key in ("artifact_id", "project_id", "design_id")}
    fid, choice = next(
        (k, f["candidates"][0])
        for k, f in draft["review"]["fields"].items()
        if sum(c["status"] != "excluded" for c in f["candidates"]) == 1 and not f["candidates"][0]["confirmation"]
    )
    data = {
        "version": "cal-test",
        "generator": draft["review"]["generator"],
        "observations": [
            {"family": f"family-{i % 5}", "target": str(i), "group": choice["group"], "correct": i < 97}
            for i in range(100)
        ],
    }
    filename = tmp_path / "calibration.json"
    filename.write_text(json.dumps(data))
    monkeypatch.setenv("KAKUDO_INTEGRATION_CALIBRATION", str(filename))
    updated = plan(ref)
    field = updated["review"]["fields"][fid]
    assert field["status"] == "automatic" and field["candidates"][0]["confidence"]["pct"] == 97
    assert plan(dict(ref, policy={"mode": "precision"}))["review"]["fields"][fid]["status"] == "review"
    assert plan(dict(ref, reload=True))["review"]["fields"][fid]["status"] == "review"
    filename.unlink()
    with pytest.raises(ValueError, match="校正資料"):
        plan(ref)
    assert worker["execute"](dict(ref, assumptions=WAREHOUSE))["success"]


def test_rfp_and_poc_preserve_design_identity_when_a_fault_is_expected(design):
    from kakudo.poc.projection import project_execution
    from kakudo.rfp.service import _check_summary

    result = run_order(design, fault=FaultInjector(scenario="unknown_unit"))
    assert not result.success and result.error and "UNKNOWN_UNIT" in result.error
    payload = dict(
        operation="virtual_if",
        verdict="verified",
        data=result.model_dump(mode="json"),
        inputs={},
        check_id="if",
        case_version_id="v1",
        option_id="b",
        purpose="fault",
        engine_version="1",
        basis_sha256="test",
        documents=[],
    )
    summary = _check_summary("virtual_if", payload["data"])
    evidence = project_execution(payload, None)
    assert evidence["kind"] == "simulation" and evidence["verdict"] == "verified"
    preview = json.loads(evidence["result"])
    for sample in (summary, preview):
        assert sample["design_id"] == result.design_id and sample["run_id"] == result.run_id
        assert not sample["success"] and "UNKNOWN_UNIT" in sample["error"]


def test_isolated_bidirectional_worker_uses_scoped_catalog(tmp_path, monkeypatch):
    import subprocess
    import sys

    from kakudo.integration import load_middleware_catalog

    path = DEMO / "specs/middleware-hub-v1.yaml"
    with pytest.raises(ValueError, match="Unknown middleware scope"):
        load_middleware_catalog(path, scope="missing")
    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))

    def call(op, body):
        value = subprocess.check_output(
            [sys.executable, "-I", "-B", str(DEMO / "worker.py"), op], input=json.dumps(body).encode()
        )
        return json.loads(value)["result"]

    plan = call("reoptimize", {"scenario": "bidirectional"})
    ref = {k: plan[k] for k in ("artifact_id", "design_id", "project_id")}
    assert {l["link_id"] for l in plan["network"]["links"]} == {
        "B0_a_to_hub",
        "B1_hub_to_b",
        "B2_b_to_hub",
        "B3_hub_to_a",
    }
    assert call("execute", ref)["success"]


def test_row_keys_and_system_identity_are_enforced(design, monkeypatch):
    source = VirtualSystemA()
    extra = source.get_order_lines(ORDER)
    extra["items"].reverse()
    monkeypatch.setattr(source, "get_order_lines", lambda _: deepcopy(extra))
    expected = run_order(design).transformed_payload
    assert run_order(design, a=source).transformed_payload == expected
    original = extra["items"]
    for malformed in [original[:1], [original[0], original[0]], [dict(original[0], item_cd="wrong"), original[1]]]:
        extra["items"] = malformed
        warehouse = VirtualSystemB()
        result = run_order(design, a=source, b=warehouse)
        assert not result.success and not warehouse.outbound_orders
    opt, plans = design[-2:]
    flow = plans[1].flow.model_copy(deep=True)
    fetch = next(s for s in flow.steps if s.api_id == "erp_get_order")
    fetch.system_id = "another_erp"
    flow.design_id = flow.signature(opt.selected_mappings)
    bad = run_order(design, flow=flow)
    assert not bad.success and "SYSTEM_MISMATCH" in (bad.error or "")


def test_warehouse_confirmation_is_scoped_and_revocable(tmp_path, monkeypatch):
    import runpy

    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    worker = runpy.run_path(str(DEMO / "worker.py"))

    def ref(plan):
        return {k: plan[k] for k in ("artifact_id", "design_id", "project_id")}

    initial = worker["reoptimize"]({"scenario": "four_system", "link_id": "H0_a_to_hub"})

    def fields(plan):
        return {field["name"]: (fid, field) for fid, field in plan["review"]["fields"].items()}

    fid, field = fields(initial)["warehouse_id"]
    active = next(row for row in field["candidates"] if row["candidate_id"] == field["selected_id"])
    decision = dict(
        target=fid,
        candidate_id=active["candidate_id"],
        revision=active["revision"],
        reviewer="物流管理",
        evidence="倉庫振分表 v1",
        answer="都道府県と温度帯で決定",
    )
    approved = worker["reoptimize"](dict(ref(initial), decision=decision))
    assert fields(approved)["warehouse_id"][1]["status"] == "confirmed"
    assert approved["history"][-1]["link_id"] == "H0_a_to_hub"
    for name in ["carrier_service_code", "gl_account_code"]:
        assert fields(approved)[name][1]["status"] == "review"
    assert worker["execute"](ref(approved))["adoption"] == "HOLD"
    revoked = worker["reoptimize"](dict(ref(approved), decision=dict(decision, revoked=True)))
    assert fields(revoked)["warehouse_id"][1]["status"] == "review"


def test_restart_after_lost_ack_for_dispatch_billing_and_erp(tmp_path):
    from kakudo.integration import (
        VirtualMiddlewareHub,
        VirtualSystemC,
        VirtualSystemD,
        load_middleware_catalog,
    )

    catalog = load_middleware_catalog(DEMO / "specs/middleware-hub-v1.yaml")
    data = json.loads((DEMO / "artifacts/scenarios-summary.json").read_text())["scenarios"]
    fanout = data["four_system"]["executions"][0]["requests"]
    partial = next(r for r in data["bidirectional"]["executions"] if r["scenario"] == "partial_shipment_completion")
    deliveries = [s["payload"] for s in partial["steps"] if s["stage"] == "reverse_sync"]
    db = str(tmp_path / "outbox.db")
    erp, carrier, billing = VirtualSystemA(), VirtualSystemC(), VirtualSystemD()
    receivers = {
        "carrier": lambda eid, body: carrier.create_dispatch(body, idempotency_key=eid),
        "billing": lambda eid, body: billing.post_revenue_journal(body, idempotency_key=eid),
        "erp": lambda eid, body: erp.post_shipment_result(body),
    }
    inputs = {"carrier": fanout["H2_hub_to_c"], "billing": fanout["H3_hub_to_d"], "erp": deliveries[0]}
    with VirtualMiddlewareHub(catalog, db) as hub:
        for subscriber, payload in inputs.items():
            hub.enqueue_outbox(
                event_id="first",
                topic_id="replay",
                aggregate_key=ORDER,
                origin_system="hub",
                event_version=1,
                subscribers=[subscriber],
                payload=payload,
            )

            def lost(eid, body, subscriber=subscriber):
                receivers[subscriber](eid, body)
                raise ConnectionError("receiver committed but acknowledgement lost")

            assert hub.deliver_pending(subscriber, lost, max_attempts=1) == 0
    with VirtualMiddlewareHub(catalog, db) as hub:
        for name, send in receivers.items():
            assert hub.retry_parked("first", name)
            assert hub.deliver_pending(name, send) == 1 and not hub.pending(name)
            with pytest.raises(VirtualApiError, match="CONFLICT"):
                send("first", dict(inputs[name], changed=True))
        assert erp.orders[ORDER]["status_cd"] == "20"
        hub.enqueue_outbox(
            event_id="second",
            topic_id="replay",
            aggregate_key=ORDER,
            origin_system="hub",
            event_version=2,
            subscribers=["erp"],
            payload=deliveries[1],
        )
        assert hub.deliver_pending("erp", receivers["erp"]) == 1
        assert not hub.pending("erp")
    assert len(erp.shipments_by_ref) == 2 and erp.orders[ORDER]["status_cd"] == "30"
    assert len(carrier.dispatches) == len(billing.journals) == 1
    assert billing.duplicate_blocked == 1


@pytest.mark.parametrize("mode", ["bidirectional", "four_system"])
def test_hub_checks_inputs_before_writes(mode, monkeypatch):
    from kakudo.integration import MultiSystemOrchestrator, load_middleware_catalog
    from kakudo.integration.topology import TopologyResult

    recorded = json.loads((DEMO / "artifacts/scenarios-summary.json").read_text())["scenarios"][mode]
    plan = TopologyResult.model_validate(
        next(p for p in recorded["comparison"]["report"]["topologies"] if p["topology"] == "canonical_hub_outbox")
    )
    catalog = load_middleware_catalog(
        DEMO / "specs/middleware-hub-v1.yaml", scope="bidirectional" if mode == "bidirectional" else None
    )
    for fault in ("reordered", "missing_price", "string_price", "extra_yen", "other_order", "duplicate", "missing"):
        a, b = VirtualSystemA(), VirtualSystemB()
        order = a.orders[ORDER]
        line = order["lines"][0]
        if fault == "missing_price":
            del line["unit_price"]
        elif fault == "string_price":
            line["unit_price"] = "18000"
        elif fault == "extra_yen":
            line["line_amount"] += 1
            order["total_amount"] += 1
        extra = a.get_order_lines(ORDER)
        if fault == "other_order":
            extra["order_no"] = "another"
        elif fault == "duplicate":
            extra["items"].append(deepcopy(extra["items"][0]))
        elif fault == "missing":
            extra["items"].pop()
        elif fault == "reordered":
            extra["items"].reverse()
        monkeypatch.setattr(a, "get_order_lines", lambda _, data=extra: deepcopy(data))
        before = deepcopy(b.balances)
        orch = MultiSystemOrchestrator(catalog, a, b, design=plan)
        result = orch.execute_bidirectional() if mode == "bidirectional" else orch.execute_end_to_end()
        if fault == "reordered":
            assert result.success, result.error
            continue
        assert not result.success, fault
        assert before == b.balances and not b.outbound_orders, fault
        assert order["status_cd"] == "20" and not a.shipments_by_ref, fault
        assert not orch.sys_c.dispatches and not orch.sys_d.journals, fault


@pytest.mark.parametrize("remaining", [False, True])
@pytest.mark.parametrize("deliver_early", [False, True])
def test_late_partial_shipment_survives_checkpoint(tmp_path, remaining, deliver_early):
    from kakudo.integration import VirtualMiddlewareHub, load_middleware_catalog

    runs = json.loads((DEMO / "artifacts/scenarios-summary.json").read_text())["scenarios"]["bidirectional"]["executions"]
    run = next(r for r in runs if r["scenario"] == "partial_shipment_completion")
    parts = [s["payload"] for s in run["steps"] if s["stage"] == "reverse_sync"]
    if not remaining:
        for part in parts:
            del part["remaining_pcs"]
    catalog = load_middleware_catalog(DEMO / "specs/middleware-hub-v1.yaml", scope="bidirectional")
    db = str(tmp_path / "shipment.db")
    erp = VirtualSystemA()
    subscriber = "system_a_erp"

    def send(_, payload):
        erp.post_shipment_result(payload)

    def enqueue(hub, version):
        return hub.enqueue_outbox(
            topic_id="topic.shipment.confirmed", origin_system="system_b_wms", subscribers=[subscriber],
            aggregate_key=ORDER, event_id=f"shipment-{version}", event_version=version, payload=parts[version - 2],
        )

    with VirtualMiddlewareHub(catalog, db) as hub:
        assert enqueue(hub, 3) == [subscriber]
        if deliver_early:
            hub.deliver_pending(subscriber, send)
    with VirtualMiddlewareHub(catalog, db) as hub:
        assert enqueue(hub, 2) == [subscriber]
        for _ in range(2):
            hub.deliver_pending(subscriber, send)
        assert not enqueue(hub, 2)
        with pytest.raises(VirtualApiError, match="REPLAY_CONFLICT"):
            hub.enqueue_outbox(
                topic_id="topic.shipment.confirmed", origin_system="system_b_wms", subscribers=[subscriber],
                aggregate_key=ORDER, event_id="other-shipment", event_version=2, payload=parts[0],
            )
        assert not hub.pending(subscriber)
        assert not hub.snapshot_tables()["dead_letter_queue"]
    assert sum(erp._shipped.values()) == 48
    assert len(erp.shipments_by_ref) == 2 and erp.orders[ORDER]["status_cd"] == "30"


@pytest.mark.parametrize("target,wrong", [("priority_level", {"A": 3, "C": 1}), ("order_status", {"10": "RELEASED", "20": "DRAFT"})])
def test_wrong_code_table_fails_scoring_and_registration(design, target, wrong):
    from kakudo.integration.benchmark import candidate_matches

    mappings = deepcopy(design[-2].selected_mappings)
    flow = deepcopy(design[-1][1].flow)
    truth = json.loads((DEMO / "benchmark/ground_truth.json").read_text())["target_expectations"]
    key = next(k for k in mappings if k.endswith("." + target))
    assert candidate_matches(mappings[key], truth[key])
    mappings[key].dsl.mapping.update(wrong)
    flow.design_id = flow.signature(mappings)
    assert not candidate_matches(mappings[key], truth[key])
    warehouse = VirtualSystemB()
    result = IntegrationExecutor(VirtualSystemA(), warehouse).execute_order_to_outbound(
        flow, mappings, ORDER, accepted_assumptions=WAREHOUSE,
    )
    assert not result.success and not warehouse.outbound_orders


@pytest.mark.parametrize("name,api", [("partner_id", "wms_lookup_partner"), ("sku_id", "wms_lookup_sku")])
def test_lookup_contract_is_checked_before_call_and_scoring(design, name, api):
    from kakudo.integration.benchmark import candidate_matches, _score_mappings

    truth = json.loads((DEMO / "benchmark/ground_truth.json").read_text())["target_expectations"]
    original = design[-2].selected_mappings
    key = next(k for k in original if k.endswith("." + name))
    assert candidate_matches(original[key], truth[key])
    for fault in ("name", "location", "type", "method", "path", "required"):
        mappings = deepcopy(original)
        flow = deepcopy(design[-1][1].flow)
        parameter = flow.parameter_contracts[api][0]
        step = next(st for st in flow.steps if st.api_id == api)
        if fault == "name":
            mappings[key].dsl.lookup_key = "unrelated_ref"
            assert not candidate_matches(mappings[key], truth[key])
            assert (
                _score_mappings(design[1].request_fields, mappings, truth)["f1"]
                < _score_mappings(design[1].request_fields, original, truth)["f1"]
            )
        elif fault == "type":
            parameter.data_type = "integer"
        elif fault == "location":
            flow.parameter_locations[api][parameter.name] = "header"
        elif fault == "method":
            step.method = "POST"
        elif fault == "path":
            step.path += "/other"
        elif fault == "required":
            parameter.required = False
        flow.design_id = flow.signature(mappings)
        warehouse = VirtualSystemB()
        result = IntegrationExecutor(VirtualSystemA(), warehouse).execute_order_to_outbound(
            flow, mappings, ORDER, accepted_assumptions=WAREHOUSE
        )
        assert not result.success and "INVALID_LOOKUP" in result.error
        assert not any(s.api_id == api for s in result.steps) and not warehouse.outbound_orders


@pytest.mark.parametrize("name", ["priority_level", "order_status"])
def test_exhaustive_correspondence_is_not_enum_closure(design, name):
    from kakudo.integration import FormalVerifier

    a, t, _, _, opt, _ = design
    opt = deepcopy(opt)
    key = next(k for k in opt.selected_mappings if k.endswith("." + name))

    def statuses():
        proofs = FormalVerifier().verify_design(a.field_index(), t.request_fields, opt).proofs
        return {p.property_name: p.status for p in proofs if p.target_field_id == key}

    assert statuses()["order_code_correspondence"] == "PROVEN"
    opt.selected_mappings[key].dsl.mapping.update(
        {"B": 3, "C": 2} if name == "priority_level" else {"10": "SHIPPED", "30": "DRAFT"}
    )
    observed = statuses()
    assert observed["enum_closure"] == "PROVEN" and observed["order_code_correspondence"] == "COUNTEREXAMPLE"
