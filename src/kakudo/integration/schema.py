"""OpenAPI 3.1 / JSON Schema semantic catalog models and parser."""

from __future__ import annotations

import json
import re
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from urllib.parse import unquote

import yaml
from pydantic import BaseModel, ConfigDict, Field

Certainty = Literal["spec_fact", "sample_observed", "llm_inferred", "unconfirmed"]
DataType = Literal[
    "string", "integer", "decimal", "boolean", "date", "datetime", "enum", "object", "array"
]
Granularity = Literal["master", "header", "line", "inventory", "event"]
LifecycleStage = Literal[
    "master",
    "inventory",
    "order_draft",
    "order_confirmed",
    "planned_delivery",
    "allocated",
    "picking",
    "shipped_confirmed",
    "delivered",
    "billed",
    "cancelled",
]
Direction = Literal["request", "response", "param"]
KeyRole = Literal["pk", "fk", "none"]
AccessMode = Literal["read", "write"]


class IntegrationModel(BaseModel):
    """Base contract for semantic integration artifacts."""

    model_config = ConfigDict(extra="forbid")


class FieldSpec(IntegrationModel):
    """Machine-readable semantic and structural definition of an API field."""

    field_id: str
    system_id: str
    api_id: str
    direction: Direction
    name: str
    json_path: str
    ja_definition: str = ""
    en_definition: str = ""
    data_type: DataType
    required: bool = False
    nullable: bool = False
    min_length: int | None = None
    max_length: int | None = None
    precision: int | None = None
    scale: int | None = None
    minimum: str | int | float | None = None
    maximum: str | int | float | None = None
    unit: str | None = None
    currency: str | None = None
    code_system: str | None = None
    enum_values: list[str | int] | None = None
    enum_descriptions: dict[str, str] = Field(default_factory=dict)
    timezone: str | None = None
    key_role: KeyRole = "none"
    fk_target: str | None = None
    entity: str = ""
    semantic_role: str | None = None
    granularity: Granularity = "header"
    lifecycle_stage: LifecycleStage = "master"
    related_fields: list[str] = Field(default_factory=list)
    sample_values: list[Any] = Field(default_factory=list)
    constraints: list[str] = Field(default_factory=list)
    source_citation: str = ""
    certainty: Certainty = "spec_fact"
    default_value: Any = None
    has_explicit_default: bool = False
    parent_array_path: str | None = None
    deprecated: bool = False

    @property
    def is_numeric(self) -> bool:
        return self.data_type in {"integer", "decimal"}


class ApiSpec(IntegrationModel):
    """API-level structural, behavioral, and operational metadata."""

    api_id: str
    system_id: str
    method: str
    path: str
    operation_id: str = ""
    business_purpose: str = ""
    entity: str = ""
    access_mode: AccessMode = "read"
    idempotent: bool = True
    idempotency_key_field: str | None = None
    preconditions: list[str] = Field(default_factory=list)
    state_effects: list[str] = Field(default_factory=list)
    required_permissions: list[str] = Field(default_factory=list)
    rate_limit_rpm: int = 600
    latency_ms: int = 40
    cost_per_call: float = 0.001
    pagination: str | None = None
    version: str = "1.0"
    deprecated: bool = False
    related_apis: list[str] = Field(default_factory=list)
    lookup_keys: list[str] = Field(default_factory=list)
    request_fields: list[FieldSpec] = Field(default_factory=list)
    response_fields: list[FieldSpec] = Field(default_factory=list)
    param_fields: list[FieldSpec] = Field(default_factory=list)
    parameter_locations: dict[str, str] = Field(default_factory=dict)

    @property
    def all_fields(self) -> list[FieldSpec]:
        return [*self.param_fields, *self.request_fields, *self.response_fields]


class SystemSpec(IntegrationModel):
    """Complete semantic catalog of one system's APIs and fields."""

    system_id: str
    name: str
    version: str
    default_timezone: str = "UTC"
    default_currency: str = "JPY"
    apis: list[ApiSpec] = Field(default_factory=list)
    enum_mappings: dict[str, dict[str, str]] = Field(default_factory=dict)
    unit_conversions: dict[str, str] = Field(default_factory=dict)

    def get_api(self, api_id: str) -> ApiSpec:
        for api in self.apis:
            if api.api_id == api_id:
                return api
        raise KeyError(f"Unknown API {api_id!r} in system {self.system_id!r}")

    def all_fields(self, *, direction: Direction | None = None) -> list[FieldSpec]:
        fields = [f for api in self.apis for f in api.all_fields]
        if direction is None:
            return fields
        return [f for f in fields if f.direction == direction]

    def field_index(self) -> dict[str, FieldSpec]:
        return {f.field_id: f for f in self.all_fields()}


def _resolve_pointer(root: dict[str, Any], ref: str, trail: tuple[str, ...]) -> tuple[dict[str, Any], tuple[str, ...]]:
    """Resolve a local JSON Pointer (#/...) with cycle detection."""
    if not isinstance(ref, str) or (ref != "#" and not ref.startswith("#/")):
        raise ValueError(f"Only local JSON Pointer $ref is supported, got {ref!r}")
    decoded = unquote(ref)
    if decoded in trail:
        raise ValueError(f"Cyclic $ref detected: {' -> '.join((*trail, decoded))}")
    current: Any = root
    if decoded != "#":
        for raw_segment in decoded[2:].split("/"):
            if re.search(r"~(?![01])", raw_segment):
                raise ValueError(f"Invalid JSON Pointer escape in {ref!r}")
            segment = raw_segment.replace("~1", "/").replace("~0", "~")
            if isinstance(current, dict) and segment in current:
                current = current[segment]
            elif isinstance(current, list) and re.fullmatch(r"0|[1-9][0-9]*", segment):
                idx = int(segment)
                if idx >= len(current):
                    raise ValueError(f"JSON Pointer index out of range: {ref!r}")
                current = current[idx]
            else:
                raise ValueError(f"Unresolvable JSON Pointer {ref!r}")
    if not isinstance(current, dict):
        raise ValueError(f"Resolved schema node at {ref!r} must be an object")
    return current, (*trail, decoded)


def _resolve_node(
    root: dict[str, Any],
    node: dict[str, Any],
    trail: tuple[str, ...] = (),
) -> tuple[dict[str, Any], tuple[str, ...]]:
    current = dict(node)
    while "$ref" in current:
        ref = current["$ref"]
        target, trail = _resolve_pointer(root, ref, trail)
        siblings = {k: v for k, v in current.items() if k != "$ref"}
        current = {**target, **siblings}
    return current, trail


def _infer_data_type(node: dict[str, Any]) -> tuple[DataType, bool]:
    raw_type = node.get("type")
    nullable = bool(node.get("nullable", False))
    if isinstance(raw_type, list):
        nullable = nullable or ("null" in raw_type)
        non_null = [t for t in raw_type if t != "null"]
        raw_type = non_null[0] if non_null else "string"
    if node.get("enum") is not None and raw_type in {None, "string", "integer"}:
        # Preserve integer enum when explicit x-kakudo-preserve-int, else enum.
        return ("enum", nullable)
    fmt = node.get("format", "")
    if raw_type == "string":
        if fmt == "date":
            return "date", nullable
        if fmt == "date-time":
            return "datetime", nullable
        return "string", nullable
    if raw_type == "integer":
        return "integer", nullable
    if raw_type == "number":
        return "decimal", nullable
    if raw_type == "boolean":
        return "boolean", nullable
    if raw_type == "array":
        return "array", nullable
    if raw_type == "object":
        return "object", nullable
    return "string", nullable


def _scale_from_node(node: dict[str, Any], data_type: DataType) -> int | None:
    if "x-scale" in node:
        return int(node["x-scale"])
    if data_type == "decimal" and "multipleOf" in node:
        step = Decimal(str(node["multipleOf"]))
        if not step.is_finite() or step <= 0:
            raise ValueError("multipleOf must be positive")
        exponent = step.normalize().as_tuple().exponent
        return max(0, -exponent) if isinstance(exponent, int) else None
    return None


_UNSUPPORTED_COMPOSITION = {
    "oneOf", "anyOf", "not", "if", "then", "else", "dependentSchemas", "dependentRequired",
}
_UNSUPPORTED_IN_INTERSECTION = {
    "additionalProperties", "unevaluatedProperties", "patternProperties", "propertyNames",
    "contains", "prefixItems", "uniqueItems", "minItems", "maxItems", "minProperties",
    "maxProperties", "const", "pattern", "exclusiveMinimum", "exclusiveMaximum",
}


def _pointer_token(token: str) -> str:
    return token.replace("~", "~0").replace("/", "~1")


def _schema_types(schema: dict[str, Any]) -> set[str]:
    type_ = schema["type"]
    types = set(type_ if isinstance(type_, list) else [type_])
    if schema.get("nullable"):
        types.add("null")
    return types


def _intersect_schema(left: dict[str, Any], right: dict[str, Any], location: str) -> dict[str, Any]:
    unsupported = _UNSUPPORTED_IN_INTERSECTION.intersection(left.keys() | right.keys())
    if unsupported:
        raise ValueError(f"{location}: allOf constraint not supported: {', '.join(sorted(unsupported))}")
    result = {**left, **right}
    if "type" in left and "type" in right:
        a, b = _schema_types(left), _schema_types(right)
        types = a & b
        if "number" in a and "integer" in b or "integer" in a and "number" in b:
            types.add("integer")
        if not types:
            raise ValueError(f"{location}: incompatible allOf types")
        result["type"] = next(iter(types)) if len(types) == 1 else sorted(types)
        result.pop("nullable", None)
    if "properties" in left and "properties" in right:
        props = {**left["properties"], **right["properties"]}
        for name in left["properties"].keys() & right["properties"].keys():
            props[name] = _intersect_schema(left["properties"][name], right["properties"][name],
                                            f"{location}/properties/{_pointer_token(name)}")
        result["properties"] = props
    if "items" in left and "items" in right:
        result["items"] = _intersect_schema(left["items"], right["items"], f"{location}/items")
    if "required" in left and "required" in right:
        result["required"] = list(dict.fromkeys([*left["required"], *right["required"]]))
    for key, pick in (("minimum", max), ("maximum", min), ("minLength", max), ("maxLength", min)):
        if key in left and key in right:
            result[key] = pick(left[key], right[key], key=lambda value: Decimal(str(value)))
    for lower, upper in (("minimum", "maximum"), ("minLength", "maxLength")):
        if lower in result and upper in result and Decimal(str(result[lower])) > Decimal(str(result[upper])):
            raise ValueError(f"{location}: incompatible allOf bounds {lower} and {upper}")
    if "enum" in left and "enum" in right:
        result["enum"] = [value for value in left["enum"] if value in right["enum"]]
        if not result["enum"]:
            raise ValueError(f"{location}: incompatible allOf enum values")
    for key in ("format", "multipleOf", "x-unit", "x-currency", "x-scale", "x-code-system"):
        if key in left and key in right and left[key] != right[key]:
            raise ValueError(f"{location}: incompatible allOf constraint {key}")
    return result


def _normalize_schema(root: dict[str, Any], node: Any, location: str,
                      trail: tuple[str, ...] = ()) -> dict[str, Any]:
    if not isinstance(node, dict):
        raise ValueError(f"{location}: unsupported schema, expected an object")
    unsupported = _UNSUPPORTED_COMPOSITION.intersection(node)
    if unsupported:
        raise ValueError(f"{location}: unsupported schema keyword {', '.join(sorted(unsupported))}")
    own = {key: value for key, value in node.items() if key not in {"$ref", "allOf"}}
    if "properties" in own:
        own["properties"] = {
            name: _normalize_schema(root, value, f"{location}/properties/{_pointer_token(name)}", trail)
            for name, value in own["properties"].items()
        }
    if "items" in own:
        own["items"] = _normalize_schema(root, own["items"], f"{location}/items", trail)
    if "$ref" in node:
        target, refs = _resolve_pointer(root, node["$ref"], trail)
        resolved = _normalize_schema(root, target, location, refs)
        own = _intersect_schema(resolved, own, location) if own else resolved
    if "allOf" in node:
        branches = node["allOf"]
        if not isinstance(branches, list) or not branches:
            raise ValueError(f"{location}/allOf: expected a non-empty list of schemas")
        combined: dict[str, Any] = {}
        for index, branch in enumerate(branches):
            value = _normalize_schema(root, branch, f"{location}/allOf/{index}", trail)
            combined = _intersect_schema(combined, value, location)
        own = _intersect_schema(combined, own, location)
    return own


def _flatten_schema(
    resolved: dict[str, Any],
    *,
    system_id: str,
    api_id: str,
    direction: Direction,
    json_path: str,
    pointer: str,
    required: bool,
    entity_default: str,
    granularity_default: Granularity,
    lifecycle_default: LifecycleStage,
    source_doc: str,
    parent_array_path: str | None = None,
    overlay_fields: dict[str, dict[str, Any]] | None = None,
) -> list[FieldSpec]:
    schema_type = resolved.get("type")
    if isinstance(schema_type, list):
        non_null = [t for t in schema_type if t != "null"]
        schema_type = non_null[0] if non_null else "object"

    if schema_type in {None, "object"} and "properties" in resolved:
        req_set = set(resolved.get("required", []))
        fields: list[FieldSpec] = []
        for prop_name, prop_node in resolved.get("properties", {}).items():
            child_path = f"{json_path}.{prop_name}"
            child_pointer = f"{pointer}/properties/{_pointer_token(prop_name)}"
            fields.extend(
                _flatten_schema(
                    prop_node,
                    system_id=system_id,
                    api_id=api_id,
                    direction=direction,
                    json_path=child_path,
                    pointer=child_pointer,
                    required=prop_name in req_set,
                    entity_default=resolved.get("x-entity", entity_default),
                    granularity_default=resolved.get("x-granularity", granularity_default),
                    lifecycle_default=resolved.get("x-lifecycle", lifecycle_default),
                    source_doc=source_doc,
                    parent_array_path=parent_array_path,
                    overlay_fields=overlay_fields,
                )
            )
        return fields

    if schema_type == "array" and "items" in resolved:
        item_path = f"{json_path}[*]"
        item_pointer = f"{pointer}/items"
        return _flatten_schema(
            resolved["items"],
            system_id=system_id,
            api_id=api_id,
            direction=direction,
            json_path=item_path,
            pointer=item_pointer,
            required=required,
            entity_default=resolved.get("x-entity", entity_default),
            granularity_default=resolved.get("x-granularity", "line"),
            lifecycle_default=resolved.get("x-lifecycle", lifecycle_default),
            source_doc=source_doc,
            parent_array_path=item_path,
            overlay_fields=overlay_fields,
        )

    data_type, nullable = _infer_data_type(resolved)
    field_id = f"{system_id}:{api_id}:{direction}:{json_path}"
    name = json_path.rsplit(".", 1)[-1].replace("[*]", "")
    overlay = (overlay_fields or {}).get(json_path, {})
    overlay_by_id = (overlay_fields or {}).get(field_id, {})
    meta = {**overlay, **overlay_by_id}

    certainty: Certainty = meta.get("certainty", resolved.get("x-certainty", "spec_fact"))
    has_default = "default" in resolved
    samples = resolved.get("examples") or ([] if "example" not in resolved else [resolved["example"]])

    return [
        FieldSpec(
            field_id=field_id,
            system_id=system_id,
            api_id=api_id,
            direction=direction,
            name=name,
            json_path=json_path,
            ja_definition=meta.get(
                "ja_definition", resolved.get("x-ja-definition", resolved.get("description", ""))
            ),
            en_definition=meta.get(
                "en_definition", resolved.get("x-en-definition", resolved.get("title", ""))
            ),
            data_type=meta.get("data_type", data_type),
            required=required,
            nullable=nullable,
            min_length=resolved.get("minLength"),
            max_length=resolved.get("maxLength"),
            precision=meta.get("precision", resolved.get("x-precision")),
            scale=meta.get("scale", _scale_from_node(resolved, data_type)),
            minimum=resolved.get("minimum"),
            maximum=resolved.get("maximum"),
            unit=meta.get("unit", resolved.get("x-unit")),
            currency=meta.get("currency", resolved.get("x-currency")),
            code_system=meta.get("code_system", resolved.get("x-code-system")),
            enum_values=resolved.get("enum"),
            enum_descriptions=meta.get("enum_descriptions", resolved.get("x-enum-descriptions", {})),
            timezone=meta.get("timezone", resolved.get("x-timezone")),
            key_role=meta.get("key_role", resolved.get("x-key-role", "none")),
            fk_target=meta.get("fk_target", resolved.get("x-fk-target")),
            entity=meta.get("entity", resolved.get("x-entity", entity_default)),
            semantic_role=meta.get("semantic_role", resolved.get("x-semantic-role")),
            granularity=meta.get("granularity", resolved.get("x-granularity", granularity_default)),
            lifecycle_stage=meta.get("lifecycle_stage", resolved.get("x-lifecycle", lifecycle_default)),
            related_fields=meta.get("related_fields", resolved.get("x-related-fields", [])),
            sample_values=meta.get("sample_values", samples),
            constraints=[
                *meta.get("constraints", resolved.get("x-constraints", [])),
                *([f"multipleOf={resolved['multipleOf']}"] if "multipleOf" in resolved else []),
            ],
            source_citation=meta.get("source_citation", f"{source_doc}{pointer}"),
            certainty=certainty,
            default_value=resolved.get("default") if has_default else None,
            has_explicit_default=has_default,
            parent_array_path=parent_array_path,
            deprecated=bool(resolved.get("deprecated", False)),
        )
    ]


def _load_structured(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() in {".yaml", ".yml"}:
        data = yaml.safe_load(text)
    else:
        data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError(f"{path.name}: expected a YAML/JSON object")
    return data


def load_openapi_system(
    openapi_path: Path, semantic_overlay_path: Path | None = None, *, comparison_request_media: str | None = None,
) -> SystemSpec:
    """Parse 3.1 contracts, or catalog a scoped 3.0/3.1 view for offline field comparison."""
    doc = _load_structured(openapi_path)
    version = str(doc.get("openapi", ""))
    if not version.startswith("3.1") and not (comparison_request_media and version.startswith("3.0.")):
        raise ValueError(f"{openapi_path.name}: OpenAPI 3.1 is required")
    request_media = comparison_request_media or "application/json"

    overlay = _load_structured(semantic_overlay_path) if semantic_overlay_path else {}
    info = doc.get("info", {})
    system_id = overlay.get("system_id") or doc.get("x-system-id") or openapi_path.stem
    system_name = overlay.get("name") or info.get("title", system_id)
    version = str(overlay.get("version") or info.get("version", "1.0"))
    default_tz = overlay.get("default_timezone") or doc.get("x-default-timezone", "UTC")
    default_curr = overlay.get("default_currency") or doc.get("x-default-currency", "JPY")

    api_overlays: dict[str, dict[str, Any]] = overlay.get("apis", {})
    apis: list[ApiSpec] = []

    for path_str, path_item in doc.get("paths", {}).items():
        if not isinstance(path_item, dict):
            continue
        path_params = path_item.get("parameters", [])
        for method in ("get", "post", "put", "patch", "delete"):
            if method not in path_item:
                continue
            op = path_item[method]
            op_id = op.get("operationId") or f"{method}_{path_str}"
            api_meta = api_overlays.get(op_id, {})
            api_id = api_meta.get("api_id", op_id)
            entity_default = api_meta.get("entity", op.get("x-entity", op_id))
            granularity_default: Granularity = api_meta.get("granularity", op.get("x-granularity", "header"))
            lifecycle_default: LifecycleStage = api_meta.get("lifecycle_stage", op.get("x-lifecycle", "master"))
            field_overlays = api_meta.get("fields", {})
            path_pointer = f"#/paths/{_pointer_token(path_str)}"
            operation_pointer = f"{path_pointer}/{method}"
            source_doc = openapi_path.name

            param_fields: list[FieldSpec] = []
            locations = {}
            for idx, raw_param in enumerate([*path_params, *op.get("parameters", [])]):
                param, _ = _resolve_node(doc, raw_param)
                pname = param.get("name", f"param_{idx}")
                locations[pname] = param.get("in", "")
                pschema = param.get("schema", {"type": "string"})
                pointer = (f"{path_pointer}/parameters/{idx}" if idx < len(path_params)
                           else f"{operation_pointer}/parameters/{idx - len(path_params)}")
                param_fields.extend(
                    _flatten_schema(
                        _normalize_schema(doc, pschema, f"{source_doc}{pointer}/schema"),
                        system_id=system_id,
                        api_id=api_id,
                        direction="param",
                        json_path=f"$.{pname}",
                        pointer=pointer,
                        required=bool(param.get("required", False)),
                        entity_default=entity_default,
                        granularity_default=granularity_default,
                        lifecycle_default=lifecycle_default,
                        source_doc=source_doc,
                        overlay_fields=field_overlays,
                    )
                )

            request_fields: list[FieldSpec] = []
            if "requestBody" in op:
                req_body, _ = _resolve_node(doc, op["requestBody"])
                req_schema = (
                    req_body.get("content", {})
                    .get(request_media, {})
                    .get("schema")
                )
                if req_schema is not None:
                    pointer = f"{operation_pointer}/requestBody/content/{_pointer_token(request_media)}/schema"
                    request_fields = _flatten_schema(
                        _normalize_schema(doc, req_schema, f"{source_doc}{pointer}"),
                        system_id=system_id,
                        api_id=api_id,
                        direction="request",
                        json_path="$",
                        pointer=pointer,
                        required=True,
                        entity_default=entity_default,
                        granularity_default=granularity_default,
                        lifecycle_default=lifecycle_default,
                        source_doc=source_doc,
                        overlay_fields=field_overlays,
                    )

            response_fields: list[FieldSpec] = []
            responses = op.get("responses", {})
            ok_status = next((s for s in ("200", "201", "202") if s in responses), None)
            if ok_status is not None:
                resp_obj, _ = _resolve_node(doc, responses[ok_status])
                resp_schema = (
                    resp_obj.get("content", {})
                    .get("application/json", {})
                    .get("schema")
                )
                if resp_schema is not None:
                    pointer = f"{operation_pointer}/responses/{ok_status}/content/application~1json/schema"
                    response_fields = _flatten_schema(
                        _normalize_schema(doc, resp_schema, f"{source_doc}{pointer}"),
                        system_id=system_id,
                        api_id=api_id,
                        direction="response",
                        json_path="$",
                        pointer=pointer,
                        required=True,
                        entity_default=entity_default,
                        granularity_default=granularity_default,
                        lifecycle_default=lifecycle_default,
                        source_doc=source_doc,
                        overlay_fields=field_overlays,
                    )

            access_mode: AccessMode = "read" if method == "get" else "write"
            default_idem = method in {"get", "put", "delete"}
            apis.append(
                ApiSpec(
                    api_id=api_id,
                    system_id=system_id,
                    method=method.upper(),
                    path=path_str,
                    operation_id=op_id,
                    business_purpose=api_meta.get(
                        "business_purpose", op.get("description") or op.get("summary", "")
                    ),
                    entity=entity_default,
                    access_mode=api_meta.get("access_mode", access_mode),
                    idempotent=bool(api_meta.get("idempotent", op.get("x-idempotent", default_idem))),
                    idempotency_key_field=api_meta.get(
                        "idempotency_key_field", op.get("x-idempotency-key-field")
                    ),
                    preconditions=api_meta.get("preconditions", op.get("x-preconditions", [])),
                    state_effects=api_meta.get("state_effects", op.get("x-state-effects", [])),
                    required_permissions=api_meta.get(
                        "required_permissions", op.get("x-required-permissions", [])
                    ),
                    rate_limit_rpm=int(api_meta.get("rate_limit_rpm", op.get("x-rate-limit-rpm", 600))),
                    latency_ms=int(api_meta.get("latency_ms", op.get("x-latency-ms", 40))),
                    cost_per_call=float(api_meta.get("cost_per_call", op.get("x-cost-per-call", 0.001))),
                    pagination=api_meta.get("pagination", op.get("x-pagination")),
                    version=str(api_meta.get("version", version)),
                    deprecated=bool(op.get("deprecated", False)),
                    related_apis=api_meta.get("related_apis", op.get("x-related-apis", [])),
                    lookup_keys=api_meta.get("lookup_keys", op.get("x-lookup-keys", [])),
                    param_fields=param_fields,
                    parameter_locations=locations,
                    request_fields=request_fields,
                    response_fields=response_fields,
                )
            )

    return SystemSpec(
        system_id=system_id,
        name=system_name,
        version=version,
        default_timezone=default_tz,
        default_currency=default_curr,
        apis=apis,
        enum_mappings=overlay.get("enum_mappings", {}),
        unit_conversions=overlay.get("unit_conversions", {}),
    )
