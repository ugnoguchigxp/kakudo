"""Import a conservative subset of public interface description formats."""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import unquote

import yaml
from pydantic import ValidationError

from .models import Evidence, Field, Operation, RecordGroup, SpecPair, number
from .jsonio import decode_json, fixed_point

SourceFormat = Literal["json-schema", "openapi"]
DIALECT = "https://json-schema.org/draft/2020-12/schema"
OAS_DIALECT = "https://spec.openapis.org/oas/3.1/dialect/base"
ANNOTATIONS = {"title", "description", "$comment", "examples", "deprecated"}
NUMBER_KEYS = {"minimum", "maximum", "multipleOf"}


def _same_atom(left, right, kind: str) -> bool:
    if type(left) is not type(right):
        return False
    if left is None or kind != "number":
        return left == right
    return number(left) == number(right)


def _at(pointer: str, key: str) -> str:
    return pointer + "/" + key.replace("~", "~0").replace("/", "~1")


class _YamlLoader(yaml.SafeLoader):
    # Keep JSON-compatible scalar types for schema names and numbers.
    yaml_implicit_resolvers = {
        key: [rule for rule in rules if rule[0].rsplit(":", 1)[-1] not in {"bool", "int", "float", "timestamp"}]
        for key, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }

    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent) or getattr(self.peek_event(), "anchor", None) is not None:
            raise ValueError("YAML aliases and anchors are outside the supported subset")
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        result = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if type(key) not in {str, int}:
                raise ValueError("YAML object keys must be strings or integers")
            key = str(key)
            if key in result:
                raise ValueError(f"duplicate YAML key {key!r}")
            result[key] = self.construct_object(value_node, deep=deep)
        return result


_YamlLoader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile(r"^(true|false)$", re.I), "tTfF")
_YamlLoader.add_implicit_resolver("tag:yaml.org,2002:int", re.compile(r"^-?(0|[1-9][0-9]*)$"), "-0123456789")
_YamlLoader.add_implicit_resolver(
    "tag:yaml.org,2002:float", re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+(?:[eE][+-]?[0-9]+)?|[eE][+-]?[0-9]+)$"),
    "-0123456789",
)
# The float resolver above only matches plain scalars.
_YamlLoader.add_constructor(
    "tag:yaml.org,2002:float", lambda loader, node: Decimal(loader.construct_scalar(cast(yaml.ScalarNode, node))),
)


@dataclass(frozen=True)
class OperationSelector:
    method: str
    path: str
    message: Literal["request", "response"]
    status: str | None = None
    media_type: str = "application/json"


@dataclass(frozen=True)
class Group:
    id: str
    parent: str | None
    minimum: int
    maximum: int | None
    required: bool
    allows_extras: bool
    location: str
    keys: tuple[str, ...] = ()
    evidence: Evidence | None = None


class SchemaDocument:
    def __init__(self, path: Path, document: object, location_prefix: str = ""):
        self.path = path
        self.location_prefix = location_prefix
        self.document = self.object(document, "#")

    def location(self, pointer: str) -> str:
        return self.location_prefix + pointer.removeprefix("#") if self.location_prefix else pointer

    def error(self, pointer: str, message: str) -> ValueError:
        return ValueError(f"{self.path.name}{self.location(pointer)}: {message}")

    def evidence(self, pointer: str) -> Evidence:
        return Evidence(document=self.path.name, location=self.location(pointer))

    def object(self, value: object, pointer: str) -> dict:
        if type(value) is not dict or any(type(key) is not str for key in value):
            raise self.error(pointer, "expected an object with string keys")
        return value

    def keywords(self, node: dict, pointer: str, permitted: set[str]) -> None:
        unsupported = node.keys() - permitted - ANNOTATIONS
        if unsupported:
            key = min(unsupported)
            message = "unsupported schema keyword"
            if key in {"oneOf", "anyOf", "allOf"}:
                message += "; prepare a schema for each confirmed input or output shape"
            raise self.error(_at(pointer, key), message)

    def resolve(self, node: object, pointer: str, trail: tuple[str, ...],
                permitted_siblings: set[str] = ANNOTATIONS) -> tuple[dict, str, tuple[str, ...]]:
        current = self.object(node, pointer)
        while "$ref" in current:
            ref = current["$ref"]
            scope = {"$schema", "$defs", "$id"} if pointer == "#" else set()
            if current.keys() - {"$ref"} - permitted_siblings - scope:
                raise self.error(_at(pointer, "$ref"), "adjacent validation keywords are unsupported")
            if not isinstance(ref, str) or (ref != "#" and not ref.startswith("#/")):
                raise self.error(_at(pointer, "$ref"), "only local JSON Pointer references are supported; "
                                 "bundle the referenced schema into this document")
            ref = unquote(ref)
            if ref in trail:
                raise self.error(_at(pointer, "$ref"), f"cyclic reference to {ref}")
            value = self.document
            for segment in ref[2:].split("/") if ref != "#" else ():
                if re.search(r"~(?![01])", segment):
                    raise self.error(_at(pointer, "$ref"), "invalid JSON Pointer escape")
                key = segment.replace("~1", "/").replace("~0", "~")
                if isinstance(value, dict) and key in value:
                    value = value[key]
                elif isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]*", key) and int(key) < len(value):
                    value = value[int(key)]
                else:
                    raise self.error(_at(pointer, "$ref"), f"reference does not resolve: {ref}")
            overlay = {key: val for key, val in current.items() if key in permitted_siblings}
            current = {**self.object(value, ref), **overlay}
            pointer, trail = ref, (*trail, ref)
        return current, pointer, trail

    def operation(self, selector: OperationSelector) -> tuple[object, str, Operation]:
        api = self.document
        if not re.fullmatch(r"3\.1\.\d+", str(api.get("openapi", ""))):
            raise self.error("#/openapi", "OpenAPI 3.1 is required")
        if api.get("jsonSchemaDialect", OAS_DIALECT) not in (OAS_DIALECT, DIALECT):
            raise self.error("#/jsonSchemaDialect", "unsupported schema dialect")
        method = selector.method.lower()
        if method not in {"get", "put", "post", "delete", "options", "head", "patch", "trace"}:
            raise self.error("#/paths", "expected an OpenAPI HTTP operation method")
        if (selector.message == "request" and selector.status is not None) or (
            selector.message == "response" and selector.status is None
        ):
            raise self.error("#/paths", "response selection requires a status; request selection does not use one")
        pointer = _at("#/paths", selector.path)
        paths = self.object(api.get("paths"), "#/paths")
        path_item, pointer, _ = self.resolve(paths.get(selector.path), pointer, (), ANNOTATIONS | {"summary"})
        pointer = _at(pointer, method)
        operation = self.object(path_item.get(method), pointer)
        op_pointer = pointer
        if selector.message == "request":
            pointer = _at(pointer, "requestBody")
            message = operation.get("requestBody")
        else:
            assert selector.status is not None  # a response selection without a status was rejected above
            pointer = _at(pointer, "responses")
            responses = self.object(operation.get("responses"), pointer)
            pointer = _at(pointer, selector.status)
            message = responses.get(selector.status)
        body, pointer, _ = self.resolve(message, pointer, (), ANNOTATIONS | {"summary"})
        content = self.object(body.get("content"), _at(pointer, "content"))
        pointer = _at(_at(pointer, "content"), selector.media_type)
        schema = self.object(content.get(selector.media_type), pointer).get("schema")
        return schema, _at(pointer, "schema"), Operation(
            method=method.upper(), path=selector.path, message=selector.message, status=selector.status,
            media_type=selector.media_type, operation_id=operation.get("operationId"), evidence=self.evidence(op_pointer),
        )

    def fields(self, node: object, pointer: str, group: str | None = None,
               trail: tuple[str, ...] = ()) -> tuple[list[Field], dict[str, Group], bool]:
        if self.object(node, pointer).get("$schema", DIALECT) not in (DIALECT, OAS_DIALECT):
            raise self.error(_at(pointer, "$schema"), "unsupported schema dialect")
        node, pointer, trail = self.resolve(node, pointer, trail)
        if node.get("$schema", DIALECT) not in (DIALECT, OAS_DIALECT):
            raise self.error(_at(pointer, "$schema"), "unsupported schema dialect")
        scope_keywords = {"$id", "$schema", "$defs"} if pointer == "#" else {"$defs"}
        self.keywords(node, pointer, {"type", "properties", "required", "additionalProperties", *scope_keywords})
        if node.get("type") != "object":
            raise self.error(_at(pointer, "type"), "expected an object schema")
        props = self.object(node.get("properties", {}), _at(pointer, "properties"))
        required = node.get("required", [])
        if (not isinstance(required, list) or any(type(name) is not str for name in required)
                or len(required) != len(set(required)) or set(required) - props.keys()):
            raise self.error(_at(pointer, "required"), "required must list distinct declared properties")
        extra = node.get("additionalProperties", True)
        if type(extra) is not bool:
            raise self.error(_at(pointer, "additionalProperties"), "only boolean additionalProperties is supported")
        results: list[Field] = []
        groups: dict[str, Group] = {}
        for name, prop in props.items():
            location = _at(_at(pointer, "properties"), name)
            item, definition, item_trail = self.resolve(prop, location, trail)
            if item.get("type") == "array":
                self.keywords(item, definition, {"type", "items", "minItems", "maxItems"})
                minimum, maximum = item.get("minItems", 0), item.get("maxItems")
                if (type(minimum) is not int or minimum < 0 or
                        (maximum is not None and (type(maximum) is not int or maximum < minimum))):
                    raise self.error(definition, "invalid array cardinality")
                # IDs remain global while nesting is expressed by parent links.
                nested, descendants, allows_extras = self.fields(
                    item.get("items"), _at(definition, "items"), name, item_trail,
                )
                if name in groups or name in descendants or groups.keys() & descendants.keys():
                    raise self.error(location, "array names must be distinct across the normalized structure")
                groups[name] = Group(name, group, minimum, maximum, name in required, allows_extras, location)
                groups.update(descendants)
                results.extend(nested)
            else:
                results.append(self.scalar(name, item, definition, group, name in required))
        return results, groups, extra

    def scalar(self, name: str, node: dict, pointer: str, group: str | None, required: bool) -> Field:
        self.keywords(node, pointer, {
            "type", "enum", "const", "default", "minLength", "maxLength", "x-unit", *NUMBER_KEYS,
        })
        kind = node.get("type")
        nullable = False
        if isinstance(kind, list) and len(kind) == 2 and "null" in kind:
            nullable = True
            kind = next(value for value in kind if value != "null") if kind.count("null") == 1 else None
        if kind == "object":
            raise self.error(_at(pointer, "type"), "nested objects require projecting scalar fields into a flat schema")
        if not isinstance(kind, str) or kind not in {"string", "boolean", "integer", "number"}:
            raise self.error(_at(pointer, "type"), "expected a supported scalar type or its nullable form")
        arguments = {
            "id": name if group is None else f"{group}.{name}", "group": group,
            "kind": "decimal" if kind == "number" else kind, "required": required, "nullable": nullable,
            "description": node.get("description", node.get("title", "")), "evidence": self.evidence(pointer),
        }
        if group is not None:
            arguments["aliases"] = [name]
            arguments["property_name"] = name
        if "x-unit" in node:
            arguments["unit"] = node["x-unit"]
        for input_key, output_key in (("minimum", "minimum"), ("maximum", "maximum"), ("multipleOf", "multiple_of")):
            if input_key in node:
                arguments[output_key] = self.numeric(node[input_key], _at(pointer, input_key))
        if kind == "number":
            step = arguments.get("multiple_of")
            if step is None:
                raise self.error(pointer, "number requires a finite fixed-point domain using multipleOf")
            parts = Decimal(step).as_tuple()
            digits = "".join(str(digit) for digit in parts.digits)
            trailing_zeros = len(digits) - len(digits.rstrip("0"))
            scale = max(0, -cast(int, parts.exponent) - trailing_zeros)  # numeric() returns only finite values
            if scale > 18:
                raise self.error(_at(pointer, "multipleOf"), "fixed-point scale exceeds 18")
            arguments["scale"] = scale
        for input_key, output_key in (("minLength", "min_length"), ("maxLength", "max_length")):
            if input_key in node:
                arguments[output_key] = node[input_key]
        for keyword in ("enum", "const", "default"):
            if keyword not in node:
                continue
            value = node[keyword]
            if keyword == "enum":
                if type(value) is not list or not value:
                    raise self.error(_at(pointer, keyword), "enum must be a nonempty array")
                arguments["enum"] = [self.atom(item, kind, _at(pointer, keyword)) for item in value]
            elif keyword == "const":
                constant = self.atom(value, kind, _at(pointer, keyword))
                if "enum" in arguments and not any(_same_atom(constant, item, kind) for item in arguments["enum"]):
                    raise self.error(_at(pointer, keyword), "const contradicts enum")
                arguments["enum"] = [constant]
            else:
                arguments["default"] = self.atom(value, kind, _at(pointer, keyword))
        # Field uses nullable to express the entire domain, including enum restrictions.
        if "enum" in arguments:
            arguments["nullable"] = nullable and None in arguments["enum"]
        try:
            return Field.model_validate(arguments)
        except ValidationError as error:
            raise self.error(pointer, str(error)) from error

    def numeric(self, value: object, pointer: str) -> str | int:
        if type(value) is int:
            return value
        if isinstance(value, Decimal):
            try:
                return fixed_point(value)
            except ValueError as error:
                raise self.error(pointer, str(error)) from error
        raise self.error(pointer, "expected a finite JSON number")

    def atom(self, value: object, kind: str, pointer: str):
        if value is None:
            return value
        if kind == "number":
            return str(self.numeric(value, pointer))
        if kind == "integer" and isinstance(value, Decimal) and value == value.to_integral_value():
            return int(number(self.numeric(value, pointer)))
        return value


@dataclass
class Intake:
    fields: list[Field]
    groups: dict[str, Group]
    allows_extras: bool
    operation: Operation | None = None
    keys: tuple[str, ...] = ()
    file_version: str | None = None
    document: str = ""


def intake(path: Path, form: SourceFormat, selector: OperationSelector | None = None) -> Intake:
    return parse_schema(path.read_bytes(), path, form, selector)


def parse_schema(content: bytes, path: Path, form: SourceFormat, selector: OperationSelector | None = None) -> Intake:
    """Parse an interface document using its logical path to label evidence."""
    if form not in {"json-schema", "openapi"}:
        raise ValueError(f"{path.name}: unsupported interface format {form}")
    try:
        decoded = content.decode("utf-8")
        raw = (yaml.load(decoded, Loader=_YamlLoader) if path.suffix.lower() in {".yaml", ".yml"}
               else decode_json(decoded, path.name, parse_float=Decimal))
    except (yaml.YAMLError, ValueError, ArithmeticError) as error:
        raise ValueError(f"{path.name}: {error}") from error
    doc = SchemaDocument(path, raw)
    operation = None
    if form == "openapi":
        if selector is None:
            raise ValueError(f"{path.name}: select an OpenAPI operation and message")
        node, pointer, operation = doc.operation(selector)
    else:
        if selector is not None:
            raise ValueError("operation selection is only supported for OpenAPI")
        node, pointer = raw, "#"
    fields, groups, extra = doc.fields(node, pointer)
    return Intake(fields, groups, extra, operation, file_version=f"sha256:{sha256(content).hexdigest()}",
                  document=path.name)


def normalized_pair(identifier: str, source: Intake, target: Intake) -> SpecPair:
    target_only = target.groups.keys() - source.groups.keys()
    if target_only:
        group = target.groups[min(target_only)]
        raise ValueError(f"{target.document}{group.location}: a target-only group needs an explicit repeat source "
                         "in the normalized specification; use a shared array name for the same collection")
    groups = []
    for key, item in source.groups.items():
        output = target.groups.get(key)
        if output is None:
            groups.append(RecordGroup(
                id=key, parent=item.parent, minimum=item.minimum, maximum=item.maximum,
                presence_required=item.required, check_cardinality_when_missing=False, direction="source",
                allow_additional_fields=item.allows_extras, source_keys=list(item.keys), evidence=item.evidence,
            ))
            continue
        if item.parent != output.parent:
            raise ValueError(f"{target.document}{output.location}: source and target array groups have different parents")
        missing_invalid = not item.required and output.required and output.minimum > 0
        maximum_invalid = output.maximum is not None and (item.maximum is None or item.maximum > output.maximum)
        if item.minimum < output.minimum or missing_invalid or maximum_invalid:
            raise ValueError(f"{target.document}{output.location}: target array cardinality cannot cover the source domain")
        properties = {}
        if item.keys or output.keys or item.evidence is not None or output.evidence is not None:
            properties.update(source_keys=list(item.keys), target_keys=list(output.keys), evidence=item.evidence,
                              target_evidence=output.evidence)
        groups.append(RecordGroup(
            id=key, parent=item.parent, minimum=item.minimum, maximum=item.maximum,
            presence_required=item.required, check_cardinality_when_missing=False,
            emit_if_missing=output.required, allow_additional_fields=item.allows_extras, **properties,
        ))
    keys: dict[str, Any] = (
        {"source_keys": list(source.keys), "target_keys": list(target.keys)} if source.keys or target.keys else {}
    )
    return SpecPair(
        schema_version=1, id=identifier, evidence=Evidence(document=identifier, location="/"),
        source=source.fields, target=target.fields, groups=groups,
        source_operation=source.operation, target_operation=target.operation,
        source_allows_additional_fields=source.allows_extras, **keys,
    )
