from pathlib import Path

import numpy as np

from kakudo.effort.intake import prepare
from kakudo.effort.search import hybrid_search


ROOT = Path(__file__).resolve().parents[1]


def test_kakudo_design_openapi_and_source_citations(tmp_path):
    order_shipping = ROOT / "examples" / "order-shipping"
    requirement = tmp_path / "requirements.yaml"
    requirement.write_text("requirements:\n- label: 新しい配送先を確認\n  metrics: {units: 2, integrationCases: 3}\n")
    source = tmp_path / "existing.py"
    source.write_text("def address(order):\n    if order:\n        return order['address']\n")
    result = prepare(requirements=[requirement], openapi=[order_shipping / "orders.openapi.yaml"],
                     design=order_shipping / "design.json", case_id="address-present", sources=[source])
    rows = result["requirements"]
    assert [row["id"] for row in rows] == [f"INPUT-{i:02d}" for i in range(1, len(rows) + 1)]
    assert rows[0]["source"]["location"] == "/requirements/0"
    assert any(row["source"]["kind"] == "openapi" and row["metrics"]["fields"] > 0 for row in rows)
    code = next(row for row in rows if row["source"]["kind"] == "source-code")
    assert code["metrics"] == {"files": 1, "nonBlankLines": 3, "definitions": 1, "branches": 1}
    design = result["designEvidence"]
    assert design["adoption"] == "adoptable"
    assert rows[-1]["metrics"]["mappings"] == len(design["mapping"])
    assert rows[-1]["metrics"]["sampleScenarios"] >= 1
    assert result["counts"]["gaps"] == len(design["unmapped"]) + len(design["confirmations"])


def test_python_source_intake_counts_transitive_dependents_within_supplied_files(tmp_path):
    files = [tmp_path / f"{name}.py" for name in ("core", "service", "api")]
    for path, contents in zip(files, ("def load(): pass\n", "from core import load\n", "import service\n"), strict=True):
        path.write_text(contents)
    result = prepare(requirements=[], openapi=[], sources=files)
    core, service, _ = result["requirements"]
    assert core["changeImpact"] == ["service.py", "api.py"]
    assert core["metrics"]["dependentFiles"] == 2
    assert service["changeImpact"] == ["api.py"]


class SpyProvider:
    def __init__(self):
        self.documents = []
        self.pairs = []

    def encode(self, texts, *, role):
        if role == "document":
            self.documents.extend(texts)
        return np.ones((len(texts), 2))

    def predict(self, pairs):
        self.pairs.extend(pairs)
        return [0.1] * len(pairs)

    def metadata(self):
        return {"mode": "mock-test"}


def test_hybrid_retrieval_filters_future_evidence_before_embedding_and_reranking():
    query = dict(id="if/auth", queryId="auth", asOf="2026-12-04", level="task", text="認証 API",
                 size=4, unit="units", quality="受入合格", ai="off", stage="implementation", stack="Python/OpenAPI")
    row = {**query, "id": "prior", "availableAt": "2026-10-04", "effort": 8, "completed": True}
    future = {**row, "id": "future", "text": "FUTURE ONLY", "availableAt": query["asOf"]}
    provider = SpyProvider()
    output = hybrid_search([query], [row, future], provider)
    assert all("FUTURE ONLY" not in doc for doc in provider.documents)
    assert all("FUTURE ONLY" not in doc for _, doc in provider.pairs)
    [prior] = output["queries"]["if/auth"]["results"]
    assert prior["id"] == row["id"]
    assert prior["compatible"]
    assert prior["exact"] and prior["bm25"] > 0
    assert prior["embedding"] is not None and prior["reranker"] == 0.1
    lexical = hybrid_search([query], [row, future], None)
    [prior] = lexical["queries"]["if/auth"]["results"]
    assert prior["embedding"] is None and prior["reranker"] is None
    assert lexical["status"]["mode"] == "lexical-structured"


def test_python_bundle_does_not_inherit_demo_scope(tmp_path):
    import json
    import shutil
    import subprocess

    import pytest

    node = shutil.which("node")
    if not node:
        pytest.skip("the effort estimator uses node")
    requirements = tmp_path / "stock.yaml"
    requirements.write_text("requirements:\n- label: 在庫一覧をCSV出力する\n  metrics: {units: 1}\n")
    data = prepare(requirements=[requirements], openapi=[])
    path = tmp_path / "bundle.json"
    path.write_text(json.dumps(data))
    cli = [node, "examples/effort-estimation/run.cjs", "estimate", "--format", "json", "--trials", "10"]
    imported = json.loads(subprocess.check_output([*cli, "--bundle", path], cwd=ROOT))
    assert imported["scope"]["id"].startswith("input-")
    assert imported["scope"]["title"] == "在庫一覧をCSV出力する"
    assert imported["scope"]["external"] == [] and imported["scope"]["counts"] == {}
    assert not any(t.get("wait") for t in imported["result"]["wbs"])
    demo = json.loads(subprocess.check_output([*cli, "--project", "if"], cwd=ROOT))
    assert demo["scope"]["counts"]["gaps"] == 7 and demo["scope"]["counts"]["acceptanceCases"] == 11
    assert demo["scope"]["external"]
