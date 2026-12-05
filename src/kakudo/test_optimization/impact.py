"""Resolve lightweight import edges and connect them to pytest evidence."""

from collections import defaultdict, deque
from pathlib import PurePosixPath

from .evidence import case_id, timestamp
from .javascript import scan_dependencies


def module_names(path):
    parts = PurePosixPath(path).with_suffix("").parts
    if parts[-1] == "__init__":
        parts = parts[:-1]
    yield ".".join(parts)
    if "src" in parts:
        yield ".".join(parts[parts.index("src") + 1:])


def import_graph(structures):
    modules = defaultdict(set)
    for path in structures:
        for module in module_names(path):
            if module:
                modules[module].add(path)
    namespace_roots = {module.partition(".")[0] for module in modules}
    forward, unresolved = {}, set()
    for path, metadata in structures.items():
        if metadata["dynamic_import"]:
            unresolved.add(path)
        relative = PurePosixPath(path)
        module = list(module_names(path))[-1]
        package = module.split(".") if relative.name == "__init__.py" else module.split(".")[:-1]
        links = set()
        for level, root, imported in metadata["imports"]:
            if level > len(package):
                unresolved.add(path)
                continue
            prefix = package[:len(package) - level + 1] if level else []
            owner = ".".join(filter(None, (*prefix, root)))
            candidate = ".".join(filter(None, (owner, imported)))
            matches = set(modules.get(candidate, ()))
            if owner != candidate:
                matches.update(modules.get(owner, ()))
            if not level and not matches:
                local_base = relative.parent / owner.replace(".", "/")
                local_path = str(local_base.with_suffix(".py")) if local_base.name else ""
                if local_path in structures:
                    matches.add(local_path)
            if matches:
                parent = owner
                while "." in parent:
                    parent = parent.rsplit(".", 1)[0]
                    matches.update(modules.get(parent, ()))
            if (not matches and (level or owner.partition(".")[0] in namespace_roots)) or imported == "*":
                unresolved.add(path)
            links.update(matches)
        forward[path] = links - {path}
    return forward, unresolved


def reachable(seeds, edges):
    found = set(seeds)
    pending = deque(seeds)
    while pending:
        for neighbor in edges.get(pending.popleft(), ()):
            if neighbor not in found:
                found.add(neighbor)
                pending.append(neighbor)
    return found


def conftest_links(path, conftests):
    return {str(parent / "conftest.py") for parent in PurePosixPath(path).parents} & conftests


def test_cases(structures, collected):
    """Use exact observed node IDs only when an explicit collection report supplies them."""
    by_function = defaultdict(list)
    static = {}
    hooks = []
    autouse = {path for path, structure in structures.items() if structure["parametrized_autouse"]}
    for path, structure in structures.items():
        hooks.extend(f"{path}::{hook}" for hook in structure["collection_hooks"])
        for meta in structure["tests"]:
            static[f'{path}::{meta["qualified"]}'] = path, meta
    for node in collected:
        file, _, selector = node.partition("::")
        by_function[f'{file}::{selector.split("[", 1)[0]}'].append(node)
    output = {}
    for selector, (path, meta) in static.items():
        observed = by_function.pop(selector, ())
        if observed:
            variants = observed
            identity = "collection_report"
        elif meta["parameter_ids"] and not hooks and path not in autouse and not conftest_links(path, autouse):
            variants = [f"{selector}[{case}]" for case in meta["parameter_ids"]]
            identity = "static_parametrize"
        else:
            variants = [selector]
            identity = "function_selector" if meta["parameterized"] or meta["fixtures"] or hooks else "static_test"
        for node in variants:
            output[node] = {**meta, "id": node, "file": path, "selector": selector, "identity": identity,
                            "parameter_id": node.partition("[")[2][:-1] or None}
    for variants in by_function.values():
        for node in variants:
            path, _, selector = node.partition("::")
            if path in structures:
                output[node] = {"id": node, "file": path, "selector": node.split("[", 1)[0],
                                "name": selector.rsplit("::", 1)[-1].split("[", 1)[0],
                                "identity": "collection_report", "type": "UNKNOWN", "line": None,
                                "parameter_id": node.partition("[")[2][:-1] or None,
                                "assertions": [], "calls": [], "fixtures": [], "markers": [], "dynamic": True}
    return output, sorted(hooks)


def resolve_reports(tests, evidence):
    bare = {}
    junit_index = defaultdict(set)
    for node, test in tests.items():
        path, *qualified = node.split("::")
        if qualified:
            module = ".".join(PurePosixPath(path).with_suffix("").parts)
            classic = ".".join([module, *qualified[:-1]])
            junit_index[classic, qualified[-1]].add(node)
        if node == test["selector"]:
            bare[node] = node

    def match(node):
        if node in tests:
            return node
        if node:
            return bare.get(node.split("[", 1)[0])
        return None

    runtime = defaultdict(lambda: defaultdict(set))
    unmatched_coverage = 0
    for node, files in evidence.get("coverage", {}).items():
        matched = match(node)
        if matched is None:
            unmatched_coverage += 1
            continue
        for path, lines in files.items():
            runtime[matched][path].update(lines)

    outcomes = defaultdict(list)
    unmatched_history = 0
    for entry in evidence.get("history", []):
        node = entry["nodeid"]
        matched = match(node)
        if matched is None and "classname" in entry:
            file = entry["file"]
            name = entry["name"]
            classname = entry["classname"]
            matches = junit_index.get((classname, name), set())
            if len(matches) != 1 and "[" in name:
                matches = set(junit_index.get((classname, name.split("[", 1)[0]), ())) & bare.keys()
            if not matches and file is not None:
                exact = case_id(f"{file}::{name}")
                matched = match(exact)
            elif len(matches) == 1:
                matched, = matches
        if matched is None:
            unmatched_history += 1
        else:
            outcomes[matched].append((timestamp(entry.get("recorded_at")), entry["outcome"], entry["seconds"],
                                      bool(node and node != matched or "[" in entry.get("name", "") and matched in bare)))
    return runtime, outcomes, unmatched_coverage, unmatched_history


def history_for(entries):
    dated = [entry for entry in entries if entry[0] is not None]
    latest = max(dated, key=lambda entry: entry[0])[1] if dated else entries[-1][1] if entries else "UNKNOWN"
    samples = [seconds for _, outcome, seconds, partial in entries
               if seconds is not None and outcome != "skipped" and not partial]
    return {"runs": len(entries), "failures": sum(entry[1] == "failed" for entry in entries),
            "latest_outcome": latest, "durations": samples[-100:]}


def graph_impact(structures, changes, tests, javascript):
    python = {name: row for name, row in structures.items() if "imports" in row}
    forward, unresolved = import_graph(python)
    js_forward, js_unknown = scan_dependencies(structures, javascript)
    forward.update(js_forward)
    unresolved.update(js_unknown)
    test_files = {test["file"] for test in tests.values()}
    conftests = {path for path in structures if PurePosixPath(path).name == "conftest.py"}
    for path in test_files:
        links = forward.setdefault(path, set())
        if path in python:
            links.update(conftest_links(path, conftests))
    reverse = defaultdict(set)
    for path, links in forward.items():
        for link in links:
            reverse[link].add(path)
    changed = {path for change in changes for path in (change["file"], change.get("old_file")) if path}
    # Include immediate dependencies as well as transitive callers/importers.
    dependencies = set().union(*(forward.get(path, ()) for path in changed))
    affected = reachable(changed, reverse) | dependencies
    unknown = reachable(unresolved, reverse)
    change_links = defaultdict(set)
    if len(changed) <= 32:
        for file in changed:
            for test in reachable({file}, reverse) & test_files - {file}:
                change_links[test].add(file)
    return forward, affected, unknown, changed, test_files, conftests, change_links
