"""Typed declarative transformation DSL with static inference and deterministic execution."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_EVEN, ROUND_HALF_UP
from typing import Any, Literal, cast
from zoneinfo import ZoneInfo

from pydantic import Field, model_validator

from kakudo.mapping.models import Expression as KakudoExpression, Kind as KakudoKind

from .schema import DataType, FieldSpec, IntegrationModel

DslOp = Literal[
    "Copy",
    "Cast",
    "Concat",
    "Split",
    "Arithmetic",
    "Round",
    "ConvertUnit",
    "ConvertTimezone",
    "EnumMap",
    "Lookup",
    "Conditional",
    "Aggregate",
    "ArrayMap",
    "Default",
    "Reject",
    "Require",
]


@dataclass(frozen=True)
class OpSpec:
    op: DslOp
    input_types: tuple[str, ...]
    output_type: str
    preconditions: tuple[str, ...]
    failure_conditions: tuple[str, ...]
    information_loss: str


OP_REGISTRY: dict[DslOp, OpSpec] = {
    "Copy": OpSpec(
        op="Copy",
        input_types=("any",),
        output_type="same_as_input",
        preconditions=("source field exists", "type/unit/lifecycle compatible"),
        failure_conditions=("source value missing when target required",),
        information_loss="none",
    ),
    "Cast": OpSpec(
        op="Cast",
        input_types=("string", "integer", "decimal", "boolean", "enum"),
        output_type="target_type",
        preconditions=("value lexically or numerically representable in target_type",),
        failure_conditions=("unparseable literal", "string truncation beyond max_length"),
        information_loss="possible_precision_or_truncation",
    ),
    "Concat": OpSpec(
        op="Concat",
        input_types=("string",),
        output_type="string",
        preconditions=("all operands non-null strings",),
        failure_conditions=("null operand", "output exceeds max_length"),
        information_loss="delimiter_ambiguity_on_reverse",
    ),
    "Split": OpSpec(
        op="Split",
        input_types=("string",),
        output_type="string",
        preconditions=("non-empty separator", "index within split segment bounds"),
        failure_conditions=("separator absent / index out of range",),
        information_loss="drops_unselected_segments",
    ),
    "Arithmetic": OpSpec(
        op="Arithmetic",
        input_types=("integer", "decimal"),
        output_type="numeric",
        preconditions=("compatible units or unit-transform", "divisor != 0 for div"),
        failure_conditions=("division_by_zero", "numeric_overflow"),
        information_loss="possible_on_division",
    ),
    "Round": OpSpec(
        op="Round",
        input_types=("decimal", "integer"),
        output_type="numeric",
        preconditions=("scale >= 0", "valid rounding mode"),
        failure_conditions=("non_numeric_input",),
        information_loss="quantization_loss_up_to_half_ulp",
    ),
    "ConvertUnit": OpSpec(
        op="ConvertUnit",
        input_types=("integer", "decimal"),
        output_type="numeric",
        preconditions=("from_unit == source.unit", "positive conversion factor > 0"),
        failure_conditions=("missing_conversion_factor", "factor <= 0", "inexact_integer_truncation"),
        information_loss="none_when_exact_else_rounding",
    ),
    "ConvertTimezone": OpSpec(
        op="ConvertTimezone",
        input_types=("datetime", "string"),
        output_type="datetime",
        preconditions=("valid IANA timezone identifiers", "ISO-8601 datetime input"),
        failure_conditions=("naive_datetime_without_source_tz", "invalid_iso_timestamp"),
        information_loss="none",
    ),
    "EnumMap": OpSpec(
        op="EnumMap",
        input_types=("string", "integer", "enum"),
        output_type="enum",
        preconditions=("every source enum code covered in mapping table",),
        failure_conditions=("unknown_enum_code",),
        information_loss="possible_many_to_one_code_collapse",
    ),
    "Lookup": OpSpec(
        op="Lookup",
        input_types=("string", "integer"),
        output_type="lookup_field_type",
        preconditions=("auxiliary lookup API accessible", "key non-null"),
        failure_conditions=("master_record_not_found", "api_timeout", "ambiguous_lookup_key"),
        information_loss="none",
    ),
    "Conditional": OpSpec(
        op="Conditional",
        input_types=("boolean", "any", "any"),
        output_type="branch_common_type",
        preconditions=("condition evaluates to boolean", "branches type/unit compatible"),
        failure_conditions=("invalid_condition_type",),
        information_loss="depends_on_branch",
    ),
    "Aggregate": OpSpec(
        op="Aggregate",
        input_types=("array",),
        output_type="integer_or_decimal",
        preconditions=("non-empty array when target minimum >= 1", "uniform item units"),
        failure_conditions=("empty_array_when_required", "mixed_units"),
        information_loss="loses_line_level_detail",
    ),
    "ArrayMap": OpSpec(
        op="ArrayMap",
        input_types=("array",),
        output_type="array",
        preconditions=("source array path exists", "element transform valid"),
        failure_conditions=("element_transform_error",),
        information_loss="depends_on_element_ops",
    ),
    "Default": OpSpec(
        op="Default",
        input_types=("any",),
        output_type="same_as_fallback",
        preconditions=("grounded_evidence explicitly declared in spec or config ledger",),
        failure_conditions=("ungrounded_default_rejected",),
        information_loss="masks_missing_source_value",
    ),
    "Reject": OpSpec(
        op="Reject",
        input_types=("any",),
        output_type="never",
        preconditions=("explicitly marks unmappable or forbidden transition",),
        failure_conditions=("always_rejects_with_reason",),
        information_loss="n/a",
    ),
    "Require": OpSpec(
        op="Require",
        input_types=("any",),
        output_type="same_as_input",
        preconditions=("value must be non-null and non-empty; otherwise halt for confirmation",),
        failure_conditions=("missing_or_unconfirmed_value",),
        information_loss="none",
    ),
}


class DslError(ValueError):
    """Error raised during DSL type inference or deterministic execution."""


class DslNode(IntegrationModel):
    """Typed AST node for a declarative field transformation."""

    op: DslOp
    args: list[DslNode] = Field(default_factory=list)
    field_id: str | None = None
    value: Any = None
    target_type: DataType | None = None
    max_length: int | None = None
    separator: str | None = None
    index: int | None = None
    arith_op: Literal["add", "sub", "mul", "div"] | None = None
    scale: int | None = None
    rounding: Literal["exact", "half_even", "half_up", "down"] = "exact"
    from_unit: str | None = None
    to_unit: str | None = None
    factor: str | int | None = None
    from_tz: str | None = None
    to_tz: str | None = None
    mapping: dict[str, Any] | None = None
    on_unknown: Literal["reject", "passthrough"] = "reject"
    lookup_source: Literal["api", "conversion_table", "staging_db"] = "api"
    lookup_api_id: str | None = None
    lookup_key: str | None = None
    lookup_result_field: str | None = None
    agg_op: Literal["sum", "count", "min", "max"] | None = None
    array_path: str | None = None
    grounded_evidence: str | None = None
    reason: str | None = None

    @model_validator(mode="after")
    def validate_node(self) -> DslNode:
        if self.op == "Default" and not self.grounded_evidence:
            raise ValueError("Default operation requires grounded_evidence; ungrounded constants are forbidden")
        if self.op == "Split" and (not self.separator or self.index is None or self.index < 0):
            raise ValueError("Split requires non-empty separator and non-negative index")
        if self.op == "Arithmetic" and self.arith_op is None:
            raise ValueError("Arithmetic requires arith_op")
        if self.op == "EnumMap" and not self.mapping:
            raise ValueError("EnumMap requires non-empty mapping table")
        if self.op == "Lookup" and not (self.lookup_api_id and self.lookup_result_field):
            raise ValueError("Lookup requires lookup_api_id and lookup_result_field")
        return self


class DslTypeInfo(IntegrationModel):
    data_type: DataType
    unit: str | None = None
    timezone: str | None = None
    currency: str | None = None
    nullable: bool = False
    information_loss: bool = False
    loss_notes: list[str] = Field(default_factory=list)
    referenced_fields: list[str] = Field(default_factory=list)
    required_apis: list[str] = Field(default_factory=list)


def _to_decimal(val: Any) -> Decimal:
    if isinstance(val, bool):
        raise DslError("boolean is not numeric")
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError) as exc:
        raise DslError(f"invalid numeric value {val!r}") from exc


def infer_dsl_type(node: DslNode, field_index: dict[str, FieldSpec]) -> DslTypeInfo:
    """Statically infer output type, unit, timezone, information loss, and dependencies."""
    if node.op == "Copy":
        if node.field_id is None:
            return DslTypeInfo(
                data_type=node.target_type or "string",
                nullable=node.value is None,
            )
        spec = field_index.get(node.field_id)
        if spec is None:
            raise DslError(f"Undefined field reference: {node.field_id}")
        return DslTypeInfo(
            data_type=spec.data_type,
            unit=spec.unit,
            timezone=spec.timezone,
            currency=spec.currency,
            nullable=spec.nullable,
            referenced_fields=[spec.field_id],
            required_apis=[spec.api_id],
        )

    child_infos = [infer_dsl_type(arg, field_index) for arg in node.args]
    refs = list(dict.fromkeys(r for info in child_infos for r in info.referenced_fields))
    apis = list(dict.fromkeys(a for info in child_infos for a in info.required_apis))
    loss = any(info.information_loss for info in child_infos)
    notes = [n for info in child_infos for n in info.loss_notes]

    if node.op == "Cast":
        if not child_infos or node.target_type is None:
            raise DslError("Cast requires 1 child arg and target_type")
        src = child_infos[0]
        if node.max_length is not None and src.data_type == "string":
            loss = True
            notes.append(f"最大長 {node.max_length} 文字への切り詰めにより情報欠落の可能性")
        if src.data_type == "decimal" and node.target_type == "integer":
            loss = True
            notes.append("小数から整数への変換で端数が失われる可能性")
        return DslTypeInfo(
            data_type=node.target_type,
            unit=src.unit,
            timezone=src.timezone,
            currency=src.currency,
            nullable=src.nullable,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Concat":
        if not child_infos:
            raise DslError("Concat requires at least 1 operand")
        return DslTypeInfo(
            data_type="string",
            nullable=False,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Split":
        if len(child_infos) != 1:
            raise DslError("Split requires 1 operand")
        return DslTypeInfo(
            data_type="string",
            nullable=child_infos[0].nullable,
            information_loss=True,
            loss_notes=[*notes, "文字列分割により選択セグメント以外の情報が失われる"],
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Arithmetic":
        if len(child_infos) != 2:
            raise DslError("Arithmetic requires 2 operands")
        for ci in child_infos:
            if ci.data_type not in {"integer", "decimal"}:
                raise DslError(f"Arithmetic requires numeric operands, got {ci.data_type}")
        out_type: DataType = "decimal" if (
            any(ci.data_type == "decimal" for ci in child_infos) or node.arith_op == "div"
        ) else "integer"
        if node.arith_op == "div":
            loss = True
            notes.append("除算により端数が生じる可能性")
        return DslTypeInfo(
            data_type=out_type,
            unit=child_infos[0].unit,
            currency=child_infos[0].currency,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Round":
        if len(child_infos) != 1 or child_infos[0].data_type not in {"integer", "decimal"}:
            raise DslError("Round requires 1 numeric operand")
        out_type = "integer" if (node.scale or 0) == 0 and node.target_type == "integer" else "decimal"
        return DslTypeInfo(
            data_type=out_type,
            unit=child_infos[0].unit,
            currency=child_infos[0].currency,
            information_loss=True,
            loss_notes=[*notes, f"丸め処理 (scale={node.scale or 0}) による丸め誤差"],
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "ConvertUnit":
        if not child_infos:
            raise DslError("ConvertUnit requires value operand (and optional factor operand)")
        src = child_infos[0]
        if src.data_type not in {"integer", "decimal"}:
            raise DslError("ConvertUnit requires numeric input")
        if node.from_unit and src.unit and node.from_unit != src.unit:
            raise DslError(f"ConvertUnit unit mismatch: expected {node.from_unit}, got {src.unit}")
        if node.factor is None and len(child_infos) < 2:
            raise DslError("ConvertUnit requires static factor or dynamic factor arg")
        out_t: DataType = node.target_type or src.data_type
        return DslTypeInfo(
            data_type=out_t,
            unit=node.to_unit,
            currency=src.currency,
            information_loss=loss or (out_t == "integer" and src.data_type == "decimal"),
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "ConvertTimezone":
        if len(child_infos) != 1:
            raise DslError("ConvertTimezone requires 1 datetime/string operand")
        return DslTypeInfo(
            data_type="datetime",
            timezone=node.to_tz or "UTC",
            nullable=child_infos[0].nullable,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "EnumMap":
        if len(child_infos) != 1:
            raise DslError("EnumMap requires 1 operand")
        out_t = node.target_type or "enum"
        return DslTypeInfo(
            data_type=out_t,
            nullable=child_infos[0].nullable,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Lookup":
        if not child_infos:
            raise DslError("Lookup requires at least 1 key operand")
        assert node.lookup_api_id is not None
        dep_id = (
            node.lookup_api_id
            if node.lookup_source == "api"
            else f"{node.lookup_source}:{node.lookup_api_id}"
        )
        if dep_id not in apis:
            apis.append(dep_id)
        out_t = node.target_type or "string"
        return DslTypeInfo(
            data_type=out_t,
            unit=node.to_unit,
            currency=child_infos[0].currency,
            nullable=any(c.nullable for c in child_infos),
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Conditional":
        if len(child_infos) != 3:
            raise DslError("Conditional requires (cond, then, else)")
        return DslTypeInfo(
            data_type=child_infos[1].data_type,
            unit=child_infos[1].unit,
            timezone=child_infos[1].timezone,
            currency=child_infos[1].currency,
            nullable=child_infos[1].nullable or child_infos[2].nullable,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Aggregate":
        if len(child_infos) != 1:
            raise DslError("Aggregate requires 1 line-level operand")
        out_t = node.target_type or child_infos[0].data_type
        if out_t not in {"integer", "decimal"}:
            out_t = "integer"
        return DslTypeInfo(
            data_type=out_t,
            unit=node.to_unit or child_infos[0].unit,
            currency=child_infos[0].currency,
            information_loss=True,
            loss_notes=[*notes, "明細からヘッダーへの集約により明細単位の内訳情報が集約される"],
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "ArrayMap":
        if len(child_infos) != 1:
            raise DslError("ArrayMap requires 1 element transform")
        return DslTypeInfo(
            data_type="array",
            unit=child_infos[0].unit,
            information_loss=loss,
            loss_notes=notes,
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Default":
        if len(child_infos) > 1:
            raise DslError("Default accepts 0 or 1 fallback arg")
        out_t = node.target_type or (child_infos[0].data_type if child_infos else "string")
        return DslTypeInfo(
            data_type=out_t,
            unit=node.to_unit,
            information_loss=True,
            loss_notes=[*notes, f"根拠付き固定値/既定値利用 ({node.grounded_evidence})"],
            referenced_fields=refs,
            required_apis=apis,
        )

    if node.op == "Require":
        if not child_infos and node.field_id is None:
            return DslTypeInfo(
                data_type=node.target_type or "string",
                information_loss=False,
                loss_notes=[node.reason or "要確認項目"],
            )
        if child_infos:
            return child_infos[0]
        spec = field_index.get(node.field_id or "")
        return DslTypeInfo(
            data_type=spec.data_type if spec else (node.target_type or "string"),
            referenced_fields=[spec.field_id] if spec else [],
            required_apis=[spec.api_id] if spec else [],
        )

    if node.op == "Reject":
        return DslTypeInfo(
            data_type=node.target_type or "string",
            loss_notes=[node.reason or "変換不能"],
        )

    raise DslError(f"Unsupported DSL op: {node.op}")


def _extract_value(context: dict[str, Any], field_id: str) -> Any:
    if field_id in context:
        return context[field_id]
    # Also support bare json_path or short field name lookup within line items
    short = field_id.rsplit(":", 1)[-1]
    if short in context:
        return context[short]
    leaf = short.rsplit(".", 1)[-1].replace("[*]", "")
    if leaf in context:
        return context[leaf]
    return None


LookupFn = Callable[[str, str, Any, str], Any]


def execute_dsl(
    node: DslNode,
    context: dict[str, Any],
    lookup_fn: LookupFn | None = None,
) -> Any:
    """Deterministically execute a typed DSL AST over an input record context."""
    op = node.op
    if op == "Reject":
        raise DslError(f"Rejected: {node.reason or 'unmappable field'}")

    if op == "Require":
        if node.args:
            val = execute_dsl(node.args[0], context, lookup_fn)
        elif node.field_id:
            val = _extract_value(context, node.field_id)
        else:
            val = node.value
        if val is None or val == "":
            raise DslError(f"Required/unconfirmed value missing: {node.reason or node.field_id}")
        return val

    if op == "Copy":
        if node.field_id is None:
            return node.value
        val = _extract_value(context, node.field_id)
        if val is None:
            short = node.field_id.rsplit(":", 1)[-1]
            leaf = short.rsplit(".", 1)[-1].replace("[*]", "")
            if node.field_id in context or short in context or leaf in context:
                return None
            if node.grounded_evidence == "nullable_optional":
                return None
            raise DslError(f"Missing source value for {node.field_id}")
        return val

    if op == "Default":
        if node.args:
            try:
                val = execute_dsl(node.args[0], context, lookup_fn)
                if val is not None and val != "":
                    return val
            except DslError:
                pass
        return node.value

    if op == "Cast":
        val = execute_dsl(node.args[0], context, lookup_fn)
        if val is None:
            return None
        t = node.target_type
        if t == "string":
            s = str(val)
            if node.max_length is not None and len(s) > node.max_length:
                if node.rounding == "exact":
                    raise DslError(f"String length {len(s)} exceeds max_length {node.max_length}")
                s = s[: node.max_length]
            return s
        if t == "integer":
            d = _to_decimal(val)
            if d != d.to_integral_value() and node.rounding == "exact":
                raise DslError(f"Inexact decimal-to-integer cast: {val!r}")
            return int(d.to_integral_value(rounding=ROUND_HALF_EVEN))
        if t == "decimal":
            d = _to_decimal(val)
            if node.scale is not None:
                q = Decimal(10) ** (-node.scale)
                d = d.quantize(q, rounding=ROUND_HALF_EVEN)
            return str(d)
        if t == "boolean":
            if isinstance(val, bool):
                return val
            if str(val).lower() in {"true", "1", "yes"}:
                return True
            if str(val).lower() in {"false", "0", "no"}:
                return False
            raise DslError(f"Cannot cast {val!r} to boolean")
        return val

    if op == "Concat":
        parts = [str(execute_dsl(arg, context, lookup_fn)) for arg in node.args]
        result = (node.separator or "").join(parts)
        if node.max_length is not None and len(result) > node.max_length:
            raise DslError(f"Concat length {len(result)} exceeds max_length {node.max_length}")
        return result

    if op == "Split":
        val = str(execute_dsl(node.args[0], context, lookup_fn))
        parts = val.split(node.separator)
        assert node.index is not None
        if node.index >= len(parts):
            raise DslError(f"Split index {node.index} out of range for {val!r}")
        return parts[node.index]

    if op == "Arithmetic":
        lhs = _to_decimal(execute_dsl(node.args[0], context, lookup_fn))
        rhs = _to_decimal(execute_dsl(node.args[1], context, lookup_fn))
        if node.arith_op == "add":
            res = lhs + rhs
        elif node.arith_op == "sub":
            res = lhs - rhs
        elif node.arith_op == "mul":
            res = lhs * rhs
        elif node.arith_op == "div":
            if rhs == 0:
                raise DslError("Division by zero")
            res = lhs / rhs
        else:
            raise DslError(f"Unknown arithmetic op {node.arith_op}")
        if node.target_type == "integer":
            if res != res.to_integral_value() and node.rounding == "exact":
                raise DslError(f"Inexact integer arithmetic result: {res}")
            return int(res.to_integral_value(rounding=ROUND_HALF_EVEN))
        return str(res.normalize()) if "." in str(res) else str(res)

    if op == "Round":
        val = _to_decimal(execute_dsl(node.args[0], context, lookup_fn))
        scale = node.scale or 0
        q = Decimal(10) ** (-scale)
        mode = {"half_even": ROUND_HALF_EVEN, "half_up": ROUND_HALF_UP, "down": ROUND_DOWN, "exact": ROUND_HALF_EVEN}[
            node.rounding
        ]
        rounded = val.quantize(q, rounding=mode)
        if node.target_type == "integer" and scale == 0:
            return int(rounded)
        return str(rounded)

    if op == "ConvertUnit":
        qty = _to_decimal(execute_dsl(node.args[0], context, lookup_fn))
        factor_raw = execute_dsl(node.args[1], context, lookup_fn) if len(node.args) > 1 else node.factor
        if factor_raw is None:
            raise DslError("Missing unit conversion factor")
        factor = _to_decimal(factor_raw)
        if factor <= 0:
            raise DslError(f"Unit conversion factor must be positive, got {factor}")
        converted = qty * factor
        if node.target_type == "integer":
            if converted != converted.to_integral_value() and node.rounding == "exact":
                raise DslError(f"Inexact integer unit conversion: {qty} * {factor} = {converted}")
            return int(converted.to_integral_value(rounding=ROUND_HALF_EVEN))
        if node.scale is not None:
            q = Decimal(10) ** (-node.scale)
            converted = converted.quantize(q, rounding=ROUND_HALF_EVEN)
        return str(converted)

    if op == "ConvertTimezone":
        raw_val = execute_dsl(node.args[0], context, lookup_fn)
        if raw_val is None:
            raise DslError("Null datetime cannot be converted")
        raw = str(raw_val)
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            if not node.from_tz:
                raise DslError("Naive datetime requires explicit from_tz")
            dt = dt.replace(tzinfo=ZoneInfo(node.from_tz))
        target_dt = dt.astimezone(ZoneInfo(node.to_tz or "UTC"))
        if (node.to_tz or "UTC") == "UTC":
            return target_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        return target_dt.isoformat()

    if op == "EnumMap":
        raw = execute_dsl(node.args[0], context, lookup_fn)
        key = str(raw)
        assert node.mapping is not None
        if key not in node.mapping:
            if node.on_unknown == "passthrough":
                return raw
            raise DslError(f"Unknown enum code {raw!r} for EnumMap")
        return node.mapping[key]

    if op == "Lookup":
        if lookup_fn is None:
            raise DslError(f"Lookup required for {node.lookup_api_id} but no lookup_fn provided")
        key_parts = [execute_dsl(arg, context, lookup_fn) for arg in node.args]
        key_val: Any = key_parts[0] if len(key_parts) == 1 else "|".join(str(p) for p in key_parts)
        assert node.lookup_api_id and node.lookup_result_field
        res = lookup_fn(node.lookup_api_id, node.lookup_key or "key", key_val, node.lookup_result_field)
        if res is None:
            raise DslError(f"Master lookup failed: {node.lookup_api_id}({key_val!r}).{node.lookup_result_field}")
        return res

    if op == "Conditional":
        cond = execute_dsl(node.args[0], context, lookup_fn)
        if not isinstance(cond, bool):
            raise DslError(f"Conditional expects bool condition, got {type(cond).__name__}")
        return execute_dsl(node.args[1 if cond else 2], context, lookup_fn)

    if op == "Aggregate":
        # Expects array_path or 'lines' list in context
        array_key = node.array_path or "lines"
        rows = context.get(array_key)
        if rows is None:
            # Try stripping $. and [*]
            short_key = array_key.replace("$.", "").replace("[*]", "")
            rows = context.get(short_key)
        if not isinstance(rows, list):
            raise DslError(f"Aggregate array {array_key!r} not found in context")
        if node.agg_op == "count":
            return len(rows)
        if not rows:
            raise DslError("Cannot aggregate empty line list")
        vals = [_to_decimal(execute_dsl(node.args[0], {**context, **row}, lookup_fn)) for row in rows]
        if node.agg_op == "sum":
            agg = sum(vals, Decimal(0))
        elif node.agg_op == "min":
            agg = min(vals)
        elif node.agg_op == "max":
            agg = max(vals)
        else:
            raise DslError(f"Unsupported agg_op {node.agg_op}")
        if node.target_type == "integer":
            return int(agg)
        return str(agg)

    if op == "ArrayMap":
        array_key = node.array_path or "lines"
        rows = context.get(array_key)
        if rows is None:
            short_key = array_key.replace("$.", "").replace("[*]", "")
            rows = context.get(short_key)
        if not isinstance(rows, list):
            raise DslError(f"ArrayMap array {array_key!r} not found in context")
        return [execute_dsl(node.args[0], {**context, **row}, lookup_fn) for row in rows]

    raise DslError(f"Unsupported DSL op: {op}")


def dsl_complexity(node: DslNode) -> int:
    base = 0 if node.op == "Copy" else 1
    return base + sum(dsl_complexity(arg) for arg in node.args)


def to_kakudo_expression(node: DslNode) -> KakudoExpression | None:
    """Convert compatible subset DSL AST nodes into kakudo.mapping.models.Expression."""
    if node.op == "Copy" and node.field_id:
        name = node.field_id.rsplit(":", 1)[-1].lstrip("$.").replace("[*].", ".")
        return KakudoExpression(op="ref", field=name)
    if node.op == "Concat":
        children = [to_kakudo_expression(arg) for arg in node.args]
        if all(c is not None for c in children):
            return KakudoExpression(
                op="concat",
                args=cast("list[KakudoExpression]", children),  # all() above guarantees no None
                separator=node.separator or "",
            )
    if node.op == "Split":
        child = to_kakudo_expression(node.args[0])
        if child is not None and node.separator and node.index is not None:
            return KakudoExpression(op="split", args=[child], separator=node.separator, index=node.index)
    if node.op == "EnumMap":
        child = to_kakudo_expression(node.args[0])
        if child is not None and node.mapping is not None:
            return KakudoExpression(op="lookup", args=[child], table=node.mapping)
    if node.op == "Cast" and node.target_type in {"string", "integer", "decimal", "boolean"}:
        child = to_kakudo_expression(node.args[0])
        if child is not None:
            return KakudoExpression(
                op="cast",
                args=[child],
                kind=cast(KakudoKind, node.target_type),  # membership check above limits it to Kind values
                scale=node.scale or 0,
                rounding="half_even" if node.rounding != "exact" else "exact",
            )
    if node.op == "ConvertUnit" and node.factor is not None:
        child = to_kakudo_expression(node.args[0])
        if child is not None and node.target_type in {"integer", "decimal"}:
            return KakudoExpression(
                op="scale",
                args=[child],
                factor=str(node.factor),
                kind=cast(KakudoKind, node.target_type),  # membership check above limits it to Kind values
                scale=node.scale or 0,
                unit=node.to_unit,
            )
    return None
