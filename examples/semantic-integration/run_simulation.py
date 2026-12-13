"""Run the end-to-end semantic integration simulation, benchmark, Ruri capture, and UI data export."""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from kakudo.integration.contracts import fingerprint
from kakudo.integration.review import select_review, SelectionPolicy
from kakudo.integration import (
    CandidateSynthesizer,
    DEFAULT_EMBEDDING_MODEL,
    DEFAULT_RERANKER_MODEL,
    DesignBundle,
    FaultInjector,
    FormalVerifier,
    HybridRetriever,
    IntegrationExecutor,
    MultiSystemOrchestrator,
    RuriProvider,
    RuriSnapshotProvider,
    VirtualSystemA,
    VirtualSystemB,
    analyze_spec_evolution,
    build_integration_ledger,
    check_ruri_availability,
    classify_fit_gap,
    compare_topologies,
    compute_cpsat_pareto_frontier,
    default_bidirectional_hub_links,
    default_bidirectional_links,
    default_four_system_direct_links,
    default_four_system_hub_links,
    default_four_system_hybrid_links,
    export_design_bundle,
    generate_architecture_candidates,
    load_middleware_catalog,
    load_openapi_system,
    optimize_mapping_cpsat,
    run_benchmark,
    solve_bipartite_baseline,
)
from kakudo.integration.retrieval import build_rerank_document, build_semantic_document

DEMO = Path(__file__).resolve().parent
SPECS = DEMO / "specs"
BENCHMARK = DEMO / "benchmark"
SNAPSHOT_PATH = BENCHMARK / "ruri-snapshot.json"


def _capture_ruri_snapshot(
    ruri: RuriProvider,
    source_fields: list,
    target_fields: list,
    api_index: dict,
    *,
    shortlist_k: int = 25,
    output: Path = SNAPSHOT_PATH,
) -> Path:
    """Capture authentic Ruri cosine & reranker scores (for both embedding and RRF shortlists) to benchmark/ruri-snapshot.json."""
    src_docs = [build_semantic_document(f, api_index.get(f.api_id), "full_context") for f in source_fields]
    tgt_docs = [build_semantic_document(f, api_index.get(f.api_id), "full_context") for f in target_fields]
    src_rer_docs = [build_rerank_document(f, api_index.get(f.api_id)) for f in source_fields]
    tgt_rer_docs = [build_rerank_document(f, api_index.get(f.api_id)) for f in target_fields]
    src_vecs = ruri.encode(src_docs, role="document", prefix_mode="retrieval")
    tgt_vecs = ruri.encode(tgt_docs, role="query", prefix_mode="retrieval")
    cos_mat = tgt_vecs @ src_vecs.T

    # Also capture the Hybrid RRF shortlist so snapshot replay has reranker scores for all hybrid candidates
    hybrid_preview = HybridRetriever(shortlist_k=shortlist_k, top_k=shortlist_k, ruri=None).retrieve(
        source_fields, target_fields, api_index, known_conversions={("BOX", "PCS"), ("kg", "g")},
        use_embedding=False, use_reranker=False,
    )
    src_idx_map = {f.field_id: j for j, f in enumerate(source_fields)}

    emb_map: dict[str, dict[str, float]] = {}
    pairs: list[tuple[str, str]] = []
    pair_ids: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    for i, tf in enumerate(target_fields):
        row = {sf.field_id: round(float(cos_mat[i, j]), 6) for j, sf in enumerate(source_fields)}
        emb_map[tf.field_id] = row
        top_js = set(sorted(range(len(source_fields)), key=lambda j: -float(cos_mat[i, j]))[:shortlist_k])
        for cand in hybrid_preview.candidates_by_target.get(tf.field_id, [])[:shortlist_k]:
            if cand.source_field_id in src_idx_map:
                top_js.add(src_idx_map[cand.source_field_id])
        for j in sorted(top_js):
            key = (tf.field_id, source_fields[j].field_id)
            if key not in seen_pairs:
                seen_pairs.add(key)
                pairs.append((tgt_rer_docs[i], src_rer_docs[j]))
                pair_ids.append(key)

    preds = ruri.predict(pairs)
    rer_map: dict[str, dict[str, float]] = {}
    for (tid, sid), score in zip(pair_ids, preds, strict=True):
        rer_map.setdefault(tid, {})[sid] = round(float(score), 6)

    payload = {
        "schema_version": 2,
        "input_hashes": {
            "embedding": {
                f.field_id: fingerprint(doc)
                for f, doc in zip(source_fields + target_fields, src_docs + tgt_docs, strict=True)
            },
            "reranker": {
                f.field_id: fingerprint(doc)
                for f, doc in zip(source_fields + target_fields, src_rer_docs + tgt_rer_docs, strict=True)
            },
        },
        "recorded_on": datetime.now(timezone.utc).date().isoformat(),
        "embedding_model": ruri.model_name,
        "embedding_revision": ruri.model_revision,
        "reranker_model": ruri.reranker_model_name,
        "reranker_revision": ruri.reranker_revision,
        "prefix_mode": "retrieval",
        "embedding_cosines": emb_map,
        "reranker_scores": rer_map,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return output


def run_all(
    *,
    embedding_model: str = DEFAULT_EMBEDDING_MODEL,
    reranker_model: str = DEFAULT_RERANKER_MODEL,
    local_files_only: bool = True,
    use_snapshot: bool = False,
    skip_benchmark: bool = False,
    output_dir: Path = DEMO,
) -> dict[str, Any]:
    artifacts = output_dir / "artifacts"
    artifacts.mkdir(parents=True, exist_ok=True)
    sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
    sys_b = load_openapi_system(SPECS / "system-b-wms-v1.openapi.yaml", SPECS / "system-b-wms-v1.semantics.yaml")
    sys_b_v2 = load_openapi_system(SPECS / "system-b-wms-v2.openapi.yaml", SPECS / "system-b-wms-v2.semantics.yaml")

    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    source_fields = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    target_fields = list(target_api.request_fields)
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}

    ruri_provider: RuriProvider | RuriSnapshotProvider | None = None
    if use_snapshot and SNAPSHOT_PATH.is_file():
        ruri_provider = RuriSnapshotProvider(SNAPSHOT_PATH)
    else:
        avail = check_ruri_availability(embedding_model, reranker_model, local_files_only=local_files_only)
        if avail["available"]:
            ruri_provider = RuriProvider(
                embedding_model=embedding_model,
                reranker_model=reranker_model,
                cache_dir=output_dir / ".cache" / "ruri",
                local_files_only=local_files_only,
            )
            _capture_ruri_snapshot(
                ruri_provider, source_fields, target_fields, api_index, shortlist_k=15,
                output=output_dir / "benchmark/ruri-snapshot.json",
            )
        elif SNAPSHOT_PATH.is_file():
            ruri_provider = RuriSnapshotProvider(SNAPSHOT_PATH)

    retriever = HybridRetriever(shortlist_k=15, top_k=8, ruri=ruri_provider)
    retrieval = retriever.retrieve(
        source_fields,
        target_fields,
        api_index,
        known_conversions={("BOX", "PCS"), ("kg", "g")},
    )

    synthesizer = CandidateSynthesizer()
    synthesis = synthesizer.synthesize(sys_a, sys_b, source_api, target_api, retrieval)

    bipartite = solve_bipartite_baseline(target_fields, synthesis.candidates)
    opt_proto = optimize_mapping_cpsat(target_fields, synthesis.candidates, api_index, allow_confirmations=True, verify_with_z3=True)
    opt_strict = optimize_mapping_cpsat(target_fields, synthesis.candidates, api_index, allow_confirmations=False, verify_with_z3=True)
    cpsat_pareto = compute_cpsat_pareto_frontier(target_fields, synthesis.candidates, api_index, max_apis=5)
    fit_gap = classify_fit_gap(target_fields, opt_proto, synthesis.candidates)

    # Spec evolution v1 -> v2 (compute before plans so change_resilience is data-driven)
    v2_target_api = sys_b_v2.get_api("wms_create_outbound_order")
    v2_api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b_v2.apis]}
    v2_ret = retriever.retrieve(
        source_fields,
        v2_target_api.request_fields,
        v2_api_index,
        known_conversions={("BOX", "PCS"), ("kg", "g")},
        use_embedding=False,
        use_reranker=False,
    )
    v2_synth = synthesizer.synthesize(sys_a, sys_b_v2, source_api, v2_target_api, v2_ret)
    evolution = analyze_spec_evolution(sys_b, sys_b_v2, "wms_create_outbound_order", opt_proto, v2_synth.candidates)

    plans = generate_architecture_candidates(
        source_api,
        target_api,
        target_fields,
        opt_proto,
        api_index,
        candidates=synthesis.candidates,
        evolution_affected_count=len(evolution.affected_mappings),
    )
    selected_plan = next(p for p in plans if p.flow.architecture == "master_lookup")

    verifier = FormalVerifier()
    verification = verifier.verify_design(sys_a.field_index(), target_fields, opt_proto)

    # Virtual execution (happy path + all 12 fault scenarios)
    va = VirtualSystemA()
    vb = VirtualSystemB()
    executor = IntegrationExecutor(va, vb)
    exec_ok = executor.execute_order_to_outbound(
        selected_plan.flow,
        opt_proto.selected_mappings,
        "ORD-2026-0001",
        accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
    )
    fault_results = []
    for scenario in (
        "missing_required", "unknown_product", "master_mismatch", "unknown_unit",
        "unknown_status", "null_value", "precision_overflow", "api_timeout",
        "transient_503", "duplicate_write", "stale_cache", "spec_mismatch",
    ):
        fa = VirtualSystemA()
        fb = VirtualSystemB()
        f_exec = IntegrationExecutor(fa, fb)
        res = f_exec.execute_order_to_outbound(
            selected_plan.flow,
            opt_proto.selected_mappings,
            "ORD-2026-0001",
            accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
            fault=FaultInjector(scenario=scenario, stale_cache_pieces_per_box=99),
        )
        fault_results.append(res.model_dump(mode="json"))

    plan_executions = {}
    for plan in plans:
        key = plan.flow.architecture
        plan_executions[key] = [
            IntegrationExecutor(VirtualSystemA(), VirtualSystemB())
            .execute_order_to_outbound(
                plan.flow,
                plan.selected_mappings,
                "ORD-2026-0001",
                accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
                fault=FaultInjector(scenario=case, stale_cache_pieces_per_box=99),
            )
            .model_dump(mode="json")
            for case in ["none", *(item["scenario"] for item in fault_results)]
        ]
    policies = {}
    for mode in ("coverage", "balanced", "precision"):
        trial, review = select_review(target_fields, synthesis.candidates, api_index, SelectionPolicy(mode=mode))
        policies[mode] = review
        if mode == "balanced" and trial.selected_mappings != opt_proto.selected_mappings:
            raise ValueError("Static preview and saved mapping differ")
    # Ledger
    z3_msg = f"PROVEN={verification.counts['PROVEN']}, COUNTEREXAMPLE={verification.counts['COUNTEREXAMPLE']}, NOT_MODELED={verification.counts['NOT_MODELED']}"
    exec_msg = f"ORD-2026-0001 -> {exec_ok.outbound_id} ({'成功' if exec_ok.success else '失敗'})"
    ledger, question_map = build_integration_ledger(
        target_fields=target_fields,
        optimization=opt_proto,
        fit_gap=fit_gap,
        z3_summary=z3_msg,
        execution_summary=exec_msg,
    )

    # Benchmark (10 pipelines + template ablation)
    benchmark_res = (
        None
        if skip_benchmark
        else run_benchmark(
            sys_a,
            sys_b,
            BENCHMARK / "ground_truth.json",
            ruri=ruri_provider,
            k=8,
            shortlist_k=25,
        )
    )

    # Multi-System 4-System Fan-Out (A → B, C, D) Direct vs Canonical Hub DB + Outbox
    sys_c = load_openapi_system(SPECS / "system-c-tms-v1.openapi.yaml", SPECS / "system-c-tms-v1.semantics.yaml")
    sys_d = load_openapi_system(SPECS / "system-d-billing-v1.openapi.yaml", SPECS / "system-d-billing-v1.semantics.yaml")
    mw_catalog = load_middleware_catalog(SPECS / "middleware-hub-v1.yaml")
    hub_sys = mw_catalog.to_hub_system_spec()
    multi_systems = {
        sys_a.system_id: sys_a,
        sys_b.system_id: sys_b,
        sys_c.system_id: sys_c,
        sys_d.system_id: sys_d,
    }
    multi_links = default_four_system_direct_links()
    multi_hub_links = default_four_system_hub_links()
    multi_hybrid_links = default_four_system_hybrid_links()
    multi_report = compare_topologies(
        multi_systems,
        multi_links,
        mw_catalog,
        hub_links=multi_hub_links,
        hybrid_links=multi_hybrid_links,
        ruri=ruri_provider,
    )

    ms_verifier = FormalVerifier()
    ms_z3_proofs = [
        *[p for tbl in mw_catalog.conversion_tables for p in ms_verifier.verify_conversion_table(tbl)],
        ms_verifier.verify_multi_system_causal_safety(allow_bill_on_cancelled=False, idempotent_billing=True),

    ]
    ms_scenarios: list[dict[str, Any]] = []
    for dist_scen in (
        "none",
        "partial_fanout_failure",
        "conversion_key_missing",
        "stale_conversion_table",
        "out_of_order_events",
    ):
        orch = MultiSystemOrchestrator(mw_catalog, design=multi_report.topologies[1])
        ms_res = orch.execute_end_to_end("ORD-2026-0001", scenario=dist_scen)  # type: ignore[arg-type]
        ms_scenarios.append(ms_res.model_dump(mode="json"))

    multi_payload = {
        "links": [l.model_dump(mode="json") for l in multi_links],
        "hub_links": [l.model_dump(mode="json") for l in multi_hub_links],
        "hybrid_links": [l.model_dump(mode="json") for l in multi_hybrid_links],
        "report": multi_report.model_dump(mode="json"),
        "z3_proofs": [p.model_dump(mode="json") for p in ms_z3_proofs],
        "executions": ms_scenarios,
    }
    (artifacts / "multi-system-topology.json").write_text(
        json.dumps(multi_payload, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )

    # Bidirectional 2-System Scenario (A⇄B + Canonical Hub DB & Middleware Tables)
    bidi_catalog = load_middleware_catalog(SPECS / "middleware-hub-v1.yaml", scope="bidirectional")
    bidi_systems = {sys_a.system_id: sys_a, sys_b.system_id: sys_b}
    bidi_links = default_bidirectional_links()
    bidi_hub_links = default_bidirectional_hub_links()
    bidi_report = compare_topologies(
        bidi_systems,
        bidi_links,
        bidi_catalog,
        hub_links=bidi_hub_links,
        ruri=ruri_provider,
    )
    bidi_z3_proofs = [
        *[p for tbl in bidi_catalog.conversion_tables for p in ms_verifier.verify_conversion_table(tbl)],
        ms_verifier.verify_roundtrip_conservation(allow_pcs_return=True),
        ms_verifier.verify_no_echo_loop(with_origin_guard=True),
        ms_verifier.verify_state_transition_safety(allow_ship_after_cancel=False),
    ]
    bidi_execs: list[dict[str, Any]] = []
    for bi_scen in (
        "none",
        "partial_shipment_roundtrip",
        "partial_shipment_completion",
        "echo_loop_attempt",
        "conversion_key_missing",
        "stale_conversion_table",
        "out_of_order_events",
    ):
        orch_bi = MultiSystemOrchestrator(bidi_catalog, design=bidi_report.topologies[1])
        bi_res = orch_bi.execute_bidirectional("ORD-2026-0001", scenario=bi_scen)  # type: ignore[arg-type]
        bidi_execs.append(bi_res.model_dump(mode="json"))

    uni_link_summary = {
        "review": policies["balanced"],
        "link_id": "L1_a_to_b",
        "label": "A→B: 受注→出庫指示 (ApexOrder ERP → NovaWMS)",
        "direction_kind": "forward",
        "target_system_id": sys_b.system_id,
        "target_api_id": target_api.api_id,
        "covered_required": sum(
            1 for tf in target_fields if tf.required and tf.field_id in opt_proto.selected_mappings
        ),
        "total_required": sum(1 for tf in target_fields if tf.required),
        "covered_total": len(opt_proto.selected_mappings),
        "total_fields": len(target_fields),
        "selected_mappings": {k: v.model_dump(mode="json") for k, v in opt_proto.selected_mappings.items()},
        "used_apis": list(opt_proto.used_apis),
        "used_conversion_tables": [],
        "used_staging_tables": [],
        "missing_required_fields": list(opt_proto.missing_required_fields),
        "confirmation_required_fields": list(opt_proto.confirmation_required_fields),
        "retrieval_candidates": {
            k: [c.model_dump(mode="json") for c in v] for k, v in retrieval.candidates_by_target.items()
        },
        "rejected_candidates": list(opt_proto.rejected_candidates),
        "fit_gap_items": [i.model_dump(mode="json") for i in fit_gap.items],
    }

    def _build_topo_z3_counts(proofs: list[Any]) -> dict[str, int]:
        counts = {"PROVEN": 0, "COUNTEREXAMPLE": 0, "UNKNOWN": 0, "NOT_MODELED": 0}
        for p in proofs:
            st = p.status if hasattr(p, "status") else p.get("status", "UNKNOWN")
            counts[st] = counts.get(st, 0) + 1
        return counts

    def _agg_fg_counts(links_list: list[Any]) -> dict[str, int]:
        cats = [
            "Direct Fit", "Transform Fit", "Lookup Fit", "Composite Fit",
            "Conditional Fit", "Assumption Required", "Confirmation Required", "Gap", "Conflict",
        ]
        counts = {c: 0 for c in cats}
        for ln in links_list:
            items = ln.fit_gap_items if hasattr(ln, "fit_gap_items") else ln.get("fit_gap_items", [])
            for item in items:
                cat = item.get("category")
                if cat in counts:
                    counts[cat] += 1
        return counts

    bidi_hub_topo = next(t for t in bidi_report.topologies if t.topology == "canonical_hub_outbox")
    four_hub_topo = next(t for t in multi_report.topologies if t.topology == "canonical_hub_outbox")

    scenarios_bundle: dict[str, Any] = {
        "unidirectional": {
            "scenario_id": "unidirectional",
            "title": "① 片方向連携 (System A → System B)",
            "subtitle": "ApexOrder ERP → NovaWMS 出庫指示（Point-to-Point・Ruri検索＋CP-SAT＋Z3＋仮想実行＋10方式ベンチマーク）",
            "badge": "1-Way / 2システム",
            "system_keys": ["a", "b"],
            "middleware_catalog": None,
            "links": [uni_link_summary],
            "topology_links": {
                "direct_mesh": [uni_link_summary],
            },
            "flow_mode": "single_if_plans",
            "plan_executions": plan_executions,
            "policies": policies,
            "status_summary": {
                "prototype_status": opt_proto.status,
                "strict_status": opt_strict.status,
                "optimality_proof": opt_proto.optimality_proof,
                "selected_count": len(opt_proto.selected_mappings),
                "strict_missing": len(opt_strict.missing_required_fields),
                "required_coverage_pct": round(
                    sum(1 for tf in target_fields if tf.required and tf.field_id in opt_proto.selected_mappings)
                    / max(1, sum(1 for tf in target_fields if tf.required))
                    * 100.0,
                    1,
                ),
            },
            "verification": verification.model_dump(mode="json"),
            "fit_gap_counts": dict(fit_gap.counts),
            "executions": [exec_ok.model_dump(mode="json"), *fault_results],
            "comparison": {
                "kind": "plans_a_to_e",
                "plans": [p.model_dump(mode="json") for p in plans],
                "cpsat_pareto": [p.model_dump(mode="json") for p in cpsat_pareto],
                "benchmark": benchmark_res.model_dump(mode="json") if benchmark_res else None,
            },
            "evolution": evolution.model_dump(mode="json"),
        },
        "bidirectional": {
            "scenario_id": "bidirectional",
            "title": "② 双方向連携 (System A ⇄ System B + 中間DB・変換表)",
            "subtitle": "受注出庫(A→B)と出荷実績逆流(B→A)の往復連携。分納PCS端数保存・エコーループ抑止・共有変換表のZ3証明を含む",
            "badge": "2-Way / 中間DB",
            "system_keys": ["a", "b"],
            "middleware_catalog": bidi_catalog.model_dump(mode="json"),
            "links": [l.model_dump(mode="json") for l in bidi_hub_topo.links],
            "topology_links": {
                t.topology: [l.model_dump(mode="json") for l in t.links] for t in bidi_report.topologies
            },
            "flow_mode": "hub_outbox",
            "status_summary": {
                "prototype_status": bidi_hub_topo.status,
                "strict_status": bidi_report.strict_hub_result.status,
                "optimality_proof": bidi_hub_topo.optimality_proof,
                "selected_count": sum(l.covered_total for l in bidi_hub_topo.links),
                "strict_missing": sum(len(l.missing_required_fields) for l in bidi_report.strict_hub_result.links),
                "required_coverage_pct": bidi_hub_topo.metrics.required_coverage_pct,
            },
            "verification": {
                "proofs": [p.model_dump(mode="json") for p in bidi_z3_proofs],
                "negative_controls": [
                    ms_verifier.verify_roundtrip_conservation(allow_pcs_return=False).model_dump(mode="json"),
                    ms_verifier.verify_no_echo_loop(with_origin_guard=False).model_dump(mode="json"),
                ],
                "counts": _build_topo_z3_counts(bidi_z3_proofs),
                "all_modeled_proven": all(
                    p.status == "PROVEN"
                    for p in bidi_z3_proofs
                    if p.status != "NOT_MODELED"
                ),
            },
            "fit_gap_counts": _agg_fg_counts(bidi_hub_topo.links),
            "executions": bidi_execs,
            "comparison": {
                "kind": "topologies",
                "report": bidi_report.model_dump(mode="json"),
                "link_specs": [l.model_dump(mode="json") for l in bidi_links],
                "hub_link_specs": [l.model_dump(mode="json") for l in bidi_hub_links],
            },
            "evolution": evolution.model_dump(mode="json"),
        },
        "four_system": {
            "scenario_id": "four_system",
            "title": "③ 4システム連携 (System A → B・C・D ファンアウト)",
            "subtitle": "受注(ERP)から倉庫(WMS)・配送(TMS)・経理請求(FinLedger)への3系統伝播。直接メッシュ(A→B/C/D)と中間DB+変換表+Outbox(A→Hub→B/C/D)をCP-SATで対比最適化",
            "badge": "4-System / Fan-Out",
            "system_keys": ["a", "b", "c", "d"],
            "middleware_catalog": mw_catalog.model_dump(mode="json"),
            "links": [l.model_dump(mode="json") for l in four_hub_topo.links],
            "topology_links": {
                t.topology: [l.model_dump(mode="json") for l in t.links] for t in multi_report.topologies
            },
            "flow_mode": "hub_outbox",
            "status_summary": {
                "prototype_status": four_hub_topo.status,
                "strict_status": multi_report.strict_hub_result.status,
                "optimality_proof": four_hub_topo.optimality_proof,
                "selected_count": sum(l.covered_total for l in four_hub_topo.links),
                "strict_missing": sum(len(l.missing_required_fields) for l in multi_report.strict_hub_result.links),
                "required_coverage_pct": four_hub_topo.metrics.required_coverage_pct,
            },
            "verification": {
                "proofs": [p.model_dump(mode="json") for p in ms_z3_proofs],
                "negative_controls": [
                    ms_verifier.verify_multi_system_causal_safety(
                        allow_bill_on_cancelled=True, idempotent_billing=False
                    ).model_dump(mode="json")
                ],
                "counts": _build_topo_z3_counts(ms_z3_proofs),
                "all_modeled_proven": all(
                    p.status == "PROVEN"
                    for p in ms_z3_proofs
                    if p.status != "NOT_MODELED"
                ),
            },
            "fit_gap_counts": _agg_fg_counts(four_hub_topo.links),
            "executions": ms_scenarios,
            "comparison": {
                "kind": "topologies",
                "report": multi_report.model_dump(mode="json"),
                "link_specs": [l.model_dump(mode="json") for l in multi_links],
                "hub_link_specs": [l.model_dump(mode="json") for l in multi_hub_links],
                "hybrid_link_specs": [l.model_dump(mode="json") for l in multi_hybrid_links],
            },
            "evolution": evolution.model_dump(mode="json"),
        },
    }
    (artifacts / "scenarios-summary.json").write_text(
        json.dumps(
            {"scenario_order": ["unidirectional", "bidirectional", "four_system"], "scenarios": scenarios_bundle},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        + "\n",
        encoding="utf-8",
    )

    api_corr = [
        {"role": "連携元主API", "system_id": sys_a.system_id, "api_id": source_api.api_id, "method": source_api.method, "path": source_api.path, "purpose": source_api.business_purpose},
        {"role": "補助単位換算API", "system_id": sys_a.system_id, "api_id": "erp_get_uom_conversion", "method": "GET", "path": "/api/v1/products/{item_cd}/uom-conversions", "purpose": "BOX->PCS入数取得"},
        {"role": "補助取引先照合API", "system_id": sys_b.system_id, "api_id": "wms_lookup_partner", "method": "GET", "path": "/wms/v2/partners", "purpose": "cust_no -> partner_id 照合"},
        {"role": "補助SKU照合API", "system_id": sys_b.system_id, "api_id": "wms_lookup_sku", "method": "GET", "path": "/wms/v2/skus", "purpose": "item_cd -> sku_id 照合"},
        {"role": "連携先書込API", "system_id": sys_b.system_id, "api_id": target_api.api_id, "method": target_api.method, "path": target_api.path, "purpose": target_api.business_purpose},
    ]

    bundle = DesignBundle(
        review=policies["balanced"],
        assumptions={"warehouse_id": "WH-TOKYO-01"},
        title="ApexOrder ERP (System A) -> NovaWMS (System B) IF連携設計レポート",
        source_system_id=sys_a.system_id,
        target_system_id=sys_b.system_id,
        source_api_id=source_api.api_id,
        target_api_id=target_api.api_id,
        api_correspondence=api_corr,
        optimization=opt_proto,
        fit_gap=fit_gap,
        flow=selected_plan.flow,
        verification=verification,
        execution=exec_ok,
        architecture_plans=plans,
        ledger_entries=[e.model_dump(mode="json") for e in ledger.entries],
        questions=[e.model_dump(mode="json") for e in ledger.entries if e.kind == "question"],
        test_samples=[va.get_order("ORD-2026-0001")],
        evolution=evolution,
    )
    exported = export_design_bundle(bundle, artifacts)

    def _serialize_system(sys_spec: Any) -> dict[str, Any]:
        return {
            "system_id": sys_spec.system_id,
            "name": sys_spec.name,
            "version": sys_spec.version,
            "default_timezone": sys_spec.default_timezone,
            "default_currency": sys_spec.default_currency,
            "apis": [
                {
                    "api_id": a.api_id,
                    "method": a.method,
                    "path": a.path,
                    "business_purpose": a.business_purpose,
                    "entity": a.entity,
                    "access_mode": a.access_mode,
                    "idempotent": a.idempotent,
                    "latency_ms": a.latency_ms,
                    "fields": [f.model_dump(mode="json") for f in a.all_fields],
                }
                for a in sys_spec.apis
            ],
        }

    ui_payload = {
        "systems": {
            "a": _serialize_system(sys_a),
            "b": _serialize_system(sys_b),
            "c": _serialize_system(sys_c),
            "d": _serialize_system(sys_d),
            "mw": _serialize_system(hub_sys),
        },
        "middleware_catalog": mw_catalog.model_dump(mode="json"),
        "multi_system": multi_payload,
        "scenario_order": ["unidirectional", "bidirectional", "four_system"],
        "scenarios": scenarios_bundle,
        "retrieval": retrieval.model_dump(mode="json"),
        "synthesis_candidates": [c.model_dump(mode="json") for c in synthesis.candidates],
        "optimization": opt_proto.model_dump(mode="json"),
        "optimization_strict": opt_strict.model_dump(mode="json"),
        "bipartite_baseline": bipartite.model_dump(mode="json"),
        "fit_gap": fit_gap.model_dump(mode="json"),
        "cpsat_pareto": [p.model_dump(mode="json") for p in cpsat_pareto],
        "plans": [p.model_dump(mode="json") for p in plans],
        "verification": verification.model_dump(mode="json"),
        "execution": exec_ok.model_dump(mode="json"),
        "fault_executions": fault_results,
        "evolution": evolution.model_dump(mode="json"),
        "question_map": question_map,
        "benchmark": benchmark_res.model_dump(mode="json") if benchmark_res else None,
        "exported_files": {k: str(v.relative_to(output_dir)) for k, v in exported.items()},
    }
    # Compact machine-consumed records while keeping the human-readable SDK export indented.
    browser_json = json.dumps(ui_payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    js_text = (
        "// Generated by run_simulation.py for browser visualization.\n"
        f"const semanticIntegrationData = {browser_json};\n"
        'if (typeof module === "object" && module.exports) module.exports = semanticIntegrationData;\n'
        "else globalThis.semanticIntegrationData = semanticIntegrationData;\n"
    )
    (output_dir / "simulation-data.js").write_text(js_text, encoding="utf-8")
    return ui_payload


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ruri-embedding-model", default=DEFAULT_EMBEDDING_MODEL)
    parser.add_argument("--ruri-reranker-model", default=DEFAULT_RERANKER_MODEL)
    parser.add_argument("--local-files-only", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--use-snapshot", action="store_true")
    parser.add_argument("--skip-benchmark", action="store_true")
    parser.add_argument("--output-dir", type=Path, default=DEMO)
    args = parser.parse_args()

    res = run_all(
        embedding_model=args.ruri_embedding_model,
        reranker_model=args.ruri_reranker_model,
        local_files_only=args.local_files_only,
        use_snapshot=args.use_snapshot,
        skip_benchmark=args.skip_benchmark,
        output_dir=args.output_dir,
    )
    print("Ruri status:", res["retrieval"]["ruri_status"])
    print("Optimization (prototype):", res["optimization"]["status"], "selected:", len(res["optimization"]["selected_mappings"]))
    print("Optimization (strict):", res["optimization_strict"]["status"], "missing:", len(res["optimization_strict"]["missing_required_fields"]))
    print("Fit & Gap counts:", res["fit_gap"]["counts"])
    print("Z3 counts:", res["verification"]["counts"])
    print("Execution ORD-2026-0001:", res["execution"]["success"], "outbound:", res["execution"]["outbound_id"])
    if res["benchmark"]:
        print("\n=== 10-Pipeline Benchmark ===")
        for p in res["benchmark"]["pipelines"]:
            print(
                f"{p['pipeline_id']:22s} R@K={p['recall_at_k']:.2f} F1={p['f1']:.2f} "
                f"Constr={p['constraint_satisfaction_rate']:.2f} Z3={p['z3_proof_rate']:.2f} "
                f"Exec={p['execution_success_rate']:.2f} Emb={p['embedding_ms']:.0f}ms Rer={p['reranker_ms']:.0f}ms"
            )


if __name__ == "__main__":
    main()
