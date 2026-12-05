"""API specification evolution analyzer and minimal-change re-optimization."""

from __future__ import annotations

from typing import Literal

from ortools.graph.python import min_cost_flow
from pydantic import Field

from .optimizer import OptimizationResult, OptimizationWeights, optimize_mapping_cpsat
from .retrieval import levenshtein_similarity, normalize_identifier, tokenize_for_bm25
from .schema import FieldSpec, IntegrationModel, SystemSpec
from .synthesis import MappingCandidate

ChangeKind = Literal[
    "field_renamed",
    "field_deleted",
    "required_field_added",
    "data_type_changed",
    "precision_changed",
    "unit_changed",
    "code_system_changed",
    "api_deprecated",
    "structure_changed",
    "meaning_changed",
]


class SpecChangeItem(IntegrationModel):
    change_kind: ChangeKind
    api_id: str
    old_path: str | None = None
    new_path: str | None = None
    detail: str
    severity: Literal["breaking", "warning", "non_breaking"]
    affected_mapping_targets: list[str] = Field(default_factory=list)
    reverification_needed: list[str] = Field(default_factory=list)


class EvolutionReport(IntegrationModel):
    old_version: str
    new_version: str
    changes: list[SpecChangeItem]
    affected_interfaces: list[str]
    affected_mappings: list[str]
    invalidated_dsl_targets: list[str]
    unaffected_mappings: list[str]
    newly_needed_apis: list[str]
    reverify_constraints: list[str]
    reoptimized_status: str
    preserved_mapping_count: int
    repaired_mappings: dict[str, MappingCandidate] = Field(default_factory=dict)


def analyze_spec_evolution(
    old_system: SystemSpec,
    new_system: SystemSpec,
    target_api_id: str,
    previous_opt: OptimizationResult,
    new_candidates: list[MappingCandidate],
    *,
    weights: OptimizationWeights | None = None,
) -> EvolutionReport:
    """Detect all 10 API spec change types and compute minimal-change repaired design."""
    changes: list[SpecChangeItem] = []
    affected_ifs: set[str] = set()
    affected_targets: set[str] = set()
    invalidated_dsl: set[str] = set()
    reverify_constraints: set[str] = set()

    old_apis = {a.api_id: a for a in old_system.apis}
    new_apis = {a.api_id: a for a in new_system.apis}

    # 1. API deprecation / removal
    for api_id, old_api in old_apis.items():
        new_api = new_apis.get(api_id)
        if new_api is None:
            changes.append(
                SpecChangeItem(
                    change_kind="api_deprecated",
                    api_id=api_id,
                    detail=f"API {api_id} が新バージョンで廃止されました",
                    severity="breaking",
                )
            )
            affected_ifs.add(api_id)
        elif new_api.deprecated and not old_api.deprecated:
            changes.append(
                SpecChangeItem(
                    change_kind="api_deprecated",
                    api_id=api_id,
                    detail=f"API {api_id} ({new_api.path}) が非推奨(deprecated)になりました",
                    severity="warning",
                )
            )
            affected_ifs.add(api_id)

    # 2. Unit changes across auxiliary master APIs (e.g., wms_lookup_sku unit_weight_g -> unit_weight_kg)
    for api_id, new_api in new_apis.items():
        if api_id == target_api_id or api_id not in old_apis:
            continue
        old_api = old_apis[api_id]
        old_resp = {f.name: f for f in old_api.response_fields}
        new_resp = {f.name: f for f in new_api.response_fields}
        for name, old_f in old_resp.items():
            if name not in new_resp and old_f.unit:
                # Look for renamed unit field on same API
                cand_new = next((nf for nf in new_resp.values() if nf.unit and nf.unit != old_f.unit), None)
                if cand_new is not None:
                    changes.append(
                        SpecChangeItem(
                            change_kind="unit_changed",
                            api_id=api_id,
                            old_path=old_f.json_path,
                            new_path=cand_new.json_path,
                            detail=f"単位変更: {old_f.name}({old_f.unit}) -> {cand_new.name}({cand_new.unit})",
                            severity="breaking",
                            reverification_needed=["unit_conservation"],
                        )
                    )
                    affected_ifs.add(api_id)
                    reverify_constraints.add("unit_conservation")

    # 3. Target API field-level diff
    old_tgt = old_system.get_api(target_api_id)
    new_tgt = new_system.get_api(target_api_id)
    old_by_path = {f.json_path: f for f in old_tgt.request_fields}
    new_by_path = {f.json_path: f for f in new_tgt.request_fields}
    old_by_name = {f.name: f for f in old_tgt.request_fields}
    new_by_name = {f.name: f for f in new_tgt.request_fields}

    matched_new_paths: set[str] = set()
    unmatched_old: list[FieldSpec] = []
    for old_path, old_f in old_by_path.items():
        if old_path in new_by_path:
            new_f = new_by_path[old_path]
            matched_new_paths.add(old_path)
            t_id = old_f.field_id
            if old_f.data_type != new_f.data_type:
                changes.append(
                    SpecChangeItem(
                        change_kind="data_type_changed",
                        api_id=target_api_id,
                        old_path=old_path,
                        new_path=old_path,
                        detail=f"データ型変更: {old_f.name} ({old_f.data_type} -> {new_f.data_type})",
                        severity="breaking",
                        affected_mapping_targets=[t_id],
                        reverification_needed=["type_compatibility"],
                    )
                )
                affected_targets.add(t_id)
                invalidated_dsl.add(t_id)
                reverify_constraints.add("type_compatibility")
            if old_f.scale != new_f.scale:
                changes.append(
                    SpecChangeItem(
                        change_kind="precision_changed",
                        api_id=target_api_id,
                        old_path=old_path,
                        new_path=old_path,
                        detail=f"数値精度変更: {old_f.name} (scale {old_f.scale} -> {new_f.scale})",
                        severity="breaking",
                        affected_mapping_targets=[t_id],
                        reverification_needed=["monetary_conservation", "reversibility_no_loss"],
                    )
                )
                affected_targets.add(t_id)
                invalidated_dsl.add(t_id)
                reverify_constraints.add("monetary_conservation")
            if old_f.unit != new_f.unit:
                changes.append(
                    SpecChangeItem(
                        change_kind="unit_changed",
                        api_id=target_api_id,
                        old_path=old_path,
                        new_path=old_path,
                        detail=f"単位変更: {old_f.name} ({old_f.unit} -> {new_f.unit})",
                        severity="breaking",
                        affected_mapping_targets=[t_id],
                        reverification_needed=["unit_conservation"],
                    )
                )
                affected_targets.add(t_id)
                invalidated_dsl.add(t_id)
                reverify_constraints.add("unit_conservation")
            if old_f.enum_values != new_f.enum_values:
                changes.append(
                    SpecChangeItem(
                        change_kind="code_system_changed",
                        api_id=target_api_id,
                        old_path=old_path,
                        new_path=old_path,
                        detail=f"コード体系変更: {old_f.name} ({old_f.enum_values} -> {new_f.enum_values})",
                        severity="breaking",
                        affected_mapping_targets=[t_id],
                        reverification_needed=["enum_closure"],
                    )
                )
                affected_targets.add(t_id)
                invalidated_dsl.add(t_id)
                reverify_constraints.add("enum_closure")
            if old_f.lifecycle_stage != new_f.lifecycle_stage or old_f.semantic_role != new_f.semantic_role:
                changes.append(
                    SpecChangeItem(
                        change_kind="meaning_changed",
                        api_id=target_api_id,
                        old_path=old_path,
                        new_path=old_path,
                        detail=f"業務上の意味変更: {old_f.name} ({old_f.lifecycle_stage} -> {new_f.lifecycle_stage})",
                        severity="breaking",
                        affected_mapping_targets=[t_id],
                        reverification_needed=["lifecycle_consistency"],
                    )
                )
                affected_targets.add(t_id)
                invalidated_dsl.add(t_id)
                reverify_constraints.add("lifecycle_consistency")
        else:
            unmatched_old.append(old_f)

    # Generic bipartite matching between unmatched old fields and unmatched new fields
    unmatched_new = [nf for np, nf in new_by_path.items() if np not in matched_new_paths]
    matched_old_indices: set[int] = set()
    if unmatched_old and unmatched_new:
        flow = min_cost_flow.SimpleMinCostFlow()
        origin, sink = 0, 1
        old_off = 2
        new_off = 2 + len(unmatched_old)
        flow.add_arc_with_capacity_and_unit_cost(origin, sink, len(unmatched_old), 0)
        for i in range(len(unmatched_old)):
            flow.add_arc_with_capacity_and_unit_cost(origin, old_off + i, 1, 0)
        for j in range(len(unmatched_new)):
            flow.add_arc_with_capacity_and_unit_cost(new_off + j, sink, 1, 0)

        pair_scores: dict[tuple[int, int], int] = {}
        for i, of in enumerate(unmatched_old):
            o_toks = set(tokenize_for_bm25(f"{of.name} {of.ja_definition} {of.en_definition}"))
            o_norm = "_".join(normalize_identifier(of.name))
            for j, nf in enumerate(unmatched_new):
                if of.data_type != nf.data_type or bool(of.parent_array_path) != bool(nf.parent_array_path):
                    continue
                n_toks = set(tokenize_for_bm25(f"{nf.name} {nf.ja_definition} {nf.en_definition}"))
                n_norm = "_".join(normalize_identifier(nf.name))
                jaccard = len(o_toks & n_toks) / max(1, len(o_toks | n_toks))
                edit = levenshtein_similarity(o_norm, n_norm)
                role_bonus = 0.45 if (of.semantic_role and of.semantic_role == nf.semantic_role) else 0.0
                tz_bonus = 0.2 if (of.data_type == "datetime" and of.timezone == nf.timezone) else 0.0
                sim = jaccard + 0.4 * edit + role_bonus + tz_bonus
                if sim >= 0.35:
                    w_int = round(sim * 1000)
                    pair_scores[(i, j)] = w_int
                    flow.add_arc_with_capacity_and_unit_cost(old_off + i, new_off + j, 1, -w_int)

        flow.set_node_supply(origin, len(unmatched_old))
        flow.set_node_supply(sink, -len(unmatched_old))
        if flow.solve() == flow.OPTIMAL:
            for arc in range(flow.num_arcs()):
                if flow.flow(arc) > 0:
                    tail, head = flow.tail(arc), flow.head(arc)
                    if old_off <= tail < new_off and new_off <= head < new_off + len(unmatched_new):
                        oi, nj = tail - old_off, head - new_off
                        old_f, new_f = unmatched_old[oi], unmatched_new[nj]
                        matched_old_indices.add(oi)
                        matched_new_paths.add(new_f.json_path)
                        old_parent = old_f.json_path.rsplit(".", 1)[0]
                        new_parent = new_f.json_path.rsplit(".", 1)[0]
                        if old_f.lifecycle_stage != new_f.lifecycle_stage or (
                            old_f.semantic_role and new_f.semantic_role and old_f.semantic_role != new_f.semantic_role
                        ):
                            kind: ChangeKind = "meaning_changed"
                            detail = f"業務上の意味変更: {old_f.json_path} ({old_f.lifecycle_stage}) -> {new_f.json_path} ({new_f.lifecycle_stage})"
                            reverify = ["lifecycle_consistency"]
                            reverify_constraints.add("lifecycle_consistency")
                        elif old_parent != new_parent:
                            kind = "structure_changed"
                            detail = f"オブジェクト構造変更: {old_f.json_path} -> {new_f.json_path}"
                            reverify = []
                        else:
                            kind = "field_renamed"
                            detail = f"フィールド名変更: {old_f.json_path} -> {new_f.json_path}"
                            reverify = []
                        changes.append(
                            SpecChangeItem(
                                change_kind=kind,
                                api_id=target_api_id,
                                old_path=old_f.json_path,
                                new_path=new_f.json_path,
                                detail=detail,
                                severity="breaking",
                                affected_mapping_targets=[old_f.field_id],
                                reverification_needed=reverify,
                            )
                        )
                        affected_targets.add(old_f.field_id)
                        invalidated_dsl.add(old_f.field_id)

    for oi, old_f in enumerate(unmatched_old):
        if oi in matched_old_indices:
            continue
        changes.append(
            SpecChangeItem(
                change_kind="field_deleted",
                api_id=target_api_id,
                old_path=old_f.json_path,
                detail=f"フィールド削除: {old_f.json_path}",
                severity="breaking" if old_f.required else "warning",
                affected_mapping_targets=[old_f.field_id],
            )
        )
        affected_targets.add(old_f.field_id)
        invalidated_dsl.add(old_f.field_id)

    for new_path, new_f in new_by_path.items():
        if new_path in matched_new_paths or new_path in old_by_path:
            continue
        if new_f.required and new_f.name not in old_by_name:
            changes.append(
                SpecChangeItem(
                    change_kind="required_field_added",
                    api_id=target_api_id,
                    new_path=new_path,
                    detail=f"必須フィールド追加: {new_path} ({new_f.ja_definition})",
                    severity="breaking",
                    affected_mapping_targets=[new_f.field_id],
                    reverification_needed=["required_field_presence"],
                )
            )
            affected_targets.add(new_f.field_id)
            reverify_constraints.add("required_field_presence")

    if changes:
        affected_ifs.add(target_api_id)

    # Minimal-change re-optimization preserving unaffected mappings
    prev_ids = set(previous_opt.selected_candidate_ids)
    new_api_index = {a.api_id: a for a in [*old_system.apis, *new_system.apis]}
    reopt = optimize_mapping_cpsat(
        new_tgt.request_fields,
        new_candidates,
        new_api_index,
        weights=weights,
        previous_selection=prev_ids,
        stability_bonus=500,
    )

    unaffected = [
        old_f.field_id
        for old_f in old_tgt.request_fields
        if old_f.field_id not in affected_targets and old_f.field_id in previous_opt.selected_mappings
    ]
    preserved_count = sum(
        1
        for nf in new_tgt.request_fields
        if nf.json_path in old_by_path
        and old_by_path[nf.json_path].field_id not in affected_targets
        and nf.field_id in reopt.selected_mappings
    )
    newly_needed = sorted(set(reopt.used_apis) - set(previous_opt.used_apis))

    return EvolutionReport(
        old_version=old_system.version,
        new_version=new_system.version,
        changes=changes,
        affected_interfaces=sorted(affected_ifs),
        affected_mappings=sorted(affected_targets),
        invalidated_dsl_targets=sorted(invalidated_dsl),
        unaffected_mappings=sorted(unaffected),
        newly_needed_apis=newly_needed,
        reverify_constraints=sorted(reverify_constraints),
        reoptimized_status=reopt.status,
        preserved_mapping_count=preserved_count,
        repaired_mappings=reopt.selected_mappings,
    )
