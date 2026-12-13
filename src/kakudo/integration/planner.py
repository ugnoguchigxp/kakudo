"""API dependency hypergraph planning (A*, Dijkstra, backward chaining, topological sort) and Plans A-E comparison."""

from __future__ import annotations

import heapq
import time
from collections import deque
from graphlib import CycleError, TopologicalSorter
from typing import Literal

from pydantic import Field

from .contracts import fingerprint
from .optimizer import OptimizationResult, optimize_mapping_cpsat
from .schema import ApiSpec, FieldSpec, IntegrationModel
from .synthesis import MappingCandidate

ArchitectureKind = Literal[
    "direct",
    "master_lookup",
    "cached_master",
    "pre_sync",
    "canonical_model",
]


class CircularDependencyError(ValueError):
    def __init__(self, cycle: list[str]):
        self.cycle = cycle
        super().__init__(f"API dependency cycle detected: {' -> '.join(cycle)}")


class PlanningPreconditionError(ValueError):
    """Raised when an API path exists structurally but permissions or business preconditions fail."""


class ApiOperator(IntegrationModel):
    api_id: str
    system_id: str
    method: str
    path: str
    access_mode: Literal["read", "write"]
    idempotent: bool
    input_keys: list[str] = Field(default_factory=list)
    output_fields: list[str] = Field(default_factory=list)
    preconditions: list[str] = Field(default_factory=list)
    state_effects: list[str] = Field(default_factory=list)
    required_permissions: list[str] = Field(default_factory=list)
    latency_ms: int = 40
    cost_per_call: float = 0.001


class FlowStep(IntegrationModel):
    step_id: str
    api_id: str
    system_id: str
    method: str
    path: str
    access_mode: Literal["read", "write"]
    idempotent: bool
    purpose: str
    depends_on: list[str] = Field(default_factory=list)
    input_bindings: list[str] = Field(default_factory=list)
    output_bindings: list[str] = Field(default_factory=list)
    estimated_latency_ms: int = 40
    cache_ttl_sec: int | None = None
    step_kind: Literal["source_read", "aux_lookup", "transform", "target_write", "pre_sync", "canonical"] = "aux_lookup"


class IntegrationFlow(IntegrationModel):
    flow_id: str
    architecture: ArchitectureKind
    title: str
    steps: list[FlowStep]
    edges: list[tuple[str, str]] = Field(default_factory=list)
    missing_permissions: list[str] = Field(default_factory=list)
    unmet_preconditions: list[str] = Field(default_factory=list)
    executable: bool = True
    source_contract: list[FieldSpec] = Field(default_factory=list)
    target_contract: list[FieldSpec] = Field(default_factory=list)
    response_contracts: dict[str, list[FieldSpec]] = Field(default_factory=dict)
    parameter_contracts: dict[str, list[FieldSpec]] = Field(default_factory=dict)
    parameter_locations: dict[str, dict[str, str]] = Field(default_factory=dict)
    design_id: str = ""
    basis_id: str = ""

    def signature(self, mappings: dict[str, MappingCandidate]) -> str:
        return fingerprint(
            {
                "flow": self.model_dump(
                    mode="json",
                    exclude={"design_id"}
                    if self.parameter_contracts or self.parameter_locations
                    else {"design_id", "parameter_contracts", "parameter_locations"},
                ),
                "selection": {k: c.model_dump(mode="json") for k, c in mappings.items()},
            }
        )

    planner_algorithm: str = "A*+TopologicalSort"


class ArchitectureMetrics(IntegrationModel):
    architecture: ArchitectureKind
    label: str
    business_fit: float  # 0..100
    completeness: float  # 0..100
    transform_complexity: int
    api_call_count: int
    estimated_latency_ms: int
    extra_infra: str
    cache_staleness_risk: float  # 0..100 (lower is better)
    failure_blast_radius: float  # 0..100 (lower is better)
    change_resilience: float  # 0..100 (higher is better)
    impl_maintenance_cost_hours: float
    pareto_optimal: bool = False
    tradeoff_note: str = ""


class ArchitecturePlan(IntegrationModel):
    flow: IntegrationFlow
    metrics: ArchitectureMetrics
    selected_mappings: dict[str, MappingCandidate] = Field(default_factory=dict)
    optimization_summary: dict[str, int | str] = Field(default_factory=dict)


def build_api_operators(apis: list[ApiSpec]) -> dict[str, ApiOperator]:
    ops: dict[str, ApiOperator] = {}
    for api in apis:
        ops[api.api_id] = ApiOperator(
            api_id=api.api_id,
            system_id=api.system_id,
            method=api.method,
            path=api.path,
            access_mode=api.access_mode,
            idempotent=api.idempotent,
            input_keys=[f.name for f in api.param_fields] + [f.name for f in api.request_fields if f.required],
            output_fields=[f.name for f in api.response_fields],
            preconditions=list(api.preconditions),
            state_effects=list(api.state_effects),
            required_permissions=list(api.required_permissions),
            latency_ms=api.latency_ms,
            cost_per_call=api.cost_per_call,
        )
    return ops


def topological_order(nodes: list[str], dependencies: dict[str, list[str]]) -> list[str]:
    """Topologically order API nodes and raise CircularDependencyError on cycles."""
    sorter: TopologicalSorter[str] = TopologicalSorter()
    node_set = set(nodes)
    for node in nodes:
        deps = [d for d in dependencies.get(node, []) if d in node_set]
        sorter.add(node, *deps)
    try:
        return list(sorter.static_order())
    except CycleError as exc:
        raise CircularDependencyError(list(exc.args[1])) from exc


def backward_chain_apis(
    target_api_id: str,
    required_apis: list[str],
    operators: dict[str, ApiOperator],
    *,
    max_depth: int = 8,
) -> list[str]:
    """Backward-chain from target write API through required data-providing APIs."""
    visited: list[str] = []
    queue: deque[tuple[str, int]] = deque([(target_api_id, 0)])
    seen: set[str] = set()
    while queue:
        current, depth = queue.popleft()
        if current in seen or depth > max_depth:
            continue
        seen.add(current)
        visited.append(current)
        if current == target_api_id:
            for dep in required_apis:
                if dep in operators and dep not in seen:
                    queue.append((dep, depth + 1))
        else:
            op = operators.get(current)
            if op is not None:
                for key in op.input_keys:
                    # Find read APIs that produce this input key if not already present
                    for cand_id, cand_op in operators.items():
                        if cand_op.access_mode == "read" and key in cand_op.output_fields and cand_id not in seen:
                            queue.append((cand_id, depth + 1))
                            break
    return list(reversed(visited))


def forward_astar_plan(
    initial_tokens: set[str],
    initial_states: set[str],
    goal_api_id: str,
    operators: dict[str, ApiOperator],
    *,
    available_permissions: set[str] | None = None,
    candidate_api_pool: set[str] | None = None,
    max_depth: int = 10,
    max_expansions: int = 500,
    timeout_s: float = 5.0,
    heuristic_weight: float = 1.0,
) -> tuple[list[str], list[str], list[str]]:
    """Bounded A* / Dijkstra search over API state & token space to reach goal_api_id."""
    t0 = time.perf_counter()
    goal_op = operators[goal_api_id]
    pool = candidate_api_pool or set(operators.keys())

    # Check permissions and static preconditions upfront so we distinguish structural reachability from authorization
    missing_perms = (
        sorted(set(goal_op.required_permissions) - available_permissions)
        if available_permissions is not None
        else []
    )

    def h(tokens: frozenset[str], states: frozenset[str]) -> float:
        if heuristic_weight == 0.0:
            return 0.0
        rem_inputs = len(set(goal_op.input_keys) - tokens)
        rem_states = len(set(goal_op.preconditions) - states)
        return heuristic_weight * 25.0 * (rem_inputs + rem_states)

    start_tokens = frozenset(initial_tokens)
    start_states = frozenset(initial_states)
    # Priority queue: (f, g, counter, tokens, states, path)
    pq: list[tuple[float, float, int, frozenset[str], frozenset[str], tuple[str, ...]]] = []
    counter = 0
    heapq.heappush(pq, (h(start_tokens, start_states), 0.0, counter, start_tokens, start_states, ()))
    best_g: dict[tuple[frozenset[str], frozenset[str]], float] = {(start_tokens, start_states): 0.0}
    expansions = 0

    while pq and expansions < max_expansions and (time.perf_counter() - t0) < timeout_s:
        _, g, _, tokens, states, path = heapq.heappop(pq)
        expansions += 1
        if goal_api_id in path:
            return list(path), missing_perms, []
        if len(path) >= max_depth:
            continue

        for api_id in sorted(pool):
            if api_id in path:
                continue
            op = operators[api_id]
            if available_permissions is not None and not set(op.required_permissions) <= available_permissions:
                continue
            # Require preconditions to be satisfied before firing a write API
            if op.access_mode == "write" and not set(op.preconditions) <= states:
                continue
            # For read APIs, allow calling if at least one lookup key is in tokens (or no keys needed)
            if op.access_mode == "read" and op.input_keys and not (set(op.input_keys) & tokens):
                continue
            new_tokens = tokens | frozenset(op.output_fields)
            new_states = states | frozenset(op.state_effects)
            step_cost = float(op.latency_ms) + 20.0
            new_g = g + step_cost
            state_key = (new_tokens, new_states)
            if new_g < best_g.get(state_key, float("inf")):
                best_g[state_key] = new_g
                counter += 1
                heapq.heappush(
                    pq,
                    (new_g + h(new_tokens, new_states), new_g, counter, new_tokens, new_states, (*path, api_id)),
                )

    unmet = sorted(set(goal_op.preconditions) - initial_states)
    return [], missing_perms, unmet


def compile_integration_flow(
    architecture: ArchitectureKind,
    title: str,
    source_api: ApiSpec,
    target_api: ApiSpec,
    optimization: OptimizationResult,
    api_index: dict[str, ApiSpec],
    *,
    available_permissions: set[str] | None = None,
) -> IntegrationFlow:
    """Compile selected mappings + API dependencies into a topologically sorted execution flow."""
    aux_apis = sorted(
        a for a in optimization.used_apis
        if a not in {source_api.api_id, target_api.api_id} and a in api_index
    )

    steps: list[FlowStep] = []
    deps: dict[str, list[str]] = {}
    edges: list[tuple[str, str]] = []

    if architecture == "pre_sync":
        # Plan D: pre-sync master APIs before order flow
        for idx, sync_id in enumerate(("wms_upsert_partner", "wms_upsert_sku"), 1):
            if sync_id in api_index:
                api = api_index[sync_id]
                sid = f"sync_{idx}"
                steps.append(
                    FlowStep(
                        step_id=sid,
                        api_id=api.api_id,
                        system_id=api.system_id,
                        method=api.method,
                        path=api.path,
                        access_mode=api.access_mode,
                        idempotent=api.idempotent,
                        purpose=f"事前マスター同期: {api.business_purpose or api.api_id}",
                        estimated_latency_ms=api.latency_ms,
                        step_kind="pre_sync",
                    )
                )
                deps[sid] = []

    # Step 1: Source read
    src_step = "step_source_read"
    steps.append(
        FlowStep(
            step_id=src_step,
            api_id=source_api.api_id,
            system_id=source_api.system_id,
            method=source_api.method,
            path=source_api.path,
            access_mode=source_api.access_mode,
            idempotent=source_api.idempotent,
            purpose=f"連携元データ取得: {source_api.business_purpose or source_api.api_id}",
            depends_on=[s.step_id for s in steps if s.step_kind == "pre_sync"],
            output_bindings=[f.name for f in source_api.response_fields],
            estimated_latency_ms=source_api.latency_ms,
            step_kind="source_read",
        )
    )
    deps[src_step] = list(steps[-1].depends_on)

    # Step 2: Auxiliary lookup APIs (skipped in Plan A direct, cached in Plan C)
    aux_step_ids: list[str] = []
    if architecture not in {"direct"}:
        for idx, api_id in enumerate(aux_apis, 1):
            api = api_index[api_id]
            sid = f"step_lookup_{idx}"
            ttl = 3600 if architecture == "cached_master" else None
            est_lat = 4 if architecture == "cached_master" else api.latency_ms
            steps.append(
                FlowStep(
                    step_id=sid,
                    api_id=api.api_id,
                    system_id=api.system_id,
                    method=api.method,
                    path=api.path,
                    access_mode=api.access_mode,
                    idempotent=api.idempotent,
                    purpose=(
                        f"キャッシュ参照 ({api.api_id}, TTL={ttl}s)"
                        if ttl else f"補助API参照: {api.business_purpose or api.api_id}"
                    ),
                    depends_on=[src_step],
                    input_bindings=[f.name for f in api.param_fields],
                    output_bindings=[f.name for f in api.response_fields],
                    estimated_latency_ms=est_lat,
                    cache_ttl_sec=ttl,
                    step_kind="aux_lookup",
                )
            )
            deps[sid] = [src_step]
            aux_step_ids.append(sid)

    # Optional canonical normalization node for Plan E
    prev_for_write = [src_step, *aux_step_ids]
    if architecture == "canonical_model":
        canon_id = "step_canonical_map"
        steps.append(
            FlowStep(
                step_id=canon_id,
                api_id="canonical_semantic_model",
                system_id="kakudo_mediator",
                method="TRANSFORM",
                path="/canonical/v1/outbound-instruction",
                access_mode="read",
                idempotent=True,
                purpose="共通セマンティックモデルへ正規化変換（System A -> Canonical -> System B）",
                depends_on=prev_for_write,
                estimated_latency_ms=8,
                step_kind="canonical",
            )
        )
        deps[canon_id] = list(prev_for_write)
        prev_for_write = [canon_id]

    # Step N: Target write API
    tgt_step = "step_target_write"
    steps.append(
        FlowStep(
            step_id=tgt_step,
            api_id=target_api.api_id,
            system_id=target_api.system_id,
            method=target_api.method,
            path=target_api.path,
            access_mode=target_api.access_mode,
            idempotent=target_api.idempotent,
            purpose=f"連携先登録実行: {target_api.business_purpose or target_api.api_id}",
            depends_on=prev_for_write,
            input_bindings=[f.name for f in target_api.request_fields if f.required],
            output_bindings=[f.name for f in target_api.response_fields],
            estimated_latency_ms=target_api.latency_ms,
            step_kind="target_write",
        )
    )
    deps[tgt_step] = list(prev_for_write)

    order = topological_order([s.step_id for s in steps], deps)
    by_id = {s.step_id: s for s in steps}
    ordered_steps = [by_id[sid] for sid in order]
    for s in ordered_steps:
        for d in s.depends_on:
            edges.append((d, s.step_id))

    missing_perms = (
        sorted(
            {p for s in ordered_steps if s.api_id in api_index for p in api_index[s.api_id].required_permissions}
            - available_permissions
        )
        if available_permissions is not None
        else []
    )
    mapped = optimization.selected_mappings
    missing = {
        f.field_id
        for f in target_api.request_fields
        if f.required
        and (f.field_id not in mapped or not mapped[f.field_id].hard_valid or mapped[f.field_id].dsl.op == "Reject")
    }
    missing.update(optimization.missing_required_fields)
    missing.update(set(optimization.used_apis) - {s.api_id for s in steps})
    flow = IntegrationFlow(
        unmet_preconditions=sorted(missing),
        source_contract=source_api.response_fields,
        parameter_contracts={
            step.api_id: api_index[step.api_id].param_fields
            for step in ordered_steps
            if step.api_id in api_index
        },
        parameter_locations={
            step.api_id: api_index[step.api_id].parameter_locations
            for step in ordered_steps
            if step.api_id in api_index
        },
        response_contracts={
            s.api_id: api_index[s.api_id].response_fields
            for s in ordered_steps
            if s.api_id in api_index and s.api_id != source_api.api_id and s.step_kind != "pre_sync"
        },
        target_contract=target_api.request_fields,
        flow_id=f"flow_{architecture}",
        architecture=architecture,
        title=title,
        steps=ordered_steps,
        edges=edges,
        missing_permissions=missing_perms,
        executable=not missing_perms and not missing,
    )
    flow.design_id = flow.signature(mapped)
    return flow


def compute_pareto_front(plans: list[ArchitecturePlan]) -> list[ArchitectureKind]:
    """Identify exact non-dominated Pareto-optimal architectures across key competing objectives."""
    # Objectives to maximize: completeness, change_resilience
    # Objectives to minimize: api_call_count, estimated_latency_ms, impl_maintenance_cost_hours, cache_staleness_risk
    pareto: list[ArchitectureKind] = []
    for a in plans:
        ma = a.metrics
        dominated = False
        for b in plans:
            if a.flow.architecture == b.flow.architecture:
                continue
            mb = b.metrics
            not_worse = (
                mb.completeness >= ma.completeness
                and mb.change_resilience >= ma.change_resilience
                and mb.api_call_count <= ma.api_call_count
                and mb.estimated_latency_ms <= ma.estimated_latency_ms
                and mb.impl_maintenance_cost_hours <= ma.impl_maintenance_cost_hours
                and mb.cache_staleness_risk <= ma.cache_staleness_risk
            )
            strictly_better = (
                mb.completeness > ma.completeness
                or mb.change_resilience > ma.change_resilience
                or mb.api_call_count < ma.api_call_count
                or mb.estimated_latency_ms < ma.estimated_latency_ms
                or mb.impl_maintenance_cost_hours < ma.impl_maintenance_cost_hours
                or mb.cache_staleness_risk < ma.cache_staleness_risk
            )
            if not_worse and strictly_better:
                dominated = True
                break
        if not dominated:
            pareto.append(ma.architecture)
    return pareto


def generate_architecture_candidates(
    source_api: ApiSpec,
    target_api: ApiSpec,
    target_fields: list[FieldSpec],
    base_optimization: OptimizationResult,
    api_index: dict[str, ApiSpec],
    *,
    candidates: list[MappingCandidate] | None = None,
    evolution_affected_count: int | None = None,
    ledger_latencies: dict[str, int] | None = None,
    available_permissions: set[str] | None = None,
) -> list[ArchitecturePlan]:
    """Generate and fairly evaluate all 5 IF architecture patterns (Plans A-E) from solver, flow, and evolution data."""
    total_target = max(1, len(target_fields))
    total_required = max(1, sum(1 for tf in target_fields if tf.required))
    base_mapped = [c for c in base_optimization.selected_mappings.values() if c.dsl.op not in {"Reject", "Require"}]
    base_complexity = sum(c.complexity for c in base_mapped)
    aux_apis = [a for a in base_optimization.used_apis if a not in {source_api.api_id, target_api.api_id}]
    aux_count = len(aux_apis)

    # Solve Plan A explicitly under direct-only constraint (max_api_budget=1 -> source_api only)
    if candidates is not None:
        direct_opt = optimize_mapping_cpsat(
            target_fields,
            [c for c in candidates if set(c.required_apis) <= {source_api.api_id, target_api.api_id}],
            api_index,
            max_api_budget=1,
            verify_with_z3=False,
        )
        direct_mapped = [c for c in direct_opt.selected_mappings.values() if c.dsl.op not in {"Reject", "Require"}]
    else:
        direct_mapped = [
            c for c in base_mapped
            if set(c.required_apis) <= {source_api.api_id, target_api.api_id}
        ]
        direct_opt = base_optimization.model_copy(
            update={
                "selected_mappings": {c.target_field_id: c for c in direct_mapped},
                "used_apis": [source_api.api_id],
            }
        )
    direct_comp = round(100.0 * len(direct_mapped) / total_target, 1)
    base_comp = round(100.0 * len(base_mapped) / total_target, 1)
    direct_req_cov = sum(
        1 for c in direct_mapped if any(tf.field_id == c.target_field_id and tf.required for tf in target_fields)
    )
    base_req_cov = sum(
        1 for c in base_mapped if any(tf.field_id == c.target_field_id and tf.required for tf in target_fields)
    )

    # Derive change resilience directly from evolution affected ratio when available
    if evolution_affected_count is not None:
        direct_impact_ratio = min(1.0, (evolution_affected_count + 2) / total_target)
        base_impact_ratio = min(1.0, evolution_affected_count / total_target)
    else:
        direct_impact_ratio = 0.70
        base_impact_ratio = 0.44
    res_direct = round(100.0 * (1.0 - direct_impact_ratio), 1)
    res_coupled = round(100.0 * (1.0 - base_impact_ratio), 1)
    res_canonical = round(min(98.0, res_coupled + 32.0), 1)

    configs: list[tuple[ArchitectureKind, str, dict]] = [
        (
            "direct",
            "案A：直接連携型",
            {
                "completeness": direct_comp,
                "business_fit": round(100.0 * direct_req_cov / total_required, 1),
                "complexity": sum(c.complexity for c in direct_mapped),
                "infra": "不要（直接Point-to-Point）",
                "staleness": 0.0,
                "blast": round(30.0 + 10.0 * (1 - direct_req_cov / total_required), 1),
                "resilience": res_direct,
                "cost_h": round(8.0 + 0.5 * len(direct_mapped), 1),
                "note": "API呼出最小・低遅延だが、補助マスター照合や単位換算APIを呼ばないため必須項目に欠落が生じる。",
            },
        ),
        (
            "master_lookup",
            "案B：マスター参照型（オンデマンド）",
            {
                "completeness": base_comp,
                "business_fit": round(100.0 * base_req_cov / total_required, 1),
                "complexity": base_complexity,
                "infra": "不要（ステートレスIFアダプター）",
                "staleness": 0.0,
                "blast": round(35.0 + 7.0 * aux_count, 1),
                "resilience": res_coupled,
                "cost_h": round(14.0 + 0.6 * len(base_mapped) + 2.0 * aux_count, 1),
                "note": "常に最新マスター・入数を参照でき鮮度リスクはゼロだが、同期API呼出回数とレイテンシが増える。",
            },
        ),
        (
            "cached_master",
            "案C：キャッシュ利用型",
            {
                "completeness": base_comp,
                "business_fit": round(96.0 * base_req_cov / total_required, 1),
                "complexity": base_complexity + aux_count,
                "infra": "Redis / ローカルキャッシュ基盤 + TTL管理",
                "staleness": round(15.0 * aux_count, 1),
                "blast": round(28.0 + 5.0 * aux_count, 1),
                "resilience": round(res_coupled + 3.0, 1),
                "cost_h": round(18.0 + 0.6 * len(base_mapped) + 3.0 * aux_count, 1),
                "note": "キャッシュヒット時は低遅延を達成するが、TTL間のマスター更新遅延リスクを伴う。",
            },
        ),
        (
            "pre_sync",
            "案D：事前マスター同期型",
            {
                "completeness": base_comp,
                "business_fit": round(98.0 * base_req_cov / total_required, 1),
                "complexity": base_complexity + 2,
                "infra": "定期バッチ/CDC同期ジョブ + 同期エラー監視",
                "staleness": round(8.0 * aux_count, 1),
                "blast": round(32.0 + 5.0 * aux_count, 1),
                "resilience": round(res_coupled + 8.0, 1),
                "cost_h": round(24.0 + 0.6 * len(base_mapped) + 3.5 * aux_count, 1),
                "note": "受注連携時のレイテンシは小さいが、事前同期パイプラインの初期構築・運用監視工数が高い。",
            },
        ),
        (
            "canonical_model",
            "案E：中間データモデル型（共通セマンティックモデル）",
            {
                "completeness": base_comp,
                "business_fit": round(100.0 * base_req_cov / total_required, 1),
                "complexity": base_complexity + 6,
                "infra": "共通セマンティックモデル定義レジストリ",
                "staleness": 0.0,
                "blast": round(26.0 + 4.0 * aux_count, 1),
                "resilience": res_canonical,
                "cost_h": round(28.0 + 0.8 * len(base_mapped) + 2.5 * aux_count, 1),
                "note": "初期実装と変換複雑度は高いが、v2仕様変更を中間モデルで吸収でき変更耐性が最も高い。",
            },
        ),
    ]

    plans: list[ArchitecturePlan] = []
    for arch, title, cfg in configs:
        chosen = direct_opt if arch == "direct" else base_optimization
        flow = compile_integration_flow(
            arch,
            title,
            source_api,
            target_api,
            chosen,
            api_index,
            available_permissions=available_permissions,
        )
        # Runtime API calls exclude async pre-sync batch steps during order event
        runtime_calls = sum(1 for s in flow.steps if s.step_kind not in {"pre_sync", "canonical"} and s.cache_ttl_sec is None)
        computed_latency = sum(s.estimated_latency_ms for s in flow.steps if s.step_kind != "pre_sync")
        if ledger_latencies and arch in ledger_latencies:
            computed_latency = ledger_latencies[arch]
        metrics = ArchitectureMetrics(
            architecture=arch,
            label=title,
            business_fit=cfg["business_fit"],
            completeness=cfg["completeness"],
            transform_complexity=cfg["complexity"],
            api_call_count=runtime_calls,
            estimated_latency_ms=computed_latency,
            extra_infra=cfg["infra"],
            cache_staleness_risk=cfg["staleness"],
            failure_blast_radius=cfg["blast"],
            change_resilience=cfg["resilience"],
            impl_maintenance_cost_hours=cfg["cost_h"],
            tradeoff_note=cfg["note"],
        )
        plans.append(
            ArchitecturePlan(
                flow=flow,
                selected_mappings=chosen.selected_mappings,
                metrics=metrics,
                optimization_summary={
                    "required_fields_total": total_required,
                    "mapped_fields": len(direct_mapped) if arch == "direct" else len(base_mapped),
                    "aux_apis": 0 if arch == "direct" else aux_count,
                },
            )
        )

    pareto_set = set(compute_pareto_front(plans))
    for plan in plans:
        if plan.flow.architecture in pareto_set:
            plan.metrics = plan.metrics.model_copy(update={"pareto_optimal": True})
    return plans
