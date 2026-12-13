"""Multi-system, bidirectional, and middleware conversion-table joint CP-SAT + Z3 topology optimizer."""

from __future__ import annotations

import time
from typing import Any, Literal, cast

import z3
from ortools.sat.python import cp_model
from pydantic import Field

from .contracts import fingerprint
from .dsl import DslNode
from .review import (
    Approval,
    Calibration,
    SelectionPolicy,
    review_basis,
    assess_candidates,
    summarize_review,
    compare_costs,
    GENERATOR,
    REVIEW_RULES,
)
from .fitgap import classify_fit_gap
from .middleware import (
    ConversionTableAvailability,
    ConversionTableKind,
    MiddlewareCatalog,
    synthesize_conversion_table_candidates,
    synthesize_staging_db_candidates,
)
from .optimizer import OptimizationResult, OptimizationStatus
from .retrieval import HybridRetriever, RuriProvider, RuriSnapshotProvider
from .schema import ApiSpec, FieldSpec, IntegrationModel, SystemSpec
from .synthesis import CandidateSynthesizer, MappingCandidate

TopologyKind = Literal["direct_mesh", "canonical_hub_outbox", "hybrid_hub"]
DirectionKind = Literal["forward", "reverse", "fanout", "aggregation"]


class IntegrationLinkSpec(IntegrationModel):
    """Directed integration flow specification connecting source API(s) to a target API."""

    link_id: str
    label: str
    direction_kind: DirectionKind = "forward"
    source_system_ids: list[str]
    source_api_ids: list[str]
    target_system_id: str
    target_api_id: str
    trigger_event: str
    sync_required: bool = False
    available_staging_tables: list[str] = Field(default_factory=list)


class SelectedTableUsage(IntegrationModel):
    table_id: str
    name: str
    kind: ConversionTableKind
    availability: ConversionTableAvailability
    approved: bool
    used_by_links: list[str] = Field(default_factory=list)
    used_by_fields: list[str] = Field(default_factory=list)
    setup_cost_hours: float = 0.0
    maintenance_cost_hours_per_month: float = 0.0
    staleness_risk: float = 0.0


class LinkDesignSummary(IntegrationModel):
    link_id: str
    label: str
    direction_kind: DirectionKind
    target_system_id: str
    target_api_id: str
    covered_required: int
    total_required: int
    covered_total: int
    total_fields: int
    selected_mappings: dict[str, MappingCandidate] = Field(default_factory=dict)
    used_apis: list[str] = Field(default_factory=list)
    used_conversion_tables: list[str] = Field(default_factory=list)
    used_staging_tables: list[str] = Field(default_factory=list)
    missing_required_fields: list[str] = Field(default_factory=list)
    confirmation_required_fields: list[str] = Field(default_factory=list)
    retrieval_candidates: dict[str, list[dict[str, Any]]] = Field(default_factory=dict)
    rejected_candidates: list[dict[str, Any]] = Field(default_factory=list)
    review: dict[str, Any] = Field(default_factory=dict)
    target_fields: list[FieldSpec] = Field(default_factory=list)
    fit_gap_items: list[dict[str, Any]] = Field(default_factory=list)


class TopologyMetrics(IntegrationModel):
    topology: TopologyKind
    label: str
    completeness_pct: float
    required_coverage_pct: float
    total_api_calls: int
    external_connections: int
    shared_tables_used: int
    proposed_tables_needed: int
    estimated_e2e_latency_ms: int
    setup_cost_hours: float
    monthly_maintenance_hours: float
    staleness_risk: float
    failure_blast_radius: float
    change_resilience: float
    pareto_optimal: bool = False
    tradeoff_note: str = ""


class TopologyResult(IntegrationModel):
    topology: TopologyKind
    status: OptimizationStatus
    solver_status: str
    optimality_proof: Literal["PROVEN_OPTIMAL", "UNPROVEN", "NOT_CHECKED"] = "NOT_CHECKED"
    objective_value: int | None = None
    links: list[LinkDesignSummary] = Field(default_factory=list)
    read_contracts: dict[str, ApiSpec] = Field(default_factory=dict)
    selected_tables: list[SelectedTableUsage] = Field(default_factory=list)
    selected_staging_tables: list[str] = Field(default_factory=list)
    metrics: TopologyMetrics
    solve_time_ms: float

    def signature(self) -> str:
        return fingerprint(
            [
                self.topology,
                *(
                    [{k: v.model_dump(mode="json") for k, v in self.read_contracts.items()}]
                    if self.read_contracts
                    else []
                ),
                [
                    link.model_dump(
                        mode="json",
                        include={
                            "link_id",
                            "target_api_id",
                            "target_fields",
                            "selected_mappings",
                            "missing_required_fields",
                        },
                    )
                    for link in self.links
                ],
            ]
        )


class ScalingPoint(IntegrationModel):
    system_count: int
    direct_mesh_edges: int
    hub_outbox_edges: int
    direct_mesh_cost_hours: float
    hub_outbox_cost_hours: float
    recommended_topology: str


class MultiSystemDesignReport(IntegrationModel):
    topologies: list[TopologyResult]
    strict_hub_result: TopologyResult
    scaling_curve: list[ScalingPoint]
    recommended_topology: TopologyKind | None
    cost_comparison: dict[str, Any] = Field(default_factory=dict)
    ledger_questions: list[dict[str, Any]] = Field(default_factory=list)


def _table_cost_penalty(tbl: Any) -> int:
    avail_pen = 600 if tbl.availability == "proposed_new" else 0
    return int(round(tbl.setup_cost_hours * 150 + tbl.maintenance_cost_hours_per_month * 300 + tbl.staleness_risk * 20 + avail_pen))


def _staging_cost_penalty(st: Any) -> int:
    return int(round(st.setup_cost_hours * 80))


def _candidate_admissible(
    cand: MappingCandidate,
    topology: TopologyKind,
    link: IntegrationLinkSpec,
    catalog: MiddlewareCatalog,
    *,
    allow_proposed_tables: bool,
    allow_confirmations: bool,
) -> bool:
    if not cand.hard_valid:
        return False
    if cand.dsl.op in {"Require", "Reject"}:
        return False
    if not allow_confirmations and (cand.requires_confirmation or cand.certainty == "unconfirmed"):
        return False

    uses_staging = any(dep.startswith("staging_db:") for dep in cand.required_apis)
    conv_ids = [dep.split(":", 1)[1] for dep in cand.required_apis if dep.startswith("conversion_table:")]

    if topology == "direct_mesh":
        if uses_staging:
            return False
        for tid in conv_ids:
            tbl = catalog.get_table(tid)
            if tbl.availability == "proposed_new" or not tbl.approved:
                return False
    elif topology == "hybrid_hub":
        # Synchronous forward path avoids extra staging indirection when direct APIs exist
        if link.sync_required and uses_staging:
            return False

    for tid in conv_ids:
        tbl = catalog.get_table(tid)
        if not allow_proposed_tables and (tbl.availability == "proposed_new" or not tbl.approved):
            return False
    return True


def _collect_link_candidates(
    systems: dict[str, SystemSpec],
    link: IntegrationLinkSpec,
    catalog: MiddlewareCatalog,
    topology: TopologyKind,
    *,
    allow_proposed_tables: bool,
    allow_confirmations: bool,
    ruri: RuriProvider | RuriSnapshotProvider | None = None,
) -> tuple[list[FieldSpec], list[MappingCandidate], dict[str, ApiSpec], dict[str, list[dict[str, Any]]], list[dict[str, Any]]]:
    target_sys = systems[link.target_system_id]
    target_api = target_sys.get_api(link.target_api_id)
    target_fields = list(target_api.request_fields)

    api_index: dict[str, ApiSpec] = {
        a.api_id: a for sys in systems.values() for a in sys.apis
    }
    api_index.update(catalog.to_pseudo_apis())

    # Gather read fields across declared source systems (and cross-system lookup APIs on target)
    source_read_fields: list[FieldSpec] = []
    primary_source_apis: list[ApiSpec] = []
    for sys_id in link.source_system_ids:
        sys_spec = systems[sys_id]
        for api in sys_spec.apis:
            if api.access_mode == "read":
                source_read_fields.extend(api.response_fields)
            if api.api_id in link.source_api_ids:
                primary_source_apis.append(api)

    retriever = HybridRetriever(shortlist_k=20, top_k=8, ruri=ruri)
    all_raw_cands: list[MappingCandidate] = []
    merged_retrieval: dict[str, list[dict[str, Any]]] = {tf.field_id: [] for tf in target_fields}

    for src_api in primary_source_apis:
        src_sys = systems[src_api.system_id]
        ret = retriever.retrieve(
            [f for f in source_read_fields if f.api_id in {a.api_id for a in src_sys.apis if a.access_mode == "read"}],
            target_fields,
            api_index,
            known_conversions={("BOX", "PCS"), ("kg", "g"), ("g", "kg")},
            use_embedding=(ruri is not None),
            use_reranker=(ruri is not None),
        )
        for tf in target_fields:
            for rc in ret.candidates_by_target.get(tf.field_id, [])[:5]:
                merged_retrieval[tf.field_id].append(rc.model_dump(mode="json"))
        synth_res = CandidateSynthesizer().synthesize(src_sys, target_sys, src_api, target_api, ret)
        all_raw_cands.extend(synth_res.candidates)

    for tf_id, rows in merged_retrieval.items():
        rows.sort(
            key=lambda r: (
                -(r.get("reranker_score") or 0.0),
                -(r.get("rrf_score") or 0.0),
                r.get("source_field_id", ""),
            )
        )
        seen_src: set[str] = set()
        dedup_rows: list[dict[str, Any]] = []
        for row in rows:
            sid = row.get("source_field_id", "")
            if sid and sid not in seen_src:
                seen_src.add(sid)
                dedup_rows.append(row)
                if len(dedup_rows) >= 5:
                    break
        merged_retrieval[tf_id] = dedup_rows

    # Also add staging DB & conversion table candidates across all available upstream + staging fields
    staging_cands: list[MappingCandidate] = []
    allowed_stg = set(link.available_staging_tables)
    if topology in {"canonical_hub_outbox", "hybrid_hub"} and allowed_stg:
        staging_cands = synthesize_staging_db_candidates(
            target_fields, catalog, source_systems=list(systems.values()), allowed_table_ids=allowed_stg
        )
        all_raw_cands.extend(staging_cands)

    # Primary source API fields (exact link inputs) + upstream staging columns
    preferred_api_ids = set(link.source_api_ids)
    upstream_stg_fields = (
        [col for st in catalog.staging_tables if st.table_id in allowed_stg for col in st.columns]
        if topology in {"canonical_hub_outbox", "hybrid_hub"}
        else []
    )
    link_primary_fields = [f for api in primary_source_apis for f in api.response_fields] + upstream_stg_fields

    conv_cands = synthesize_conversion_table_candidates(
        target_fields,
        link_primary_fields if topology != "direct_mesh" else [f for api in primary_source_apis for f in api.response_fields],
        catalog,
        preferred_api_ids=preferred_api_ids,
        allow_proposed_tables=allow_proposed_tables,
    )
    all_raw_cands.extend(conv_cands)

    # Reverse events are self-contained. Do not substitute delivery history or an unrelated lookup.
    event_fields = [f for api in primary_source_apis for f in api.response_fields]
    for tf in target_fields:
        if link.direction_kind == "reverse" and target_api.system_id == catalog.hub_id:
            matches = [
                f
                for f in event_fields
                if tf.semantic_role
                and f.semantic_role == tf.semantic_role
                and bool(f.parent_array_path) == bool(tf.parent_array_path)
                and f.unit == tf.unit
                and f.data_type == tf.data_type
                and f.timezone == tf.timezone
            ]
            crosswalk = any(
                t.bidirectional
                and tf.name in [*t.key_names, t.output_field_name]
                and tf.semantic_role == t.output_semantic_role
                and tf.semantic_role in t.key_semantic_roles
                for t in catalog.conversion_tables
            )
            if matches:
                all_raw_cands = [
                    c
                    for c in all_raw_cands
                    if c.target_field_id != tf.field_id or (crosswalk and c.dsl.lookup_source == "conversion_table")
                ]
                for f in matches:
                    if crosswalk and tf.name != f.name:
                        continue
                    all_raw_cands.append(
                        MappingCandidate(
                            candidate_id="event:" + fingerprint([tf.field_id, f.field_id])[:16],
                            target_field_id=tf.field_id,
                            source_field_ids=[f.field_id],
                            pattern="1:1",
                            dsl=DslNode(op="Copy", field_id=f.field_id),
                            required_apis=[f.api_id],
                            semantic_score=9800,
                            rationale="当該イベントの意味・単位・型と配列の階層が一致",
                        )
                    )
        if not allowed_stg and tf.semantic_role == "box_gross_weight" and not tf.parent_array_path:
            qty = next(
                (f for f in event_fields if f.semantic_role == "ordered_quantity" and f.parent_array_path), None
            )
            weight = next(
                (f for f in event_fields if f.semantic_role == tf.semantic_role and f.unit == tf.unit), None
            )
            if not qty or not weight:
                continue
            all_raw_cands = [c for c in all_raw_cands if c.target_field_id != tf.field_id]
            args = [DslNode(op="Copy", field_id=f.field_id) for f in (qty, weight)]
            all_raw_cands.append(
                MappingCandidate(
                    candidate_id="weight:" + fingerprint([tf.field_id, qty.field_id, weight.field_id])[:16],
                    target_field_id=tf.field_id,
                    source_field_ids=[qty.field_id, weight.field_id],
                    pattern="aggregate",
                    dsl=DslNode(
                        op="Aggregate",
                        agg_op="sum",
                        array_path=qty.parent_array_path,
                        target_type="decimal",
                        args=[DslNode(op="Arithmetic", arith_op="mul", args=args, target_type="decimal")],
                    ),
                    required_apis=[qty.api_id, weight.api_id],
                    semantic_score=9500,
                    rationale="各明細の箱数と1箱当たり総重量の積を集計",
                )
            )
    # Deduplicate and filter admissible, retaining hard rejections for link inspector visibility
    admissible_by_id: dict[str, MappingCandidate] = {}
    rejected_list: list[dict[str, Any]] = []
    seen_rej: set[str] = set()
    targets = {f.field_id: f for f in target_fields}
    sources = {f.field_id: f for f in [*source_read_fields, *upstream_stg_fields]}
    for cand in all_raw_cands:
        tf = targets[cand.target_field_id]
        if cand.dsl.op in {"Copy", "Cast"}:
            for sid in cand.source_field_ids:
                sf = sources.get(sid)
                if sf and tf.semantic_role == "contact_person_name" and sf.semantic_role != tf.semantic_role:
                    cand = cand.model_copy(
                        update={"hard_valid": False, "rejection_reason": "荷受担当者と異なる意味の項目"}
                    )
                if sf and any(
                    t.kind == "id_crosswalk" and tf.name == t.output_field_name and sf.name in t.key_names
                    for t in catalog.conversion_tables
                ):
                    cand = cand.model_copy(
                        update={"hard_valid": False, "rejection_reason": "異なる識別コード体系の直接転記"}
                    )
        if not cand.hard_valid and cand.rejection_reason and cand.candidate_id not in seen_rej:
            seen_rej.add(cand.candidate_id)
            rejected_list.append(
                {
                    "candidate_id": cand.candidate_id,
                    "target_field_id": cand.target_field_id,
                    "reason": cand.rejection_reason,
                }
            )
        if _candidate_admissible(
            cand,
            topology,
            link,
            catalog,
            allow_proposed_tables=allow_proposed_tables,
            allow_confirmations=allow_confirmations,
        ):
            admissible_by_id.setdefault(cand.candidate_id, cand)
    return (
        target_fields,
        sorted(admissible_by_id.values(), key=lambda c: c.candidate_id),
        api_index,
        merged_retrieval,
        rejected_list,
    )


def _verify_topology_optimality_z3(
    slot_candidates: list[tuple[str, FieldSpec, list[MappingCandidate]]],
    external_apis: list[str],
    conv_tables: dict[str, int],
    staging_tables: dict[str, int],
    cand_scores: dict[tuple[str, str], int],
    best_obj: int,
    *,
    api_penalty: int,
    required_miss_penalty: int,
) -> Literal["PROVEN_OPTIMAL", "UNPROVEN"]:
    """Independent Z3 optimality proof using 0/1 Int resource vars and TU-exact simplex slot vars."""
    s = z3.Solver()
    s.set("timeout", 5000)

    y_api: dict[str, Any] = {aid: z3.Int(f"api_{i}") for i, aid in enumerate(external_apis)}
    z_tbl: dict[str, Any] = {tid: z3.Int(f"tbl_{i}") for i, tid in enumerate(conv_tables)}
    z_stg: dict[str, Any] = {sid: z3.Int(f"stg_{i}") for i, sid in enumerate(staging_tables)}

    for rv in [*y_api.values(), *z_tbl.values(), *z_stg.values()]:
        s.add(rv >= 0, rv <= 1)

    obj_terms: list[Any] = []
    for li, (link_id, tf, cands) in enumerate(slot_candidates):
        # Lossless dominance reduction: keep max-scoring candidate per unique resource footprint
        best_by_fp: dict[tuple[str, ...], tuple[int, MappingCandidate]] = {}
        for cand in cands:
            sc = cand_scores[(link_id, cand.candidate_id)]
            fp = tuple(sorted(cand.required_apis))
            if fp not in best_by_fp or sc > best_by_fp[fp][0]:
                best_by_fp[fp] = (sc, cand)
        kept = list(best_by_fp.values())

        c_vars: list[Any] = []
        for ci, (sc, cand) in enumerate(kept):
            xv = z3.Real(f"x_{li}_{ci}")
            s.add(xv >= 0, xv <= 1)
            c_vars.append(xv)
            obj_terms.append(sc * xv)
            for dep in cand.required_apis:
                if dep.startswith("conversion_table:"):
                    tid = dep.split(":", 1)[1]
                    if tid in z_tbl:
                        s.add(xv <= z3.ToReal(z_tbl[tid]))
                elif dep.startswith("staging_db:"):
                    sid = dep.split(":", 1)[1]
                    if sid in z_stg:
                        s.add(xv <= z3.ToReal(z_stg[sid]))
                elif dep in y_api:
                    s.add(xv <= z3.ToReal(y_api[dep]))
        if tf.required:
            uv = z3.Real(f"u_{li}")
            s.add(uv >= 0, uv <= 1)
            s.add(z3.Sum([*c_vars, uv]) == 1)
            obj_terms.append(-required_miss_penalty * uv)
        elif c_vars:
            s.add(cast(z3.ArithRef, z3.Sum(c_vars)) <= 1)

    for v in y_api.values():
        obj_terms.append(-api_penalty * cast(z3.ArithRef, z3.ToReal(v)))
    for tid, pen in conv_tables.items():
        obj_terms.append(-pen * cast(z3.ArithRef, z3.ToReal(z_tbl[tid])))
    for sid, pen in staging_tables.items():
        obj_terms.append(-pen * cast(z3.ArithRef, z3.ToReal(z_stg[sid])))

    s.add(cast(z3.ArithRef, z3.Sum(obj_terms)) > best_obj)
    res = s.check()
    return "PROVEN_OPTIMAL" if res == z3.unsat else "UNPROVEN"


def optimize_topology_cpsat(
    systems: dict[str, SystemSpec],
    links: list[IntegrationLinkSpec],
    catalog: MiddlewareCatalog,
    *,
    topology: TopologyKind = "canonical_hub_outbox",
    allow_proposed_tables: bool = True,
    allow_confirmations: bool = True,
    verify_with_z3: bool = True,
    ruri: RuriProvider | RuriSnapshotProvider | None = None,
    policy: SelectionPolicy | None = None,
    link_policies: dict[str, SelectionPolicy] | None = None,
    approvals: list[Approval] | None = None,
    calibration: Calibration | None = None,
    family: str = "demo",
    preview: bool = True,
    available_permissions: set[str] | None = None,
) -> TopologyResult:
    """Solve joint multi-system mapping + conversion-table + staging-DB optimization with CP-SAT + Z3."""
    t0 = time.perf_counter()

    link_reviews = {}
    forced = set()
    budgets = {}
    if set(link_policies or {}) - {l.link_id for l in links}:
        raise ValueError("Unknown link policy")
    constrained = bool(
        policy or link_policies or approvals or calibration or not preview or available_permissions is not None
    )
    slot_candidates: list[tuple[str, FieldSpec, list[MappingCandidate]]] = []
    link_target_fields: dict[str, list[FieldSpec]] = {}
    link_all_cands: dict[str, list[MappingCandidate]] = {}
    link_retrievals: dict[str, dict[str, list[dict[str, Any]]]] = {}
    link_rejecteds: dict[str, list[dict[str, Any]]] = {}
    api_index: dict[str, ApiSpec] = {}
    external_apis_set: set[str] = set()
    used_conv_set: set[str] = set()
    used_stg_set: set[str] = set()

    for link in links:
        tfields, cands, l_api_idx, l_ret, l_rej = _collect_link_candidates(
            systems,
            link,
            catalog,
            topology,
            allow_proposed_tables=allow_proposed_tables,
            allow_confirmations=allow_confirmations,
            ruri=ruri,
        )
        api_index.update(l_api_idx)
        rules = (link_policies or {}).get(link.link_id, policy or SelectionPolicy())
        if rules.max_api_budget is not None:
            budgets[link.link_id] = rules.max_api_budget
        eligible = []
        for c in cands:
            missing = available_permissions is not None and any(
                set(api_index[a].required_permissions) - available_permissions
                for a in [link.target_api_id, *c.required_apis]
                if a in api_index
            )
            eligible.append(
                c.model_copy(update={"hard_valid": False, "rejection_reason": "API権限不足"}) if missing else c
            )
        basis = review_basis(tfields, eligible, api_index)
        for c in eligible:
            tables = [
                catalog.get_table(dep.split(":", 1)[1]).model_dump(mode="json")
                for dep in c.required_apis
                if dep.startswith("conversion_table:")
            ]
            basis[c.candidate_id] = fingerprint([link.link_id, basis[c.candidate_id], tables])
        subset, review_fields = assess_candidates(
            tfields,
            eligible,
            rules,
            basis=basis,
            generator=GENERATOR,
            family=family,
            approvals=approvals,
            calibration=calibration,
            preview=preview,
        )
        link_reviews[link.link_id] = {
            "fields": review_fields,
            "policy": rules.model_dump(mode="json"),
            "threshold": rules.threshold,
            "preview": preview,
            "generator": GENERATOR,
            "rules": REVIEW_RULES,
            "family": family,
        }
        if constrained:
            forced.update((link.link_id, cid) for cid in rules.pins.values())
            forced.update(
                (link.link_id, r["candidate_id"])
                for f in review_fields.values()
                for r in f["candidates"]
                if r["status"] == "confirmed"
            )
            original = {c.candidate_id: c for c in cands}
            cands = [original[c.candidate_id] if c.requires_confirmation else c for c in subset]
        link_target_fields[link.link_id] = tfields
        link_all_cands[link.link_id] = cands
        link_retrievals[link.link_id] = l_ret
        link_rejecteds[link.link_id] = l_rej
        by_tf: dict[str, list[MappingCandidate]] = {tf.field_id: [] for tf in tfields}
        for cand in cands:
            if cand.target_field_id in by_tf:
                by_tf[cand.target_field_id].append(cand)
            for dep in cand.required_apis:
                if dep.startswith("conversion_table:"):
                    used_conv_set.add(dep.split(":", 1)[1])
                elif dep.startswith("staging_db:"):
                    used_stg_set.add(dep.split(":", 1)[1])
                else:
                    external_apis_set.add(dep)
        for tf in tfields:
            slot_candidates.append((link.link_id, tf, by_tf[tf.field_id]))

    external_apis = sorted(external_apis_set)
    conv_penalties = {tid: _table_cost_penalty(catalog.get_table(tid)) for tid in sorted(used_conv_set)}
    stg_penalties = {sid: _staging_cost_penalty(catalog.get_staging(sid)) for sid in sorted(used_stg_set)}

    required_miss_penalty = 1_000_000
    api_penalty = 14_000

    model = cp_model.CpModel()
    x: dict[tuple[str, str], cp_model.IntVar] = {}
    u: dict[tuple[str, str], cp_model.IntVar] = {}
    y_api: dict[str, cp_model.IntVar] = {aid: model.new_bool_var(f"api:{aid}") for aid in external_apis}
    z_tbl: dict[str, cp_model.IntVar] = {tid: model.new_bool_var(f"tbl:{tid}") for tid in conv_penalties}
    z_stg: dict[str, cp_model.IntVar] = {sid: model.new_bool_var(f"stg:{sid}") for sid in stg_penalties}

    cand_scores: dict[tuple[str, str], int] = {}
    obj_terms: list[Any] = []

    for link_id, tf, cands in slot_candidates:
        c_vars: list[cp_model.IntVar] = []
        for cand in cands:
            var = model.new_bool_var(f"x:{link_id}:{cand.candidate_id}")
            x[(link_id, cand.candidate_id)] = var
            c_vars.append(var)

            staging_bonus = 600 if any(d.startswith("staging_db:") for d in cand.required_apis) else 0
            score = (
                cand.semantic_score
                + (50_000 if tf.required else 15_000)
                + staging_bonus
                - cand.complexity * 150
                - cand.info_loss * 500
                - (400 if cand.requires_confirmation else 0)
            )
            cand_scores[(link_id, cand.candidate_id)] = score
            obj_terms.append(score * var)

            for dep in cand.required_apis:
                if dep.startswith("conversion_table:"):
                    tid = dep.split(":", 1)[1]
                    if tid in z_tbl:
                        model.add(var <= z_tbl[tid])
                elif dep.startswith("staging_db:"):
                    sid = dep.split(":", 1)[1]
                    if sid in z_stg:
                        model.add(var <= z_stg[sid])
                elif dep in y_api:
                    model.add(var <= y_api[dep])

        if tf.required:
            u_var = model.new_bool_var(f"u:{link_id}:{tf.field_id}")
            u[(link_id, tf.field_id)] = u_var
            model.add(sum([*c_vars, u_var]) == 1)
            obj_terms.append(-required_miss_penalty * u_var)
        elif c_vars:
            model.add(sum(c_vars) <= 1)

    for pinned in forced:
        if pinned not in x:
            raise ValueError("Cannot pin an ineligible mapping")
        model.add(x[pinned] == 1)
    if policy and policy.max_api_budget is not None:
        model.add(sum(y_api.values()) <= policy.max_api_budget)
    for lid, budget in budgets.items():
        local = {a: model.new_bool_var(f"link:{lid}:{a}") for a in y_api}
        for c in link_all_cands[lid]:
            for a in c.required_apis:
                if a in local:
                    model.add_implication(x[lid, c.candidate_id], local[a])
        model.add(sum(local.values()) <= budget)
    writes = {
        f.field_id.replace(":staging_write:", ":staging_db:").replace(":request:", ":response:"): [
            x[l, c.candidate_id] for c in cs
        ]
        for l, f, cs in slot_candidates
        if ":staging_write:" in f.field_id
    }
    for lid, _, cs in slot_candidates:
        for c in cs:
            for dep in c.source_field_ids:
                if dep in writes:
                    model.add(x[lid, c.candidate_id] <= sum(writes[dep]))
    for var in y_api.values():
        obj_terms.append(-api_penalty * var)
    for tid, pen in conv_penalties.items():
        obj_terms.append(-pen * z_tbl[tid])
    for sid, pen in stg_penalties.items():
        obj_terms.append(-pen * z_stg[sid])

    model.maximize(sum(obj_terms))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = 5.0
    solver.parameters.num_search_workers = 1
    if constrained:
        for released_only in (True, False):
            for required in (True, False):
                terms = []
                for lid, tf, cs in slot_candidates:
                    if tf.required != required:
                        continue
                    valid_ids = {
                        r["candidate_id"]
                        for r in link_reviews[lid]["fields"][tf.field_id]["candidates"]
                        if r["status"] in {"confirmed", "automatic"}
                    }
                    terms.extend(
                        x[lid, c.candidate_id] for c in cs if not released_only or c.candidate_id in valid_ids
                    )
                if terms:
                    model.maximize(sum(terms))
                    code = solver.solve(model)
                    if code != cp_model.OPTIMAL:
                        raise ValueError("候補固定・API予算・必須項目を確認してください " + solver.status_name(code))
                    model.add(sum(terms) == round(solver.objective_value))
        model.maximize(sum(obj_terms))
    status_code = solver.solve(model)
    if status_code not in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
        raise ValueError("最適化を完了できません " + solver.status_name(status_code))

    best_obj = round(solver.objective_value) if status_code in {cp_model.OPTIMAL, cp_model.FEASIBLE} else None
    proof_status: Literal["PROVEN_OPTIMAL", "UNPROVEN", "NOT_CHECKED"] = "NOT_CHECKED"
    if verify_with_z3 and status_code == cp_model.OPTIMAL and best_obj is not None:
        proof_status = _verify_topology_optimality_z3(
            slot_candidates,
            external_apis,
            conv_penalties,
            stg_penalties,
            cand_scores,
            best_obj,
            api_penalty=api_penalty,
            required_miss_penalty=required_miss_penalty,
        )

    # Assemble per-link summaries and global resource stats
    link_summaries: list[LinkDesignSummary] = []
    tbl_links: dict[str, set[str]] = {}
    tbl_fields: dict[str, set[str]] = {}
    active_staging: set[str] = set()
    active_apis: set[str] = set()
    total_req_all = 0
    cov_req_all = 0
    total_fields_all = 0
    cov_fields_all = 0
    any_confirm = False
    any_missing = False

    by_link_tf = {}
    for link_id, tf, cands in slot_candidates:
        by_link_tf.setdefault(link_id, []).append((tf, cands))

    for link in links:
        selected_map: dict[str, MappingCandidate] = {}
        missing_req: list[str] = []
        confirm_fields: list[str] = []
        l_apis: set[str] = set()
        l_tbls: set[str] = set()
        l_stgs: set[str] = set()

        for tf, cands in by_link_tf.get(link.link_id, []):
            total_fields_all += 1
            if tf.required:
                total_req_all += 1
            chosen = next((c for c in cands if solver.boolean_value(x[(link.link_id, c.candidate_id)])), None)
            if chosen is not None:
                selected_map[tf.field_id] = chosen
                cov_fields_all += 1
                if tf.required:
                    cov_req_all += 1
                if chosen.requires_confirmation or chosen.certainty == "unconfirmed":
                    confirm_fields.append(tf.field_id)
                    any_confirm = True
                for dep in chosen.required_apis:
                    if dep.startswith("conversion_table:"):
                        tid = dep.split(":", 1)[1]
                        l_tbls.add(tid)
                        tbl_links.setdefault(tid, set()).add(link.link_id)
                        tbl_fields.setdefault(tid, set()).add(f"{link.link_id}:{tf.name}")
                    elif dep.startswith("staging_db:"):
                        sid = dep.split(":", 1)[1]
                        l_stgs.add(sid)
                        active_staging.add(sid)
                    else:
                        l_apis.add(dep)
                        active_apis.add(dep)
            elif tf.required:
                missing_req.append(tf.field_id)
                any_missing = True

        l_opt = OptimizationResult(
            status="NEEDS_CONFIRMATION" if confirm_fields else ("PARTIAL" if missing_req else "COMPLETE"),
            solver_status=solver.status_name(status_code),
            selected_candidate_ids=[c.candidate_id for c in selected_map.values()],
            selected_mappings=selected_map,
            used_apis=sorted(l_apis),
            missing_required_fields=missing_req,
            confirmation_required_fields=confirm_fields,
        )
        l_fg = classify_fit_gap(link_target_fields[link.link_id], l_opt, link_all_cands[link.link_id])

        review = link_reviews[link.link_id]
        review["solver"] = l_opt.solver_status
        review["counts"] = summarize_review(review["fields"], selected_map)
        link_summaries.append(
            LinkDesignSummary(
                link_id=link.link_id,
                label=link.label,
                direction_kind=link.direction_kind,
                target_system_id=link.target_system_id,
                target_api_id=link.target_api_id,
                covered_required=len(
                    [tf for tf in link_target_fields[link.link_id] if tf.required and tf.field_id in selected_map]
                ),
                total_required=len([tf for tf in link_target_fields[link.link_id] if tf.required]),
                covered_total=len(selected_map),
                total_fields=len(link_target_fields[link.link_id]),
                selected_mappings=selected_map,
                review=review,
                target_fields=link_target_fields[link.link_id],
                used_apis=sorted(l_apis),
                used_conversion_tables=sorted(l_tbls),
                used_staging_tables=sorted(l_stgs),
                missing_required_fields=missing_req,
                confirmation_required_fields=confirm_fields,
                retrieval_candidates=link_retrievals[link.link_id],
                rejected_candidates=link_rejecteds[link.link_id],
                fit_gap_items=[item.model_dump(mode="json") for item in l_fg.items],
            )
        )

    selected_tables: list[SelectedTableUsage] = []
    for tid in sorted(tbl_links):
        tbl = catalog.get_table(tid)
        selected_tables.append(
            SelectedTableUsage(
                table_id=tbl.table_id,
                name=tbl.name,
                kind=tbl.kind,
                availability=tbl.availability,
                approved=tbl.approved,
                used_by_links=sorted(tbl_links[tid]),
                used_by_fields=sorted(tbl_fields[tid]),
                setup_cost_hours=tbl.setup_cost_hours,
                maintenance_cost_hours_per_month=tbl.maintenance_cost_hours_per_month,
                staleness_risk=tbl.staleness_risk,
            )
        )

    if any_missing:
        opt_status: OptimizationStatus = "PARTIAL"
    elif any_confirm:
        opt_status = "NEEDS_CONFIRMATION"
    else:
        opt_status = "COMPLETE"

    # Compute topology-level operational & cost metrics (exclude virtual middleware hub from external system count)
    ext_sys_count = len([sid for sid in systems if sid != catalog.hub_id])
    write_targets = {l.target_api_id for l in links}
    total_api_calls = len(active_apis) + len(write_targets)
    if topology == "direct_mesh":
        ext_conns = sum(len(set(l.used_apis)) for l in link_summaries)
        lat_ms = sum(api_index[a].latency_ms for a in active_apis if a in api_index) + 120
        setup_h = round(sum(t.setup_cost_hours for t in selected_tables) + len(links) * 14.0, 1)
        maint_h = round(sum(t.maintenance_cost_hours_per_month for t in selected_tables) + len(links) * 3.5, 1)
        blast = 78.0
        resilience = 32.0
        label = "Topology 1: Direct Mesh (Point-to-Point)"
        note = "中間DBを持たない直接接続。N×M の接続数増加と仕様変更波及が大きく、必須ルーティング項目が未充足になりやすい。"
    elif topology == "canonical_hub_outbox":
        ext_conns = ext_sys_count * 2
        lat_ms = (
            sum(api_index[a].latency_ms for a in active_apis if a in api_index)
            + sum(catalog.get_staging(s).write_latency_ms for s in active_staging)
            + sum(t.delivery_latency_ms for t in catalog.outbox_topics)
            + sum(catalog.get_table(tbl.table_id).latency_ms for tbl in selected_tables)
        )
        setup_h = round(
            sum(catalog.get_staging(s).setup_cost_hours for s in active_staging)
            + sum(t.setup_cost_hours for t in selected_tables)
            + ext_sys_count * 8.0,
            1,
        )
        maint_h = round(sum(t.maintenance_cost_hours_per_month for t in selected_tables) + ext_sys_count * 1.5, 1)
        blast = 24.0
        resilience = 88.0
        label = "Topology 2: Canonical Staging DB + 変換テーブル + Outbox Fan-Out"
        note = "正規化DB＋共有変換テーブル＋Outboxで O(N+M) 接続を実現。新設変換表を承認すれば必須充足率・障害隔離・変更耐性が最大。"
    else:
        ext_conns = ext_sys_count * 2 + sum(1 for l in links if l.sync_required)
        lat_ms = (
            sum(api_index[a].latency_ms for a in active_apis if a in api_index)
            + sum(catalog.get_staging(s).write_latency_ms for s in active_staging)
            + 30
        )
        setup_h = round(
            sum(catalog.get_staging(s).setup_cost_hours for s in active_staging)
            + sum(t.setup_cost_hours for t in selected_tables)
            + ext_sys_count * 9.5,
            1,
        )
        maint_h = round(sum(t.maintenance_cost_hours_per_month for t in selected_tables) + ext_sys_count * 2.0, 1)
        blast = 36.0
        resilience = 76.0
        label = "Topology 3: Hybrid (同期クリティカル直結 + Outbox 逆流・下流配信)"
        note = "同期クリティカル経路は直結しつつ、非同期・下流配信を中間DB＋Outbox＋変換テーブルで疎結合化する折衷構成。"

    staleness = round(
        sum(t.staleness_risk for t in selected_tables) / max(1, len(selected_tables))
        if selected_tables
        else 0.0,
        1,
    )
    req_pct = round(cov_req_all / max(1, total_req_all) * 100.0, 1)
    comp_pct = round(cov_fields_all / max(1, total_fields_all) * 100.0, 1)

    return TopologyResult(
        topology=topology,
        status=opt_status,
        solver_status=solver.status_name(status_code),
        optimality_proof=proof_status,
        objective_value=best_obj,
        links=link_summaries,
        read_contracts={
            f"{sys.system_id}:{api.api_id}": api
            for sys in systems.values()
            for api in sys.apis
            if api.access_mode == "read" and api.system_id in {"system_a_erp", "system_b_wms"}
        },
        selected_tables=selected_tables,
        selected_staging_tables=sorted(active_staging),
        metrics=TopologyMetrics(
            topology=topology,
            label=label,
            completeness_pct=comp_pct,
            required_coverage_pct=req_pct,
            total_api_calls=total_api_calls,
            external_connections=ext_conns,
            shared_tables_used=len(selected_tables),
            proposed_tables_needed=sum(1 for t in selected_tables if t.availability == "proposed_new"),
            estimated_e2e_latency_ms=lat_ms,
            setup_cost_hours=setup_h,
            monthly_maintenance_hours=maint_h,
            staleness_risk=staleness,
            failure_blast_radius=blast,
            change_resilience=resilience,
            tradeoff_note=note,
        ),
        solve_time_ms=round((time.perf_counter() - t0) * 1000.0, 3),
    )


def default_bidirectional_links() -> list[IntegrationLinkSpec]:
    """Return the direct 2-system bidirectional A⇄B links (Direct Mesh baseline)."""
    return [
        IntegrationLinkSpec(
            link_id="L1_a_to_b",
            label="A→B: 受注→出庫指示 (ApexOrder → NovaWMS)",
            direction_kind="forward",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_product"],
            target_system_id="system_b_wms",
            target_api_id="wms_create_outbound_order",
            trigger_event="order_confirmed",
            sync_required=True,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="L2_b_to_a_rev",
            label="B→A: 出荷実績逆流反映 (NovaWMS → ApexOrder ERP)",
            direction_kind="reverse",
            source_system_ids=["system_b_wms"],
            source_api_ids=["wms_get_shipment_confirmation"],
            target_system_id="system_a_erp",
            target_api_id="erp_post_shipment_result",
            trigger_event="shipment_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
    ]


def default_bidirectional_hub_links() -> list[IntegrationLinkSpec]:
    """Return the Ingress/Egress bidirectional A⇄Hub⇄B links via Middleware DB."""
    return [
        IntegrationLinkSpec(
            link_id="B0_a_to_hub",
            label="Ingress: A → 中間DB (canonical_orders 保存)",
            direction_kind="forward",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_customer", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="middleware_hub",
            target_api_id="staging_write:canonical_orders",
            trigger_event="order_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="B1_hub_to_b",
            label="Egress: 中間DB → B (出庫指示配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_b_wms",
            target_api_id="wms_create_outbound_order",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
        IntegrationLinkSpec(
            link_id="B2_b_to_hub",
            label="Ingress: B → 中間DB (canonical_shipments 保存)",
            direction_kind="reverse",
            source_system_ids=["system_b_wms"],
            source_api_ids=["wms_get_shipment_confirmation"],
            target_system_id="middleware_hub",
            target_api_id="staging_write:canonical_shipments",
            trigger_event="shipment_confirmed",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
        IntegrationLinkSpec(
            link_id="B3_hub_to_a",
            label="Egress: 中間DB → A (出荷実績逆流配信)",
            direction_kind="reverse",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_shipments"],
            target_system_id="system_a_erp",
            target_api_id="erp_post_shipment_result",
            trigger_event="shipment_confirmed",
            sync_required=False,
            available_staging_tables=["canonical_shipments"],
        ),
    ]


def default_four_system_direct_links() -> list[IntegrationLinkSpec]:
    """Return the exact 3 pairwise A->B, A->C, A->D links (Direct Mesh without middleware DB)."""
    return [
        IntegrationLinkSpec(
            link_id="L1_a_to_b",
            label="A→B: 受注→出庫指示 (ApexOrder → NovaWMS)",
            direction_kind="fanout",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="system_b_wms",
            target_api_id="wms_create_outbound_order",
            trigger_event="order_confirmed",
            sync_required=True,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="L2_a_to_c",
            label="A→C: 受注→配送手配 (ApexOrder → CarrierDispatch TMS)",
            direction_kind="fanout",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="system_c_tms",
            target_api_id="tms_create_dispatch",
            trigger_event="order_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="L3_a_to_d",
            label="A→D: 受注→売上仕訳 (ApexOrder → FinLedger Billing)",
            direction_kind="fanout",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_customer", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="system_d_billing",
            target_api_id="fin_post_revenue_journal",
            trigger_event="order_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
    ]


def default_four_system_hub_links() -> list[IntegrationLinkSpec]:
    """Return Ingress (A->Hub) + 3 Outbox Fan-Out Egress (Hub->B, Hub->C, Hub->D) links."""
    return [
        IntegrationLinkSpec(
            link_id="H0_a_to_hub",
            label="Ingress: A → 中間DB (canonical_orders 正規化・変換表適用保存)",
            direction_kind="forward",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_customer", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="middleware_hub",
            target_api_id="staging_write:canonical_orders",
            trigger_event="order_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="H1_hub_to_b",
            label="Egress: 中間DB → B (NovaWMS 出庫指示配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_b_wms",
            target_api_id="wms_create_outbound_order",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
        IntegrationLinkSpec(
            link_id="H2_hub_to_c",
            label="Egress: 中間DB → C (CarrierDispatch TMS 配車配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_c_tms",
            target_api_id="tms_create_dispatch",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
        IntegrationLinkSpec(
            link_id="H3_hub_to_d",
            label="Egress: 中間DB → D (FinLedger BI/Billing 売上仕訳配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_d_billing",
            target_api_id="fin_post_revenue_journal",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
    ]


def default_four_system_hybrid_links() -> list[IntegrationLinkSpec]:
    """Return Hybrid topology: A->B direct sync + A->Hub->(C, D) Outbox fan-out."""
    return [
        IntegrationLinkSpec(
            link_id="L1_a_to_b",
            label="A→B (直結同期): 受注→出庫指示 (ApexOrder → NovaWMS)",
            direction_kind="forward",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="system_b_wms",
            target_api_id="wms_create_outbound_order",
            trigger_event="order_confirmed",
            sync_required=True,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="H0_a_to_hub",
            label="Ingress: A → 中間DB (canonical_orders 正規化保存)",
            direction_kind="forward",
            source_system_ids=["system_a_erp"],
            source_api_ids=["erp_get_order", "erp_get_customer", "erp_get_product", "erp_get_uom_conversion"],
            target_system_id="middleware_hub",
            target_api_id="staging_write:canonical_orders",
            trigger_event="order_confirmed",
            sync_required=False,
            available_staging_tables=[],
        ),
        IntegrationLinkSpec(
            link_id="H2_hub_to_c",
            label="Egress: 中間DB → C (CarrierDispatch TMS 配車配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_c_tms",
            target_api_id="tms_create_dispatch",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
        IntegrationLinkSpec(
            link_id="H3_hub_to_d",
            label="Egress: 中間DB → D (FinLedger BI/Billing 売上仕訳配信)",
            direction_kind="fanout",
            source_system_ids=["middleware_hub"],
            source_api_ids=["staging_db:canonical_orders"],
            target_system_id="system_d_billing",
            target_api_id="fin_post_revenue_journal",
            trigger_event="order_normalized",
            sync_required=False,
            available_staging_tables=["canonical_orders"],
        ),
    ]


def default_four_system_links() -> list[IntegrationLinkSpec]:
    """Alias returning the 3 pairwise A->B, A->C, A->D links."""
    return default_four_system_direct_links()


def compute_scaling_curve(systems_counts: tuple[int, ...] = (2, 3, 4, 6, 8)) -> list[ScalingPoint]:
    """Compute O(N^2) direct mesh vs O(N) Hub+Outbox interface scaling curve."""
    points: list[ScalingPoint] = []
    for n in systems_counts:
        mesh_edges = n * (n - 1)
        hub_edges = 2 * n
        mesh_cost = round(mesh_edges * 14.0, 1)
        hub_cost = round(30.0 + n * 10.5, 1)
        rec = "direct_mesh" if mesh_cost <= hub_cost else "canonical_hub_outbox"
        points.append(
            ScalingPoint(
                system_count=n,
                direct_mesh_edges=mesh_edges,
                hub_outbox_edges=hub_edges,
                direct_mesh_cost_hours=mesh_cost,
                hub_outbox_cost_hours=hub_cost,
                recommended_topology=rec,
            )
        )
    return points


def compare_topologies(
    systems: dict[str, SystemSpec],
    links: list[IntegrationLinkSpec],
    catalog: MiddlewareCatalog,
    *,
    hub_links: list[IntegrationLinkSpec] | None = None,
    hybrid_links: list[IntegrationLinkSpec] | None = None,
    months: int = 12,
    latency_limit_ms: int | None = None,
    verified_designs: set[str] | None = None,
    ruri: RuriProvider | RuriSnapshotProvider | None = None,
) -> MultiSystemDesignReport:
    """Compare Direct Mesh, Canonical Hub+Outbox, and Hybrid Hub topologies across shared systems."""
    systems_with_hub = dict(systems)
    systems_with_hub.setdefault(catalog.hub_id, catalog.to_hub_system_spec())
    eff_hub_links = hub_links if hub_links is not None else links
    eff_hybrid_links = hybrid_links if hybrid_links is not None else links

    direct = optimize_topology_cpsat(
        systems, links, catalog, topology="direct_mesh", allow_proposed_tables=False, allow_confirmations=True, ruri=ruri
    )
    hub_proto = optimize_topology_cpsat(
        systems_with_hub, eff_hub_links, catalog, topology="canonical_hub_outbox", allow_proposed_tables=True, allow_confirmations=True, ruri=ruri
    )
    hybrid = optimize_topology_cpsat(
        systems_with_hub, eff_hybrid_links, catalog, topology="hybrid_hub", allow_proposed_tables=True, allow_confirmations=True, ruri=ruri
    )
    strict_hub = optimize_topology_cpsat(
        systems_with_hub, eff_hub_links, catalog, topology="canonical_hub_outbox", allow_proposed_tables=False, allow_confirmations=False, ruri=ruri
    )

    results = [direct, hub_proto, hybrid]
    # Mark Pareto frontier over (required_coverage_pct ↑, change_resilience ↑, external_connections ↓, setup_cost_hours ↓)
    for i, r in enumerate(results):
        mi = r.metrics
        dominated = False
        for j, other in enumerate(results):
            if i == j:
                continue
            mj = other.metrics
            ge_all = (
                mj.required_coverage_pct >= mi.required_coverage_pct
                and mj.change_resilience >= mi.change_resilience
                and mj.external_connections <= mi.external_connections
                and mj.setup_cost_hours <= mi.setup_cost_hours
            )
            gt_any = (
                mj.required_coverage_pct > mi.required_coverage_pct
                or mj.change_resilience > mi.change_resilience
                or mj.external_connections < mi.external_connections
                or mj.setup_cost_hours < mi.setup_cost_hours
            )
            if ge_all and gt_any:
                dominated = True
                break
        r.metrics = r.metrics.model_copy(update={"pareto_optimal": not dominated})

    # Collect governance questions for proposed/unapproved conversion tables selected in hub_proto
    questions: list[dict[str, Any]] = []
    for tbl_usage in hub_proto.selected_tables:
        if tbl_usage.availability == "proposed_new" or not tbl_usage.approved:
            tbl = catalog.get_table(tbl_usage.table_id)
            questions.append(
                {
                    "table_id": tbl.table_id,
                    "table_name": tbl.name,
                    "owner": tbl.owner,
                    "used_by_links": tbl_usage.used_by_links,
                    "used_by_fields": tbl_usage.used_by_fields,
                    "question": f"変換テーブル '{tbl.name}' ({' + '.join(tbl.key_names)} -> {tbl.output_field_name}) の業務仕様を承認・新設してよいか。",
                    "setup_cost_hours": tbl.setup_cost_hours,
                }
            )

    options = []
    common = {f.field_id for l in direct.links for f in l.target_fields if f.required}
    for r in results:
        external = [l for l in r.links if l.target_system_id != catalog.hub_id]
        covered = {fid for l in external for fid in l.selected_mappings} & common
        reasons = []
        if covered != common or any(l.missing_required_fields for l in r.links):
            reasons.append("必須の連携が未充足")
        if any(l.confirmation_required_fields for l in r.links) or any(not t.approved for t in r.selected_tables):
            reasons.append("未承認の業務ルール・変換表")
        if r.solver_status != "OPTIMAL" or r.optimality_proof != "PROVEN_OPTIMAL":
            reasons.append("最適性未確認")
        if r.signature() not in (verified_designs or set()):
            reasons.append("設計の検証・確認待ち")
        options.append(
            {
                "id": r.topology,
                "label": r.metrics.label,
                "design_id": r.signature(),
                "setup": r.metrics.setup_cost_hours,
                "monthly": r.metrics.monthly_maintenance_hours,
                "latency_ms": r.metrics.estimated_e2e_latency_ms,
                "covered": len(covered),
                "required": len(common),
                "blockers": reasons,
            }
        )
    comparison = compare_costs(options, months, latency_limit_ms)
    best = comparison["recommended"]
    return MultiSystemDesignReport(
        topologies=results,
        strict_hub_result=strict_hub,
        scaling_curve=compute_scaling_curve(),
        recommended_topology=best[0] if len(best) == 1 else None,
        cost_comparison=comparison,
        ledger_questions=questions,
    )
