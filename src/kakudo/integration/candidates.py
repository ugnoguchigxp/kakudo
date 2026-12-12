"""Mapping candidate contracts and validation of properties needed by the solver."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from .dsl import DslError, DslNode, infer_dsl_type
from .schema import FieldSpec, IntegrationModel


MappingPattern = Literal[
    "1:1",
    "N:1",
    "1:N",
    "M:N",
    "unit_conversion",
    "type_conversion",
    "code_conversion",
    "master_lookup",
    "conditional",
    "aggregate",
    "expand",
    "aux_api_lookup",
    "grounded_config",
    "unmappable",
]


class MappingCandidate(IntegrationModel):
    candidate_id: str
    target_field_id: str
    source_field_ids: list[str] = Field(default_factory=list)
    pattern: MappingPattern
    dsl: DslNode
    required_apis: list[str] = Field(default_factory=list)
    semantic_score: int  # 0..10000 scaled score (for CP-SAT integer objective)
    # Explanation for a review, excluded from the executable mapping and its signature.
    retrieval_points: int | None = Field(default=None, ge=0, le=10000, exclude=True)
    complexity: int = 0
    info_loss: int = 0  # 0 none, 1 minor/rounding/aggregation, 2 truncation/split
    external_master_dep: int = 0
    requires_confirmation: bool = False
    question_text: str | None = None
    question_contact: str | None = None
    question_impact: str | None = None
    fallback_policy: str | None = None
    certainty: Literal["spec_fact", "sample_observed", "llm_inferred", "unconfirmed"] = "spec_fact"
    hard_valid: bool = True
    rejection_reason: str | None = None
    rationale: str = ""
    cache_dependent: int = 0
    schema_fragility: int = 0
    proposed_by: str = "synthesizer"


class LLMUsage(IntegrationModel):
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    latency_ms: float = 0.0
    model: str = "deterministic-local"


class SynthesisResult(IntegrationModel):
    candidates: list[MappingCandidate]
    llm_usage: LLMUsage = Field(default_factory=LLMUsage)


def validate_candidate(
    cand: MappingCandidate,
    source_index: dict[str, FieldSpec],
    target_index: dict[str, FieldSpec],
) -> MappingCandidate:
    tf = target_index.get(cand.target_field_id)
    if tf is None:
        return cand.model_copy(update={"hard_valid": False, "rejection_reason": "未知の連携先フィールド"})
    if cand.dsl.op in {"Reject", "Require"}:
        return cand
    try:
        inferred = infer_dsl_type(cand.dsl, source_index)
    except DslError as exc:
        return cand.model_copy(update={"hard_valid": False, "rejection_reason": f"DSL型検査失敗: {exc}"})

    # Enforce domain-agnostic semantic/unit/currency/lifecycle/granularity hard checks
    incompatible_roles = {
        ("billing_address", "shipping_address"),
        ("shipping_address", "billing_address"),
        ("order_created_timestamp", "requested_ship_timestamp"),
        ("requested_ship_timestamp", "actual_ship_timestamp"),
        ("company_name", "contact_person_name"),
        ("unit_price", "line_amount"),
        ("unit_price", "total_amount"),
        ("ordered_quantity", "shipped_quantity"),
        ("inventory_quantity", "ordered_quantity"),
    }
    for sid in cand.source_field_ids:
        sf = source_index.get(sid)
        if sf is None:
            return cand.model_copy(update={"hard_valid": False, "rejection_reason": f"未定義の参照項目: {sid}"})
        if tf.semantic_role == "shipping_address" and sf.granularity == "master" and tf.granularity != "master":
            return cand.model_copy(
                update={
                    "hard_valid": False,
                    "rejection_reason": "受注指定の配送先を顧客マスターの既定住所で置き換えることはできません",
                }
            )
        if sf.lifecycle_stage == "shipped_confirmed" and tf.lifecycle_stage == "allocated":
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": "業務状態不整合: 出荷確定済項目を出庫指示へ転記不可"}
            )
        if sf.lifecycle_stage == "billed" and tf.lifecycle_stage in {"allocated", "order_confirmed", "picking"}:
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": "業務状態不整合: 請求段階の項目を出庫/受注段階へ転記不可"}
            )
        if sf.granularity == "inventory" and tf.granularity in {"header", "line"} and tf.lifecycle_stage != "inventory":
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": "粒度・状態不整合: 在庫残高項目を取引数量へ転記不可"}
            )
        is_key_subarg = cand.dsl.op == "Lookup" or (
            cand.dsl.op in {"ConvertUnit", "Aggregate"} and bool(cand.source_field_ids) and sid != cand.source_field_ids[0]
        )
        if sf.semantic_role and tf.semantic_role and not is_key_subarg:
            if (sf.semantic_role, tf.semantic_role) in incompatible_roles or (
                sf.semantic_role != tf.semantic_role
                and sf.semantic_role != f"{tf.semantic_role}_part"
                and tf.semantic_role != f"{sf.semantic_role}_part"
            ):
                return cand.model_copy(
                    update={"hard_valid": False, "rejection_reason": f"意味的役割不整合: {sf.semantic_role} -> {tf.semantic_role}"}
                )
        if cand.dsl.op in {"Copy", "Cast"}:
            if (
                tf.semantic_role in {"shipment_identifier", "actual_ship_timestamp"}
                and sf.semantic_role != tf.semantic_role
            ):
                return cand.model_copy(
                    update={"hard_valid": False, "rejection_reason": "出荷実績の識別子・時点の意味が一致しません"}
                )
            if tf.code_system and sf.code_system != tf.code_system:
                return cand.model_copy(
                    update={
                        "hard_valid": False,
                        "rejection_reason": f"コード体系不整合: {sf.code_system or '未定義'} -> {tf.code_system}（EnumMap または変換表が必要）",
                    }
                )
            # Prevent key-role and composite-part cross-contamination
            if tf.key_role in {"pk", "fk"} and sf.key_role == "none":
                return cand.model_copy(
                    update={"hard_valid": False, "rejection_reason": f"識別子不整合: 非キー項目 {sf.name} をキー項目 {tf.name} へ直接転記不可"}
                )
            if sf.key_role in {"pk", "fk"} and tf.key_role == "none":
                return cand.model_copy(
                    update={"hard_valid": False, "rejection_reason": f"識別子不整合: 主/外部キー {sf.name} を非キー項目 {tf.name} へ転記不可"}
                )
            if sf.semantic_role and sf.semantic_role.endswith("_part") and tf.semantic_role != sf.semantic_role:
                return cand.model_copy(
                    update={"hard_valid": False, "rejection_reason": f"複合要素不整合: 分割要素 {sf.name} を単独転記不可"}
                )

    if inferred.unit != tf.unit:
        return cand.model_copy(
            update={"hard_valid": False, "rejection_reason": f"単位不整合: {inferred.unit} != {tf.unit}"}
        )
    if inferred.currency and tf.currency and inferred.currency != tf.currency:
        return cand.model_copy(
            update={"hard_valid": False, "rejection_reason": f"通貨不整合: {inferred.currency} != {tf.currency}"}
        )
    if tf.timezone and inferred.timezone and inferred.timezone != tf.timezone:
        return cand.model_copy(
            update={"hard_valid": False, "rejection_reason": f"タイムゾーン未変換: {inferred.timezone} != {tf.timezone}"}
        )
    if inferred.data_type != tf.data_type:
        # Allow string->enum only if EnumMap or explicit Cast
        if not ({inferred.data_type, tf.data_type} == {"string", "enum"} and cand.dsl.op == "EnumMap"):
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": f"型不整合: {inferred.data_type} -> {tf.data_type}"}
            )
    if tf.parent_array_path and cand.dsl.op != "Aggregate":
        # Line-level target should come from line-level source or master lookup keyed by line item
        src_arrays = [source_index[s].parent_array_path for s in cand.source_field_ids if s in source_index]
        if all(ap is None for ap in src_arrays) and cand.pattern not in {"master_lookup", "aux_api_lookup"}:
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": "データ粒度不整合: ヘッダー項目を明細配列へ直接展開不可"}
            )
    if not tf.parent_array_path and cand.dsl.op != "Aggregate":
        src_arrays = [source_index[s].parent_array_path for s in cand.source_field_ids if s in source_index]
        if any(ap is not None for ap in src_arrays):
            return cand.model_copy(
                update={"hard_valid": False, "rejection_reason": "データ粒度不整合: 明細項目を集約なしでヘッダーへ転記不可"}
            )
    return cand
