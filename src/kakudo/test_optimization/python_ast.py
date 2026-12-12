"""Static Python and pytest metadata. No target modules are imported."""

import ast
from collections import Counter
from collections.abc import Set as AbstractSet
from fnmatch import fnmatchcase
from hashlib import sha256
from itertools import chain
import re
from typing import cast


UNKNOWN = "UNKNOWN"
KINDS = {
    "unit": "Unit Test", "integration": "Integration Test", "system": "System Test",
    "e2e": "End-to-End Test", "smoke": "Smoke Test", "regression": "Regression Test",
    "property": "Property-based Test", "performance": "Performance Test", "security": "Security Test",
}
ROUTE_METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "route"}
PARAM_NAME = re.compile(r"flag|feature|enable|disable|mode|enabled|active|cache|timeout|retry", re.I)
DYNAMIC = {"__import__", "import_module", "exec", "eval", "getattr", "monkeypatch", "patch"}
HOOKS = {"pytest_addoption", "pytest_collect_file", "pytest_pycollect_makeitem", "pytest_generate_tests",
         "pytest_collection_modifyitems", "pytest_ignore_collect", "pytest_make_parametrize_id",
         "pytest_configure", "pytest_sessionstart"}
ID_LITERAL = re.compile(r"^[A-Za-z0-9_.+-]{1,80}$")


def expression_name(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return ".".join(reversed(parts))
    return ""


def resolved_name(node, aliases):
    head, sep, tail = expression_name(node).partition(".")
    return aliases.get(head, head) + sep + tail


def decorators(node, aliases):
    return [(resolved_name(item.func if isinstance(item, ast.Call) else item, aliases), item)
            for item in node.decorator_list]


def digest(node):
    return sha256(ast.dump(node, include_attributes=False).encode()).hexdigest()


def import_data(nodes):
    links = set()
    aliases = {}
    for node in nodes:
        if isinstance(node, ast.Import):
            for alias in node.names:
                links.add((0, alias.name, ""))
                local = alias.asname or alias.name.split(".")[0]
                aliases[local] = alias.name if alias.asname else local
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                links.add((node.level, node.module or "", alias.name))
                aliases[alias.asname or alias.name] = ".".join(filter(None, (node.module, alias.name)))
    return sorted(links), aliases


def runtime_nodes(tree, nodes, shadowed_typing):
    """Skip module-level branches guarded by an unambiguous typing import."""
    typing_modules = {"typing", "typing_extensions"} - shadowed_typing
    bindings = Counter()
    changed_flag = False
    for node in nodes:
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bindings[node.id] += 1
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
            bindings[node.name] += 1
        elif isinstance(node, ast.MatchMapping):
            bindings[node.rest] += 1
        elif isinstance(node, ast.Import):
            bindings.update(alias.asname or alias.name.partition(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            bindings.update(alias.asname or alias.name for alias in node.names)
        elif isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)) and node.attr == "TYPE_CHECKING":
            changed_flag = True

    if bindings["*"] or changed_flag:
        return nodes
    guards, excluded = set(), set()
    for stmt in tree.body:
        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                name = alias.asname or alias.name
                if alias.name in typing_modules and bindings[name] == 1:
                    guards.add(name + ".TYPE_CHECKING")
        elif isinstance(stmt, ast.ImportFrom) and stmt.level == 0 and stmt.module in typing_modules:
            guards.update(alias.asname or alias.name for alias in stmt.names
                          if alias.name == "TYPE_CHECKING" and bindings[alias.asname or alias.name] == 1)
        elif isinstance(stmt, ast.If):
            negated = isinstance(stmt.test, ast.UnaryOp) and isinstance(stmt.test.op, ast.Not)
            condition = cast(ast.UnaryOp, stmt.test).operand if negated else stmt.test  # negated implies UnaryOp
            if expression_name(condition) in guards:
                dead_branch = stmt.orelse if negated else stmt.body
                excluded.update(node for part in dead_branch for node in ast.walk(part))
    return [node for node in nodes if node not in excluded] if excluded else nodes


def match_name(name, patterns):
    return any(name.startswith(pattern) or fnmatchcase(name, pattern) for pattern in patterns)


def parameterization(marks):
    options = [(name, item) for name, item in marks if name == "pytest.mark.parametrize"]
    if not options:
        return [], None, None
    fields, cases = [], None
    for _, flag in options:
        if not isinstance(flag, ast.Call) or len(flag.args) < 2:
            continue
        args, values = flag.args[:2]
        if not isinstance(args, ast.Constant) or not isinstance(args.value, str):
            continue
        names = [name.strip() for name in args.value.split(",")]
        if not all(name.isidentifier() for name in names):
            continue
        fields.extend(names)
        if not isinstance(values, (ast.List, ast.Tuple)):
            continue
        if len(options) == 1 and 0 < len(values.elts) <= 512:
            ids = next((kw.value for kw in flag.keywords if kw.arg == "ids"), None)
            if isinstance(ids, (ast.List, ast.Tuple)) and len(ids.elts) == len(values.elts):
                entries = [item.value if isinstance(item, ast.Constant) else None for item in ids.elts]
            elif ids is None and len(names) == 1:
                entries = [str(item.value) if isinstance(item, ast.Constant)
                           and type(item.value) in (int, bool, str, float, type(None)) else None for item in values.elts]
            else:
                entries = []
            if entries and all(isinstance(val, str) and ID_LITERAL.fullmatch(val) for val in entries):
                if len(set(entries)) == len(entries):
                    cases = entries
    return sorted(set(fields)), cases, [digest(item) for _, item in options]


def test_details(node, qualified, path, file_aliases, *, class_parametrized=False):
    nodes = list(ast.walk(node))
    _, local_aliases = import_data(nodes)
    aliases = {**file_aliases, **local_aliases}
    marks = decorators(node, aliases)
    marker_names = sorted({name.removeprefix("pytest.mark.") for name, _ in marks if name.startswith("pytest.mark.")})
    kinds = {KINDS[name] for name in marker_names if name in KINDS}
    if set(path.parts) & KINDS.keys():
        kinds.update(KINDS[part] for part in path.parts if part in KINDS)
    if any(name == "hypothesis.given" for name, _ in marks):
        kinds.add(KINDS["property"])
    fields, cases, param_signature = parameterization(marks)
    arguments = chain(node.args.posonlyargs, node.args.args, node.args.kwonlyargs)
    fixtures = {argument.arg for argument in arguments if argument.arg not in {*fields, "self", "cls"}}
    for name, item in marks:
        if name == "pytest.mark.usefixtures" and isinstance(item, ast.Call):
            fixtures.update(arg.value for arg in item.args if isinstance(arg, ast.Constant) and isinstance(arg.value, str))
    assertions = []
    calls = set()
    dynamic = bool({"monkeypatch", "mocker"} & fixtures)
    boundary = False
    for item in nodes:
        if isinstance(item, ast.Call):
            call = resolved_name(item.func, aliases)
            if call:
                calls.add(call)
            dynamic |= call.rsplit(".", 1)[-1] in DYNAMIC
            if call == "pytest.raises" or call.startswith("self.assert"):
                assertions.append({"line": item.lineno, "kind": call, "fingerprint": digest(item)})
        elif isinstance(item, ast.Assert):
            assertions.append({"line": item.lineno, "kind": "assert", "fingerprint": digest(item.test)})
            boundary |= any(isinstance(child, ast.Constant) and type(child.value) in (int, float)
                            for child in ast.walk(item.test))
    fixtures = sorted(fixtures)
    return {
        "name": node.name, "qualified": qualified, "line": node.lineno,
        "type": sorted(kinds) if kinds else UNKNOWN,
        "type_evidence": "static_inference" if kinds else UNKNOWN,
        "markers": marker_names, "fixtures": fixtures, "calls": sorted(calls), "dynamic": dynamic,
        "assertions": sorted(assertions, key=lambda assertion: assertion["line"]),
        "boundary": "candidate" if boundary else UNKNOWN,
        "exception": "candidate" if any(item["kind"] in {"pytest.raises", "self.assertRaises"} for item in assertions) else UNKNOWN,
        "state_transition": "candidate" if "state_transition" in marker_names else UNKNOWN,
        "database_dependency": "candidate" if any(re.search(r"db|database|session", use, re.I) for use in fixtures) else UNKNOWN,
        "external_dependency": "candidate" if any(re.search(r"http|client|external|network", use, re.I) for use in fixtures) else UNKNOWN,
        "parameter_fields": fields, "parameter_signature": param_signature,
        "parameter_ids": cases if not fixtures and not class_parametrized else None,
        "parameterized": bool(param_signature or class_parametrized),
    }


def scalar_levels(items):
    if not isinstance(items, (ast.List, ast.Tuple)) or not 1 <= len(items.elts) <= 32:
        return []
    values = []
    for item in items.elts:
        if not isinstance(item, ast.Constant) or type(item.value) not in (int, bool, str, type(None)):
            return []
        if isinstance(item.value, str) and not ID_LITERAL.fullmatch(item.value):
            return []
        if item.value not in values:
            values.append(item.value)
    return values


def parameter_candidates(tree, aliases):
    candidates = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and any(resolved_name(base, aliases).split(".")[-1] in
                                                  {"Enum", "IntEnum", "StrEnum"} for base in node.bases):
            values = [child.targets[0].id for child in node.body if isinstance(child, ast.Assign)
                      and isinstance(child.targets[0], ast.Name) and not child.targets[0].id.startswith("_")]
            if 1 < len(values) <= 32:
                candidates.append({"name": node.name, "levels": values, "line": node.lineno, "evidence": "enum_member"})
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and expression_name(node.annotation) == "bool":
            candidates.append({"name": node.target.id, "levels": [False, True], "line": node.lineno, "evidence": "boolean_annotation"})
        elif isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant) and type(node.value.value) is bool:
            for target in node.targets:
                if isinstance(target, ast.Name) and PARAM_NAME.search(target.id):
                    candidates.append({"name": target.id, "levels": [False, True], "line": node.lineno, "evidence": "boolean_flag"})
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for _, item in decorators(node, aliases):
                if (isinstance(item, ast.Call) and resolved_name(item.func, aliases) == "pytest.mark.parametrize"
                        and len(item.args) >= 2 and isinstance(item.args[0], ast.Constant)
                        and isinstance(item.args[0].value, str) and item.args[0].value.isidentifier()):
                    levels = scalar_levels(item.args[1])
                    if levels:
                        candidates.append({"name": item.args[0].value, "levels": levels, "line": item.lineno,
                                           "evidence": "pytest_parametrize"})
        elif isinstance(node, ast.Compare) and isinstance(node.left, ast.Name):
            for op, right in zip(node.ops, node.comparators, strict=True):
                if isinstance(op, (ast.Lt, ast.LtE, ast.Gt, ast.GtE)) and isinstance(right, ast.Constant):
                    label = node.left.id
                    value = right.value
                    if type(value) is int and abs(value) < 10**12 and PARAM_NAME.search(label):
                        candidates.append({"name": label, "levels": [value - 1, value, value + 1], "line": node.lineno,
                                           "evidence": "integer_comparison"})
        if len(candidates) >= 30:
            break
    return candidates


def api_routes(node, aliases):
    result = []
    for name, item in decorators(node, aliases):
        method = name.rsplit(".", 1)[-1]
        if (method in ROUTE_METHODS and isinstance(item, ast.Call) and item.args
                and isinstance(item.args[0], ast.Constant) and isinstance(item.args[0].value, str)
                and re.fullmatch(r"/[A-Za-z0-9_<>{}:/.-]{0,100}", item.args[0].value)):
            result.append(f"{method.upper()} {item.args[0].value}")
    return result


def has_parameterized_autouse(marks):
    return any(name == "pytest.fixture" and isinstance(item, ast.Call)
               and any(kw.arg == "params" for kw in item.keywords)
               and any(kw.arg == "autouse" and (not isinstance(kw.value, ast.Constant) or kw.value.value)
                       for kw in item.keywords) for name, item in marks)


def python_structure(data, path, collection, *, shadowed_typing: AbstractSet[str] = frozenset()):
    """Extract a bounded per-file record to enable later graph and evidence merges."""
    tree = ast.parse(data, filename=str(path))
    nodes = list(ast.walk(tree))
    runtime = runtime_nodes(tree, nodes, shadowed_typing)
    imports, _ = import_data(runtime)
    _, aliases = import_data(tree.body)
    symbols, tests, fixtures = [], [], []
    hooks = set()
    functions = (ast.FunctionDef, ast.AsyncFunctionDef)
    test_file = collection.is_test_file(path)
    stored = {item.id for item in nodes if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Store)}
    inherited_parameters = test_file and "pytestmark" in stored
    if (test_file or path.name == "conftest.py") and "pytest_plugins" in stored:
        hooks.add("pytest_plugins")
    autouse = False
    for node in tree.body:
        if not isinstance(node, (*functions, ast.ClassDef)):
            continue
        apis = api_routes(node, aliases) if isinstance(node, functions) else []
        symbols.append({"name": node.name, "kind": "class" if isinstance(node, ast.ClassDef) else "function",
                        "line": node.lineno, "end": node.end_lineno, "hash": digest(node), "apis": apis})
        class_is_test = isinstance(node, ast.ClassDef) and (
            match_name(node.name, collection.classes)
            or any(resolved_name(base, aliases).endswith("TestCase") for base in node.bases)
        )
        if isinstance(node, functions):
            marks = decorators(node, aliases)
            if any(name == "pytest.fixture" for name, _ in marks):
                fixtures.append(node.name)
                autouse |= has_parameterized_autouse(marks)
            if node.name in HOOKS:
                hooks.add(node.name)
            if test_file and match_name(node.name, collection.functions):
                tests.append(test_details(node, node.name, path, aliases, class_parametrized=inherited_parameters))
        elif isinstance(node, ast.ClassDef):
            class_parameters = inherited_parameters or any(name == "pytest.mark.parametrize" for name, _ in decorators(node, aliases))
            for child in node.body:
                if not isinstance(child, functions):
                    continue
                autouse |= has_parameterized_autouse(decorators(child, aliases))
                qualified = f"{node.name}::{child.name}"
                symbols.append({"name": qualified, "kind": "method", "line": child.lineno, "end": child.end_lineno,
                                "hash": digest(child), "apis": api_routes(child, aliases)})
                if test_file and class_is_test and match_name(child.name, collection.functions):
                    tests.append(test_details(child, qualified, path, aliases, class_parametrized=class_parameters))
    dynamic_import = any(isinstance(node, ast.Call) and resolved_name(node.func, aliases) in
                         {"__import__", "importlib.import_module", "exec", "eval"} for node in runtime)
    return {"imports": imports, "symbols": symbols, "tests": tests, "fixtures": fixtures,
            "parametrized_autouse": autouse, "dynamic_import": dynamic_import,
            "collection_hooks": sorted(hooks), "candidates": parameter_candidates(tree, aliases),
            "lines": data.count(b"\n") + bool(data and not data.endswith(b"\n"))}
