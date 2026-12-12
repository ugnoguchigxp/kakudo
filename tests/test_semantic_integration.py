from __future__ import annotations

import json
import random
import re
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
import yaml
from pydantic import ValidationError

from kakudo.integration import (
    CircularDependencyError,
    DslError,
    DslNode,
    FaultInjector,
    FormalVerifier,
    HybridRetriever,
    IntegrationExecutor,
    ModelUnavailableError,
    OP_REGISTRY,
    RuriProvider,
    RuriSnapshotProvider,
    VirtualSystemA,
    VirtualSystemB,
    analyze_spec_evolution,
    backward_chain_apis,
    brute_force_solve,
    build_api_operators,
    build_integration_ledger,
    check_ruri_availability,
    classify_fit_gap,
    compile_integration_flow,
    compute_cpsat_pareto_frontier,
    compute_pareto_front,
    execute_dsl,
    export_design_bundle,
    forward_astar_plan,
    generate_architecture_candidates,
    incremental_reevaluate,
    load_and_execute_bundle,
    load_openapi_system,
    optimize_mapping_cpsat,
    run_benchmark,
    solve_bipartite_baseline,
    to_kakudo_expression,
    topological_order,
)
from kakudo.integration.schema import FieldSpec
from kakudo.integration.synthesis import CandidateSynthesizer, MappingCandidate
from kakudo.ledger import Ledger

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "examples" / "semantic-integration"
SPECS = DEMO / "specs"
BENCHMARK = DEMO / "benchmark"


def _load_systems():
    sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
    sys_b = load_openapi_system(SPECS / "system-b-wms-v1.openapi.yaml", SPECS / "system-b-wms-v1.semantics.yaml")
    sys_b_v2 = load_openapi_system(SPECS / "system-b-wms-v2.openapi.yaml", SPECS / "system-b-wms-v2.semantics.yaml")
    return sys_a, sys_b, sys_b_v2


def test_openapi_parsing_nested_arrays_and_cycle_detection(tmp_path):
    sys_a, sys_b, _ = _load_systems()
    assert len(sys_a.apis) >= 12
    assert len(sys_b.apis) >= 12
    assert len(sys_a.all_fields()) + len(sys_b.all_fields()) >= 200

    # Nested object + array flattening checks
    req_paths = {f.json_path for f in sys_b.get_api("wms_create_outbound_order").request_fields}
    assert "$.recipient.contact.full_name" in req_paths
    assert "$.lines[*].quantity_pcs" in req_paths

    # Cyclic $ref detection
    cyclic_spec = tmp_path / "cyclic.yaml"
    cyclic_spec.write_text(
        yaml.safe_dump({
            "openapi": "3.1.0",
            "info": {"title": "Cyclic", "version": "1.0"},
            "paths": {
                "/bad": {
                    "get": {
                        "operationId": "bad_op",
                        "responses": {
                            "200": {
                                "description": "ok",
                                "content": {"application/json": {"schema": {"$ref": "#/components/schemas/A"}}},
                            }
                        },
                    }
                }
            },
            "components": {
                "schemas": {
                    "A": {"$ref": "#/components/schemas/B"},
                    "B": {"$ref": "#/components/schemas/A"},
                }
            },
        }),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="Cyclic \\$ref"):
        load_openapi_system(cyclic_spec)


def _write_delivery_spec(tmp_path, schema, components=None):
    spec = tmp_path / "delivery.json"
    spec.write_text(json.dumps({
        "openapi": "3.1.0",
        "info": {"title": "Delivery", "version": "1"},
        "components": {"schemas": components or {}},
        "paths": {"/fulfill": {"post": {
            "operationId": "fulfill",
            "requestBody": {"required": True, "content": {"application/json": {"schema": schema}}},
            "responses": {"204": {"description": "Accepted"}},
        }}},
    }), encoding="utf-8")
    return spec


def test_allof_keeps_both_numeric_bounds_in_formal_verification(tmp_path):
    spec = _write_delivery_spec(tmp_path, {"allOf": [
        {"$ref": "#/components/schemas/PositiveUnits"},
        {"type": "object", "properties": {"units": {"type": "integer", "maximum": 10}}},
    ]}, {"PositiveUnits": {"type": "object", "required": ["units"],
                           "properties": {"units": {"type": "integer", "minimum": 1}}}})
    units, = load_openapi_system(spec).get_api("fulfill").request_fields
    assert (units.json_path, units.required, units.minimum, units.maximum) == ("$.units", True, 1, 10)
    verifier = FormalVerifier()
    for value in (0, 11):
        source = units.model_copy(update={"minimum": value, "maximum": value})
        check = verifier.verify_numeric_bounds(source, units)
        assert check.status == "COUNTEREXAMPLE" and check.counterexample == {"x": str(value)}
    assert verifier.verify_numeric_bounds(units, units).status == "PROVEN"


@pytest.mark.parametrize("minimum, maximum, outside, inside", [(1.5, 10, 1, 2), (-10, -1.5, -1, -2)])
def test_fractional_allof_bounds_round_inward_for_integer_fields(tmp_path, minimum, maximum, outside, inside):
    def units_schema(**bounds):
        return {"type": "object", "required": ["units"],
                "properties": {"units": {"type": "integer", **bounds}}}

    spec = _write_delivery_spec(tmp_path, {"allOf": [units_schema(minimum=minimum), units_schema(maximum=maximum)]})
    target, = load_openapi_system(spec).get_api("fulfill").request_fields
    assert (target.minimum, target.maximum) == (minimum, maximum)
    source = target.model_copy(update={"minimum": outside, "maximum": outside})
    verifier = FormalVerifier()
    result = verifier.verify_numeric_bounds(source, target)
    assert result.status == "COUNTEREXAMPLE"
    assert result.counterexample == {"x": str(outside)}
    accepted = source.model_copy(update={"minimum": inside, "maximum": inside})
    assert verifier.verify_numeric_bounds(accepted, target).status == "PROVEN"


@pytest.mark.parametrize("nested", [False, True])
def test_oneof_reports_the_input_schema_location_instead_of_creating_a_string_field(tmp_path, nested):
    branches = [{"type": "object", "required": [key], "properties": {key: {"type": "string"}}}
                for key in ("shipping_address", "pickup_id")]
    schema = {"oneOf": branches}
    spec = _write_delivery_spec(tmp_path, {"type": "object", "properties": {"delivery": schema}} if nested else schema)
    location = r"delivery\.json#/paths/~1fulfill/post/requestBody/content/application~1json/schema"
    if nested:
        location += "/properties/delivery"
    with pytest.raises(ValueError, match=location + r":.*oneOf"):
        load_openapi_system(spec)


def test_ruri_honest_unavailability_or_live_inference_and_snapshot_replay():
    avail = check_ruri_availability("cl-nagoya/ruri-v3-30m", "cl-nagoya/ruri-v3-reranker-310m", local_files_only=True)
    if not avail["available"]:
        with pytest.raises(ModelUnavailableError):
            RuriProvider("cl-nagoya/ruri-v3-30m", "cl-nagoya/ruri-v3-reranker-310m", local_files_only=True)
    else:
        ruri = RuriProvider(
            "cl-nagoya/ruri-v3-30m",
            "cl-nagoya/ruri-v3-reranker-310m",
            cache_dir=DEMO / ".cache" / "ruri",
            local_files_only=True,
        )
        vecs = ruri.encode(["受注番号 order_no", "請求書送付先住所 billing_addr"], role="query", prefix_mode="retrieval")
        assert vecs.shape[0] == 2
        preds = ruri.predict([("納品先住所", "納品先都道府県"), ("納品先住所", "請求先住所")])
        assert len(preds) == 2 and preds[0] > preds[1]

    # Snapshot replay verification
    snap_path = BENCHMARK / "ruri-snapshot.json"
    assert snap_path.is_file()
    snap = RuriSnapshotProvider(snap_path)
    assert snap.mode == "snapshot"
    assert snap.model_revision


def test_false_friend_prevention_synonym_extraction_and_unmappable_abstention():
    sys_a, sys_b, _ = _load_systems()
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    source_fields = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}

    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    retriever = HybridRetriever(shortlist_k=15, top_k=8, ruri=snap)
    ret = retriever.retrieve(source_fields, target_api.request_fields, api_index, known_conversions={("BOX", "PCS")})

    # Synonym recall check
    contact_id = "system_b_wms:wms_create_outbound_order:request:$.recipient.contact.full_name"
    top_contact_srcs = [c.source_field_id for c in ret.candidates_by_target[contact_id][:3]]
    assert "system_a_erp:erp_get_order:response:$.ship_to_contact_name" in top_contact_srcs

    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index, allow_confirmations=True, verify_with_z3=True)
    sel = opt.selected_mappings
    assert "erp_get_customer" not in opt.used_apis
    assert opt.optimality_proof == "PROVEN_OPTIMAL"

    # False-friend traps prevented
    assert "billing" not in str(sel["system_b_wms:wms_create_outbound_order:request:$.ship_to_address"].source_field_ids)
    assert sel["system_b_wms:wms_create_outbound_order:request:$.requested_ship_at"].source_field_ids == [
        "system_a_erp:erp_get_order:response:$.requested_ship_dt"
    ]
    assert sel["system_b_wms:wms_create_outbound_order:request:$.lines[*].quantity_pcs"].dsl.op == "ConvertUnit"

    # Unmappable field cold_chain_logger_serial must NOT be force-mapped, and aux_tag_code requires confirmation
    assert "system_b_wms:wms_create_outbound_order:request:$.cold_chain_logger_serial" not in sel or (
        sel["system_b_wms:wms_create_outbound_order:request:$.cold_chain_logger_serial"].dsl.op == "Reject"
    )
    fg = classify_fit_gap(target_api.request_fields, opt, synth.candidates)
    by_name = {i.field_name: i for i in fg.items}
    assert by_name["source_order_ref"].category == "Direct Fit"
    assert by_name["cold_chain_logger_serial"].category == "Gap"
    assert by_name["warehouse_id"].category == "Assumption Required"
    assert by_name["aux_tag_code"].category == "Confirmation Required"

    # Strict mode cannot declare COMPLETE while warehouse_id is unconfirmed
    opt_strict = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index, allow_confirmations=False)
    assert opt_strict.status != "COMPLETE"


def test_dsl_16_ops_decimal_timezone_enum_and_no_ungrounded_default():
    assert len(OP_REGISTRY) == 16

    # Ungrounded Default must be rejected at schema validation
    with pytest.raises(ValidationError, match="grounded_evidence"):
        DslNode(op="Default", value="WH-DEFAULT")

    # Grounded Default works
    grounded = DslNode(op="Default", value="WH-TOKYO-01", grounded_evidence="Spec section 4.2")
    assert execute_dsl(grounded, {}) == "WH-TOKYO-01"

    # Decimal exactness (avoid 0.1 + 0.2 binary float error)
    add_node = DslNode(
        op="Arithmetic",
        arith_op="add",
        target_type="decimal",
        args=[DslNode(op="Copy", value="0.1", target_type="decimal"), DslNode(op="Copy", value="0.2", target_type="decimal")],
    )
    assert execute_dsl(add_node, {}) == "0.3"

    # Division by zero rejected deterministically
    div_zero = DslNode(
        op="Arithmetic",
        arith_op="div",
        args=[DslNode(op="Copy", value="10"), DslNode(op="Copy", value="0")],
    )
    with pytest.raises(DslError, match="Division by zero"):
        execute_dsl(div_zero, {})

    # Timezone JST -> UTC
    tz_node = DslNode(
        op="ConvertTimezone",
        args=[DslNode(op="Copy", field_id="requested_ship_dt")],
        from_tz="Asia/Tokyo",
        to_tz="UTC",
    )
    assert execute_dsl(tz_node, {"requested_ship_dt": "2026-12-06T15:00:00+09:00"}) == "2026-12-06T06:00:00Z"

    # EnumMap rejects unknown codes
    enum_node = DslNode(
        op="EnumMap",
        args=[DslNode(op="Copy", field_id="status_cd")],
        mapping={"10": "DRAFT", "20": "RELEASED"},
        on_unknown="reject",
    )
    assert execute_dsl(enum_node, {"status_cd": "20"}) == "RELEASED"
    with pytest.raises(DslError, match="Unknown enum code"):
        execute_dsl(enum_node, {"status_cd": "99"})

    # N:1 Concat, 1:N Split, M:N ArrayMap + Aggregate
    concat_node = DslNode(
        op="Concat",
        separator="",
        args=[DslNode(op="Copy", field_id="p"), DslNode(op="Copy", field_id="c")],
    )
    assert execute_dsl(concat_node, {"p": "東京都", "c": "江東区"}) == "東京都江東区"
    split_node = DslNode(op="Split", separator="-", index=1, args=[DslNode(op="Copy", field_id="code")])
    assert execute_dsl(split_node, {"code": "WH-TOKYO-01"}) == "TOKYO"
    agg_node = DslNode(
        op="Aggregate",
        agg_op="sum",
        array_path="$.lines[*]",
        target_type="integer",
        args=[DslNode(op="Copy", field_id="qty")],
    )
    assert execute_dsl(agg_node, {"lines": [{"qty": 12}, {"qty": 24}]}) == 36
    arr_node = DslNode(
        op="ArrayMap",
        array_path="$.lines[*]",
        args=[DslNode(op="Cast", target_type="integer", args=[DslNode(op="Copy", field_id="line_no")])],
    )
    assert execute_dsl(arr_node, {"lines": [{"line_no": "0010"}, {"line_no": "0020"}]}) == [10, 20]

    # Bridge to kakudo.mapping.models.Expression
    k_expr = to_kakudo_expression(concat_node)
    assert k_expr is not None and k_expr.op == "concat"


def test_cpsat_matches_exact_brute_force_on_small_instance_and_beats_bipartite():
    sys_a, sys_b, _ = _load_systems()
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    target_fields = [
        f for f in sys_b.get_api("wms_create_outbound_order").request_fields
        if f.name in {"source_order_ref", "ship_to_postal_code", "ship_to_address", "total_quantity_pcs"}
    ]
    cands = [
        MappingCandidate(
            candidate_id="c1",
            target_field_id=target_fields[0].field_id,
            source_field_ids=["system_a_erp:erp_get_order:response:$.order_no"],
            pattern="1:1",
            dsl=DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.order_no"),
            required_apis=["erp_get_order"],
            semantic_score=9500,
        ),
        MappingCandidate(
            candidate_id="c2_alt",
            target_field_id=target_fields[0].field_id,
            source_field_ids=["system_a_erp:erp_get_order:response:$.cust_no"],
            pattern="1:1",
            dsl=DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.cust_no"),
            required_apis=["erp_get_order"],
            semantic_score=4000,
        ),
        MappingCandidate(
            candidate_id="c3",
            target_field_id=target_fields[1].field_id,
            source_field_ids=["system_a_erp:erp_get_order:response:$.ship_to_postal_cd"],
            pattern="1:1",
            dsl=DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.ship_to_postal_cd"),
            required_apis=["erp_get_order"],
            semantic_score=9200,
        ),
        MappingCandidate(
            candidate_id="c4_concat",
            target_field_id=target_fields[2].field_id,
            source_field_ids=[
                "system_a_erp:erp_get_order:response:$.ship_to_prefecture",
                "system_a_erp:erp_get_order:response:$.ship_to_city",
                "system_a_erp:erp_get_order:response:$.ship_to_street",
            ],
            pattern="N:1",
            dsl=DslNode(
                op="Concat",
                args=[
                    DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.ship_to_prefecture"),
                    DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.ship_to_city"),
                    DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.ship_to_street"),
                ],
                separator="",
            ),
            required_apis=["erp_get_order"],
            semantic_score=9400,
            complexity=3,
        ),
        MappingCandidate(
            candidate_id="c5_agg",
            target_field_id=target_fields[3].field_id,
            source_field_ids=["system_a_erp:erp_get_order:response:$.lines[*].order_qty"],
            pattern="aggregate",
            dsl=DslNode(
                op="Aggregate",
                agg_op="sum",
                args=[DslNode(op="Copy", field_id="system_a_erp:erp_get_order:response:$.lines[*].order_qty")],
            ),
            required_apis=["erp_get_order", "erp_get_uom_conversion"],
            semantic_score=9300,
            complexity=2,
        ),
    ]

    bf = brute_force_solve(target_fields, cands, api_index)
    cp = optimize_mapping_cpsat(target_fields, cands, api_index)
    assert bf.objective_value == cp.objective_value
    assert bf.selected_candidate_ids == cp.selected_candidate_ids

    # Bipartite baseline cannot handle multi-source N:1 Concat -> leaves ship_to_address missing
    bip = solve_bipartite_baseline(target_fields, cands)
    assert target_fields[2].field_id in bip.missing_required_fields


def test_api_flow_planning_cycle_detection_permissions_and_pareto():
    sys_a, sys_b, _ = _load_systems()
    ops = build_api_operators([*sys_a.apis, *sys_b.apis])

    # Cycle detection
    with pytest.raises(CircularDependencyError):
        topological_order(["A", "B", "C"], {"A": ["B"], "B": ["C"], "C": ["A"]})

    # Backward chaining
    chain = backward_chain_apis("wms_create_outbound_order", ["erp_get_order", "wms_lookup_partner", "wms_lookup_sku"], ops)
    assert chain[-1] == "wms_create_outbound_order"
    assert "erp_get_order" in chain

    # Forward A* vs Dijkstra + permission separation
    path_astar, missing_ok, _ = forward_astar_plan(
        {"order_no"},
        {"partner_exists", "sku_exists", "warehouse_assigned"},
        "wms_create_outbound_order",
        ops,
        available_permissions={"wms.outbound.write"},
        heuristic_weight=1.0,
    )
    path_dijkstra, _, _ = forward_astar_plan(
        {"order_no"},
        {"partner_exists", "sku_exists", "warehouse_assigned"},
        "wms_create_outbound_order",
        ops,
        available_permissions={"wms.outbound.write"},
        heuristic_weight=0.0,
    )
    assert path_astar and path_astar[-1] == "wms_create_outbound_order"
    assert path_dijkstra and path_dijkstra[-1] == "wms_create_outbound_order"
    assert missing_ok == []

    # Without write permission, A* reports missing permission and refuses write step
    no_perm_path, missing_perms, _ = forward_astar_plan(
        {"order_no"},
        {"partner_exists", "sku_exists", "warehouse_assigned"},
        "wms_create_outbound_order",
        ops,
        available_permissions=set(),
    )
    assert no_perm_path == []
    assert "wms.outbound.write" in missing_perms

    # Architecture Plans A-E & Pareto frontier
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    ret = HybridRetriever(shortlist_k=15, top_k=8, ruri=snap).retrieve(
        [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields],
        target_api.request_fields,
        api_index,
    )
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index)
    plans = generate_architecture_candidates(source_api, target_api, target_api.request_fields, opt, api_index)
    assert len(plans) == 5
    pareto = compute_pareto_front(plans)
    assert len(pareto) >= 2


def test_virtual_execution_idempotency_and_all_12_fault_scenarios():
    sys_a, sys_b, _ = _load_systems()
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    ret = HybridRetriever(shortlist_k=15, top_k=8, ruri=snap).retrieve(
        [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields],
        target_api.request_fields,
        api_index,
    )
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index)
    flow = compile_integration_flow("master_lookup", "test", source_api, target_api, opt, api_index)

    # Normal execution: ORD-2026-0001 (3*12 + 2*6 = 48 PCS)
    sa, sb = VirtualSystemA(), VirtualSystemB()
    ex = IntegrationExecutor(sa, sb)
    res = ex.execute_order_to_outbound(flow, opt.selected_mappings, "ORD-2026-0001", accepted_assumptions={"warehouse_id": "WH-TOKYO-01"})
    assert res.success is True
    assert res.transformed_payload["total_quantity_pcs"] == 48
    assert sb.balances["SKU-7001"]["allocated_pcs"] == 36
    assert sb.balances["SKU-7002"]["allocated_pcs"] == 12

    # Missing UOM conversion for ITM-NO-UOM (ORD-2026-0002) must fail cleanly instead of guessing!
    res_no_uom = ex.execute_order_to_outbound(flow, opt.selected_mappings, "ORD-2026-0002", accepted_assumptions={"warehouse_id": "WH-OSAKA-01"})
    assert res_no_uom.success is False
    assert "UOM_NOT_FOUND" in (res_no_uom.error or "")

    # Shipment confirmation + ERP feedback + state transition guard
    shipped = sb.confirm_shipment(res.outbound_id, "WB-8888", "2026-12-06T08:00:00Z")
    assert sb.balances["SKU-7001"]["on_hand_pcs"] == 200 - 36
    erp_resp = sa.post_shipment_result({"shipment_ref_no": res.outbound_id, "order_no": "ORD-2026-0001", "tracking_no": shipped["waybill_no"]})
    assert erp_resp["status_cd"] == "30"
    # Non-idempotent write hazard vs idempotent retry
    o1 = sa.create_order_non_idempotent({"cust_no": "CUST-0001", "lines": []})
    o2 = sa.create_order_non_idempotent({"cust_no": "CUST-0001", "lines": []})
    assert o1["order_no"] != o2["order_no"]

    # All 12 abnormal fault scenarios
    for scenario, expect_success in [
        ("missing_required", False),
        ("unknown_product", False),
        ("master_mismatch", False),
        ("unknown_unit", False),
        ("unknown_status", False),
        ("null_value", False),
        ("precision_overflow", False),
        ("api_timeout", False),
        ("transient_503", True),     # idempotent retry succeeds
        ("duplicate_write", True),   # idempotency key prevents double allocation
        ("stale_cache", False),      # stale factor 99 fails physical quantity conservation assertion!
        ("spec_mismatch", False),
    ]:
        fa, fb = VirtualSystemA(), VirtualSystemB()
        fex = IntegrationExecutor(fa, fb)
        fres = fex.execute_order_to_outbound(
            flow,
            opt.selected_mappings,
            "ORD-2026-0001",
            accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
            fault=FaultInjector(scenario=scenario, stale_cache_pieces_per_box=99),
        )
        assert fres.success is expect_success, f"Scenario {scenario} got success={fres.success}, err={fres.error}"


def test_z3_formal_verification_proofs_and_counterexamples():
    sys_a, sys_b, _ = _load_systems()
    src_idx = sys_a.field_index()
    qty_src = src_idx["system_a_erp:erp_get_order:response:$.lines[*].order_qty"]
    qty_tgt = next(
        f for f in sys_b.get_api("wms_create_outbound_order").request_fields if f.name == "quantity_pcs"
    )

    v = FormalVerifier()
    # Valid conversion -> PROVEN
    ok_unit = v.verify_unit_conservation(qty_src, qty_tgt, factor_range=(1, 100))
    assert ok_unit.status == "PROVEN"

    # Unconverted direct copy -> COUNTEREXAMPLE
    bad_unit = v.verify_unit_conservation(qty_src, qty_tgt, factor_range=(2, 100), apply_conversion=False)
    assert bad_unit.status == "COUNTEREXAMPLE"
    assert bad_unit.counterexample is not None

    # Enum closure valid vs missing code counterexample
    status_src = src_idx["system_a_erp:erp_get_order:response:$.status_cd"]
    status_tgt = next(f for f in sys_b.get_api("wms_create_outbound_order").request_fields if f.name == "order_status")
    assert v.verify_enum_closure(status_src, status_tgt, {"10": "DRAFT", "20": "RELEASED", "30": "SHIPPED", "90": "CANCELLED"}).status == "PROVEN"
    bad_enum = v.verify_enum_closure(status_src, status_tgt, {"10": "DRAFT", "20": "RELEASED"})
    assert bad_enum.status == "COUNTEREXAMPLE"
    assert bad_enum.counterexample["source_enum_value"] in {"30", "90"}

    # Bounds overflow counterexample
    bad_bounds = v.verify_numeric_bounds(qty_src, qty_tgt, factor=200)
    assert bad_bounds.status == "COUNTEREXAMPLE"

    # Zero division counterexample
    zero_field = FieldSpec(
        field_id="test:div", system_id="s", api_id="a", direction="response",
        name="div", json_path="$.div", data_type="integer", minimum=0, maximum=10,
    )
    assert v.verify_no_zero_division(zero_field, target_field_id="t").status == "COUNTEREXAMPLE"

    # State machine safety vs deliberate bug counterexample
    assert v.verify_state_transition_safety(allow_ship_after_cancel=False).status == "PROVEN"
    assert v.verify_state_transition_safety(allow_ship_after_cancel=True).status == "COUNTEREXAMPLE"

    # True AST-to-Z3 required presence verification: nullable/optional unguarded -> COUNTEREXAMPLE, Default guard -> PROVEN
    nullable_src = FieldSpec(
        field_id="s:opt", system_id="s", api_id="a", direction="response",
        name="opt", json_path="$.opt", data_type="string", required=False, nullable=True,
    )
    req_tgt = FieldSpec(
        field_id="t:req", system_id="t", api_id="b", direction="request",
        name="req", json_path="$.req", data_type="string", required=True, nullable=False,
    )
    unguarded = MappingCandidate(
        candidate_id="test:unguarded", target_field_id="t:req", source_field_ids=["s:opt"],
        pattern="1:1", dsl=DslNode(op="Copy", field_id="s:opt"), semantic_score=100,
    )
    assert v.verify_required_presence(req_tgt, unguarded, {"s:opt": nullable_src}).status == "COUNTEREXAMPLE"
    guarded = MappingCandidate(
        candidate_id="test:guarded", target_field_id="t:req", source_field_ids=["s:opt"],
        pattern="1:1",
        dsl=DslNode(
            op="Default", value="FALLBACK", grounded_evidence="Spec fallback",
            args=[DslNode(op="Copy", field_id="s:opt")],
        ),
        semantic_score=100,
    )
    assert v.verify_required_presence(req_tgt, guarded, {"s:opt": nullable_src}).status == "PROVEN"

    # Bounded multi-line Aggregate(sum, ConvertUnit) DSL AST verification
    total_tgt = next(f for f in sys_b.get_api("wms_create_outbound_order").request_fields if f.name == "total_quantity_pcs")
    agg_dsl = DslNode(
        op="Aggregate", agg_op="sum", array_path="$.lines[*]", target_type="integer", to_unit="PCS",
        args=[DslNode(op="ConvertUnit", from_unit="BOX", to_unit="PCS", target_type="integer", args=[DslNode(op="Copy", field_id=qty_src.field_id)])],
    )
    assert v.verify_dsl_unit_ast(src_idx, total_tgt, agg_dsl).status == "PROVEN"


def test_spec_evolution_v2_and_ledger_incremental_reevaluation():
    sys_a, sys_b, sys_b_v2 = _load_systems()
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    source_fields = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    ret = HybridRetriever(shortlist_k=15, top_k=8, ruri=snap).retrieve(source_fields, target_api.request_fields, api_index)
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index)

    v2_target = sys_b_v2.get_api("wms_create_outbound_order")
    v2_idx = {a.api_id: a for a in [*sys_a.apis, *sys_b_v2.apis]}
    v2_ret = HybridRetriever(shortlist_k=15, top_k=8).retrieve(source_fields, v2_target.request_fields, v2_idx)
    v2_synth = CandidateSynthesizer().synthesize(sys_a, sys_b_v2, source_api, v2_target, v2_ret)

    evo = analyze_spec_evolution(sys_b, sys_b_v2, "wms_create_outbound_order", opt, v2_synth.candidates)
    kinds = {c.change_kind for c in evo.changes}
    assert kinds >= {
        "field_renamed", "field_deleted", "required_field_added", "data_type_changed",
        "precision_changed", "unit_changed", "code_system_changed", "api_deprecated",
        "structure_changed", "meaning_changed",
    }
    assert evo.preserved_mapping_count >= 3

    # Ledger reassessment + incremental re-evaluation equivalence
    fg = classify_fit_gap(target_api.request_fields, opt, synth.candidates)
    ledger, qmap = build_integration_ledger(target_fields=target_api.request_fields, optimization=opt, fit_gap=fg)
    Ledger.model_validate(ledger.model_dump())

    # Replace E-001 with measured fact and verify reassessment triggers D-001
    entries = list(ledger.model_dump(mode="json")["entries"])
    e001 = next(e for e in entries if e["id"] == "E-001")
    e001["status"] = "replaced"
    entries.append({
        "id": "F-099",
        "kind": "fact",
        "author": "実測",
        "recorded_on": "2026-12-05",
        "statement": "実測遅延 220ms",
        "evidence": [{"document": "perf.log", "location": "p50"}],
        "measurement": {"value": "220", "unit": "ms/件"},
        "replaces": ["E-001"],
    })
    reassessed = Ledger.model_validate({"entries": entries}).reassessments()
    assert any(r.decision_id == "D-001" for r in reassessed)

    # Incremental re-evaluation of warehouse_id matches full re-optimization when confirmations disabled
    wh_id = "system_b_wms:wms_create_outbound_order:request:$.warehouse_id"
    inc = incremental_reevaluate(
        target_api.request_fields, synth.candidates, api_index, opt, {wh_id}, allow_confirmations=False
    )
    full = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index, allow_confirmations=False)
    assert set(inc.selected_mappings.keys()) == set(full.selected_mappings.keys())


def test_export_reload_deterministic_execution_without_llm_and_ground_truth_isolation(tmp_path):
    sys_a, sys_b, _ = _load_systems()
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    ret = HybridRetriever(shortlist_k=15, top_k=8, ruri=snap).retrieve(
        [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields],
        target_api.request_fields,
        api_index,
    )
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    opt = optimize_mapping_cpsat(target_api.request_fields, synth.candidates, api_index)
    fg = classify_fit_gap(target_api.request_fields, opt, synth.candidates)
    plans = generate_architecture_candidates(source_api, target_api, target_api.request_fields, opt, api_index)
    flow = next(p.flow for p in plans if p.flow.architecture == "master_lookup")
    ver = FormalVerifier().verify_design(sys_a.field_index(), target_api.request_fields, opt)
    exe = IntegrationExecutor(VirtualSystemA(), VirtualSystemB()).execute_order_to_outbound(
        flow, opt.selected_mappings, "ORD-2026-0001", accepted_assumptions={"warehouse_id": "WH-TOKYO-01"}
    )

    from kakudo.integration import DesignBundle

    bundle = DesignBundle(
        title="Test Export",
        source_system_id=sys_a.system_id,
        target_system_id=sys_b.system_id,
        source_api_id=source_api.api_id,
        target_api_id=target_api.api_id,
        api_correspondence=[],
        optimization=opt,
        fit_gap=fg,
        flow=flow,
        verification=ver,
        execution=exe,
        architecture_plans=plans,
        ledger_entries=[],
        questions=[],
        test_samples=[],
    )
    paths = export_design_bundle(bundle, tmp_path)
    for key in ("json", "yaml", "csv", "markdown"):
        assert paths[key].is_file()

    # Reload JSON & YAML and execute deterministically without LLM
    r1 = load_and_execute_bundle(paths["json"], VirtualSystemA(), VirtualSystemB(), "ORD-2026-0001", accepted_assumptions={"warehouse_id": "WH-TOKYO-01"})
    r2 = load_and_execute_bundle(paths["yaml"], VirtualSystemA(), VirtualSystemB(), "ORD-2026-0001", accepted_assumptions={"warehouse_id": "WH-TOKYO-01"})
    assert r1.success and r2.success
    assert r1.transformed_payload == r2.transformed_payload

    # Static zero-leakage check: no engine module other than benchmark.py ever mentions ground_truth
    for py_file in (ROOT / "src" / "kakudo" / "integration").glob("*.py"):
        if py_file.name == "benchmark.py":
            continue
        assert "ground_truth" not in py_file.read_text(encoding="utf-8")


def test_benchmark_10_pipelines_and_web_asset_conventions():
    sys_a, sys_b, _ = _load_systems()
    snap = RuriSnapshotProvider(BENCHMARK / "ruri-snapshot.json")
    bench = run_benchmark(sys_a, sys_b, BENCHMARK / "ground_truth.json", ruri=snap, k=8, shortlist_k=25)
    assert len(bench.pipelines) == 10
    by_pid = {p.pipeline_id: p for p in bench.pipelines}
    assert by_pid["5_hybrid_rerank"].mrr >= by_pid["3_ruri_embedding"].mrr
    assert by_pid["5_hybrid_rerank"].ndcg_at_k >= by_pid["3_ruri_embedding"].ndcg_at_k
    p10 = bench.pipelines[-1]
    assert p10.pipeline_id == "10_plus_virtual_exec"
    assert p10.f1 >= 0.85
    assert p10.execution_success_rate == 1.0

    # Verify CP-SAT Pareto frontier monotonically trades off API budget vs coverage with Z3 optimality proofs
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    source_fields = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    ret = HybridRetriever(shortlist_k=25, top_k=8, ruri=snap).retrieve(
        source_fields, target_api.request_fields, api_index, known_conversions={("BOX", "PCS"), ("kg", "g")}
    )
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    pareto = compute_cpsat_pareto_frontier(target_api.request_fields, synth.candidates, api_index)
    assert len(pareto) >= 2
    assert all(pt.optimality_proof == "PROVEN_OPTIMAL" for pt in pareto)
    assert all(pareto[i].covered_fields < pareto[i + 1].covered_fields for i in range(len(pareto) - 1))

    # Candidate rules and evolution must use the supplied schema's own field definitions.
    forbidden_field_literals = [
        "billing_addr", "order_dt", "ship_to_address", "total_quantity_pcs",
        "source_order_ref", "requested_ship_at", "warehouse_id", "aux_tag_code",
    ]
    for mod_name in ("synthesis.py", "synthesis_rules.py", "candidates.py", "proposal_providers.py", "evolution.py"):
        src_text = (ROOT / "src" / "kakudo" / "integration" / mod_name).read_text(encoding="utf-8")
        for lit in forbidden_field_literals:
            assert not re.search(rf"\b{re.escape(lit)}\b", src_text), (
                f"Hardcoded demo field literal {lit!r} found in {mod_name}"
            )

    # Verify all top-level browser assets match serve-demo.cjs regex
    asset_re = re.compile(r"^([a-z0-9-]+|README)\.(html|css|js|png|yaml|md)$")
    for p in DEMO.iterdir():
        if p.is_file() and p.suffix in {".html", ".css", ".js", ".png", ".yaml", ".md"}:
            assert asset_re.match(p.name), f"Invalid web asset filename for serve-demo.cjs: {p.name}"


def test_property_based_unit_decimal_timezone_enum_determinism():
    """Property-based checks (uses Hypothesis if available, plus deterministic 200-case property generator)."""
    rng = random.Random(20261205)

    def check_properties(qty: int, pack: int, cents_a: int, cents_b: int, hour: int, status_idx: int) -> None:
        # 1. Physical unit conservation & determinism
        conv = DslNode(
            op="ConvertUnit",
            from_unit="BOX",
            to_unit="PCS",
            factor=pack,
            target_type="integer",
            args=[DslNode(op="Copy", field_id="q")],
        )
        out1 = execute_dsl(conv, {"q": qty})
        out2 = execute_dsl(conv, {"q": qty})
        assert out1 == out2 == qty * pack
        assert out1 // pack == qty

        # 2. Exact Decimal arithmetic conservation
        da = f"{cents_a // 100}.{cents_a % 100:02d}"
        db = f"{cents_b // 100}.{cents_b % 100:02d}"
        add_n = DslNode(
            op="Arithmetic",
            arith_op="add",
            target_type="decimal",
            args=[DslNode(op="Copy", field_id="a"), DslNode(op="Copy", field_id="b")],
        )
        res = Decimal(execute_dsl(add_n, {"a": da, "b": db}))
        assert res == Decimal(da) + Decimal(db)

        # 3. Timezone round-trip JST -> UTC -> JST preserves instant
        jst_dt = datetime(2026, 12, 5, hour, 30, 0, tzinfo=ZoneInfo("Asia/Tokyo"))
        tz_to_utc = DslNode(op="ConvertTimezone", args=[DslNode(op="Copy", field_id="dt")], from_tz="Asia/Tokyo", to_tz="UTC")
        utc_str = execute_dsl(tz_to_utc, {"dt": jst_dt.isoformat()})
        parsed_utc = datetime.fromisoformat(utc_str.replace("Z", "+00:00"))
        assert parsed_utc.astimezone(ZoneInfo("Asia/Tokyo")) == jst_dt

        # 4. Enum closure
        table = {"10": "DRAFT", "20": "RELEASED", "30": "SHIPPED", "90": "CANCELLED"}
        keys = ["10", "20", "30", "90"]
        en = DslNode(op="EnumMap", args=[DslNode(op="Copy", field_id="s")], mapping=table, on_unknown="reject")
        assert execute_dsl(en, {"s": keys[status_idx]}) in set(table.values())

    for _ in range(200):
        check_properties(
            rng.randint(1, 10000),
            rng.randint(1, 200),
            rng.randint(0, 10_000_000),
            rng.randint(0, 10_000_000),
            rng.randint(0, 23),
            rng.randint(0, 3),
        )

    try:
        from hypothesis import given, settings, strategies as st
    except ImportError:
        return

    @settings(max_examples=100, deadline=None)
    @given(
        qty=st.integers(min_value=1, max_value=10000),
        pack=st.integers(min_value=1, max_value=500),
        cents_a=st.integers(min_value=0, max_value=10_000_000),
        cents_b=st.integers(min_value=0, max_value=10_000_000),
        hour=st.integers(min_value=0, max_value=23),
        status_idx=st.integers(min_value=0, max_value=3),
    )
    def _run_hypothesis(qty, pack, cents_a, cents_b, hour, status_idx):
        check_properties(qty, pack, cents_a, cents_b, hour, status_idx)

    _run_hypothesis()
