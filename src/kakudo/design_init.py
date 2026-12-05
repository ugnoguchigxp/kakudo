"""Prepare a ledger and draft design from two local interface descriptions."""

from contextlib import ExitStack
from datetime import date
from os.path import relpath
from pathlib import Path

import yaml

from .design import DesignFile, SchemaInput
from .ledger import Constraint, Evidence, Fact, Ledger, RequiredOutput
from .mapping.intake import OperationSelector, intake, normalized_pair


def initialize_design(directory: Path, source: Path, target: Path, *,
                      source_operation: OperationSelector | None = None,
                      target_operation: OperationSelector | None = None) -> None:
    common = {"author": "kakudo init", "recorded_on": date.today()}
    facts, descriptors, parsed = [], [], []
    for id_, statement, path, selector in (
        ("F-001", "入力仕様。", source, source_operation),
        ("F-002", "出力仕様。", target, target_operation),
    ):
        format_ = "openapi" if selector is not None else "json-schema"
        document = relpath(path.resolve(), directory.resolve())
        schema = intake(path, format_, selector)
        parsed.append(schema)
        location = schema.operation.evidence.location if schema.operation is not None else "#"
        evidence = Evidence(document=document, location=location, version=schema.file_version)
        facts.append(Fact(id=id_, kind="fact", statement=statement, evidence=(evidence,), **common))
        descriptors.append(SchemaInput(file=document, format=format_, operation=selector,
                                       field_basis={field.id: id_ for field in schema.fields}))
    spec = normalized_pair("connection", *parsed)
    required = [field for field in spec.target if field.required]
    constraints = [
        Constraint(id=f"C-{index:03d}", kind="constraint", statement=f"{field.id} は出力仕様の必須項目です。",
                   depends_on=("F-002",), rule=RequiredOutput(type="required_output", output_field=field.id), **common)
        for index, field in enumerate(required, 1)
    ]
    ledger = Ledger(entries=tuple([*facts, *constraints]))
    design = DesignFile.model_validate({
        "id": spec.id, "title": "接続設計", "ledger": "ledger.yaml", "basis": "F-001",
        "sources": {"input": descriptors[0]},
        "target": descriptors[1],
        "candidates": {}, "conditions": [], "default_case": "initial",
        "cases": {"initial": {"source": "input", "scope": "指定した入出力仕様の接続。",
                              "decision": "必須項目の値をどこから受け取るか決めてください。", "candidates": []}},
    })
    files = {
        "ledger.yaml": yaml.safe_dump(ledger.model_dump(mode="json", exclude_defaults=True), allow_unicode=True, sort_keys=False),
        "design.json": design.model_dump_json(indent=2, exclude_defaults=True) + "\n",
    }

    directory.mkdir(parents=True)
    with ExitStack() as rollback:
        rollback.callback(directory.rmdir)
        for name, content in files.items():
            path = directory / name
            with path.open("x", encoding="utf-8") as stream:
                rollback.callback(path.unlink)
                stream.write(content)
        rollback.pop_all()
