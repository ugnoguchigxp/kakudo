"""Evaluate mappings on normalized records for sample comparison."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction

from .dsl import MISSING, ExpressionError, evaluate, render_number
from .jsonio import fixed_point
from .models import Atom, Expression, Field, SpecPair, number


class RecordError(ValueError):
    def __init__(self, code: str, location: str):
        self.code = code
        self.location = location
        super().__init__(f"{location}: {code}")


@dataclass
class InputRow:
    values: dict[str, Atom]
    children: dict[str, list[InputRow]]
    position: int | None = None


def _input_value(field: Field, value: object) -> object:
    if field.kind == "decimal" and type(value) is int:
        return str(value)
    if field.kind in {"integer", "decimal"} and isinstance(value, (Decimal, float)):
        try:
            text = fixed_point(value if isinstance(value, Decimal) else Decimal(str(value)))
        except ValueError:
            return value
        if field.kind == "decimal":
            return text
        parsed = number(text)
        if parsed.denominator == 1:
            return int(parsed)
    return value


def _record_key(record: dict, keys: list[str], fields: dict[str, Field], location: str) -> tuple:
    result = []
    for identifier in keys:
        field = fields[identifier]
        if field.key not in record:
            raise RecordError("record_key_missing", f"{location}/{field.key}")
        value = _input_value(field, record[field.key])
        result.append(number(value) if field.kind == "decimal" else value)
    return tuple(result)


def transform(spec: SpecPair, mapping: dict[str, Expression], payload: object) -> dict:
    """Validate the source tree, then evaluate the active branch."""
    if not isinstance(payload, dict):
        raise RecordError("expected_record", "/")
    source_fields = {item.id: item for item in spec.source}
    target_fields = {item.id: item for item in spec.target}
    groups = {item.id: item for item in spec.groups}
    branch = spec.id
    if spec.branch_selector is not None:
        value = payload.get(source_fields[spec.branch_selector].key)
        if not isinstance(value, str) or value not in spec.branches:
            raise RecordError("invalid_branch", f"/{spec.branch_selector}")
        branch = spec.branches[value]

    def read(group_id, raw, inherited, location):
        if not isinstance(raw, dict):
            raise RecordError("expected_record", location or "/")
        source = [field for field in spec.source if field.group == group_id]
        children = [group for group in spec.groups if group.parent == group_id and group.direction != "target"]
        known = {field.key for field in source} | {group.id for group in children}
        allows_extras = (spec.source_allows_additional_fields if group_id is None
                         else groups[group_id].allow_additional_fields)
        if not allows_extras and set(raw) - known:
            raise RecordError("unknown_input", f"{location}/{sorted(set(raw) - known)[0]}")
        values = dict(inherited)
        for field in source:
            if field.key not in raw:
                if field.required:
                    raise RecordError("required_input_missing", f"{location}/{field.key}")
                continue
            value = _input_value(field, raw[field.key])
            if not field.accepts(value):
                raise RecordError("input_outside_domain", f"{location}/{field.key}")
            values[field.id] = value
        for relation in spec.relations:
            if source_fields[relation.left].group != group_id:
                continue
            left, right = number(values[relation.left]), number(values[relation.right])
            holds = {"le": left <= right, "lt": left < right, "eq": left == right}
            if not holds[relation.operator]:
                raise RecordError("input_relation_failed", f"{location}/{relation.left}")
        result = InputRow(values, {})
        for group in children:
            path = f"{location}/{group.id}"
            if group.id not in raw:
                if group.presence_required:
                    raise RecordError("required_group_missing", path)
                if not group.check_cardinality_when_missing:
                    continue
            items = raw.get(group.id, [])
            if not isinstance(items, list) or len(items) < group.minimum or (
                group.maximum is not None and len(items) > group.maximum
            ):
                raise RecordError("group_cardinality", path)
            converted = result.children[group.id] = []
            seen = set()
            for index, item in enumerate(items):
                item_path = f"{path}/{index}"
                converted.append(read(group.id, item, values, item_path))
                if group.source_keys:
                    key = _record_key(item, group.source_keys, source_fields, item_path)
                    if key in seen:
                        raise RecordError("duplicate_record_key", item_path)
                    seen.add(key)
        return result

    def calculate(expr: Expression, row: InputRow):
        def structural(action: Expression) -> Atom:
            if action.op == "position":
                if row.position is None:
                    raise ExpressionError("position_requires_expanded_record")
                return row.position
            assert action.group is not None  # count and sum require a group
            items = row.children.get(action.group, [])
            if action.op == "count":
                return len(items)
            assert action.kind is not None  # sum requires a result kind
            total = sum((number(calculate(action.args[0], item)) for item in items), Fraction(0))
            return render_number(total, action.kind, action.scale, "exact")

        return evaluate(expr, row.values, structural)

    def render(group_id, row, location):
        result = {}
        for field in spec.target:
            if field.group != group_id or (field.branch is not None and field.branch != branch):
                continue
            if field.id not in mapping:
                continue
            try:
                output = calculate(mapping[field.id], row)
            except ExpressionError as error:
                raise RecordError(str(error), f"{location}/{field.id}") from error
            if output is MISSING and not field.required:
                continue
            if output is MISSING or not field.accepts(output):
                raise RecordError("output_outside_domain", f"{location}/{field.id}")
            result[field.key] = output
        for group in spec.groups:
            if group.parent != group_id or group.direction == "source":
                continue
            path = f"{location}/{group.id}"
            if group.direction == "target":
                items = (InputRow(row.values, {}, position) for position in range(1, row.values[group.repeat_from] + 1))
            elif group.id in row.children:
                items = row.children[group.id]
            elif group.emit_if_missing:
                items = ()
            else:
                continue
            converted = result[group.id] = []
            seen = set()
            for index, item in enumerate(items):
                item_path = f"{path}/{index}"
                output = render(group.id, item, item_path)
                if group.target_keys:
                    key = _record_key(output, group.target_keys, target_fields, item_path)
                    if key in seen:
                        raise RecordError("duplicate_record_key", item_path)
                    seen.add(key)
                converted.append(output)
        return result

    return {"operation": branch, "output": render(None, read(None, payload, {}, ""), "")}



def sample_result(spec: SpecPair, mapping: dict[str, Expression], sample: object) -> dict:
    try:
        return transform(spec, mapping, sample)
    except RecordError as error:
        return {"error": error.code, "location": error.location}
