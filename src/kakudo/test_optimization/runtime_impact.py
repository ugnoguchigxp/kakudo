"""Qualify prior pytest observations for narrowing a transitive change cone."""

import ast
from pathlib import PurePosixPath


class CallableShape(ast.NodeTransformer):
    """Compare module, class and callable declarations while locating callable bodies."""

    def __init__(self, edits):
        self.edits = edits
        self.body_edits = set()
        self.generators = []

    def visit_FunctionDef(self, node):
        first = max(node.lineno + 1, node.body[0].lineno)
        self.body_edits.update(line for line in self.edits if first <= line <= node.end_lineno)
        self.generators.append(any(isinstance(part, (ast.Yield, ast.YieldFrom)) for part in ast.walk(node)))
        node.body = []
        return node

    # Async defs get identical handling; pyright types the alias's node as FunctionDef only.
    visit_AsyncFunctionDef = visit_FunctionDef  # pyright: ignore[reportAssignmentType]


def callable_edits(before, after):
    old, new = before.splitlines(), after.splitlines()
    if len(old) != len(new):
        return None
    edits = {line for line, (left, right) in enumerate(zip(old, new, strict=True), 1) if left != right}
    if not edits:
        return None
    shapes = []
    for source in (before, after):
        comparison = CallableShape(edits)
        tree = comparison.visit(ast.parse(source, type_comments=True))
        if comparison.body_edits != edits:
            return None
        shapes.append((ast.dump(tree), comparison.generators))
    return sorted(edits) if shapes[0] == shapes[1] else None


def exact_junit_node(row):
    if row["nodeid"] is not None:
        return row["nodeid"]
    if not row.get("file"):
        return None
    path = row["file"]
    module = ".".join(PurePosixPath(path).with_suffix("").parts)
    classname = row["classname"]
    if classname == module:
        return f"{path}::{row['name']}"
    if classname.startswith(module + "."):
        classes = classname[len(module) + 1:].replace(".", "::")
        return f"{path}::{classes}::{row['name']}"
    return None


def baseline_impact(info, evidence, collection, test_files):
    baseline = evidence.get("runtime_baseline")
    if baseline is None:
        return {}, set()
    revision = baseline["revision"]

    def reject(reason):
        return {"revision": revision, "status": reason}, set()

    git = info["git"]
    if git["status"] != "ok" or git["outside_scope"] or git["baseline"] != revision:
        return reject("revision_unconfirmed")
    if collection is None:
        return reject("collection_unconfirmed")
    if info["scan"]["status"] != "complete" or not info["runtime_edits"] or test_files.intersection(info["runtime_edits"]):
        return reject("unsupported_changes")
    if len(baseline["coverage"]) != 1 or len(baseline["junit"]) != 1:
        return reject("reports_unconfirmed")
    rows, = baseline["junit"]
    nodes = set(collection["nodeids"])
    outcomes = {exact_junit_node(row): row["outcome"] for row in rows}
    if len(outcomes) != len(rows) or outcomes.keys() != nodes or "failed" in outcomes.values():
        return reject("baseline_suite_unconfirmed")

    quality, = baseline["coverage"]
    files = info["runtime_edits"]
    collection_files = set()
    for path, lines in files.items():
        file = quality.get(path)
        if file is None or not set(lines) <= set(file["observed"]) | set(file["unreached"]):
            return reject("line_contexts_unconfirmed")
        collection_files.update(module for module, seen in file["collection"].items() if set(lines).intersection(seen))
    if not collection_files <= {node.partition("::")[0] for node in nodes}:
        return reject("line_contexts_unconfirmed")
    observed = {node for node, covered in evidence["coverage"].items() if files.keys() & covered.keys()}
    if not observed <= nodes:
        return reject("line_contexts_unconfirmed")
    unobserved = {node for node, outcome in outcomes.items() if outcome == "passed" and node not in observed}
    return {"revision": revision, "status": "applied", "edited_lines": files,
            "collection_files": sorted(collection_files), "passed_without_coverage": len(unobserved)}, unobserved
