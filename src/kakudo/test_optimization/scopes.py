"""Find affected test suites and keep collection uncertainty scoped to their owners."""

from collections import defaultdict
from pathlib import PurePosixPath

from .impact import reachable, test_cases
from .javascript import candidate_file, javascript_tests
from .project import COMMON
from .workspace import package_owner


def discover_tests(info, collection):
    tests = javascript_tests(info["records"], info["structures"], info["javascript"], info["javascript_owners"])
    python, collected = defaultdict(dict), defaultdict(list)
    for path, row in info["structures"].items():
        if "imports" in row:
            python[info["python_owners"][path]][path] = row
    for test_id in collection:
        path = test_id.partition("::")[0]
        collected[info["python_owners"].get(path, ".")].append(test_id)
    hooks = {}
    for folder, structures in python.items():
        static, hooks[folder] = test_cases(structures, collected[folder])
        tests.update({id: {**test, "runner": "pytest", "cwd": folder} for id, test in static.items()})
    return tests, hooks


def active_scopes(info, tests):
    active = {(test["cwd"], test["runner"]) for test in tests.values()}
    active.update((folder, settings.runner) for folder, settings in info["javascript"].items() if settings.runner)
    if any(path.endswith(".py") and folder == "." for path, folder in info["python_owners"].items()):
        active.add((".", "pytest"))
    for item in info["scan"]["unanalysed"]:
        path = PurePosixPath(item["file"])
        owner = package_owner(path, info["collections"])
        if info["collections"][owner].is_test_file(path.relative_to(owner)):
            active.add((owner, "pytest"))
    return active


def affected_packages(info):
    """Use declared reverse dependencies; file-level imports are evaluated independently."""
    packages = info["package_paths"]
    direct, scoped_risk, global_reasons = set(), set(), []
    unanalysed = {item["file"] for item in info["scan"]["unanalysed"]}
    for change in info["changes"]:
        for file in (change["file"], change.get("old_file")):
            if file is None:
                continue
            owner = package_owner(file, packages)
            direct.add(owner)
            path = PurePosixPath(file)
            local_js = info["javascript"][package_owner(file, info["javascript"])]
            analysed_source = change["kind"] == "python" or (change["kind"] == "javascript" and local_js.present)
            if not analysed_source or any(COMMON.match(part) for part in path.parts):
                if owner == ".":
                    global_reasons.append(file)
                else:
                    scoped_risk.add(owner)
            if file in unanalysed or change["working_tree_unknown"]:
                if owner == ".":
                    global_reasons.append("unanalysed_files")
                else:
                    scoped_risk.add(owner)
    if info["git"]["status"] != "ok":
        global_reasons.append(info["git"]["status"])
    if info["git"]["outside_scope"]:
        global_reasons.append("outside_git_scope")
    return (
        direct, reachable(direct, info["package_dependents"]),
        reachable(scoped_risk, info["package_dependents"]), list(dict.fromkeys(global_reasons)),
    )


def uncertain_collections(info, active, hooks, *, guarded_pytest=False):
    """Identify suites that must run the runner's own full collection."""
    scan = info["scan"]
    if not scan["inventory_complete"] or scan["status"] == "time_limit":
        return active.copy()
    uncertain = {(folder, "pytest") for folder, config in info["collections"].items() if config.custom or hooks.get(folder)}
    if guarded_pytest:
        uncertain.discard((".", "pytest"))
    uncertain.update((folder, runner) for folder, runner in active if runner != "pytest"
                     and (info["javascript"][folder].uncertain_config or info["javascript"][folder].additional_flags))
    for item in scan["unanalysed"]:
        path = PurePosixPath(item["file"])
        python = package_owner(path, info["collections"])
        javascript = package_owner(path, info["javascript"])
        if info["collections"][python].is_test_file(path.relative_to(python)):
            uncertain.add((python, "pytest"))
        if candidate_file(path):
            uncertain.update((javascript, runner) for runner in ("node", "bun"))
        if item["reason"] in {"cross_device_directory", "directory_unreadable", "unreadable", "time_limit"}:
            directory = package_owner(path, info["package_paths"])
            uncertain.update(scope for scope in active if scope[0] == directory)
    return uncertain & active
