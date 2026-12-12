"""Resolve lightweight import edges and connect them to pytest evidence."""

from collections import defaultdict, deque
from pathlib import PurePosixPath

from .cache import dependency_graph
from .evidence import case_id, timestamp
from .javascript import scan_dependencies
from .workspace import package_owner


def module_names(path):
    parts = PurePosixPath(path).with_suffix("").parts
    if parts[-1] == "__init__":
        parts = parts[:-1]
    yield ".".join(parts)
    if "src" in parts:
        yield ".".join(parts[parts.index("src") + 1:])


def import_graph(structures, owners, known, records, cache):
    modules = defaultdict(set)
    for path in known:
        local = PurePosixPath(path).relative_to(owners[path])
        for module in {*module_names(path), *module_names(local)}:
            if module:
                modules[module].add(path)
    namespace_roots = {module.partition(".")[0] for module in modules}
    def resolve(path):
        metadata = structures[path]
        unknown = metadata["dynamic_import"]
        relative = PurePosixPath(path)
        module = list(module_names(relative.relative_to(owners[path])))[-1]
        package = module.split(".") if relative.name == "__init__.py" else module.split(".")[:-1]
        links = set()
        for level, root, imported in metadata["imports"]:
            if level > len(package):
                unknown = True
                continue
            prefix = package[:len(package) - level + 1] if level else []
            owner = ".".join(filter(None, (*prefix, root)))
            candidate = ".".join(filter(None, (owner, imported)))
            matches: set[str] = set(modules.get(candidate, ()))
            if owner != candidate:
                matches.update(modules.get(owner, ()))
            if not level and not matches:
                local_base = relative.parent / owner.replace(".", "/")
                local_path = str(local_base.with_suffix(".py")) if local_base.name else ""
                if local_path in known:
                    matches.add(local_path)
            if matches:
                parent = owner
                while "." in parent:
                    parent = parent.rsplit(".", 1)[0]
                    matches.update(modules.get(parent, ()))
            if (not matches and (level or owner.partition(".")[0] in namespace_roots)) or imported == "*":
                unknown = True
            links.update(matches)
        return links - {path}, unknown

    folders = tuple(sorted({owners[path] for path in known}))
    return dependency_graph(cache, "python", records, known, structures.keys(), folders, resolve)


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
            relative = PurePosixPath(path).relative_to(test["cwd"])
            local_module = ".".join(relative.with_suffix("").parts)
            junit_index[".".join([local_module, *qualified[:-1]]), qualified[-1]].add(node)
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
        elif any(key in entry and entry[key] != tests[matched][key] for key in ("cwd", "runner")):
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


def resolve_dependency_graphs(info, cache=None):
    structures = info["structures"]
    records = info["records"]
    python = {name: row for name, row in structures.items() if "imports" in row}
    removed = {name for change in info["changes"]
               if (name := change.get("old_file") or (change["file"] if change["status"] == "deleted" else None))}
    known = records.keys() | removed
    known_python = {name for name in known if PurePosixPath(name).suffix == ".py"}
    owners = {**info["python_owners"], **{name: package_owner(name, info["collections"]) for name in removed}}
    forward, unresolved, python_reused = import_graph(python, owners, known_python, records, cache)
    js_forward, js_unknown, js_reused = scan_dependencies(
        structures, info["javascript"], info["javascript_owners"], records, known, cache,
    )
    forward.update(js_forward)
    unresolved.update(js_unknown)
    return forward, unresolved, python_reused + js_reused


def graph_impact(info, tests):
    structures = info["structures"]
    changes = info["changes"]
    graph = info.get("dependency_graph")
    if graph is None and info["scan"]["status"] == "time_limit":
        forward, unresolved = {}, set(structures)
    else:
        forward, unresolved, _ = graph or resolve_dependency_graphs(info)
    test_files = {test["file"] for test in tests.values()}
    conftests = {path for path in structures if PurePosixPath(path).name == "conftest.py"}
    for path in test_files:
        links = forward.setdefault(path, set())
        if path in structures and "imports" in structures[path]:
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
    return forward, affected, unknown, unresolved, changed, test_files, conftests, change_links
