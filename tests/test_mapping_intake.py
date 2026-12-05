import json

import pytest

from kakudo.mapping.intake import OperationSelector, intake, normalized_pair
from kakudo.mapping.models import Evidence, Experiment, Expression, Field, RecordGroup, SpecPair, Template
from kakudo.mapping.problem import build_problem
from kakudo.mapping.records import sample_result
from kakudo.mapping.solver import solve


def test_openapi_request_and_response_can_be_mapped_to_json_schema(tmp_path):
    api = tmp_path / "orders.yaml"
    api.write_text(
        """openapi: 3.1.0
paths:
  /orders:
    post:
      operationId: createOrder
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Order'
      responses:
        200:
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Order'
components:
  schemas:
    Order:
      type: object
      additionalProperties: false
      required: [minutes]
      properties:
        minutes: {type: integer, minimum: 0, maximum: 10, x-unit: min}
""",
        encoding="utf-8",
    )
    schema = tmp_path / "shipment.json"
    schema.write_text(json.dumps({
        "type": "object", "additionalProperties": False, "required": ["seconds"],
        "properties": {"seconds": {"type": "integer", "minimum": 0, "maximum": 600, "x-unit": "s"}},
    }), encoding="utf-8")
    expression = Expression(op="scale", kind="integer", factor=60, unit="s", args=[Expression(op="ref", field="minutes")])
    basis = Evidence(document="単位対応表", location="分と秒", ledger_id="F-001")
    templates = [
        Template(id="direct", outputs={"seconds": Expression(op="ref", field="minutes")}, evidence=basis),
        Template(id="scaled", outputs={"seconds": expression}, evidence=basis),
    ]

    for message, status in [("request", None), ("response", "200")]:
        normalized = normalized_pair(
            "orders", intake(api, "openapi", OperationSelector("post", "/orders", message, status)),
            intake(schema, "json-schema"),
        )
        assert normalized.source_operation.operation_id == "createOrder"
        assert normalized.source_operation.message == message
        assert normalized.source[0].evidence.location == "#/components/schemas/Order/properties/minutes"
        spec = normalized.model_copy(update={"templates": templates})
        problem = build_problem(spec, Experiment())

        assert [(item.subject, item.detail, item.ledger_ids) for item in problem.diagnostics] == [
            ("template:direct", "seconds: incompatible_output_unit", ("F-001",)),
        ]
        solved = solve(problem)
        assert solved.selection == ["template:scaled"]
        assert sample_result(spec, solved.mapping, {"minutes": 3}) == {"operation": "orders", "output": {"seconds": 180}}
        assert sample_result(spec, solved.mapping, {"minutes": 11}) == {"error": "input_outside_domain", "location": "/minutes"}


def test_scope_and_keys_are_checked_for_candidate_expressions():
    basis = Evidence(document="受注仕様", location="/", ledger_id="F-001")
    spec = SpecPair(
        id="orders", evidence=basis,
        source=[Field(id="id", kind="string"), Field(id="items.item_id", group="items", kind="string")],
        target=[Field(id="key", kind="string"), Field(id="items.key", group="items", kind="string")],
        groups=[RecordGroup(id="items", source_keys=["items.item_id"], target_keys=["items.key"])],
        source_keys=["id"], target_keys=["key"],
        templates=[
            Template(id="wrong_group", outputs={"key": Expression(op="ref", field="items.item_id")}, evidence=basis),
            Template(id="wrong_key", outputs={"items.key": Expression(op="ref", field="id")}, evidence=basis),
            Template(id="root_key_literal", outputs={"key": Expression(op="literal", value="same")}, evidence=basis),
        ],
    )
    details = {item.subject: item.detail for item in build_problem(spec, Experiment()).diagnostics}
    assert details["template:wrong_group"] == "key: unknown_or_inaccessible_field: items.item_id"
    assert details["template:wrong_key"] == "items.key: record_key_preservation_not_guaranteed"
    assert details["template:root_key_literal"] == "key: record_key_preservation_not_guaranteed"


def test_json_schema_reports_incompatible_array_cardinality(tmp_path):
    def array_schema(minimum, maximum):
        return json.dumps({
            "type": "object", "required": ["items"],
            "properties": {"items": {
                "type": "array", "minItems": minimum, "maxItems": maximum,
                "items": {"type": "object", "properties": {"code": {"type": "string"}}},
            }},
        })

    source = tmp_path / "source.json"
    target = tmp_path / "target.json"
    source.write_text(array_schema(0, 3), encoding="utf-8")
    target.write_text(array_schema(1, 2), encoding="utf-8")
    with pytest.raises(ValueError, match="target array cardinality cannot cover the source domain"):
        normalized_pair("orders", intake(source, "json-schema"), intake(target, "json-schema"))


def test_json_schema_does_not_fetch_external_references(tmp_path):
    schema = tmp_path / "external.json"
    schema.write_text('{"$ref": "https://example.org/schema.json"}', encoding="utf-8")
    with pytest.raises(ValueError, match="only local JSON Pointer references are supported"):
        intake(schema, "json-schema")


def test_intake_reports_the_location_and_preparation_for_unsupported_composition(tmp_path):
    schema = tmp_path / "union.json"
    schema.write_text('{"oneOf":[{"type":"object"},{"type":"object"}]}', encoding="utf-8")
    with pytest.raises(ValueError, match=r"union\.json#/oneOf: .*prepare a schema for each confirmed"):
        intake(schema, "json-schema")
