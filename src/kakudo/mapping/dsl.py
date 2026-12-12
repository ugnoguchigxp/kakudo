"""Reference interpretation and conservative input-domain checks for the DSL."""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass, replace
from fractions import Fraction
from typing import Any, Protocol, TypeVar, cast

from .models import Atom, Expression, Field, InputRelation, Kind, conversion_factor, number

MISSING = object()
T = TypeVar("T")


def _req(value: T | None) -> T:
    """Unwrap a parameter that Expression.validate_signature requires for the operator."""
    assert value is not None
    return value


class ExpressionError(ValueError):
    pass


class FieldLookup(Protocol):
    """Resolve a field ID when it is available to the expression."""

    def get(self, field_id: str, /) -> Field | None: ...


def references(expr: Expression) -> set[str]:
    if expr.op == "ref":
        return {_req(expr.field)}
    return set().union(*(references(arg) for arg in expr.args))


def complexity(expr: Expression) -> int:
    return int(expr.op not in {"ref", "literal"}) + sum(complexity(arg) for arg in expr.args)


def render_number(value: Fraction, kind: str, scale: int, rounding: str) -> Atom:
    ticks = value * 10**scale
    if rounding == "exact" and ticks.denominator != 1:
        raise ExpressionError("inexact_conversion")
    tick = {"floor": math.floor, "half_even": round, "toward_zero": int, "exact": int}[rounding](ticks)
    if kind == "integer":
        return tick
    if scale == 0:
        return str(tick)
    whole, fraction = divmod(abs(tick), 10**scale)
    return f"{'-' if tick < 0 else ''}{whole}.{fraction:0{scale}d}"


def _apply(expr: Expression, values: list[Atom]) -> Atom:
    match expr.op:
        case "concat":
            return (expr.separator or "").join(cast("list[str]", values))
        case "split":
            parts = cast(str, values[0]).split(expr.separator)
            index = _req(expr.index)
            if index >= len(parts):
                raise ExpressionError("split_index_out_of_range")
            return parts[index]
        case "lookup":
            table = _req(expr.table)
            if values[0] not in table:
                raise ExpressionError("unregistered_code")
            return table[cast(str, values[0])]
        case "cast" | "scale":
            if expr.kind == "string":
                return str(values[0])
            if expr.kind == "boolean":
                return values[0]
            value = number(values[0])
            factor = conversion_factor(expr.factor) if expr.op == "scale" else Fraction(1)
            return render_number(value * factor, _req(expr.kind), expr.scale, expr.rounding)
        case "add" | "sub":
            scale = max(len(v.partition(".")[2]) if isinstance(v, str) else 0 for v in values)
            kind = "decimal" if any(isinstance(v, str) for v in values) else "integer"
            rhs = number(values[1]) * (1 if expr.op == "add" else -1)
            return render_number(number(values[0]) + rhs, kind, scale, "exact")
        case "gt":
            return number(values[0]) > number(values[1])
        case "eq":
            return values[0] == values[1]
    raise ExpressionError(f"unsupported operator {expr.op}")


def evaluate(expr: Expression, environment: dict[str, Atom],
             structural: Callable[[Expression], Atom] | None = None) -> Any:
    match expr.op:
        case "ref":
            return environment.get(_req(expr.field), MISSING)
        case "literal":
            return expr.value
        case "count" | "sum" | "position":
            if structural is None:
                raise ExpressionError("record_scope_unavailable")
            return structural(expr)
        case "if":
            condition = evaluate(expr.args[0], environment, structural)
            if type(condition) is not bool:
                raise ExpressionError("invalid_condition")
            return evaluate(expr.args[1 if condition else 2], environment, structural)
        case "default":
            value = evaluate(expr.args[0], environment, structural)
            return evaluate(expr.args[1], environment, structural) if value is None or value is MISSING else value
    values = [evaluate(arg, environment, structural) for arg in expr.args]
    if any(value is None or value is MISSING for value in values):
        raise ExpressionError(f"{expr.op}: missing_or_null_operand")
    return _apply(expr, values)


@dataclass(frozen=True)
class Domain:
    kind: Kind | None
    minimum: Fraction | None = None
    maximum: Fraction | None = None
    multiple: Fraction | None = None
    scale: int = 0
    min_length: int = 0
    max_length: int | None = None
    values: tuple[Atom, ...] | None = None
    nullable: bool = False
    missing: bool = False
    unit: str | None = None

    @classmethod
    def field(cls, field: Field) -> Domain:
        numeric = field.kind in {"integer", "decimal"}
        if field.enum is not None or field.kind == "boolean":
            return replace(_results(field.kind, field.enum or [False, True], field.scale, field.unit),
                           nullable=field.nullable, missing=not field.required)
        multiple = Fraction(1, 10**field.scale) if numeric else None
        if field.multiple_of is not None:
            # A value must satisfy both the representation scale and multipleOf.
            step = number(field.multiple_of)
            assert multiple is not None  # multiple_of is only valid on numeric fields
            multiple = Fraction(math.lcm(multiple.numerator, step.numerator),
                                math.gcd(multiple.denominator, step.denominator))
        return cls(
            field.kind,
            minimum=None if field.minimum is None else number(field.minimum),
            maximum=None if field.maximum is None else number(field.maximum),
            multiple=multiple,
            scale=field.scale,
            min_length=field.min_length or 0,
            max_length=field.max_length,
            nullable=field.nullable,
            missing=not field.required,
            unit=field.unit,
        )


def _gcd(left: Fraction, right: Fraction) -> Fraction:
    denominator = math.lcm(left.denominator, right.denominator)
    return Fraction(math.gcd(int(left * denominator), int(right * denominator)), denominator)


def _results(kind: Kind | None, values: list[Atom], scale: int = 0, unit: str | None = None) -> Domain:
    non_null = tuple(dict.fromkeys(v for v in values if v is not None))
    numeric = [number(value) for value in non_null] if kind in {"integer", "decimal"} else []
    sizes = [len(cast(str, value)) for value in non_null] if kind == "string" else []
    return Domain(
        kind,
        minimum=min(numeric, default=None), maximum=max(numeric, default=None),
        multiple=Fraction(1, 10**scale) if numeric else None, scale=scale,
        min_length=min(sizes, default=0), max_length=max(sizes, default=None),
        values=non_null, nullable=any(v is None for v in values), unit=unit,
    )


def _common(domains: list[Domain], on_missing: bool = False) -> Domain:
    kinds: set[Kind] = {item.kind for item in domains if item.kind is not None}
    if len(kinds) > 1:
        raise ExpressionError("incompatible_branch_types")
    kind: Kind | None = next(iter(kinds), None)
    typed = [item for item in domains if item.kind is not None]
    nullable = domains[-1].nullable if on_missing else any(item.nullable for item in domains)
    missing = domains[-1].missing if on_missing else any(item.missing for item in domains)
    if not typed:
        return Domain(None, values=(), nullable=nullable, missing=missing)
    if len({item.unit for item in typed}) > 1:
        raise ExpressionError("incompatible_branch_units")
    multiples = [d.multiple for d in typed]
    multiple = multiples[0]
    for other in multiples[1:]:
        multiple = _gcd(multiple, other) if multiple is not None and other is not None else None
    return Domain(
        kind,
        minimum=min(d.minimum for d in typed if d.minimum is not None) if all(
            d.minimum is not None for d in typed
        ) else None,
        maximum=max(d.maximum for d in typed if d.maximum is not None) if all(
            d.maximum is not None for d in typed
        ) else None,
        scale=max(d.scale for d in typed), multiple=multiple,
        min_length=min(d.min_length for d in typed),
        max_length=max(d.max_length for d in typed if d.max_length is not None) if all(
            d.max_length is not None for d in typed
        ) else None,
        values=tuple(dict.fromkeys(v for d in typed if d.values is not None for v in d.values)) if all(
            d.values is not None for d in typed
        ) else None,
        nullable=nullable, missing=missing, unit=typed[0].unit,
    )


def _scaled(expr: Expression, arg: Domain) -> Domain:
    if expr.kind in {"string", "boolean"}:
        if expr.op != "cast" or arg.kind != expr.kind:
            raise ExpressionError("unsupported_cast")
        return arg
    if arg.kind not in {"integer", "decimal"} or expr.kind not in {"integer", "decimal"}:
        raise ExpressionError("numeric_operand_required")
    kind: Kind = _req(expr.kind)  # None was rejected above
    unit = expr.unit if expr.unit is not None else arg.unit
    if arg.values is not None:
        return _results(kind, [_apply(expr, [v]) for v in arg.values], expr.scale, unit)
    factor = conversion_factor(expr.factor) if expr.op == "scale" else Fraction(1)
    multiple = abs(factor) * cast(Fraction, arg.multiple)  # None would raise TypeError, as before
    if expr.rounding == "exact" and (multiple * 10**expr.scale).denominator != 1:
        raise ExpressionError("inexact_conversion")
    if factor == 0:
        return _results(kind, [render_number(Fraction(0), kind, expr.scale, expr.rounding)], expr.scale, unit)
    lower, upper = (arg.minimum, arg.maximum) if factor > 0 else (arg.maximum, arg.minimum)
    return Domain(
        kind,
        minimum=number(render_number(lower * factor, kind, expr.scale, expr.rounding))
        if lower is not None and (expr.rounding != "exact" or (lower * factor * 10**expr.scale).denominator == 1)
        else (lower * factor if lower is not None else None),
        maximum=number(render_number(upper * factor, kind, expr.scale, expr.rounding))
        if upper is not None and (expr.rounding != "exact" or (upper * factor * 10**expr.scale).denominator == 1)
        else (upper * factor if upper is not None else None),
        scale=expr.scale, multiple=multiple if expr.rounding == "exact" else Fraction(1, 10**expr.scale), unit=unit,
    )


def infer(expr: Expression, fields: FieldLookup, relations: list[InputRelation],
          structural: Callable[[Expression], Domain] | None = None) -> Domain:
    if expr.op == "ref":
        field_id = expr.field
        field = fields.get(field_id) if field_id is not None else None
        if field is None:
            raise ExpressionError(f"unknown_or_inaccessible_field: {field_id}")
        return Domain.field(field)
    if expr.op == "literal":
        literal_kinds: dict[type, Kind | None] = {str: "string", int: "integer", bool: "boolean", type(None): None}
        return _results(literal_kinds[type(expr.value)], [expr.value], unit=expr.unit)
    if expr.op in {"count", "sum", "position"}:
        if structural is None:
            raise ExpressionError("record_scope_unavailable")
        return structural(expr)
    args = [infer(arg, fields, relations, structural) for arg in expr.args]
    if expr.op == "default":
        return _common(args, on_missing=True) if args[0].missing or args[0].nullable else args[0]
    if expr.op == "if":
        if args[0].kind != "boolean" or args[0].missing or args[0].nullable:
            raise ExpressionError("invalid_condition")
        return _common(args[1:])
    if any(arg.nullable or arg.missing for arg in args):
        raise ExpressionError("possibly_missing_or_null_operand")
    kinds = {arg.kind for arg in args}
    if expr.op in {"concat", "lookup", "split"} and kinds != {"string"}:
        raise ExpressionError("string_operand_required")
    if expr.op == "concat":
        separators = len(expr.separator or "") * (len(args) - 1)
        return Domain(
            "string", min_length=separators + sum(arg.min_length for arg in args),
            max_length=separators + sum(arg.max_length or 0 for arg in args) if all(
                arg.max_length is not None for arg in args
            ) else None,
            values=((expr.separator or "").join(_only_string(arg) for arg in args),) if all(
                arg.values is not None and len(arg.values) == 1 for arg in args
            ) else None,
        )
    if expr.op in {"lookup", "split"}:
        if args[0].values is None:
            raise ExpressionError(f"{expr.op}: finite_input_domain_required")
        results = [_apply(expr, [value]) for value in args[0].values]
        kinds = {type(value) for value in results if value is not None}
        if len(kinds) > 1:
            raise ExpressionError("incompatible_lookup_types")
        names: dict[type | None, Kind] = {str: "string", int: "integer", bool: "boolean"}
        return _results(names.get(next(iter(kinds), None)), results)
    if expr.op in {"cast", "scale"}:
        if expr.op == "scale" and args[0].kind not in {"integer", "decimal"}:
            raise ExpressionError("numeric_operand_required")
        return _scaled(expr, args[0])
    if len({arg.unit for arg in args}) > 1:
        raise ExpressionError("incompatible_operand_units")
    if expr.op == "eq":
        if len(kinds) != 1 or "decimal" in kinds:
            raise ExpressionError("equality requires operands of the same string, integer or boolean type")
        return Domain("boolean", values=(False, True))
    if not kinds <= {"integer", "decimal"}:
        raise ExpressionError("numeric_operand_required")
    if expr.op == "gt":
        return Domain("boolean", values=(False, True))
    left, right = args
    scale = max(left.scale, right.scale)
    if expr.op == "add":
        lower = None if left.minimum is None or right.minimum is None else left.minimum + right.minimum
        upper = None if left.maximum is None or right.maximum is None else left.maximum + right.maximum
    else:
        lower = None if left.minimum is None or right.maximum is None else left.minimum - right.maximum
        upper = None if left.maximum is None or right.minimum is None else left.maximum - right.minimum
        left_expr, right_expr = expr.args
        if left_expr.op == right_expr.op == "ref" and any(
            rule.left == right_expr.field and rule.right == left_expr.field
            for rule in relations
        ):
            lower = max(Fraction(0), lower) if lower is not None else Fraction(0)
    return Domain(
        "decimal" if "decimal" in kinds else "integer", minimum=lower, maximum=upper,
        scale=scale, multiple=_gcd(cast(Fraction, left.multiple), cast(Fraction, right.multiple)), unit=left.unit,
    )


def _only_string(domain: Domain) -> str:
    assert domain.values is not None  # the caller checked that every operand has exactly one value
    return cast(str, domain.values[0])


def aggregate_domain(expr: Expression, minimum: int, maximum: int | None, member: Domain | None = None) -> Domain:
    if expr.op in {"count", "position"}:
        return Domain("integer", minimum=Fraction(minimum),
                      maximum=None if maximum is None else Fraction(maximum), multiple=Fraction(1))
    assert member is not None  # sum takes exactly one argument, so the caller supplies its domain
    if (member.kind != expr.kind or member.missing or member.nullable
            or (cast(Fraction, member.multiple) * 10**expr.scale).denominator != 1):
        raise ExpressionError("aggregate_requires_present_numeric_operands_at_the_declared_scale")
    if maximum == 0:
        return _results(expr.kind, [render_number(Fraction(0), _req(expr.kind), expr.scale, "exact")], expr.scale, member.unit)

    def bound(value, is_lower):
        if value is None:
            return None
        size = minimum if is_lower == (value >= 0) else maximum
        return value * size if size is not None else value if value == 0 else None

    return Domain(expr.kind, minimum=bound(member.minimum, True), maximum=bound(member.maximum, False),
                  scale=expr.scale, multiple=member.multiple, unit=member.unit)


def check_output(domain: Domain, field: Field) -> None:
    if domain.missing and field.required:
        raise ExpressionError("required_output_may_be_missing")
    if domain.nullable and not field.nullable:
        raise ExpressionError("output_may_be_null")
    if domain.kind is not None and domain.kind != field.kind:
        raise ExpressionError("incompatible_output_type")
    if domain.kind is not None and domain.unit != field.unit:
        raise ExpressionError("incompatible_output_unit")
    if domain.values is not None:
        if any(not field.accepts(value) for value in domain.values):
            raise ExpressionError("output_value_outside_domain")
        return
    if field.enum is not None:
        raise ExpressionError("output_enum_not_guaranteed")
    if field.kind == "string":
        if field.min_length is not None and domain.min_length < field.min_length:
            raise ExpressionError("output_may_be_too_short")
        if field.max_length is not None and (domain.max_length is None or domain.max_length > field.max_length):
            raise ExpressionError("output_may_be_too_long")
    if field.kind in {"integer", "decimal"}:
        if field.minimum is not None and (domain.minimum is None or domain.minimum < number(field.minimum)):
            raise ExpressionError("output_below_minimum")
        if field.maximum is not None and (domain.maximum is None or domain.maximum > number(field.maximum)):
            raise ExpressionError("output_above_maximum")
        if domain.scale > field.scale and (cast(Fraction, domain.multiple) * 10**field.scale).denominator != 1:
            raise ExpressionError("output_precision_not_guaranteed")
        if field.multiple_of is not None and (cast(Fraction, domain.multiple) / number(field.multiple_of)).denominator != 1:
            raise ExpressionError("output_multiple_not_guaranteed")
