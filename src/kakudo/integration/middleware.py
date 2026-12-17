"""Domain-agnostic middleware catalog (conversion tables, canonical staging DB, outbox topics) and candidate synthesis."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import Field, model_validator

from .dsl import DslNode
from .schema import ApiSpec, DataType, FieldSpec, IntegrationModel, SystemSpec
from .split_shipments import SplitSettlementRule
from .synthesis import MappingCandidate, dsl_complexity

ConversionTableKind = Literal["id_crosswalk", "code_table", "routing_rule_table", "unit_rate_table"]
ConversionTableAvailability = Literal["existing", "proposed_new"]


class ConversionTableSpec(IntegrationModel):
    """Middleware conversion / routing / crosswalk table specification."""

    table_id: str
    name: str
    kind: ConversionTableKind
    availability: ConversionTableAvailability = "existing"
    description: str = ""
    key_names: list[str]
    key_semantic_roles: list[str]
    output_field_name: str
    output_semantic_role: str
    output_data_type: DataType
    output_unit: str | None = None
    output_currency: str | None = None
    output_code_system: str | None = None
    entries: dict[str, Any] = Field(default_factory=dict)
    key_domain: list[str] = Field(default_factory=list)
    bidirectional: bool = False
    latency_ms: int = 3
    setup_cost_hours: float = 0.0
    maintenance_cost_hours_per_month: float = 1.0
    staleness_risk: float = 15.0
    owner: str = "Middleware Team"
    approved: bool = True

    def lookup(self, composite_key: str) -> Any | None:
        return self.entries.get(str(composite_key))


class StagingTableSpec(IntegrationModel):
    """Canonical intermediate staging database table in the integration middleware."""

    table_id: str
    name: str
    entity: str
    primary_key: str
    write_latency_ms: int = 8
    read_latency_ms: int = 4
    setup_cost_hours: float = 16.0
    columns: list[FieldSpec] = Field(default_factory=list)


class OutboxTopicSpec(IntegrationModel):
    """Transactional Outbox topic for event-driven fan-out delivery."""

    topic_id: str
    source_table_id: str
    event_type: str
    subscribers: list[str] = Field(default_factory=list)
    idempotency_key: str
    ordering_key: str
    max_retries: int = 3
    delivery_latency_ms: int = 25


class SplitDestination(IntegrationModel):
    warehouse: str = Field(min_length=1)
    carrier: str = Field(min_length=1)
    account: str = Field(min_length=1)


class SplitLoadRule(IntegrationModel):
    """Whole-line split, with one dispatch and journal per temperature band."""

    prefecture: str = Field(min_length=1)
    routes: dict[str, SplitDestination] = Field(min_length=2)
    tax_categories: dict[str, str] = Field(min_length=1)
    revision: str = Field(min_length=1)
    source: Literal["synthetic", "approved"]
    evidence: str = Field(min_length=1)
    reviewer: str = ""
    unresolved: list[str] = Field(default_factory=list)
    settlement: SplitSettlementRule | None = None

    @model_validator(mode="after")
    def validate_scope(self):
        if set(self.routes) - {"AMBIENT", "CHILLED", "FROZEN"}:
            raise ValueError("Unknown temperature band in split rule")
        if not self.evidence.strip() or (self.source == "approved" and not self.reviewer.strip()):
            raise ValueError("The split rule needs an evidence reference and an approver for approved use")
        return self


class MiddlewareCatalog(IntegrationModel):
    """Machine-readable catalog of intermediate DB tables, conversion tables, and outbox topics."""

    hub_id: str = "middleware_hub"
    name: str = "Canonical Integration Middleware Hub"
    version: str = "1.0.0"
    conversion_tables: list[ConversionTableSpec] = Field(default_factory=list)
    staging_tables: list[StagingTableSpec] = Field(default_factory=list)
    outbox_topics: list[OutboxTopicSpec] = Field(default_factory=list)
    mixed_load_rules: dict[str, str] = Field(default_factory=dict)
    routing_revision: str = ""
    split_load_rules: list[SplitLoadRule] = Field(default_factory=list)

    @model_validator(mode="after")
    def unique_split_scopes(self):
        scopes = {(r.prefecture, frozenset(r.routes)) for r in self.split_load_rules}
        if len(scopes) != len(self.split_load_rules):
            raise ValueError("Multiple split rules apply to the same order")
        return self

    def execution_spec(self) -> dict:
        # Keep identities of catalogs saved before split rules were introduced.
        result = self.model_dump(mode="json", exclude=set() if self.split_load_rules else {"split_load_rules"})
        for rule in result.get("split_load_rules", []):
            if rule["settlement"] is None:
                del rule["settlement"]
        return result

    def get_table(self, table_id: str) -> ConversionTableSpec:
        for t in self.conversion_tables:
            if t.table_id == table_id:
                return t
        raise KeyError(f"Unknown conversion table {table_id!r}")

    def get_staging(self, table_id: str) -> StagingTableSpec:
        for s in self.staging_tables:
            if s.table_id == table_id:
                return s
        raise KeyError(f"Unknown staging table {table_id!r}")

    def all_staging_fields(self) -> list[FieldSpec]:
        return [col for st in self.staging_tables for col in st.columns]

    def to_hub_system_spec(self) -> SystemSpec:
        """Expose middleware staging tables as a full SystemSpec (write Ingress APIs + read Egress APIs)."""
        apis: list[ApiSpec] = []
        for st in self.staging_tables:
            req_fields = [
                col.model_copy(
                    update={
                        "field_id": f"{self.hub_id}:staging_write:{st.table_id}:request:{col.json_path}",
                        "api_id": f"staging_write:{st.table_id}",
                        "direction": "request",
                    }
                )
                for col in st.columns
            ]
            apis.append(
                ApiSpec(
                    api_id=f"staging_write:{st.table_id}",
                    system_id=self.hub_id,
                    method="UPSERT",
                    path=f"db://{self.hub_id}/{st.table_id}",
                    business_purpose=f"中間DB ({st.name}) 正規化・永続化 (Ingress)",
                    entity=st.entity,
                    access_mode="write",
                    idempotent=True,
                    latency_ms=st.write_latency_ms,
                    cost_per_call=0.0001,
                    request_fields=req_fields,
                )
            )
            apis.append(
                ApiSpec(
                    api_id=f"staging_db:{st.table_id}",
                    system_id=self.hub_id,
                    method="SQL",
                    path=f"db://{self.hub_id}/{st.table_id}",
                    business_purpose=f"中間DB ({st.name}) 読み取り・Outbox配信 (Egress)",
                    entity=st.entity,
                    access_mode="read",
                    idempotent=True,
                    latency_ms=st.read_latency_ms,
                    cost_per_call=0.0001,
                    response_fields=list(st.columns),
                )
            )
        return SystemSpec(
            system_id=self.hub_id,
            name=self.name,
            version=self.version,
            default_timezone="UTC",
            default_currency="JPY",
            apis=apis,
        )

    def to_pseudo_apis(self) -> dict[str, ApiSpec]:
        """Expose staging tables and conversion tables as virtual ApiSpec descriptors for planning."""
        apis: dict[str, ApiSpec] = {}
        for st in self.staging_tables:
            apis[f"staging_db:{st.table_id}"] = ApiSpec(
                api_id=f"staging_db:{st.table_id}",
                system_id=self.hub_id,
                method="SQL",
                path=f"db://{self.hub_id}/{st.table_id}",
                business_purpose=f"中間DB ({st.name}) 読み取り",
                entity=st.entity,
                access_mode="read",
                idempotent=True,
                latency_ms=st.read_latency_ms,
                cost_per_call=0.0001,
                response_fields=list(st.columns),
            )
        for tbl in self.conversion_tables:
            apis[f"conversion_table:{tbl.table_id}"] = ApiSpec(
                api_id=f"conversion_table:{tbl.table_id}",
                system_id=self.hub_id,
                method="LOOKUP",
                path=f"mw://tables/{tbl.table_id}",
                business_purpose=f"変換テーブル ({tbl.name})",
                entity=tbl.output_field_name,
                access_mode="read",
                idempotent=True,
                latency_ms=tbl.latency_ms,
                cost_per_call=0.0001,
            )
        return apis


class _CatalogScope(IntegrationModel):
    conversion_tables: set[str]
    exclude_columns: dict[str, set[str]] = Field(default_factory=dict)
    subscribers: set[str]


def load_middleware_catalog(path: Path, *, scope: str | None = None) -> MiddlewareCatalog:
    """Load middleware hub YAML containing conversion tables, staging DB tables, and outbox topics."""
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    hub_id = str(raw.get("hub_id", "middleware_hub"))
    tables = [ConversionTableSpec.model_validate(item) for item in raw.get("conversion_tables", [])]
    stagings: list[StagingTableSpec] = []
    for st_raw in raw.get("staging_tables", []):
        st_id = str(st_raw["table_id"])
        cols: list[FieldSpec] = []
        for col in st_raw.get("columns", []):
            raw_name = str(col["name"])
            parent_arr = col.get("parent_array_path")
            if parent_arr:
                prefix = f"{str(parent_arr).removeprefix('$.')}."
                leaf_name = raw_name[len(prefix):] if raw_name.startswith(prefix) else raw_name
            else:
                leaf_name = raw_name
            json_path = col.get("json_path") or (f"{parent_arr}.{leaf_name}" if parent_arr else f"$.{leaf_name}")
            cols.append(
                FieldSpec(
                    field_id=f"{hub_id}:staging_db:{st_id}:response:{json_path}",
                    system_id=hub_id,
                    api_id=f"staging_db:{st_id}",
                    direction="response",
                    name=leaf_name,
                    json_path=json_path,
                    ja_definition=col.get("ja_definition", ""),
                    en_definition=col.get("en_definition", ""),
                    data_type=col["data_type"],
                    required=bool(col.get("required", False)),
                    nullable=bool(col.get("nullable", False)),
                    max_length=col.get("max_length"),
                    unit=col.get("unit"),
                    currency=col.get("currency"),
                    code_system=col.get("code_system"),
                    enum_values=col.get("enum_values"),
                    timezone=col.get("timezone"),
                    key_role=col.get("key_role", "none"),
                    entity=st_raw.get("entity", ""),
                    semantic_role=col.get("semantic_role"),
                    granularity=col.get("granularity", "header"),
                    lifecycle_stage=col.get("lifecycle_stage", "allocated"),
                    parent_array_path=parent_arr,
                    certainty=col.get("certainty", "spec_fact"),
                )
            )
        stagings.append(
            StagingTableSpec(
                table_id=st_id,
                name=st_raw["name"],
                entity=st_raw.get("entity", ""),
                primary_key=st_raw.get("primary_key", "id"),
                write_latency_ms=int(st_raw.get("write_latency_ms", 8)),
                read_latency_ms=int(st_raw.get("read_latency_ms", 4)),
                setup_cost_hours=float(st_raw.get("setup_cost_hours", 16.0)),
                columns=cols,
            )
        )
    topics = [OutboxTopicSpec.model_validate(item) for item in raw.get("outbox_topics", [])]
    if scope is not None:
        scopes = raw.get("scopes", {})
        if scope not in scopes:
            raise ValueError(f"Unknown middleware scope {scope!r}")
        selection = _CatalogScope.model_validate(scopes[scope])
        if selection.conversion_tables - {table.table_id for table in tables}:
            raise ValueError("Unknown conversion table in scope")
        if selection.subscribers - {s for topic in topics for s in topic.subscribers}:
            raise ValueError("Unknown subscriber in scope")
        if selection.exclude_columns.keys() - {st.table_id for st in stagings}:
            raise ValueError("Unknown staging table in scope")
        tables = [table for table in tables if table.table_id in selection.conversion_tables]
        for staging in stagings:
            excluded = selection.exclude_columns.get(staging.table_id, set())
            if excluded - {col.name for col in staging.columns}:
                raise ValueError(f"Unknown column in scope for {staging.table_id}")
            staging.columns = [col for col in staging.columns if col.name not in excluded]
        for topic in topics:
            topic.subscribers = [s for s in topic.subscribers if s in selection.subscribers]
    return MiddlewareCatalog(
        hub_id=hub_id,
        name=raw.get("name", hub_id),
        version=str(raw.get("version", "1.0.0")),
        conversion_tables=tables,
        staging_tables=stagings,
        outbox_topics=topics,
        mixed_load_rules=raw.get("mixed_load_rules", {}),
        routing_revision=raw.get("routing_revision", ""),
        split_load_rules=raw.get("split_load_rules", []),
    )


def _mw_candidate_id(prefix: str, target_id: str, parts: list[str]) -> str:
    digest = hashlib.sha1(f"{target_id}|{'|'.join(parts)}".encode("utf-8")).hexdigest()[:8]
    leaf = target_id.rsplit(":", 1)[-1].lstrip("$.").replace("[*].", "_")
    return f"{prefix}:{leaf}:{digest}"


def _pick_key_field_for_role(
    role: str,
    target_field: FieldSpec,
    available_sources: list[FieldSpec],
    preferred_api_ids: set[str],
    key_name: str | None = None,
) -> FieldSpec | None:
    matches = [sf for sf in available_sources if sf.semantic_role == role]
    if not matches:
        return None
    if key_name:
        exact = [sf for sf in matches if sf.name == key_name]
        if exact:
            matches = exact
        elif len({sf.name for sf in matches}) > 1:
            return None
    matches.sort(
        key=lambda sf: (
            0 if sf.api_id in preferred_api_ids else 1,
            0 if bool(sf.parent_array_path) == bool(target_field.parent_array_path) else 1,
            0 if sf.parent_array_path is None else 1,
            sf.field_id,
        )
    )
    return matches[0]


def synthesize_conversion_table_candidates(
    target_fields: list[FieldSpec],
    available_sources: list[FieldSpec],
    catalog: MiddlewareCatalog,
    *,
    preferred_api_ids: set[str] | None = None,
    allow_proposed_tables: bool = True,
) -> list[MappingCandidate]:
    """Synthesize conversion-table Lookup (and ConvertUnit via rate table) candidates using semantic_role."""
    pref = preferred_api_ids or set()
    out: list[MappingCandidate] = []
    for tf in target_fields:
        for tbl in catalog.conversion_tables:
            if not allow_proposed_tables and tbl.availability == "proposed_new":
                continue

            # Case A: Unit-rate conversion table (e.g. BOX -> PCS pack table stored in middleware)
            if (
                tbl.kind == "unit_rate_table"
                and tf.is_numeric
                and tf.unit
                and tbl.output_unit is None
                and tbl.output_semantic_role == "pack_conversion_factor"
            ):
                qty_src = next(
                    (
                        sf
                        for sf in available_sources
                        if sf.is_numeric
                        and sf.semantic_role == tf.semantic_role
                        and sf.unit
                        and sf.unit != tf.unit
                        and bool(sf.parent_array_path) == bool(tf.parent_array_path)
                    ),
                    None,
                )
                key_src = (
                    _pick_key_field_for_role(tbl.key_semantic_roles[0], tf, available_sources, pref)
                    if tbl.key_semantic_roles
                    else None
                )
                if qty_src is not None and key_src is not None:
                    dsl = DslNode(
                        op="ConvertUnit",
                        from_unit=qty_src.unit,
                        to_unit=tf.unit,
                        target_type=tf.data_type,
                        args=[
                            DslNode(op="Copy", field_id=qty_src.field_id),
                            DslNode(
                                op="Lookup",
                                lookup_source="conversion_table",
                                lookup_api_id=tbl.table_id,
                                lookup_key="+".join(tbl.key_names),
                                lookup_result_field=tbl.output_field_name,
                                target_type=tbl.output_data_type,
                                args=[DslNode(op="Copy", field_id=key_src.field_id)],
                            ),
                        ],
                    )
                    src_ids = list(dict.fromkeys([qty_src.field_id, key_src.field_id]))
                    deps = list(dict.fromkeys([qty_src.api_id, key_src.api_id, f"conversion_table:{tbl.table_id}"]))
                    need_conf = (not tbl.approved) or (tbl.availability == "proposed_new")
                    out.append(
                        MappingCandidate(
                            candidate_id=_mw_candidate_id("mw_uom", tf.field_id, [tbl.table_id, *src_ids]),
                            target_field_id=tf.field_id,
                            source_field_ids=src_ids,
                            pattern="unit_conversion",
                            dsl=dsl,
                            required_apis=deps,
                            semantic_score=9150,
                            complexity=dsl_complexity(dsl),
                            external_master_dep=1,
                            cache_dependent=1,
                            requires_confirmation=need_conf,
                            certainty="spec_fact" if not need_conf else "unconfirmed",
                            rationale=f"中間変換表 {tbl.name} ({tbl.table_id}) で換算係数を取得し {qty_src.unit}->{tf.unit} 変換",
                        )
                    )
                continue

            # Case B: Output semantic_role matches target semantic_role (and reverse if bidirectional)
            variants: list[tuple[list[str], list[str], str, str, bool]] = [
                (tbl.key_semantic_roles, tbl.key_names, tbl.output_semantic_role, tbl.output_field_name, False)
            ]
            if tbl.bidirectional and len(tbl.key_semantic_roles) == 1:
                variants.append(
                    ([tbl.output_semantic_role], [tbl.output_field_name], tbl.key_semantic_roles[0], tbl.key_names[0], True)
                )

            for req_key_roles, req_key_names, out_role, out_fname, is_rev in variants:
                role_match = bool(tf.semantic_role and out_role == tf.semantic_role)
                code_match = bool((not is_rev) and tf.code_system and tbl.output_code_system == tf.code_system)
                if (
                    not is_rev
                    and tf.code_system
                    and tbl.output_code_system
                    and tbl.output_code_system != tf.code_system
                ):
                    continue
                if not (role_match or code_match):
                    continue
                if tbl.bidirectional and out_role in req_key_roles and tf.name != out_fname:
                    continue
                if not is_rev:
                    if tbl.output_data_type != tf.data_type and not (
                        {tbl.output_data_type, tf.data_type} == {"string", "enum"}
                    ):
                        continue
                    if tbl.output_unit and tf.unit and tbl.output_unit != tf.unit:
                        continue

                key_fields: list[FieldSpec] = []
                for k_role, k_name in zip(req_key_roles, req_key_names, strict=True):
                    kf = _pick_key_field_for_role(k_role, tf, available_sources, pref, k_name)
                    if kf is None:
                        key_fields = []
                        break
                    key_fields.append(kf)
                if not key_fields or (
                    tbl.bidirectional and out_role in req_key_roles and [k.name for k in key_fields] != req_key_names
                ):
                    continue

                dsl = DslNode(
                    op="Lookup",
                    lookup_source="conversion_table",
                    lookup_api_id=tbl.table_id,
                    lookup_key="+".join(req_key_names),
                    lookup_result_field=out_fname,
                    target_type=tf.data_type,
                    args=[DslNode(op="Copy", field_id=kf.field_id) for kf in key_fields],
                )
                src_ids = list(dict.fromkeys(kf.field_id for kf in key_fields))
                deps = list(dict.fromkeys([*(kf.api_id for kf in key_fields), f"conversion_table:{tbl.table_id}"]))
                need_conf = (not tbl.approved) or (tbl.availability == "proposed_new")
                base_score = 9250 if not need_conf else 8650
                q_text = (
                    f"中間変換テーブル '{tbl.name}' ({tbl.table_id}: {' + '.join(req_key_names)} -> {out_fname}) "
                    "を新設・承認して連携を成立させてよいか。"
                    if need_conf
                    else None
                )
                out.append(
                    MappingCandidate(
                        candidate_id=_mw_candidate_id("mw_tbl", tf.field_id, [tbl.table_id, out_fname, *src_ids]),
                        target_field_id=tf.field_id,
                        source_field_ids=src_ids,
                        pattern="code_conversion" if tbl.kind == "code_table" else "master_lookup",
                        dsl=dsl,
                        required_apis=deps,
                        semantic_score=base_score,
                        complexity=dsl_complexity(dsl),
                        external_master_dep=1,
                        cache_dependent=1,
                        requires_confirmation=need_conf,
                        question_text=q_text,
                        question_contact=tbl.owner if need_conf else None,
                        question_impact=f"{tf.api_id}.{tf.name} を変換表経由で自動算出" if need_conf else None,
                        fallback_policy="未承認の間は Strict モードで保留・Confirm 待ち" if need_conf else None,
                        certainty="spec_fact" if not need_conf else "unconfirmed",
                        rationale=(
                            f"{'新規提案' if tbl.availability == 'proposed_new' else '既存'}中間変換表"
                            f"{'(逆引き)' if is_rev else ''} "
                            f"{tbl.table_id} ({' + '.join(k.name for k in key_fields)} -> {out_fname})"
                        ),
                    )
                )
    return out


def synthesize_staging_db_candidates(
    target_fields: list[FieldSpec],
    catalog: MiddlewareCatalog,
    source_systems: list[SystemSpec] | None = None,
    *,
    allowed_table_ids: set[str] | None = None,
) -> list[MappingCandidate]:
    """Synthesize direct/transformed mapping candidates sourced from Canonical Staging DB columns."""
    enum_maps: dict[str, dict[str, str]] = {}
    for sys in source_systems or []:
        enum_maps.update(sys.enum_mappings)

    if allowed_table_ids is None:
        staging_cols = catalog.all_staging_fields()
    else:
        staging_cols = [col for st in catalog.staging_tables if st.table_id in allowed_table_ids for col in st.columns]
    out: list[MappingCandidate] = []
    for tf in target_fields:
        if not tf.semantic_role:
            continue
        matches = [c for c in staging_cols if c.semantic_role == tf.semantic_role]
        matches.sort(
            key=lambda c: (
                0 if c.name == tf.name else 1,
                0 if (tf.code_system and c.code_system == tf.code_system) else 1,
                c.field_id,
            )
        )
        for col in matches:
            if bool(col.parent_array_path) != bool(tf.parent_array_path):
                continue
            if any(
                t.bidirectional
                and t.output_semantic_role == tf.semantic_role
                and tf.name in [t.output_field_name, *t.key_names]
                and tf.name != col.name
                and col.name in [t.output_field_name, *t.key_names]
                for t in catalog.conversion_tables
            ):
                continue
            if col.currency and tf.currency and col.currency != tf.currency:
                continue
            if tf.code_system and col.code_system != tf.code_system and not (
                tf.enum_values and col.enum_values
            ):
                continue

            dsl: DslNode | None = None
            pattern = "1:1"
            loss = 0
            rationale = f"中間DB {col.api_id}.{col.name} から取得"
            score = 9350

            if col.data_type == tf.data_type and col.unit == tf.unit and col.timezone == tf.timezone:
                if col.data_type == "string" and tf.max_length and (col.max_length is None or col.max_length > tf.max_length):
                    dsl = DslNode(op="Cast", target_type="string", max_length=tf.max_length, rounding="half_even", args=[DslNode(op="Copy", field_id=col.field_id)])
                    pattern = "type_conversion"
                    loss = 1
                    rationale = f"中間DB {col.api_id}.{col.name} を最大 {tf.max_length} 文字に切り詰めて連携"
                    score = 9100
                elif tf.enum_values and col.enum_values and set(str(v) for v in col.enum_values) != set(str(v) for v in tf.enum_values):
                    for tbl in enum_maps.values():
                        if {str(v) for v in col.enum_values} <= set(tbl.keys()) and {str(v) for v in tbl.values()} <= {str(v) for v in tf.enum_values}:
                            dsl = DslNode(op="EnumMap", mapping=dict(tbl), target_type=tf.data_type, on_unknown="reject", args=[DslNode(op="Copy", field_id=col.field_id)])
                            pattern = "code_conversion"
                            rationale = f"中間DB {col.api_id}.{col.name} をコード変換して連携"
                            score = 9200
                            break
                else:
                    dsl = DslNode(op="Copy", field_id=col.field_id)
            elif col.data_type == "datetime" and tf.data_type == "datetime" and col.timezone != tf.timezone:
                dsl = DslNode(
                    op="ConvertTimezone",
                    from_tz=col.timezone or "UTC",
                    to_tz=tf.timezone or "UTC",
                    args=[DslNode(op="Copy", field_id=col.field_id)],
                )
                pattern = "type_conversion"
                rationale = f"中間DB {col.api_id}.{col.name} ({col.timezone}->{tf.timezone}) タイムゾーン変換"
                score = 9250
            elif col.is_numeric and tf.is_numeric and col.unit != tf.unit:
                static_rates: dict[tuple[str | None, str | None], str] = {
                    ("g", "kg"): "0.001",
                    ("kg", "g"): "1000",
                    ("cm", "mm"): "10",
                }
                if (col.unit, tf.unit) in static_rates:
                    dsl = DslNode(
                        op="ConvertUnit",
                        from_unit=col.unit,
                        to_unit=tf.unit,
                        factor=static_rates[(col.unit, tf.unit)],
                        target_type=tf.data_type,
                        scale=3 if tf.data_type == "decimal" else None,
                        args=[DslNode(op="Copy", field_id=col.field_id)],
                    )
                    pattern = "unit_conversion"
                    rationale = f"中間DB {col.api_id}.{col.name} 単位変換 ({col.unit}->{tf.unit})"
                    score = 9200
            elif (col.data_type, tf.data_type) in {("integer", "string"), ("string", "integer"), ("decimal", "integer")}:
                dsl = DslNode(op="Cast", target_type=tf.data_type, rounding="half_even", args=[DslNode(op="Copy", field_id=col.field_id)])
                pattern = "type_conversion"
                loss = 1 if (col.data_type == "decimal" and tf.data_type == "integer") else 0
                rationale = f"中間DB {col.api_id}.{col.name} 型変換 ({col.data_type}->{tf.data_type})"
                score = 9100

            if dsl is not None:
                bonus = 180 if col.name == tf.name else 0
                out.append(
                    MappingCandidate(
                        candidate_id=_mw_candidate_id("stg_db", tf.field_id, [col.field_id]),
                        target_field_id=tf.field_id,
                        source_field_ids=[col.field_id],
                        pattern=pattern,
                        dsl=dsl,
                        required_apis=[col.api_id],
                        semantic_score=min(10000, score + bonus),
                        complexity=dsl_complexity(dsl),
                        info_loss=loss,
                        rationale=rationale,
                    )
                )
    return out
