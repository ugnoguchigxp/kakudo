"""Prepare a ledger and draft design from two local JSON Schemas."""

from contextlib import ExitStack
from datetime import date
from os.path import relpath
from pathlib import Path

import yaml

from .design import DesignFile
from .ledger import Constraint, Evidence, Fact, Ledger, RequiredOutput
from .mapping.intake import intake, normalized_pair


def initialize_design(directory: Path, source: Path, target: Path) -> None:
    spec = normalized_pair("connection", intake(source, "json-schema"), intake(target, "json-schema"))
    common = {"author": "kakudo init", "recorded_on": date.today()}
    documents = [relpath(path.resolve(), directory.resolve()) for path in (source, target)]
    facts = [
        Fact(id=id_, kind="fact", statement=statement, evidence=(Evidence(document=document, location="#"),), **common)
        for id_, statement, document in zip(("F-001", "F-002"), ("入力仕様。", "出力仕様。"), documents, strict=True)
    ]
    required = [field for field in spec.target if field.required]
    constraints = [
        Constraint(id=f"C-{index:03d}", kind="constraint", statement=f"{field.id} は出力仕様の必須項目です。",
                   depends_on=("F-002",), rule=RequiredOutput(type="required_output", output_field=field.id), **common)
        for index, field in enumerate(required, 1)
    ]
    ledger = Ledger(entries=tuple([*facts, *constraints]))
    design = DesignFile.model_validate({
        "id": spec.id, "title": "接続設計", "ledger": "ledger.yaml", "basis": "F-001",
        "sources": {"input": {"file": documents[0], "field_basis": {field.id: "F-001" for field in spec.source}}},
        "target": {"file": documents[1], "field_basis": {field.id: "F-002" for field in spec.target}},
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
