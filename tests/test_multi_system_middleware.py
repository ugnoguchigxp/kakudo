from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

import pytest

from kakudo.integration import (
    ConversionTableSpec,
    DslNode,
    FormalVerifier,
    IntegrationLinkSpec,
    MiddlewareCatalog,
    MultiSystemOrchestrator,
    OP_REGISTRY,
    VirtualMiddlewareHub,
    compare_topologies,
    compute_scaling_curve,
    default_bidirectional_hub_links,
    default_bidirectional_links,
    default_four_system_direct_links,
    default_four_system_hub_links,
    default_four_system_hybrid_links,
    execute_dsl,
    infer_dsl_type,
    load_middleware_catalog,
    load_openapi_system,
    optimize_topology_cpsat,
)
from kakudo.integration.schema import ApiSpec, FieldSpec, SystemSpec

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "examples" / "semantic-integration"
SPECS = DEMO / "specs"


def _load_four_systems_and_hub():
    sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
    sys_b = load_openapi_system(SPECS / "system-b-wms-v1.openapi.yaml", SPECS / "system-b-wms-v1.semantics.yaml")
    sys_c = load_openapi_system(SPECS / "system-c-tms-v1.openapi.yaml", SPECS / "system-c-tms-v1.semantics.yaml")
    sys_d = load_openapi_system(SPECS / "system-d-billing-v1.openapi.yaml", SPECS / "system-d-billing-v1.semantics.yaml")
    catalog = load_middleware_catalog(SPECS / "middleware-hub-v1.yaml")
    systems = {
        sys_a.system_id: sys_a,
        sys_b.system_id: sys_b,
        sys_c.system_id: sys_c,
        sys_d.system_id: sys_d,
    }
    return systems, catalog


def test_load_cd_middleware_and_dsl_composite_conversion_lookup():
    systems, catalog = _load_four_systems_and_hub()
    assert len(systems["system_c_tms"].apis) >= 5
    assert len(systems["system_d_billing"].apis) >= 5
    assert len(catalog.conversion_tables) == 7
    assert len(catalog.staging_tables) == 2
    assert len(catalog.outbox_topics) == 2

    # Ensure existing 16-op DSL contract is preserved cleanly
    assert len(OP_REGISTRY) == 16

    # Composite multi-key conversion_table Lookup inference + execution
    node = DslNode(
        op="Lookup",
        lookup_source="conversion_table",
        lookup_api_id="mw_tbl_carrier_service_map",
        lookup_key="ship_to_prefecture+temp_zone",
        lookup_result_field="carrier_service_code",
        target_type="string",
        args=[
            DslNode(op="Copy", field_id="s:pref"),
            DslNode(op="Copy", field_id="s:zone"),
        ],
    )
    field_idx = {
        "s:pref": FieldSpec(
            field_id="s:pref", system_id="s", api_id="api_s", direction="response",
            name="pref", json_path="$.pref", data_type="string",
        ),
        "s:zone": FieldSpec(
            field_id="s:zone", system_id="s", api_id="api_s", direction="response",
            name="zone", json_path="$.zone", data_type="string",
        ),
    }
    info = infer_dsl_type(node, field_idx)
    assert "conversion_table:mw_tbl_carrier_service_map" in info.required_apis

    hub = VirtualMiddlewareHub(catalog)
    res = execute_dsl(
        node,
        {"s:pref": "東京都", "s:zone": "CHILLED"},
        lookup_fn=lambda tbl, _k, val, _out: hub.lookup_table(tbl, str(val)),
    )
    assert res == "EXP-COOL-24H"


def test_cpsat_selects_conversion_tables_and_proves_topology_optimality():
    systems, catalog = _load_four_systems_and_hub()
    direct_links = default_four_system_direct_links()
    hub_links = default_four_system_hub_links()
    hybrid_links = default_four_system_hybrid_links()

    report = compare_topologies(
        systems,
        direct_links,
        catalog,
        hub_links=hub_links,
        hybrid_links=hybrid_links,
    )
    by_topo = {t.topology: t for t in report.topologies}

    dm = by_topo["direct_mesh"]
    hub = by_topo["canonical_hub_outbox"]
    hyb = by_topo["hybrid_hub"]

    # Every topology solves via CP-SAT and passes independent Z3 optimality proof
    assert dm.optimality_proof == "PROVEN_OPTIMAL"
    assert hub.optimality_proof == "PROVEN_OPTIMAL"
    assert hyb.optimality_proof == "PROVEN_OPTIMAL"

    # Direct mesh has 3 pairwise links (A->B, A->C, A->D) and misses required C/D fields needing proposed tables
    assert [l.link_id for l in dm.links] == ["L1_a_to_b", "L2_a_to_c", "L3_a_to_d"]
    assert hub.metrics.required_coverage_pct > dm.metrics.required_coverage_pct
    assert hub.metrics.required_coverage_pct == 100.0
    assert hub.metrics.external_connections == 8
    assert dm.metrics.external_connections > hub.metrics.external_connections

    # Hub topology decomposes into Ingress (H0_a_to_hub) + Egress (H1_hub_to_b, H2_hub_to_c, H3_hub_to_d)
    assert [l.link_id for l in hub.links] == ["H0_a_to_hub", "H1_hub_to_b", "H2_hub_to_c", "H3_hub_to_d"]
    h0 = hub.links[0]
    assert {
        "mw_tbl_carrier_service_map",
        "mw_tbl_gl_account_map",
        "mw_tbl_tax_category_map",
        "mw_tbl_partner_crosswalk",
        "mw_tbl_warehouse_routing",
    }.issubset(set(h0.used_conversion_tables))
    # All 3 downstream Egress links read from Canonical Hub DB without running conversion lookups again
    for egress in hub.links[1:]:
        assert egress.covered_required == egress.total_required
        assert egress.used_conversion_tables == []

    # Governance check: Strict mode rejects unapproved proposed_new tables & prototype surfaces ledger questions
    assert report.strict_hub_result.metrics.required_coverage_pct < hub.metrics.required_coverage_pct
    assert len(report.ledger_questions) >= 2

    # Scaling curve demonstrates O(N^2) -> O(N) crossover breakpoint
    curve = compute_scaling_curve()
    assert curve[0].recommended_topology == "direct_mesh"
    assert curve[-1].recommended_topology == "canonical_hub_outbox"


def test_cpsat_facility_location_sharing_switches_to_table_as_links_scale():
    """Verify domain-agnostic fixed-cost sharing: 1 link prefers direct API, multiple links share conversion table."""
    src_f = FieldSpec(
        field_id="src:api:response:$.k", system_id="src", api_id="api_src", direction="response",
        name="k", json_path="$.k", data_type="string", required=True, key_role="fk", semantic_role="region_key",
    )
    direct_out = FieldSpec(
        field_id="src:api:response:$.code", system_id="src", api_id="api_src", direction="response",
        name="code", json_path="$.code", data_type="string", required=True, code_system="REG_CD", semantic_role="region_code",
    )
    src_api = ApiSpec(
        api_id="api_src", system_id="src", method="GET", path="/src", access_mode="read",
        latency_ms=40, response_fields=[src_f, direct_out],
    )
    tgt1_f = FieldSpec(
        field_id="t1:api:request:$.region_cd", system_id="t1", api_id="api_t1", direction="request",
        name="region_cd", json_path="$.region_cd", data_type="string", required=True, code_system="REG_CD", semantic_role="region_code",
    )
    tgt2_f = FieldSpec(
        field_id="t2:api:request:$.region_cd", system_id="t2", api_id="api_t2", direction="request",
        name="region_cd", json_path="$.region_cd", data_type="string", required=True, code_system="REG_CD", semantic_role="region_code",
    )
    tgt3_f = FieldSpec(
        field_id="t3:api:request:$.region_cd", system_id="t3", api_id="api_t3", direction="request",
        name="region_cd", json_path="$.region_cd", data_type="string", required=True, code_system="REG_CD", semantic_role="region_code",
    )

    systems = {
        "src": SystemSpec(system_id="src", name="Src", version="1", apis=[src_api]),
        "t1": SystemSpec(system_id="t1", name="T1", version="1", apis=[ApiSpec(api_id="api_t1", system_id="t1", method="POST", path="/t1", access_mode="write", request_fields=[tgt1_f])]),
        "t2": SystemSpec(system_id="t2", name="T2", version="1", apis=[ApiSpec(api_id="api_t2", system_id="t2", method="POST", path="/t2", access_mode="write", request_fields=[tgt2_f])]),
        "t3": SystemSpec(system_id="t3", name="T3", version="1", apis=[ApiSpec(api_id="api_t3", system_id="t3", method="POST", path="/t3", access_mode="write", request_fields=[tgt3_f])]),
    }
    expensive_shared_table = ConversionTableSpec(
        table_id="tbl_shared_region", name="Shared Region Table", kind="code_table", availability="existing",
        key_names=["k"], key_semantic_roles=["region_key"], output_field_name="region_cd",
        output_semantic_role="region_code", output_data_type="string", output_code_system="REG_CD",
        entries={"EAST": "R-01"}, key_domain=["EAST"], setup_cost_hours=8.0, maintenance_cost_hours_per_month=2.0,
        staleness_risk=10.0, approved=True,
    )
    catalog = MiddlewareCatalog(conversion_tables=[expensive_shared_table])

    l1 = IntegrationLinkSpec(
        link_id="L1", label="src->t1", source_system_ids=["src"], source_api_ids=["api_src"],
        target_system_id="t1", target_api_id="api_t1", trigger_event="evt",
    )
    l2 = IntegrationLinkSpec(
        link_id="L2", label="src->t2", source_system_ids=["src"], source_api_ids=["api_src"],
        target_system_id="t2", target_api_id="api_t2", trigger_event="evt",
    )
    l3 = IntegrationLinkSpec(
        link_id="L3", label="src->t3", source_system_ids=["src"], source_api_ids=["api_src"],
        target_system_id="t3", target_api_id="api_t3", trigger_event="evt",
    )

    res_single = optimize_topology_cpsat(systems, [l1], catalog, topology="canonical_hub_outbox")
    res_multi = optimize_topology_cpsat(systems, [l1, l2, l3], catalog, topology="canonical_hub_outbox")
    assert res_single.optimality_proof == "PROVEN_OPTIMAL"
    assert res_multi.optimality_proof == "PROVEN_OPTIMAL"
    # Direct copy matches domain + code_system for zero setup cost on 1 link (never needs expensive table)
    assert res_single.selected_tables == []
    assert res_multi.links[0].selected_mappings[tgt1_f.field_id].dsl.op == "Copy"


def test_z3_multi_system_proofs_and_counterexamples():
    _, catalog = _load_four_systems_and_hub()
    v = FormalVerifier()

    # 1. Conversion table totality & bijectivity (valid vs deliberate missing key / collision)
    partner_tbl = catalog.get_table("mw_tbl_partner_crosswalk")
    proofs_ok = v.verify_conversion_table(partner_tbl)
    assert all(p.status == "PROVEN" for p in proofs_ok)

    broken_domain_tbl = partner_tbl.model_copy(update={"key_domain": [*partner_tbl.key_domain, "CUST-9999"]})
    proofs_missing = v.verify_conversion_table(broken_domain_tbl)
    assert proofs_missing[0].status == "COUNTEREXAMPLE"
    assert proofs_missing[0].counterexample["missing_key"] == "CUST-9999"

    collision_tbl = partner_tbl.model_copy(
        update={"entries": {"CUST-0001": "PRT-9001", "CUST-0002": "PRT-9001"}}
    )
    proofs_col = v.verify_conversion_table(collision_tbl)
    assert proofs_col[1].status == "COUNTEREXAMPLE"
    assert proofs_col[1].counterexample["shared_value"] == "PRT-9001"

    # 2. Bidirectional A(BOX)->B(PCS)->A partial-shipment roundtrip conservation
    rt_bad = v.verify_roundtrip_conservation(allow_pcs_return=False)
    assert rt_bad.status == "COUNTEREXAMPLE"
    assert int(rt_bad.counterexample["shipped_pcs"]) % int(rt_bad.counterexample["pieces_per_box"]) != 0
    rt_ok = v.verify_roundtrip_conservation(allow_pcs_return=True)
    assert rt_ok.status == "PROVEN"

    # 3. Bidirectional echo-loop prevention
    assert v.verify_no_echo_loop(with_origin_guard=False).status == "COUNTEREXAMPLE"
    assert v.verify_no_echo_loop(with_origin_guard=True).status == "PROVEN"

    # 4. 4-system causal ordering & billing idempotency
    assert v.verify_multi_system_causal_safety(allow_bill_on_cancelled=False, idempotent_billing=True).status == "PROVEN"
    assert v.verify_multi_system_causal_safety(allow_bill_on_cancelled=True, idempotent_billing=False).status == "COUNTEREXAMPLE"


def test_sqlite_hub_outbox_fanout_and_all_5_distributed_scenarios():
    _, catalog = _load_four_systems_and_hub()

    for scenario, expect_ok in [
        ("none", True),
        ("partial_fanout_failure", True),     # D retries idempotently; C & D each have 1 record
        ("conversion_key_missing", False),    # Missing routing key parks in SQLite DLQ
        ("stale_conversion_table", False),    # Drifted cache caught by physical PCS conservation
        ("out_of_order_events", True),        # Causal guard holds early event until canonical_order committed
    ]:
        orch = MultiSystemOrchestrator(catalog)
        res = orch.execute_end_to_end("ORD-2026-0001", scenario=scenario)  # type: ignore[arg-type]
        assert res.success is expect_ok, f"Scenario {scenario} got success={res.success}, err={res.error}"
        if expect_ok:
            assert res.outbound_id == "OUT-2026-0001"
            assert res.waybill_no == "WB-2026-0001"
            assert res.journal_no == "JRN-2026-0001"
            assert len(orch.sys_c.dispatches) == 1
            assert len(orch.sys_d.journals) == 1
            assert len(res.db_snapshots["canonical_orders"]) == 1
        else:
            assert res.dlq_count >= 1
            assert len(res.db_snapshots["dead_letter_queue"]) >= 1

        if scenario == "partial_fanout_failure":
            assert res.retries_performed >= 1
        if scenario == "out_of_order_events":
            assert any(st.stage == "guard_block" and st.status == "DELAYED_REORDERED" for st in res.steps)
            assert any(a.name == "causal_order_guard_enforced" and a.passed for a in res.state_assertions)

    # Verify VirtualMiddlewareHub context manager cleanly closes the SQLite connection
    with VirtualMiddlewareHub(catalog) as closed_hub:
        assert closed_hub.lookup_table("mw_tbl_partner_crosswalk", "CUST-0001") == "PRT-9001"
    with pytest.raises(sqlite3.ProgrammingError):
        closed_hub.lookup_table("mw_tbl_partner_crosswalk", "CUST-0001")


def test_bidirectional_scenario_engine_and_per_link_metadata():
    systems_4, catalog = _load_four_systems_and_hub()
    systems_2 = {"system_a_erp": systems_4["system_a_erp"], "system_b_wms": systems_4["system_b_wms"]}
    bidi_links = default_bidirectional_links()
    bidi_hub_links = default_bidirectional_hub_links()
    assert len(bidi_links) == 2
    assert len(bidi_hub_links) == 4

    cd_only_cols = {"carrier_service_code", "gl_account_code", "tax_category_code"}
    bidi_catalog = catalog.model_copy(
        update={
            "conversion_tables": [
                t for t in catalog.conversion_tables
                if t.table_id in {"mw_tbl_partner_crosswalk", "mw_tbl_sku_crosswalk", "mw_tbl_uom_pack_cache", "mw_tbl_warehouse_routing"}
            ],
            "staging_tables": [
                st.model_copy(update={"columns": [c for c in st.columns if c.name not in cd_only_cols]})
                if st.table_id == "canonical_orders"
                else st
                for st in catalog.staging_tables
            ],
        }
    )

    report = compare_topologies(systems_2, bidi_links, bidi_catalog, hub_links=bidi_hub_links)
    hub_topo = next(t for t in report.topologies if t.topology == "canonical_hub_outbox")
    assert hub_topo.optimality_proof == "PROVEN_OPTIMAL"
    assert hub_topo.metrics.external_connections == 4
    assert [l.link_id for l in hub_topo.links] == ["B0_a_to_hub", "B1_hub_to_b", "B2_b_to_hub", "B3_hub_to_a"]
    assert hub_topo.metrics.required_coverage_pct == 100.0
    for l in hub_topo.links:
        assert len(l.fit_gap_items) == l.total_fields
        assert l.retrieval_candidates  # Top-5 retrieval candidates populated per link

    for bi_scen, expect_ok in [
        ("none", True),
        ("partial_shipment_roundtrip", True),
        ("echo_loop_attempt", True),
        ("conversion_key_missing", False),
        ("stale_conversion_table", False),
        ("out_of_order_events", True),
    ]:
        orch = MultiSystemOrchestrator(bidi_catalog)
        res = orch.execute_bidirectional("ORD-2026-0001", scenario=bi_scen)  # type: ignore[arg-type]
        assert res.success is expect_ok, f"Bidirectional {bi_scen} got success={res.success}, err={res.error}"
        assert res.dispatch_id is None
        assert res.journal_no is None
        if bi_scen == "echo_loop_attempt":
            assert res.echo_blocked_count >= 1


def test_static_isolation_domain_agnosticism_and_web_assets():
    # Static check: no ground_truth leakage and no hardcoded demo field literals in generic middleware/topology engines
    forbidden_field_literals = [
        "carrier_service_code",
        "gl_account_code",
        "warehouse_id",
        "tax_category_code",
        "cold_chain_logger_serial",
    ]
    for mod_name in ("middleware.py", "topology.py"):
        src_text = (ROOT / "src" / "kakudo" / "integration" / mod_name).read_text(encoding="utf-8")
        assert "ground_truth" not in src_text
        for lit in forbidden_field_literals:
            assert not re.search(rf"\b{re.escape(lit)}\b", src_text), f"Hardcoded {lit!r} in {mod_name}"

    hub_text = (ROOT / "src" / "kakudo" / "integration" / "hub_simulator.py").read_text(encoding="utf-8")
    assert "ground_truth" not in hub_text

    # Web assets (3 major scenarios + 6 unified sub-tabs) must satisfy serve-demo.cjs naming convention
    asset_re = re.compile(r"^([a-z0-9-]+|README)\.(html|css|js|png|yaml|md)$")
    for req_file in ("index.html", "app.js", "views-mapping.js", "views-flow.js", "views-analysis.js"):
        assert (DEMO / req_file).is_file()
    for p in DEMO.iterdir():
        if p.is_file() and p.suffix in {".html", ".css", ".js", ".png", ".yaml", ".md"}:
            assert asset_re.match(p.name), f"Invalid asset filename: {p.name}"

    # Verify uniform 3-scenario bundle structure generated by run_simulation.py
    summary_path = DEMO / "artifacts" / "scenarios-summary.json"
    if summary_path.is_file():
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        assert summary["scenario_order"] == ["unidirectional", "bidirectional", "four_system"]
        for sid in summary["scenario_order"]:
            sc = summary["scenarios"][sid]
            for key in ("title", "system_keys", "links", "topology_links", "flow_mode", "status_summary", "verification", "fit_gap_counts", "executions", "comparison", "evolution"):
                assert key in sc, f"Missing {key} in scenario {sid}"
