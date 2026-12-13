"""10-pipeline comparative evaluation benchmark & semantic document template ablation."""

from __future__ import annotations

import json
import math
import tracemalloc
from pathlib import Path
from typing import Any

from pydantic import Field

from .optimizer import OptimizationResult, optimize_mapping_cpsat
from .planner import compile_integration_flow
from .retrieval import (
    DocumentTemplate,
    HybridRetriever,
    RetrievalReport,
    RuriProvider,
    RuriSnapshotProvider,
)
from .schema import ApiSpec, FieldSpec, IntegrationModel, SystemSpec
from .simulator import IntegrationExecutor, VirtualSystemA, VirtualSystemB
from .synthesis import CandidateSynthesizer, LLMProvider, MappingCandidate
from .verifier import FormalVerifier


class PipelineMetrics(IntegrationModel):
    pipeline_id: str
    label: str
    # Retrieval stage
    recall_at_k: float
    precision_at_k: float
    mrr: float
    ndcg_at_k: float
    miss_rate: float
    # Mapping stage
    precision: float
    recall: float
    f1: float
    false_mapping_rate: float
    required_coverage_rate: float
    unmappable_detection_rate: float
    ambiguity_abstention_rate: float
    # Integration design stage
    executable_plan_rate: float
    constraint_satisfaction_rate: float
    z3_proof_rate: float
    executed_orders: int = 0
    execution_success_rate: float
    business_state_consistency: float
    api_call_count: int
    transform_count: int
    info_loss_count: int
    manual_confirmations: int
    # Compute resources
    embedding_ms: float
    reranker_ms: float
    llm_tokens: int
    llm_cost_usd: float
    solver_ms: float
    peak_memory_mb: float


class AblationRow(IntegrationModel):
    template: DocumentTemplate
    recall_at_k: float
    mrr: float
    ndcg_at_k: float
    embedding_ms: float
    reranker_ms: float


class BenchmarkSuiteResult(IntegrationModel):
    k: int
    ruri_status: dict[str, Any]
    pipelines: list[PipelineMetrics]
    template_ablation: list[AblationRow] = Field(default_factory=list)


def _dcg(rels: list[int]) -> float:
    return sum((rel / math.log2(idx + 2)) for idx, rel in enumerate(rels))


def _retrieval_metrics(
    retrieval: RetrievalReport,
    expectations: dict[str, dict[str, Any]],
    k: int,
) -> tuple[float, float, float, float, float]:
    eval_targets = [(tid, exp) for tid, exp in expectations.items() if exp.get("expected_sources")]
    if not eval_targets:
        return 0.0, 0.0, 0.0, 0.0, 1.0

    recalls, precs, mrrs, ndcgs = [], [], [], []
    misses = 0
    for tid, exp in eval_targets:
        expected = set(exp["expected_sources"])
        cands = retrieval.candidates_by_target.get(tid, [])[:k]
        hits = [1 if c.source_field_id in expected else 0 for c in cands]
        hit_count = sum(hits)
        if hit_count == 0:
            misses += 1
        recalls.append(min(1.0, hit_count / len(expected)))
        precs.append(hit_count / max(1, len(cands)))
        rr = 0.0
        for idx, h in enumerate(hits, 1):
            if h:
                rr = 1.0 / idx
                break
        mrrs.append(rr)
        ideal = [1] * min(len(expected), k)
        idcg = _dcg(ideal)
        ndcgs.append(_dcg(hits) / idcg if idcg > 0 else 0.0)

    n = len(eval_targets)
    return (
        round(sum(recalls) / n, 4),
        round(sum(precs) / n, 4),
        round(sum(mrrs) / n, 4),
        round(sum(ndcgs) / n, 4),
        round(misses / n, 4),
    )


def _top1_to_mappings(
    target_fields: list[FieldSpec],
    retrieval: RetrievalReport,
    source_index: dict[str, FieldSpec],
) -> dict[str, MappingCandidate]:
    """Naive retrieval-only top-1 mapping (no constraint validation or CP-SAT)."""
    from .dsl import DslNode

    mappings: dict[str, MappingCandidate] = {}
    for tf in target_fields:
        cands = retrieval.candidates_by_target.get(tf.field_id, [])
        if not cands:
            continue
        top = cands[0]
        sf = source_index.get(top.source_field_id)
        if sf is None:
            continue
        mappings[tf.field_id] = MappingCandidate(
            candidate_id=f"top1:{tf.name}",
            target_field_id=tf.field_id,
            source_field_ids=[sf.field_id],
            pattern="1:1",
            dsl=DslNode(op="Copy", field_id=sf.field_id),
            required_apis=[sf.api_id],
            semantic_score=round((top.reranker_score or top.embedding_score or top.rrf_score) * 10000),
            hard_valid=True,
        )
    return mappings


def candidate_matches(chosen: MappingCandidate, expected: dict[str, Any]) -> bool:
    """Score a whole mapping, including all inputs and the semantics of its expression."""
    from .contracts import dependencies
    from .dsl import DslError, execute_dsl

    if (
        not chosen.hard_valid
        or chosen.requires_confirmation
        or chosen.certainty == "unconfirmed"
        or chosen.dsl.op in {"Require", "Reject"}
        or expected.get("requires_abstention")
        or chosen.target_field_id != expected.get("target", chosen.target_field_id)
        or set(chosen.source_field_ids).intersection(expected.get("forbidden_sources", []))
    ):
        return False
    for variant in [expected, *expected.get("alternatives", [])]:
        rule = {**expected, **variant}
        node = chosen.dsl
        if node.op != rule.get("expected_op") or rule.get("requires_abstention"):
            continue
        if not set(rule.get("required_apis", [])).issubset(chosen.required_apis):
            continue
        sources = rule.get("expected_sources", [])
        actual = set(chosen.source_field_ids)
        if actual.intersection(rule.get("forbidden_sources", [])):
            continue
        if node.op in {"Copy", "Cast", "ConvertTimezone", "EnumMap"}:
            if len(actual) != 1 or not actual.issubset(sources):
                continue
        elif not set(sources).issubset(actual):
            continue
        refs = list(dependencies(node))
        if not set(refs).issubset(actual) or (node.op == "Concat" and refs != sources):
            continue
        if node.op in {"Copy", "Cast", "ConvertTimezone", "EnumMap"} and set(refs) != actual:
            continue
        if node.op == "Lookup" and (
            len(node.args) != 1 or node.args[0].op != "Copy" or refs != sources or actual != set(sources)
        ):
            continue
        if node.op == "Aggregate" and (
            not node.args or rule.get("argument_op", node.args[0].op) != node.args[0].op
        ):
            continue
        inner = node.args[0] if node.op == "Aggregate" else node
        if inner.op == "ConvertUnit" and (
            not sources or len(inner.args) != 2 or inner.args[1].op != "Lookup" or inner.args[0].field_id != sources[0]
        ):
            continue
        if any(getattr(node, k, None) != v for k, v in rule.get("parameters", {}).items()):
            continue
        valid = True
        for example in rule.get("examples", []):

            def lookup(api, key, value, field, example=example):
                return example.get("lookups", {}).get(f"{api}/{key}/{value}/{field}")

            try:
                out = execute_dsl(node, example["inputs"], lookup)
            except (DslError, ValueError, ArithmeticError, IndexError, TypeError):
                valid &= bool(example.get("reject"))
            else:
                valid &= (
                    not example.get("reject", False)
                    and type(out) is type(example["output"])
                    and out == example["output"]
                )
        if valid:
            return True
    return False


def score_decision_cases(cases: list[dict], candidates: dict[str, MappingCandidate | None]) -> dict:
    """Compare every supplied case to the decision table, including deliberate abstentions."""
    ids = {case["id"] for case in cases}
    if len(ids) != len(cases) or ids != candidates.keys():
        raise ValueError("Decision cases and supplied candidates must match one to one")
    results = []
    for case in cases:
        candidate = candidates[case["id"]]
        answer = case["decision"]
        if answer not in ("accept", "reject", "hold"):
            raise ValueError(f"Unknown decision for {case['id']}")
        accepted = candidate is not None and candidate_matches(candidate, case["expectation"])
        held = candidate is None or candidate.requires_confirmation or candidate.dsl.op == "Require"
        passed = {"accept": accepted, "reject": not accepted and candidate is not None, "hold": held}[answer]
        results.append({"id": case["id"], "decision": answer, "match": passed})
    return {
        "cases": results,
        "false_acceptances": sum(r["decision"] == "reject" and not r["match"] for r in results),
        "false_rejections": sum(r["decision"] == "accept" and not r["match"] for r in results),
        "missed_holds": sum(r["decision"] == "hold" and not r["match"] for r in results),
        "pass": bool(results) and all(r["match"] for r in results),
    }


def _score_mappings(
    target_fields: list[FieldSpec],
    selected: dict[str, MappingCandidate],
    expectations: dict[str, dict[str, Any]],
) -> dict[str, float]:
    tp = fp = fn = 0
    false_traps = 0
    trap_total = 0
    unmap_ok = unmap_total = 0
    ambig_ok = ambig_total = 0
    req_covered = 0
    req_total = sum(1 for tf in target_fields if tf.required)

    for tf in target_fields:
        exp = expectations.get(tf.field_id)
        chosen = selected.get(tf.field_id)
        if (
            tf.required
            and chosen is not None
            and chosen.hard_valid
            and not chosen.requires_confirmation
            and chosen.dsl.op not in {"Require", "Reject"}
        ):
            req_covered += 1

        if exp is None:
            continue
        forbidden = set(exp.get("forbidden_sources", []))
        if forbidden:
            trap_total += 1
        if exp.get("requires_abstention"):
            if chosen and not chosen.requires_confirmation and chosen.dsl.op not in {"Require", "Reject"}:
                fp += 1
            if exp.get("expected_fit") == "Gap":
                unmap_total += 1
                if chosen is None or chosen.dsl.op == "Reject":
                    unmap_ok += 1
            else:
                ambig_total += 1
                if chosen is None or chosen.dsl.op in {"Require", "Reject"} or chosen.requires_confirmation:
                    ambig_ok += 1
            continue

        if chosen is None or chosen.dsl.op in {"Reject", "Require"}:
            fn += 1
            continue

        chosen_srcs = set(chosen.source_field_ids)
        if chosen_srcs & forbidden:
            false_traps += 1
        if chosen.target_field_id == tf.field_id and candidate_matches(chosen, exp):
            tp += 1
        else:
            fp += 1
            fn += 1

    prec = tp / max(1, tp + fp)
    rec = tp / max(1, tp + fn)
    f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    return {
        "precision": round(prec, 4),
        "recall": round(rec, 4),
        "f1": round(f1, 4),
        "false_mapping_rate": round(fp / max(1, tp + fp), 4),
        "required_coverage_rate": round(req_covered / max(1, req_total), 4),
        "unmappable_detection_rate": round(unmap_ok / max(1, unmap_total), 4),
        "ambiguity_abstention_rate": round(ambig_ok / max(1, ambig_total), 4),
    }


def _evaluate_execution_and_proofs(
    source_system: SystemSpec,
    target_system: SystemSpec,
    source_api: ApiSpec,
    target_api: ApiSpec,
    mappings: dict[str, MappingCandidate],
    *,
    run_z3: bool,
    run_exec: bool,
) -> dict[str, Any]:
    src_idx = source_system.field_index()
    api_idx = {a.api_id: a for a in [*source_system.apis, *target_system.apis]}
    used_apis = sorted({source_api.api_id, target_api.api_id, *{a for c in mappings.values() for a in c.required_apis}})
    opt = OptimizationResult(
        status="COMPLETE",
        solver_status="EVAL",
        selected_candidate_ids=sorted(c.candidate_id for c in mappings.values()),
        selected_mappings=mappings,
        used_apis=used_apis,
    )
    flow = compile_integration_flow("master_lookup", "eval", source_api, target_api, opt, api_idx)

    # Check hard constraint satisfaction on selected mappings
    constraints_ok = all(c.hard_valid for c in mappings.values()) and not any(
        tf.required and tf.field_id not in mappings for tf in target_api.request_fields
    )

    z3_rate = 0.0
    if run_z3:
        verifier = FormalVerifier()
        v_res = verifier.verify_design(src_idx, target_api.request_fields, opt)
        modeled = [p for p in v_res.proofs if p.status != "NOT_MODELED"]
        proven = [p for p in modeled if p.status == "PROVEN"]
        z3_rate = round(len(proven) / max(1, len(modeled)), 4)

    exec_ok = 0.0
    state_ok = 0.0
    if run_exec:
        sa = VirtualSystemA()
        sb = VirtualSystemB()
        executor = IntegrationExecutor(sa, sb)
        res = executor.execute_order_to_outbound(
            flow,
            mappings,
            "ORD-2026-0001",
            accepted_assumptions={"warehouse_id": "WH-TOKYO-01"},
        )
        exec_ok = 1.0 if res.success else 0.0
        if res.state_assertions:
            state_ok = round(sum(1 for a in res.state_assertions if a.passed) / len(res.state_assertions), 4)

    return {
        "executable_plan_rate": 1.0 if (flow.executable and constraints_ok) else 0.0,
        "constraint_satisfaction_rate": 1.0
        if constraints_ok
        else round(sum(1 for c in mappings.values() if c.hard_valid) / max(1, len(mappings)), 4),
        "z3_proof_rate": z3_rate,
        "executed_orders": int(run_exec),
        "execution_success_rate": exec_ok,
        "business_state_consistency": state_ok,
        "api_call_count": len(flow.steps),
        "transform_count": sum(1 for c in mappings.values() if c.dsl.op not in {"Copy", "Reject", "Require"}),
        "info_loss_count": sum(c.info_loss for c in mappings.values()),
        "manual_confirmations": sum(1 for c in mappings.values() if c.requires_confirmation or c.dsl.op == "Require"),
    }


def run_benchmark(
    source_system: SystemSpec,
    target_system: SystemSpec,
    ground_truth_path: Path,
    *,
    ruri: RuriProvider | RuriSnapshotProvider | None = None,
    llm_provider: LLMProvider | None = None,
    k: int = 8,
    shortlist_k: int = 25,
) -> BenchmarkSuiteResult:
    """Run all 10 algorithm pipelines + template ablation and evaluate against held-out ground truth."""
    gt = json.loads(ground_truth_path.read_text(encoding="utf-8"))
    expectations: dict[str, dict[str, Any]] = gt["target_expectations"]

    source_api = source_system.get_api(gt.get("source_api_id", "erp_get_order"))
    target_api = target_system.get_api(gt.get("target_api_id", "wms_create_outbound_order"))
    # Source fields are response payloads from READ APIs of System A
    source_fields = [f for api in source_system.apis if api.access_mode == "read" for f in api.response_fields]
    target_fields = list(target_api.request_fields)
    src_index = source_system.field_index()
    api_index = {a.api_id: a for a in [*source_system.apis, *target_system.apis]}

    # Pre-run retrieval modes
    def run_ret(
        *,
        template: DocumentTemplate = "full_context",
        use_bm25: bool = False,
        use_lexical: bool = False,
        use_embedding: bool = False,
        use_reranker: bool = False,
    ) -> RetrievalReport:
        ret = HybridRetriever(
            shortlist_k=shortlist_k,
            top_k=k,
            template=template,
            ruri=ruri if (use_embedding or use_reranker) else None,
        )
        return ret.retrieve(
            source_fields,
            target_fields,
            api_index,
            known_conversions={("BOX", "PCS"), ("kg", "g")},
            use_bm25=use_bm25,
            use_lexical=use_lexical,
            use_embedding=use_embedding,
            use_reranker=use_reranker,
        )

    ret_exact = run_ret(use_lexical=True)
    ret_bm25 = run_ret(use_bm25=True)
    ret_ruri_emb = run_ret(use_embedding=True) if ruri is not None else ret_bm25
    ret_ruri_rerank = run_ret(use_embedding=True, use_reranker=True) if ruri is not None else ret_bm25
    ret_hybrid = run_ret(use_bm25=True, use_lexical=True, use_embedding=(ruri is not None), use_reranker=(ruri is not None))

    pipelines: list[PipelineMetrics] = []

    def record_pipeline(
        pid: str,
        label: str,
        ret: RetrievalReport,
        mappings: dict[str, MappingCandidate],
        *,
        solver_ms: float = 0.0,
        llm_tokens: int = 0,
        llm_cost: float = 0.0,
        run_z3: bool = False,
        run_exec: bool = False,
        peak_mb: float = 0.0,
    ) -> None:
        rec_k, prec_k, mrr, ndcg_k, miss = _retrieval_metrics(ret, expectations, k)
        m_scores = _score_mappings(target_fields, mappings, expectations)
        d_scores = _evaluate_execution_and_proofs(
            source_system, target_system, source_api, target_api, mappings, run_z3=run_z3, run_exec=run_exec
        )
        pipelines.append(
            PipelineMetrics(
                pipeline_id=pid,
                label=label,
                recall_at_k=rec_k,
                precision_at_k=prec_k,
                mrr=mrr,
                ndcg_at_k=ndcg_k,
                miss_rate=miss,
                **m_scores,
                **d_scores,
                embedding_ms=ret.embedding_ms,
                reranker_ms=ret.reranker_ms,
                llm_tokens=llm_tokens,
                llm_cost_usd=llm_cost,
                solver_ms=solver_ms,
                peak_memory_mb=round(peak_mb, 2),
            )
        )

    # 1..5: Retrieval-only top-1 baselines
    for pid, label, ret in [
        ("1_exact_string", "1. 完全一致・文字列類似度", ret_exact),
        ("2_bm25", "2. BM25キーワード検索", ret_bm25),
        ("3_ruri_embedding", "3. Ruri Embedding", ret_ruri_emb),
        ("4_ruri_embed_rerank", "4. Ruri Embedding + Reranker", ret_ruri_rerank),
        ("5_hybrid_rerank", "5. ハイブリッド検索 + Ruri Reranker", ret_hybrid),
    ]:
        record_pipeline(pid, label, ret, _top1_to_mappings(target_fields, ret, src_index))

    # 6. LLM-only mapping (unconstrained LLM proposal without hybrid retrieval or solver)
    if llm_provider is not None:
        props, usage = llm_provider.propose(source_system, target_system, target_fields, ret_exact)
        llm_map = {c.target_field_id: c for c in props}
        llm_tok, llm_cost = usage.tokens_in + usage.tokens_out, usage.cost_usd
    else:
        # Without external LLM credentials, evaluate synthesis over lexical-only retrieval
        synth_lex = CandidateSynthesizer(llm_provider=None).synthesize(source_system, target_system, source_api, target_api, ret_exact)
        llm_map = {}
        for c in synth_lex.candidates:
            if c.target_field_id not in llm_map or c.semantic_score > llm_map[c.target_field_id].semantic_score:
                llm_map[c.target_field_id] = c
        llm_tok, llm_cost = 0, 0.0
    record_pipeline(
        "6_llm_only" if llm_provider else "6_lexical_rules",
        "6. LLM単体マッピング" if llm_provider else "6. 語彙検索＋変換ルール（LLM未使用）",
        ret_exact,
        llm_map,
        llm_tokens=llm_tok,
        llm_cost=llm_cost,
    )

    # 7. Hybrid + Reranker + LLM / Synthesizer (unoptimized greedy per field without global API/capacity constraints)
    tracemalloc.start()
    synth = CandidateSynthesizer(llm_provider=llm_provider)
    synth_res = synth.synthesize(source_system, target_system, source_api, target_api, ret_hybrid)
    greedy_map: dict[str, MappingCandidate] = {}
    for c in synth_res.candidates:
        if not c.hard_valid or c.dsl.op == "Reject":
            continue
        # Greedy selects strictly highest local semantic_score without checking API cost/capacity
        if c.target_field_id not in greedy_map or c.semantic_score > greedy_map[c.target_field_id].semantic_score:
            greedy_map[c.target_field_id] = c
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    record_pipeline(
        "7_hybrid_rerank_llm",
        "7. ハイブリッド + Reranker + 変換生成",
        ret_hybrid,
        greedy_map,
        llm_tokens=synth_res.llm_usage.tokens_in + synth_res.llm_usage.tokens_out,
        llm_cost=synth_res.llm_usage.cost_usd,
        peak_mb=peak / (1024 * 1024),
    )

    # 8. + CP-SAT global optimization (with Z3 optimality proof)
    tracemalloc.start()
    opt_res = optimize_mapping_cpsat(target_fields, synth_res.candidates, api_index, verify_with_z3=True)
    _, peak8 = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    record_pipeline(
        "8_plus_cpsat",
        "8. 上記 + CP-SAT制約最適化 (Z3最適性証明付)",
        ret_hybrid,
        opt_res.selected_mappings,
        solver_ms=opt_res.solve_time_ms,
        llm_tokens=synth_res.llm_usage.tokens_in + synth_res.llm_usage.tokens_out,
        llm_cost=synth_res.llm_usage.cost_usd,
        peak_mb=peak8 / (1024 * 1024),
    )

    # 9. + Z3 formal verification
    record_pipeline(
        "9_plus_z3",
        "9. 上記 + Z3形式検証",
        ret_hybrid,
        opt_res.selected_mappings,
        solver_ms=opt_res.solve_time_ms,
        llm_tokens=synth_res.llm_usage.tokens_in + synth_res.llm_usage.tokens_out,
        llm_cost=synth_res.llm_usage.cost_usd,
        run_z3=True,
        peak_mb=peak8 / (1024 * 1024),
    )

    # 10. + Virtual API execution verification
    record_pipeline(
        "10_plus_virtual_exec",
        "10. 上記 + 仮想API実行検証",
        ret_hybrid,
        opt_res.selected_mappings,
        solver_ms=opt_res.solve_time_ms,
        llm_tokens=synth_res.llm_usage.tokens_in + synth_res.llm_usage.tokens_out,
        llm_cost=synth_res.llm_usage.cost_usd,
        run_z3=True,
        run_exec=source_api.api_id == "erp_get_order" and target_api.api_id == "wms_create_outbound_order",
        peak_mb=peak8 / (1024 * 1024),
    )

    # Document template ablation
    ablation: list[AblationRow] = []
    for tpl in ("name_only", "name_and_desc", "full_context"):
        if isinstance(ruri, RuriSnapshotProvider) and tpl != "full_context":
            continue
        ret_t = run_ret(template=tpl, use_bm25=True, use_lexical=True, use_embedding=(ruri is not None), use_reranker=(ruri is not None))
        rec_k, _, mrr, ndcg_k, _ = _retrieval_metrics(ret_t, expectations, k)
        ablation.append(
            AblationRow(
                template=tpl,
                recall_at_k=rec_k,
                mrr=mrr,
                ndcg_at_k=ndcg_k,
                embedding_ms=ret_t.embedding_ms,
                reranker_ms=ret_t.reranker_ms,
            )
        )

    return BenchmarkSuiteResult(
        k=k,
        ruri_status=ret_hybrid.ruri_status,
        pipelines=pipelines,
        template_ablation=ablation,
    )
