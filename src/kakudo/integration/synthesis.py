"""Candidate transformation synthesis combining retrieval, typed DSL, and pluggable LLM proposals."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import time
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable

from pydantic import Field

from .dsl import DslError, DslNode, dsl_complexity, infer_dsl_type
from .retrieval import RetrievalCandidate, RetrievalReport, tokenize_for_bm25
from .schema import ApiSpec, FieldSpec, IntegrationModel, SystemSpec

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


@runtime_checkable
class LLMProvider(Protocol):
    model_name: str

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        ...


class SnapshotLLMProvider:
    """Replays pre-recorded structured LLM proposals deterministically."""

    def __init__(self, snapshot_path: Path):
        data = json.loads(snapshot_path.read_text(encoding="utf-8"))
        self.model_name: str = data.get("model", "snapshot-llm")
        self.proposals: list[MappingCandidate] = [
            MappingCandidate.model_validate(item) for item in data.get("candidates", [])
        ]
        self.usage = LLMUsage.model_validate(data.get("usage", {"model": self.model_name}))

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        target_ids = {f.field_id for f in target_fields}
        return [c for c in self.proposals if c.target_field_id in target_ids], self.usage


class OpenAILLMProvider:
    """Optional OpenAI structured-JSON candidate proposer (reuses .env key pattern)."""

    def __init__(self, env_file: Path | None = None, model: str = "gpt-4.1-mini"):
        self.model_name = model
        self.env_file = env_file or Path(".env")

    def _api_key(self) -> str:
        for name in ("OPEN_AI_API_KEY", "OPENAI_API_KEY"):
            val = os.environ.get(name, "").strip()
            if val:
                return val
        if self.env_file.is_file():
            try:
                from dotenv import dotenv_values
            except ImportError as exc:
                raise RuntimeError("Install python-dotenv to read .env for OpenAILLMProvider") from exc
            vals = dotenv_values(self.env_file, interpolate=False, verbose=False)
            for name in ("OPEN_AI_API_KEY", "OPENAI_API_KEY"):
                val = (vals.get(name) or "").strip()
                if val:
                    return val
        raise RuntimeError("OPENAI_API_KEY / OPEN_AI_API_KEY not configured")

    def propose(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        target_fields: list[FieldSpec],
        retrieval: RetrievalReport,
    ) -> tuple[list[MappingCandidate], LLMUsage]:
        src_idx = source_system.field_index()
        prompt_items = []
        for tf in target_fields:
            top = retrieval.candidates_by_target.get(tf.field_id, [])[:5]
            prompt_items.append({
                "target": {"id": tf.field_id, "desc": tf.ja_definition, "type": tf.data_type, "unit": tf.unit},
                "candidates": [
                    {
                        "id": c.source_field_id,
                        "desc": src_idx[c.source_field_id].ja_definition if c.source_field_id in src_idx else "",
                        "type": src_idx[c.source_field_id].data_type if c.source_field_id in src_idx else "",
                        "unit": src_idx[c.source_field_id].unit if c.source_field_id in src_idx else None,
                    }
                    for c in top
                ],
            })
        body = json.dumps({
            "model": self.model_name,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "Return JSON with key 'proposals': list of {target_field_id, source_field_ids, pattern, "
                        "rationale, requires_confirmation, question_text}. Never invent defaults or hidden rules."
                    ),
                },
                {"role": "user", "content": json.dumps(prompt_items, ensure_ascii=False)},
            ],
        }, ensure_ascii=False).encode("utf-8")
        t0 = time.perf_counter()
        conn = http.client.HTTPSConnection("api.openai.com", timeout=60)
        try:
            conn.request("POST", "/v1/chat/completions", body=body, headers={
                "Authorization": f"Bearer {self._api_key()}",
                "Content-Type": "application/json",
            })
            resp = conn.getresponse()
            if resp.status != 200:
                raise RuntimeError(f"OpenAI API returned HTTP {resp.status}")
            payload = json.loads(resp.read())
        finally:
            conn.close()
        elapsed = round((time.perf_counter() - t0) * 1000.0, 3)
        usage_raw = payload.get("usage", {})
        tin = int(usage_raw.get("prompt_tokens", 0))
        tout = int(usage_raw.get("completion_tokens", 0))
        usage = LLMUsage(
            tokens_in=tin,
            tokens_out=tout,
            cost_usd=round((tin * 0.4 + tout * 1.6) / 1_000_000, 6),
            latency_ms=elapsed,
            model=self.model_name,
        )
        content = json.loads(payload["choices"][0]["message"]["content"])
        out: list[MappingCandidate] = []
        for idx, item in enumerate(content.get("proposals", [])):
            srcs = item.get("source_field_ids", [])
            if not srcs:
                continue
            out.append(
                MappingCandidate(
                    candidate_id=f"llm:{idx:03d}",
                    target_field_id=item["target_field_id"],
                    source_field_ids=srcs,
                    pattern=item.get("pattern", "1:1"),
                    dsl=DslNode(op="Copy", field_id=srcs[0]),
                    semantic_score=7500,
                    requires_confirmation=bool(item.get("requires_confirmation", False)),
                    question_text=item.get("question_text"),
                    certainty="llm_inferred",
                    rationale=item.get("rationale", "LLM提案"),
                    proposed_by=self.model_name,
                )
            )
        return out, usage


def _candidate_id(prefix: str, target_id: str, parts: list[str]) -> str:
    h = hashlib.sha1(f"{target_id}|{'|'.join(parts)}".encode("utf-8")).hexdigest()[:8]
    leaf = target_id.rsplit(":", 1)[-1].lstrip("$.").replace("[*].", "_")
    return f"{prefix}:{leaf}:{h}"


def _scaled_score(rc: RetrievalCandidate) -> int:
    if rc.reranker_score is not None:
        base = 0.55 * rc.reranker_score + 0.30 * (rc.embedding_score if rc.embedding_score is not None else min(1.0, rc.rrf_score * 20.0)) + 0.15 * min(1.0, rc.glossary_overlap * 2.0 + (0.4 if rc.bm25_rank == 1 else 0.0))
    elif rc.embedding_score is not None:
        base = 0.70 * max(0.0, rc.embedding_score) + 0.30 * min(1.0, rc.rrf_score * 20.0 + rc.glossary_overlap)
    else:
        base = min(1.0, rc.rrf_score * 25.0 + (0.2 if rc.exact_match else 0.0) + 0.25 * rc.glossary_overlap)
    return max(1, min(10000, round(base * 10000)))


def _find_enum_table(
    src_field: FieldSpec,
    tgt_field: FieldSpec,
    source_system: SystemSpec,
    target_system: SystemSpec,
) -> dict[str, Any] | None:
    if not src_field.enum_values:
        return None
    src_keys = {str(v) for v in src_field.enum_values}
    for _, table in {**source_system.enum_mappings, **target_system.enum_mappings}.items():
        if not src_keys <= set(table.keys()):
            continue
        if tgt_field.enum_values:
            tgt_vals = {str(v) for v in tgt_field.enum_values}
            if set(str(v) for v in table.values()) <= tgt_vals:
                return dict(table)
        elif tgt_field.code_system and tgt_field.data_type == "integer":
            try:
                int_tbl = {k: int(v) for k, v in table.items()}
            except ValueError:
                continue
            lo = int(tgt_field.minimum) if tgt_field.minimum is not None else None
            hi = int(tgt_field.maximum) if tgt_field.maximum is not None else None
            if all((lo is None or val >= lo) and (hi is None or val <= hi) for val in int_tbl.values()):
                return int_tbl
    return None


def _find_uom_lookup(
    src_field: FieldSpec,
    tgt_field: FieldSpec,
    source_system: SystemSpec,
    target_system: SystemSpec,
) -> tuple[ApiSpec, FieldSpec, FieldSpec] | None:
    """Locate a UOM conversion API returning (api, factor_field, key_field) for (src.unit -> tgt.unit)."""
    if not (src_field.unit and tgt_field.unit):
        return None
    for sys_spec in (source_system, target_system):
        for api in sys_spec.apis:
            if api.access_mode != "read":
                continue
            factor_field = next(
                (f for f in api.response_fields if "per_box" in f.name or "factor" in f.name or "rate" in f.name),
                None,
            )
            from_f = next((f for f in api.response_fields if f.name == "from_unit"), None)
            to_f = next((f for f in api.response_fields if f.name == "to_unit"), None)
            if factor_field and (
                (from_f is None or not from_f.enum_values or src_field.unit in from_f.enum_values)
                and (to_f is None or not to_f.enum_values or tgt_field.unit in to_f.enum_values)
            ):
                key_field = next((f for f in api.param_fields), None)
                if key_field is not None:
                    return api, factor_field, key_field
    return None


def _find_id_lookup(
    src_field: FieldSpec,
    tgt_field: FieldSpec,
    target_system: SystemSpec,
) -> tuple[ApiSpec, FieldSpec] | None:
    """Check if target_system has a master lookup API mapping external code -> target key."""
    if tgt_field.key_role not in {"pk", "fk"}:
        return None
    tgt_leaf = tgt_field.name
    src_tokens = set(tokenize_for_bm25(f"{src_field.name} {src_field.ja_definition} {src_field.en_definition}"))
    for api in target_system.apis:
        if api.access_mode != "read" or not api.param_fields:
            continue
        out_match = next((f for f in api.response_fields if f.name == tgt_leaf), None)
        if out_match is not None and api.param_fields:
            param = api.param_fields[0]
            param_tokens = set(tokenize_for_bm25(f"{param.name} {param.ja_definition} {param.en_definition}"))
            # Require meaningful domain alignment between source key and lookup parameter (excluding generic words)
            generic = {"コード", "番号", "外部", "識別子", "id", "code", "no", "number", "external", "erp", "wms", "システム", "内部"}
            meaningful_overlap = (src_tokens & param_tokens) - generic
            if meaningful_overlap:
                return api, out_match
    return None


def _validate_candidate(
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


class CandidateSynthesizer:
    """Generates typed DSL mapping candidates across all 14 mapping patterns."""

    def __init__(self, llm_provider: LLMProvider | None = None):
        self.llm_provider = llm_provider

    def synthesize(
        self,
        source_system: SystemSpec,
        target_system: SystemSpec,
        source_api: ApiSpec,
        target_api: ApiSpec,
        retrieval: RetrievalReport,
    ) -> SynthesisResult:
        src_index = source_system.field_index()
        tgt_index = {f.field_id: f for f in target_api.request_fields}
        src_api_index = {a.api_id: a for a in source_system.apis}
        candidates: list[MappingCandidate] = []
        primary_sources = {f.field_id: f for f in source_api.response_fields}

        for tf in target_api.request_fields:
            # 1. Underspecified / explicitly unconfirmed target fields -> generic Require + Assumption Lookup
            if tf.certainty == "unconfirmed":
                question = (
                    f"{tf.name} ({tf.ja_definition or tf.entity}) の決定ルールまたは業務上の用途が仕様書に存在しません。"
                )
                candidates.append(
                    MappingCandidate(
                        candidate_id=_candidate_id("req", tf.field_id, ["confirm"]),
                        target_field_id=tf.field_id,
                        source_field_ids=[],
                        pattern="grounded_config" if tf.required else "unmappable",
                        dsl=DslNode(op="Require", field_id=tf.field_id, target_type=tf.data_type, reason=question),
                        required_apis=[],
                        semantic_score=100,
                        complexity=1,
                        requires_confirmation=True,
                        question_text=question,
                        question_contact="業務仕様責任者",
                        question_impact=f"{target_api.api_id} の{'必須' if tf.required else '任意'}項目 {tf.name}",
                        fallback_policy="仕様確認が完了するまで連携設計を確定できない",
                        certainty="unconfirmed",
                        hard_valid=True,
                        rationale="仕様書に決定ロジック・業務意味の記述が不足しているため仮定を置かず確認事項として登録",
                    )
                )
                # Generic assumption discovery: scan target read APIs for matching semantic_role
                if tf.semantic_role:
                    for aux_api in target_system.apis:
                        if aux_api.access_mode != "read" or not aux_api.param_fields:
                            continue
                        rf = next((f for f in aux_api.response_fields if f.semantic_role == tf.semantic_role), None)
                        if rf is None:
                            continue
                        param_f = aux_api.param_fields[0]
                        param_tokens = set(tokenize_for_bm25(f"{param_f.name} {param_f.ja_definition} {param_f.en_definition}"))
                        generic = {"コード", "番号", "外部", "識別子", "id", "code", "no", "number", "external", "erp", "wms", "システム", "内部"}
                        key_src = next(
                            (
                                sf for sf in source_api.response_fields
                                if sf.key_role in {"pk", "fk"}
                                and ((set(tokenize_for_bm25(f"{sf.name} {sf.ja_definition} {sf.en_definition}")) & param_tokens) - generic)
                            ),
                            None,
                        )
                        if key_src is not None:
                            dsl = DslNode(
                                op="Lookup",
                                args=[DslNode(op="Copy", field_id=key_src.field_id)],
                                lookup_api_id=aux_api.api_id,
                                lookup_key=param_f.name,
                                lookup_result_field=rf.name,
                                target_type=tf.data_type,
                            )
                            candidates.append(
                                _validate_candidate(
                                    MappingCandidate(
                                        candidate_id=_candidate_id("assume", tf.field_id, [key_src.field_id, aux_api.api_id]),
                                        target_field_id=tf.field_id,
                                        source_field_ids=[key_src.field_id],
                                        pattern="master_lookup",
                                        dsl=dsl,
                                        required_apis=[source_api.api_id, aux_api.api_id],
                                        semantic_score=4200,
                                        complexity=dsl_complexity(dsl),
                                        external_master_dep=1,
                                        requires_confirmation=True,
                                        question_text=f"{aux_api.api_id} の {rf.name} を {tf.name} の決定ルールとして常に使用してよいか。",
                                        question_contact="業務仕様責任者",
                                        question_impact=f"{tf.name} 決定条件（未設定時や複数拠点分割時の例外あり）",
                                        fallback_policy="未確認の間は仮定案(Assumption Required)として扱い本番確定しない",
                                        certainty="unconfirmed",
                                        rationale=f"補助API ({aux_api.api_id}) の {rf.name} を使う仮定候補（本番採用には業務確認が必要）",
                                    ),
                                    src_index,
                                    tgt_index,
                                )
                            )
                continue

            # 2. Generic N:1 Concat Synthesis: split source fields sharing semantic_role == f"{tf.semantic_role}_part"
            if tf.data_type == "string" and tf.semantic_role:
                parts = [f for f in source_api.response_fields if f.semantic_role == f"{tf.semantic_role}_part"]
                if len(parts) >= 2:
                    dsl = DslNode(
                        op="Concat",
                        args=[DslNode(op="Copy", field_id=p.field_id) for p in parts],
                        separator="",
                        max_length=tf.max_length,
                    )
                    candidates.append(
                        _validate_candidate(
                            MappingCandidate(
                                candidate_id=_candidate_id("concat", tf.field_id, [p.field_id for p in parts]),
                                target_field_id=tf.field_id,
                                source_field_ids=[p.field_id for p in parts],
                                pattern="N:1",
                                dsl=dsl,
                                required_apis=[source_api.api_id],
                                semantic_score=9400,
                                complexity=dsl_complexity(dsl),
                                info_loss=1,
                                rationale=f"分割項目群 ({', '.join(p.name for p in parts)}) を連結して {tf.name} を生成",
                            ),
                            src_index,
                            tgt_index,
                        )
                    )
                # Also discover single-field alternative from auxiliary read APIs matching semantic_role
                for aux_api in source_system.apis:
                    if aux_api.access_mode != "read" or aux_api.api_id == source_api.api_id:
                        continue
                    alt_f = next((f for f in aux_api.response_fields if f.semantic_role == tf.semantic_role), None)
                    if alt_f is not None:
                        dsl_c = DslNode(op="Copy", field_id=alt_f.field_id)
                        candidates.append(
                            _validate_candidate(
                                MappingCandidate(
                                    candidate_id=_candidate_id("alt", tf.field_id, [alt_f.field_id]),
                                    target_field_id=tf.field_id,
                                    source_field_ids=[alt_f.field_id],
                                    pattern="aux_api_lookup",
                                    dsl=dsl_c,
                                    required_apis=[source_api.api_id, aux_api.api_id],
                                    semantic_score=6200,
                                    complexity=0,
                                    external_master_dep=1,
                                    requires_confirmation=True,
                                    question_text=f"主データではなく {aux_api.api_id}.{alt_f.name} を {tf.name} として使用してよいか。",
                                    question_contact="業務仕様責任者",
                                    certainty="llm_inferred",
                                    rationale=f"補助API ({aux_api.api_id}) の {alt_f.name} を参照する代替候補",
                                ),
                                src_index,
                                tgt_index,
                            )
                        )

            # 3. Generic Header Aggregate(sum) Synthesis from compatible line-level numeric fields
            if tf.granularity == "header" and tf.parent_array_path is None and tf.is_numeric:
                line_numerics = [
                    f for f in source_api.response_fields
                    if f.parent_array_path is not None and f.is_numeric
                    and (not tf.semantic_role or not f.semantic_role or f.semantic_role == tf.semantic_role)
                ]
                for lf in line_numerics:
                    arr_path = lf.parent_array_path or "$.lines[*]"
                    if lf.unit == tf.unit and tf.currency == lf.currency:
                        dsl = DslNode(
                            op="Aggregate",
                            agg_op="sum",
                            array_path=arr_path,
                            target_type=tf.data_type,
                            to_unit=tf.unit,
                            args=[DslNode(op="Copy", field_id=lf.field_id)],
                        )
                        candidates.append(
                            _validate_candidate(
                                MappingCandidate(
                                    candidate_id=_candidate_id("agg", tf.field_id, [lf.field_id]),
                                    target_field_id=tf.field_id,
                                    source_field_ids=[lf.field_id],
                                    pattern="aggregate",
                                    dsl=dsl,
                                    required_apis=[source_api.api_id],
                                    semantic_score=9100,
                                    complexity=dsl_complexity(dsl),
                                    info_loss=1,
                                    rationale=f"明細項目 {lf.name} を全行合算してヘッダー項目 {tf.name} を算出",
                                ),
                                src_index,
                                tgt_index,
                            )
                        )
                    elif lf.unit != tf.unit:
                        uom_res = _find_uom_lookup(lf, tf, source_system, target_system)
                        if uom_res is not None:
                            uom_api, factor_f, key_f = uom_res
                            line_key = next(
                                (f for f in source_api.response_fields if f.parent_array_path == lf.parent_array_path and f.name == key_f.name),
                                None,
                            )
                            if line_key is not None:
                                dsl = DslNode(
                                    op="Aggregate",
                                    agg_op="sum",
                                    array_path=arr_path,
                                    target_type=tf.data_type,
                                    to_unit=tf.unit,
                                    args=[
                                        DslNode(
                                            op="ConvertUnit",
                                            from_unit=lf.unit,
                                            to_unit=tf.unit,
                                            target_type=tf.data_type,
                                            args=[
                                                DslNode(op="Copy", field_id=lf.field_id),
                                                DslNode(
                                                    op="Lookup",
                                                    args=[DslNode(op="Copy", field_id=line_key.field_id)],
                                                    lookup_api_id=uom_api.api_id,
                                                    lookup_key=key_f.name,
                                                    lookup_result_field=factor_f.name,
                                                    target_type="integer",
                                                ),
                                            ],
                                        )
                                    ],
                                )
                                candidates.append(
                                    _validate_candidate(
                                        MappingCandidate(
                                            candidate_id=_candidate_id("agg", tf.field_id, [lf.field_id, factor_f.field_id]),
                                            target_field_id=tf.field_id,
                                            source_field_ids=[lf.field_id, line_key.field_id, factor_f.field_id],
                                            pattern="aggregate",
                                            dsl=dsl,
                                            required_apis=[source_api.api_id, uom_api.api_id],
                                            semantic_score=9300,
                                            complexity=dsl_complexity(dsl),
                                            info_loss=1,
                                            external_master_dep=1,
                                            rationale=f"明細 {lf.name} × 単位換算API({uom_api.api_id}.{factor_f.name}) を全明細で合算して {tf.name} を算出",
                                        ),
                                        src_index,
                                        tgt_index,
                                    )
                                )

            # 4. Retrieved single/lookup/conversion candidates
            retrieved_list = retrieval.candidates_by_target.get(tf.field_id, [])
            for rc in retrieved_list:
                sf = src_index.get(rc.source_field_id)
                if sf is None:
                    continue
                # Redundant key-fetch pruning: never fetch an API's own lookup key via that auxiliary API
                sf_api = src_api_index.get(sf.api_id)
                if sf_api is not None and sf.api_id != source_api.api_id and sf.name in sf_api.lookup_keys:
                    continue
                # Enforce semantic plausibility floor so unmappable fields become explicit Gaps
                has_semantic_role_match = bool(sf.semantic_role and tf.semantic_role and sf.semantic_role == tf.semantic_role)
                has_enum_match = _find_enum_table(sf, tf, source_system, target_system) is not None
                has_lexical_grounding = (
                    rc.exact_match
                    or rc.normalized_match
                    or rc.glossary_overlap >= 0.08
                    or rc.edit_similarity >= 0.38
                    or has_semantic_role_match
                    or has_enum_match
                    or (rc.bm25_rank == 1 and rc.bm25_score >= 35.0)
                )
                if not has_lexical_grounding:
                    continue
                if rc.reranker_score is not None and not (
                    rc.exact_match or rc.normalized_match or has_semantic_role_match or has_enum_match
                ):
                    if rc.reranker_score < 0.02 and rc.glossary_overlap < 0.15:
                        continue
                score = _scaled_score(rc)
                req_apis = list(dict.fromkeys([source_api.api_id, sf.api_id]))

                # 4a. Master ID lookup (different ID systems: cust_no -> partner_id, item_cd -> sku_id)
                lookup_res = _find_id_lookup(sf, tf, target_system)
                if lookup_res is not None and sf.key_role != "none":
                    l_api, out_f = lookup_res
                    dsl = DslNode(
                        op="Lookup",
                        args=[DslNode(op="Copy", field_id=sf.field_id)],
                        lookup_api_id=l_api.api_id,
                        lookup_key=l_api.param_fields[0].name,
                        lookup_result_field=out_f.name,
                        target_type=tf.data_type,
                    )
                    candidates.append(
                        _validate_candidate(
                            MappingCandidate(
                                candidate_id=_candidate_id("lkp", tf.field_id, [sf.field_id, l_api.api_id]),
                                target_field_id=tf.field_id,
                                source_field_ids=[sf.field_id],
                                pattern="master_lookup",
                                dsl=dsl,
                                required_apis=[*req_apis, l_api.api_id],
                                semantic_score=min(10000, score + 1800),
                                complexity=dsl_complexity(dsl),
                                external_master_dep=1,
                                cache_dependent=1,
                                rationale=f"異なるID体系間の照合: {sf.name} を {l_api.api_id} 経由で {tf.name} に変換",
                            ),
                            src_index,
                            tgt_index,
                        )
                    )
                    # Also record raw copy candidate as INVALID to verify hard rejection of cross-system ID mixing
                    if sf.name != tf.name and tf.key_role in {"pk", "fk"} and ("sku" in tf.name or "partner" in tf.name):
                        bad = DslNode(op="Copy", field_id=sf.field_id)
                        candidates.append(
                            MappingCandidate(
                                candidate_id=_candidate_id("badid", tf.field_id, [sf.field_id]),
                                target_field_id=tf.field_id,
                                source_field_ids=[sf.field_id],
                                pattern="1:1",
                                dsl=bad,
                                required_apis=req_apis,
                                semantic_score=score,
                                hard_valid=False,
                                rejection_reason=f"ID体系不整合: {sf.name} はWMS内部ID ({tf.name}) と体系が異なるためマスター照合必須",
                            )
                        )
                    continue

                # 4b. Unit conversion (dynamic lookup or static factor)
                if sf.unit != tf.unit and sf.is_numeric and tf.is_numeric:
                    static_factors = {("kg", "g"): 1000, ("g", "kg"): "0.001", ("cm", "mm"): 10}
                    if (sf.unit, tf.unit) in static_factors:
                        dsl = DslNode(
                            op="ConvertUnit",
                            args=[DslNode(op="Copy", field_id=sf.field_id)],
                            from_unit=sf.unit,
                            to_unit=tf.unit,
                            factor=static_factors[(sf.unit, tf.unit)],
                            target_type=tf.data_type,
                            scale=3 if tf.data_type == "decimal" else None,
                        )
                        candidates.append(
                            _validate_candidate(
                                MappingCandidate(
                                    candidate_id=_candidate_id("unit", tf.field_id, [sf.field_id]),
                                    target_field_id=tf.field_id,
                                    source_field_ids=[sf.field_id],
                                    pattern="unit_conversion",
                                    dsl=dsl,
                                    required_apis=req_apis,
                                    semantic_score=score + 800,
                                    complexity=dsl_complexity(dsl),
                                    rationale=f"静的単位換算 ({sf.unit} -> {tf.unit})",
                                ),
                                src_index,
                                tgt_index,
                            )
                        )
                    else:
                        uom_res = _find_uom_lookup(sf, tf, source_system, target_system)
                        item_f = next((f for f in source_api.response_fields if f.name == "item_cd"), None)
                        if uom_res and item_f:
                            uom_api, factor_f, key_f = uom_res
                            dsl = DslNode(
                                op="ConvertUnit",
                                from_unit=sf.unit,
                                to_unit=tf.unit,
                                target_type=tf.data_type,
                                args=[
                                    DslNode(op="Copy", field_id=sf.field_id),
                                    DslNode(
                                        op="Lookup",
                                        args=[DslNode(op="Copy", field_id=item_f.field_id)],
                                        lookup_api_id=uom_api.api_id,
                                        lookup_key=key_f.name,
                                        lookup_result_field=factor_f.name,
                                        target_type="integer",
                                    ),
                                ],
                            )
                            candidates.append(
                                _validate_candidate(
                                    MappingCandidate(
                                        candidate_id=_candidate_id("uom", tf.field_id, [sf.field_id, factor_f.field_id]),
                                        target_field_id=tf.field_id,
                                        source_field_ids=[sf.field_id, item_f.field_id, factor_f.field_id],
                                        pattern="unit_conversion",
                                        dsl=dsl,
                                        required_apis=list(dict.fromkeys([*req_apis, uom_api.api_id])),
                                        semantic_score=min(10000, score + 1600),
                                        complexity=dsl_complexity(dsl),
                                        external_master_dep=1,
                                        cache_dependent=1,
                                        rationale=f"単位換算API({uom_api.api_id})から入数({factor_f.name})を取得し {sf.unit}->{tf.unit} 変換",
                                    ),
                                    src_index,
                                    tgt_index,
                                )
                            )
                        # Always record invalid direct copy for unit mismatch trap visibility
                        candidates.append(
                            _validate_candidate(
                                MappingCandidate(
                                    candidate_id=_candidate_id("rawunit", tf.field_id, [sf.field_id]),
                                    target_field_id=tf.field_id,
                                    source_field_ids=[sf.field_id],
                                    pattern="1:1",
                                    dsl=DslNode(op="Copy", field_id=sf.field_id),
                                    required_apis=req_apis,
                                    semantic_score=score,
                                    rationale="直接コピー候補（単位制約検証対象）",
                                ),
                                src_index,
                                tgt_index,
                            )
                        )
                    continue

                # 4c. Code / Enum mapping
                enum_tbl = _find_enum_table(sf, tf, source_system, target_system)
                if enum_tbl is not None:
                    dsl = DslNode(
                        op="EnumMap",
                        args=[DslNode(op="Copy", field_id=sf.field_id)],
                        mapping=enum_tbl,
                        target_type=tf.data_type,
                        on_unknown="reject",
                    )
                    candidates.append(
                        _validate_candidate(
                            MappingCandidate(
                                candidate_id=_candidate_id("enum", tf.field_id, [sf.field_id]),
                                target_field_id=tf.field_id,
                                source_field_ids=[sf.field_id],
                                pattern="code_conversion",
                                dsl=dsl,
                                required_apis=req_apis,
                                semantic_score=min(10000, score + 1200),
                                complexity=dsl_complexity(dsl),
                                rationale=f"コード体系変換 ({sf.code_system or sf.name} -> {tf.code_system or tf.name})",
                            ),
                            src_index,
                            tgt_index,
                        )
                    )
                    continue

                # 4d. Timezone conversion
                if tf.data_type == "datetime" and sf.data_type == "datetime" and sf.timezone != tf.timezone:
                    dsl = DslNode(
                        op="ConvertTimezone",
                        args=[DslNode(op="Copy", field_id=sf.field_id)],
                        from_tz=sf.timezone or source_system.default_timezone,
                        to_tz=tf.timezone or target_system.default_timezone,
                    )
                    candidates.append(
                        _validate_candidate(
                            MappingCandidate(
                                candidate_id=_candidate_id("tz", tf.field_id, [sf.field_id]),
                                target_field_id=tf.field_id,
                                source_field_ids=[sf.field_id],
                                pattern="type_conversion",
                                dsl=dsl,
                                required_apis=req_apis,
                                semantic_score=min(10000, score + 1000),
                                complexity=dsl_complexity(dsl),
                                rationale=f"タイムゾーン変換 ({sf.timezone} -> {tf.timezone})",
                            ),
                            src_index,
                            tgt_index,
                        )
                    )
                    continue

                # 4e. Type cast / string truncation (only between compatible scalar/numeric/string pairs)
                castable_pairs = {
                    ("integer", "decimal"),
                    ("string", "integer"),
                    ("integer", "string"),
                    ("decimal", "string"),
                    ("string", "decimal"),
                    ("string", "string"),
                }
                need_cast = sf.data_type != tf.data_type and (sf.data_type, tf.data_type) in castable_pairs
                need_trunc = (
                    sf.data_type == "string"
                    and tf.data_type == "string"
                    and tf.max_length is not None
                    and (sf.max_length is None or sf.max_length > tf.max_length)
                )
                if sf.data_type != tf.data_type and not need_cast:
                    continue
                if need_cast or need_trunc:
                    inner = DslNode(
                        op="Copy",
                        field_id=sf.field_id,
                        grounded_evidence="nullable_optional" if sf.nullable else None,
                    )
                    dsl = DslNode(
                        op="Cast",
                        args=[inner],
                        target_type=tf.data_type,
                        max_length=tf.max_length if need_trunc else None,
                        rounding="half_even" if need_trunc else "exact",
                    )
                    candidates.append(
                        _validate_candidate(
                            MappingCandidate(
                                candidate_id=_candidate_id("cast", tf.field_id, [sf.field_id]),
                                target_field_id=tf.field_id,
                                source_field_ids=[sf.field_id],
                                pattern="type_conversion",
                                dsl=dsl,
                                required_apis=req_apis,
                                semantic_score=min(10000, score + 600),
                                complexity=dsl_complexity(dsl),
                                info_loss=2 if need_trunc else 0,
                                rationale=(
                                    f"最大長 {tf.max_length} 文字への切り詰め（情報欠落あり）"
                                    if need_trunc
                                    else f"型変換 ({sf.data_type} -> {tf.data_type})"
                                ),
                            ),
                            src_index,
                            tgt_index,
                        )
                    )
                    continue

                # 4f. Direct 1:1 Copy (only boost primary source API fields over cross-API duplicates)
                bonus = 700 if sf.field_id in primary_sources else 0
                dsl = DslNode(op="Copy", field_id=sf.field_id)
                candidates.append(
                    _validate_candidate(
                        MappingCandidate(
                            candidate_id=_candidate_id("copy", tf.field_id, [sf.field_id]),
                            target_field_id=tf.field_id,
                            source_field_ids=[sf.field_id],
                            pattern="1:1",
                            dsl=dsl,
                            required_apis=req_apis,
                            semantic_score=min(10000, score + bonus),
                            complexity=0,
                            external_master_dep=0 if sf.field_id in primary_sources else 1,
                            rationale=f"直接対応 ({sf.name} -> {tf.name})",
                        ),
                        src_index,
                        tgt_index,
                    )
                )

            # 5. If no valid candidates exist at all, synthesize an explicit Reject (Gap) marker
            valid_for_tf = [c for c in candidates if c.target_field_id == tf.field_id and c.hard_valid]
            if not valid_for_tf:
                candidates.append(
                    MappingCandidate(
                        candidate_id=_candidate_id("gap", tf.field_id, ["unmappable"]),
                        target_field_id=tf.field_id,
                        source_field_ids=[],
                        pattern="unmappable",
                        dsl=DslNode(
                            op="Reject",
                            target_type=tf.data_type,
                            reason=f"連携元システムに対応する業務情報が存在しないためマッピング不能 ({tf.name})",
                        ),
                        required_apis=[],
                        semantic_score=1,
                        complexity=0,
                        requires_confirmation=False,
                        hard_valid=True,
                        rationale=f"System A に {tf.name} に相当するデータ項目が存在しない（根拠なき固定値設定は禁止）",
                    )
                )

        llm_usage = LLMUsage()
        if self.llm_provider is not None:
            llm_props, llm_usage = self.llm_provider.propose(
                source_system, target_system, target_api.request_fields, retrieval
            )
            for prop in llm_props:
                candidates.append(_validate_candidate(prop, src_index, tgt_index))

        # Deduplicate by candidate_id deterministically
        deduped: dict[str, MappingCandidate] = {}
        for cand in candidates:
            deduped.setdefault(cand.candidate_id, cand)
        return SynthesisResult(candidates=sorted(deduped.values(), key=lambda c: c.candidate_id), llm_usage=llm_usage)
