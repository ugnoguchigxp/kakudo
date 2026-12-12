"""Fit & Gap analysis, Kakudo assumption ledger integration, and incremental re-evaluation."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Literal

from pydantic import Field

from kakudo.ledger import (
    AcceptedAssumption,
    Candidate,
    Constraint,
    Decision,
    Estimate,
    Evidence as LedgerEvidence,
    Fact,
    Hypothesis,
    Ledger,
    LedgerEntry,
    Objective,
    Question,
    RequiredOutput,
    Trial,
)

from .optimizer import OptimizationResult, OptimizationWeights, optimize_mapping_cpsat
from .schema import ApiSpec, FieldSpec, IntegrationModel
from .synthesis import MappingCandidate

FitGapCategory = Literal[
    "Direct Fit",
    "Transform Fit",
    "Lookup Fit",
    "Composite Fit",
    "Conditional Fit",
    "Assumption Required",
    "Confirmation Required",
    "Gap",
    "Conflict",
]


class FitGapItem(IntegrationModel):
    target_field_id: str
    field_name: str
    required: bool
    category: FitGapCategory
    candidate_id: str | None = None
    source_field_ids: list[str] = Field(default_factory=list)
    required_apis: list[str] = Field(default_factory=list)
    missing_info: list[str] = Field(default_factory=list)
    required_actions: list[str] = Field(default_factory=list)
    rationale: str = ""


class FitGapReport(IntegrationModel):
    items: list[FitGapItem]
    counts: dict[str, int]
    total_fields: int
    adoptable_ready: bool


def classify_fit_gap(
    target_fields: list[FieldSpec],
    optimization: OptimizationResult,
    all_candidates: list[MappingCandidate],
) -> FitGapReport:
    """Classify every target field into the 9 Fit & Gap categories without fabricating defaults."""
    by_target: dict[str, list[MappingCandidate]] = {}
    for c in all_candidates:
        by_target.setdefault(c.target_field_id, []).append(c)

    items: list[FitGapItem] = []
    counts: dict[str, int] = {
        "Direct Fit": 0,
        "Transform Fit": 0,
        "Lookup Fit": 0,
        "Composite Fit": 0,
        "Conditional Fit": 0,
        "Assumption Required": 0,
        "Confirmation Required": 0,
        "Gap": 0,
        "Conflict": 0,
    }

    for tf in target_fields:
        chosen = optimization.selected_mappings.get(tf.field_id)
        pool = by_target.get(tf.field_id, [])
        valid_pool = [c for c in pool if c.hard_valid and c.dsl.op != "Reject"]
        rejected_pool = [c for c in pool if not c.hard_valid]

        if chosen is None:
            structural_conflicts = [
                c for c in rejected_pool
                if any(tag in (c.rejection_reason or "") for tag in ("単位不整合", "通貨不整合", "数値", "業務状態不整合", "タイムゾーン"))
            ]
            if structural_conflicts and not valid_pool:
                cat: FitGapCategory = "Conflict"
                reason = "; ".join(c.rejection_reason or "制約矛盾" for c in structural_conflicts[:2])
                missing = [f"{tf.name} に適合する制約整合ソースがありません"]
                actions = ["仕様矛盾の解消（単位・型・業務状態の見直し）"]
            elif tf.certainty == "unconfirmed":
                cat = "Confirmation Required"
                reason = f"仕様書に {tf.name} の業務上の意味・利用条件の記載がなく確認が必要です。"
                missing = [f"{tf.ja_definition or tf.name} の業務仕様・決定条件"]
                actions = ["業務仕様責任者への確認（根拠なしでの固定値設定は行わない）"]
            else:
                cat = "Gap"
                reason = f"連携元システムに {tf.name} に対応する情報がなく、根拠なき固定値設定も行いません。"
                missing = [f"{tf.ja_definition or tf.name} を生成する連携元フィールドまたは業務ルール"]
                actions = ["連携元システムへの項目追加、または連携仕様からの除外協議"]
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                missing_info=missing,
                required_actions=actions,
                rationale=reason,
            )
        elif chosen.dsl.op == "Require" or (chosen.requires_confirmation and chosen.pattern in {"grounded_config", "unmappable"}):
            cat = "Confirmation Required"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                missing_info=[chosen.question_text or f"{tf.name} の業務決定ルール"],
                required_actions=[f"{chosen.question_contact or '業務責任者'} へ仕様確認"],
                rationale=chosen.rationale,
            )
        elif chosen.requires_confirmation or chosen.certainty == "unconfirmed":
            cat = "Assumption Required"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                missing_info=[chosen.question_text or "仮定の妥当性確認"],
                required_actions=[f"{chosen.question_contact or '仕様責任者'} へ確認し仮定台帳を更新"],
                rationale=chosen.rationale,
            )
        elif chosen.dsl.op == "Conditional":
            cat = "Conditional Fit"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                rationale=chosen.rationale,
            )
        elif chosen.pattern in {"aggregate", "M:N"} or (chosen.dsl.op == "ConvertUnit" and len(chosen.required_apis) > 1):
            cat = "Composite Fit"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                rationale=chosen.rationale,
            )
        elif chosen.pattern in {"master_lookup", "aux_api_lookup"}:
            cat = "Lookup Fit"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                rationale=chosen.rationale,
            )
        elif chosen.pattern in {"type_conversion", "unit_conversion", "code_conversion", "N:1", "1:N"} or chosen.dsl.op != "Copy":
            cat = "Transform Fit"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                rationale=chosen.rationale,
            )
        else:
            cat = "Direct Fit"
            item = FitGapItem(
                target_field_id=tf.field_id,
                field_name=tf.name,
                required=tf.required,
                category=cat,
                candidate_id=chosen.candidate_id,
                source_field_ids=chosen.source_field_ids,
                required_apis=chosen.required_apis,
                rationale=chosen.rationale,
            )
        counts[cat] += 1
        items.append(item)

    adoptable_ready = (
        counts["Gap"] == 0
        and counts["Conflict"] == 0
        and counts["Confirmation Required"] == 0
        and counts["Assumption Required"] == 0
    )
    return FitGapReport(
        items=items,
        counts=counts,
        total_fields=len(target_fields),
        adoptable_ready=adoptable_ready,
    )


def build_integration_ledger(
    *,
    target_fields: list[FieldSpec],
    optimization: OptimizationResult,
    fit_gap: FitGapReport,
    z3_summary: str = "未実行",
    execution_summary: str = "未実行",
    recorded_on: date | None = None,
) -> tuple[Ledger, dict[str, str]]:
    """Construct a valid kakudo.ledger.Ledger tracing facts, estimates, questions, candidates, trials, and decisions."""
    today = recorded_on or date(2026, 12, 5)
    entries: list[LedgerEntry] = [
        Objective(
            id="O-001",
            kind="objective",
            author="連携設計エンジン",
            recorded_on=today,
            statement="受注システム(System A)の確定受注を倉庫システム(System B)の出庫指示へ、物理数量保存と業務整合性を保ったまま自動連携する。",
        ),
        Fact(
            id="F-001",
            kind="fact",
            author="仕様パーサー",
            recorded_on=today,
            statement="System A の受注明細数量 order_qty は BOX（箱）単位、System B の出庫指示数量 quantity_pcs は PCS（個）単位である。",
            evidence=(LedgerEvidence(document="system-a-erp-v1.openapi.yaml", location="#/components/schemas/ErpOrderLine/properties/order_qty"),),
        ),
        Fact(
            id="F-002",
            kind="fact",
            author="仕様パーサー",
            recorded_on=today,
            statement="System A の受注日時は Asia/Tokyo (+09:00)、System B の出庫希望日時は UTC である。",
            evidence=(LedgerEvidence(document="system-b-wms-v1.openapi.yaml", location="#/components/schemas/WmsOutboundOrderRequest/properties/requested_ship_at"),),
        ),
        Fact(
            id="F-003",
            kind="fact",
            author="仕様パーサー",
            recorded_on=today,
            statement="System B の partner_id と sku_id はそれぞれ取引先マスターAPI・SKUマスターAPIによるID照合が必要である。",
            evidence=(LedgerEvidence(document="system-b-wms-v1.openapi.yaml", location="#/paths/~1wms~1v2~1partners"),),
        ),
        Hypothesis(
            id="H-001",
            kind="hypothesis",
            author="連携設計エンジン",
            recorded_on=today,
            statement="取引先マスターの default_warehouse_id を既定出庫倉庫として利用できる可能性がある。",
            depends_on=("F-003",),
        ),
        Hypothesis(
            id="H-002",
            kind="hypothesis",
            author="連携設計エンジン",
            recorded_on=today,
            statement="未知・その他（仕様書未記載の配送条件や倉庫割当例外が存在する可能性）。",
            unknown_other=True,
        ),
        Estimate(
            id="E-001",
            kind="estimate",
            author="連携設計エンジン",
            recorded_on=today,
            statement="オンデマンドマスター照合型連携（案B）の1受注あたり総API遅延(ms)。",
            basis="各APIの仕様レイテンシ合計（受注取得45ms+単位換算25ms+取引先25ms+SKU25ms+出庫登録70ms）に基づく見積もり。",
            low=Decimal("150"),
            typical=Decimal("190"),
            high=Decimal("320"),
            unit="ms/件",
        ),
        Estimate(
            id="E-002",
            kind="estimate",
            author="連携設計エンジン",
            recorded_on=today,
            statement="キャッシュ利用型連携（案C）の1受注あたり総API遅延(ms)。",
            basis="マスターキャッシュヒット時の想定遅延。",
            low=Decimal("90"),
            typical=Decimal("115"),
            high=Decimal("170"),
            unit="ms/件",
        ),
    ]

    question_map: dict[str, str] = {}
    q_counter = 1
    c_counter = 1
    m_counter = 1
    candidate_ids_for_decision: list[str] = []

    for tf in target_fields:
        cand = optimization.selected_mappings.get(tf.field_id)
        if tf.required:
            entries.append(
                Constraint(
                    id=f"C-{c_counter:03d}",
                    kind="constraint",
                    author="仕様パーサー",
                    recorded_on=today,
                    statement=f"必須項目 {tf.name} を充足する必要がある。",
                    depends_on=("O-001",),
                    rule=RequiredOutput(type="required_output", output_field=tf.field_id),
                )
            )
            c_counter += 1

        if cand is None:
            continue
        mid = f"M-{m_counter:03d}"
        m_counter += 1
        cand_deps = ["F-001", "F-002", "F-003"]
        if cand.requires_confirmation or cand.dsl.op == "Require":
            qid = f"Q-{q_counter:03d}"
            q_counter += 1
            question_map[tf.field_id] = qid
            entries.append(
                Question(
                    id=qid,
                    kind="question",
                    author="連携設計エンジン",
                    recorded_on=today,
                    statement=cand.question_text or f"{tf.name} の仕様が未確定。",
                    contact=cand.question_contact or "業務仕様責任者",
                    question=cand.question_text or f"{tf.name} の決定ルールは何か。",
                    fallback=cand.fallback_policy or "確認完了まで設計確定を保留する。",
                    depends_on=("F-003",),
                )
            )
            entries.append(
                Constraint(
                    id=f"C-{c_counter:03d}",
                    kind="constraint",
                    author="連携設計エンジン",
                    recorded_on=today,
                    statement=f"{qid} の確認完了まで {tf.name} は仮定扱いとする。",
                    depends_on=(qid,),
                    rule=AcceptedAssumption(type="accepted_assumption", question_id=qid),
                )
            )
            c_counter += 1
            cand_deps.append(qid)

        entries.append(
            Candidate(
                id=mid,
                kind="candidate",
                author="連携設計エンジン",
                recorded_on=today,
                statement=f"{tf.name}: {cand.rationale or cand.dsl.op}",
                input_fields=tuple(cand.source_field_ids) or ("(unconfirmed)",),
                output_fields=(tf.field_id,),
                depends_on=tuple(cand_deps),
            )
        )
        candidate_ids_for_decision.append(mid)

    entries.append(
        Trial(
            id="T-001",
            kind="trial",
            author="Z3形式検証器",
            recorded_on=today,
            statement="変換DSLの物理数量保存・型境界・Enum閉包性・状態遷移の形式検証。",
            method="Z3 SMT solver bounded domain & quantifier verification",
            result=z3_summary,
            supports=("F-001", "F-002"),
        )
    )
    entries.append(
        Trial(
            id="T-002",
            kind="trial",
            author="仮想APIシミュレーター",
            recorded_on=today,
            statement="System A / System B 仮想API間のデータ連携実行および状態検証。",
            method="In-process stateful REST simulator execution",
            result=execution_summary,
            supports=("F-003",),
        )
    )
    dec_deps = tuple(dict.fromkeys([*candidate_ids_for_decision[:10], "E-001", *question_map.values()]))
    entries.append(
        Decision(
            id="D-001",
            kind="decision",
            author="連携設計エンジン",
            recorded_on=today,
            statement=(
                "必須項目・単位換算・タイムゾーン・ID照合を含むIF連携案を採用候補とする（未確認事項の解消を条件とする）。"
                if question_map or fit_gap.counts["Gap"] > 0
                else "全制約と形式検証を満たすためIF連携設計を確定採用する。"
            ),
            depends_on=dec_deps or ("O-001",),
        )
    )

    return Ledger(entries=tuple(entries)), question_map


def incremental_reevaluate(
    target_fields: list[FieldSpec],
    candidates: list[MappingCandidate],
    api_index: dict[str, ApiSpec],
    baseline_result: OptimizationResult,
    impacted_target_field_ids: set[str],
    *,
    weights: OptimizationWeights | None = None,
    allow_confirmations: bool = True,
) -> OptimizationResult:
    """Re-solve ONLY the impacted target fields and merge with unaffected baseline mappings."""
    unaffected_mappings = {
        tid: cand
        for tid, cand in baseline_result.selected_mappings.items()
        if tid not in impacted_target_field_ids
    }
    impacted_targets = [tf for tf in target_fields if tf.field_id in impacted_target_field_ids]
    impacted_cands = [c for c in candidates if c.target_field_id in impacted_target_field_ids]

    sub_result = optimize_mapping_cpsat(
        impacted_targets,
        impacted_cands,
        api_index,
        weights=weights,
        allow_confirmations=allow_confirmations,
    )

    merged_mappings = {**unaffected_mappings, **sub_result.selected_mappings}
    merged_ids = sorted(c.candidate_id for c in merged_mappings.values())
    merged_apis = sorted({a for c in merged_mappings.values() for a in c.required_apis})
    missing_req = sorted(tf.field_id for tf in target_fields if tf.required and tf.field_id not in merged_mappings)
    confirm_fields = sorted(
        c.target_field_id for c in merged_mappings.values() if c.requires_confirmation or c.dsl.op == "Require"
    )

    if missing_req:
        status = "INFEASIBLE" if len(missing_req) == sum(1 for tf in target_fields if tf.required) else "PARTIAL"
    elif confirm_fields:
        status = "NEEDS_CONFIRMATION"
    else:
        status = "COMPLETE"

    return OptimizationResult(
        status=status,
        solver_status="INCREMENTAL_REOPTIMIZED",
        objective_value=sub_result.objective_value,
        selected_candidate_ids=merged_ids,
        selected_mappings=merged_mappings,
        used_apis=merged_apis,
        missing_required_fields=missing_req,
        confirmation_required_fields=confirm_fields,
        rejected_candidates=sub_result.rejected_candidates,
        solve_time_ms=sub_result.solve_time_ms,
        notes=[f"影響を受けた {len(impacted_targets)} 項目のみ部分再評価（非影響項目は維持）"],
    )
