"""Assemble executable runner plans and report what the available evidence supports."""

from collections import Counter, defaultdict
from collections.abc import Set as AbstractSet
from dataclasses import replace
from datetime import datetime
from pathlib import Path, PurePosixPath
import shlex
import time
from typing import cast

from .ci_scope import compare_ci_scope
from .covering import CoveringSpec, generate
from .evidence import timestamp
from .impact import graph_impact, history_for, reachable, resolve_reports
from .javascript import RUNNER_LABELS
from .project import analyze
from .runtime import estimate, typical
from .runtime_impact import baseline_impact
from .scopes import active_scopes, affected_packages, discover_tests, uncertain_collections
from .selection import MODES, Candidate, Selection, time_units


def strings(items, field):
    if not isinstance(items, list) or len(items) > 10_000 or not all(isinstance(item, str) and item.strip() for item in items):
        raise ValueError(f"{field} must be an array of nonempty strings")
    return items


def command_for(ids, *, full=False, collection=None):
    if full:
        return {"argv": ["python", "-m", "pytest"], "command": "python -m pytest", "args_file": None}
    if not ids:
        return {"argv": [], "command": None, "args_file": None}
    if collection:
        script = Path(__file__).with_name("pytest_collection.py").resolve()
        argv = ["python", str(script), "run", collection["digest"], "pytest-args.txt"]
        return {"argv": argv, "command": shlex.join(argv), "args_file": "\n".join(ids) + "\n",
                "collection_guard": True}
    args = ["--", *(f"./{id}" if id.startswith(("-", "@")) else id for id in ids)]
    argv = ["python", "-m", "pytest", *args]
    if sum(len(arg.encode()) + 1 for arg in args) > 24_000:
        return {"argv": argv, "command": "python -m pytest @pytest-args.txt", "args_file": "\n".join(args) + "\n"}
    return {"argv": argv, "command": shlex.join(argv), "args_file": None}


def runner_commands(runner, ids, full, scopes, collection):
    if runner == "pytest":
        command = command_for(ids, full=full, collection=collection)
        return [{**command, "runner": runner, "args_filename": "pytest-args.txt"}] if command["argv"] else []
    base = ["bun", "test"] if runner == "bun" else ["node", "--test"]
    if full:
        arguments = ["./" + path for path in scopes]
        argv = [*base, *arguments]
        return [{"runner": runner, "argv": argv, "command": shlex.join(argv), "args_file": None}]
    arguments = ["./" + id for id in ids]
    commands, chunk, length = [], [], 0
    for arg in arguments:
        size = len(arg.encode()) + 1
        if chunk and length + size > 24_000:
            argv = [*base, *chunk]
            commands.append({"runner": runner, "argv": argv, "command": shlex.join(argv), "args_file": None})
            chunk, length = [], 0
        chunk.append(arg)
        length += size
    if chunk:
        argv = [*base, *chunk]
        commands.append({"runner": runner, "argv": argv, "command": shlex.join(argv), "args_file": None})
    return commands


def test_scope(test):
    return test["cwd"], test["runner"]


def execution_groups(active, full_scopes, models, ordered, javascript, changed_packages, affected, pytest_collection):
    selected = defaultdict(list)
    for id in ordered:
        test = models[id]
        path, sep, suffix = id.partition("::") if test["runner"] == "pytest" else (id, "", "")
        selected[test_scope(test)].append(str(PurePosixPath(path).relative_to(test["cwd"])) + sep + suffix)

    counts = Counter(map(test_scope, models.values()))
    commands, targets = [], []
    for cwd, runner in sorted(active):
        key = cwd, runner
        ids = selected.get(key, [])
        full = key in full_scopes
        scopes = () if runner == "pytest" else javascript[cwd].scopes
        collection = pytest_collection if cwd == "." and runner == "pytest" else None
        for command in runner_commands(runner, ids, full, scopes, collection):
            value = command["command"]
            shell = value if cwd == "." else f"(cd {shlex.quote('./' + cwd)} && {value})"
            commands.append({**command, "cwd": cwd, "shell_command": shell})
        reason = ("package_change" if cwd in changed_packages else "package_dependency" if cwd in affected else
                  "selected_tests" if ids or full else "outside_mode_scope")
        targets.append({
            "cwd": cwd, "runner": runner, "count": counts[key], "selected_count": len(ids),
            "unit": "test" if runner == "pytest" else "test_file",
            "scope": "full" if full else "selected" if ids else "omitted",
            "reason": reason, "full_reason": full_scopes.get(key), "explicit_paths": list(scopes),
        })
    return commands, targets


def scope_selection(tests, impacted, direct, important, mode, broad):
    if mode in {"deep", "full"} or (broad and mode != "optimized"):
        return set(tests)
    if mode == "quick":
        return direct | important
    return impacted


def project_tests(info, evidence, collection):
    reports = evidence.get("pytest_collections", ())
    issues = []
    if len(reports) == 1:
        report, = reports
        paths = {node.partition("::")[0] for node in report["nodeids"]}
        if all(info["python_owners"].get(path) == "." and path in info["structures"] for path in paths):
            tests, hooks = discover_tests(info, [*collection, *report["nodeids"]])
            nodeids = set(report["nodeids"])
            tests = {id: test for id, test in tests.items() if test_scope(test) != (".", "pytest") or id in nodeids}
            return tests, hooks, report, issues
        issues.append(f"{report['file']}: pytest_collection_scope_unconfirmed")
    elif reports:
        issues.append("multiple_pytest_collection_reports")
    tests, hooks = discover_tests(info, collection)
    return tests, hooks, None, issues


def policy_fields(data, tests):
    if not isinstance(data, dict):
        raise ValueError("The test policy must be an object")
    test_policy = data.get("tests", {})
    weights = data.get("weights", {})
    if not isinstance(test_policy, dict) or not isinstance(weights, dict):
        raise ValueError("Policy tests and weights must be objects")
    unknown = sorted(test_policy.keys() - tests.keys() - {test["selector"] for test in tests.values()})
    if unknown:
        raise ValueError(f"Policy refers to unavailable tests: {', '.join(unknown[:8])}")
    for rule in test_policy.values():
        if not isinstance(rule, dict):
            raise ValueError("Each test policy must be an object")
        for field in ("checks", "requires", "defects"):
            if field in rule:
                strings(rule[field], field)
        if "mandatory" in rule and type(rule["mandatory"]) is not bool:
            raise ValueError("mandatory must be boolean")
        if "importance" in rule and (type(rule["importance"]) is not int or not 0 <= rule["importance"] <= 100):
            raise ValueError("importance must be an integer from 0 to 100")
        if "seconds" in rule:
            time_units(rule["seconds"])
    return test_policy, dict(weights), strings(data.get("required_checks", []), "required_checks")


def enrich_tests(tests, info, evidence, test_policy, weights, fallback_seconds, *, static_impact=False,
                 unreached: AbstractSet[object] = frozenset(), collection_files=()):
    runtime, history, missed_cov, missed_history = resolve_reports(tests, evidence)
    structures = info["structures"]
    forward, affected, unresolved, unresolved_sources, changed, test_files, conftests, change_links = graph_impact(info, tests)
    sources = structures.keys() - test_files - conftests
    collection_impact = set(collection_files)
    if collection_impact:
        reverse = defaultdict(set)
        for source, dependencies in forward.items():
            for dependency in dependencies:
                reverse[dependency].add(source)
        collection_impact = reachable(collection_impact, reverse)
    symbols = {path: {entry["name"].rsplit("::", 1)[-1]: entry for entry in structure["symbols"]}
               for path, structure in structures.items()}
    unknown, required_unknown, direct, impacted, important = set(), set(), set(), set(), set()
    candidates, models, samples = [], {}, {}
    targets = {}
    aliases = {}
    for id, test in tests.items():
        aliases.setdefault(test["selector"], []).append(id)
    for id, test in sorted(tests.items()):
        path = test["file"]
        rule = {**test_policy.get(test["selector"], {}), **test_policy.get(id, {})}
        coverage = runtime.get(id, {})
        imported = forward.get(path, set()) & sources
        indirect = change_links.get(path, set()) - imported - test_files - conftests
        drivers = forward.get(path, set()) & changed
        historical_files = set(coverage) - test_files - conftests
        explicit = rule.get("checks", [])
        importance = rule.get("importance", 0)
        high_priority = importance >= 4 or "security" in test["markers"]
        own_uncertainty = test["dynamic"] or path in unresolved_sources or not imported
        missing_mapping = own_uncertainty or path in unresolved
        experimental = static_impact and test_scope(test) == (".", "pytest")
        if missing_mapping:
            unknown.add(id)
        is_direct = path in changed or path in collection_impact or bool(drivers or historical_files & changed)
        baseline_unreached = id in unreached and not (is_direct or own_uncertainty or high_priority)
        protect_unknown = own_uncertainty or (missing_mapping and not experimental and not baseline_unreached)
        if protect_unknown:
            required_unknown.add(id)
        if is_direct:
            direct.add(id)
        if is_direct or (path in affected and not baseline_unreached):
            impacted.add(id)
        timing = history_for(history.get(id, ()))
        measured = timing.pop("durations")
        samples[id] = measured if "seconds" not in rule else [rule["seconds"]]
        seconds = typical(samples[id], fallback_seconds)
        defects = rule.get("defects", [])
        required = []
        if path in changed:
            required.append("changed_test")
        if protect_unknown:
            required.append("unknown_dependency")
        if "smoke" in test["markers"]:
            required.append("smoke")
        if timing["latest_outcome"] == "failed":
            required.append("latest_failure")
        if rule.get("mandatory"):
            required.append("policy")
        if defects:
            required.append("known_regression")
        if set(test["markers"]) & {"boundary", "exception", "invariant"}:
            required.append("protected_check")
        if required or high_priority:
            important.add(id)
        runner = test.get("runner", "pytest")
        checks = set(explicit or [f"{runner}:{id}"])
        if not explicit:
            weights.setdefault(f"{runner}:{id}", max(1, importance))
        code = imported | indirect | historical_files
        for file in sorted(code & affected):
            label = f"code:{file}"
            checks.add(label)
            weights.setdefault(label, 4 if file in changed else 2)
        requires = set()
        for prereq in rule.get("requires", []):
            requires.update([prereq] if prereq in tests else aliases.get(prereq, [prereq]))
        if any(prereq in tests and test_scope(tests[prereq]) != test_scope(test) for prereq in requires):
            raise ValueError(f"Test prerequisites must use the same runner and test directory: {id}")
        fixtures = tuple(test["fixtures"])
        priority = 50 * is_direct + 20 * bool(required) + min(importance, 20) + min(timing["failures"], 10)
        if "integration" in test["markers"] or "system" in test["markers"]:
            priority += 1
        candidates.append(Candidate(id, seconds, frozenset(checks), bool(required), tuple(sorted(requires)), priority, fixtures))
        # Static imports are coarse. Match call names against definitions where available.
        tails = {call.rsplit(".", 1)[-1] for call in test["calls"]}
        linked_symbols = []
        for file in sorted(code & structures.keys()):
            for name in sorted(tails & symbols[file].keys()):
                symbol = symbols[file][name]
                linked_symbols.append({"file": file, "symbol": symbol["name"], "apis": symbol["apis"], "kind": symbol["kind"]})
        targets[id] = code
        models[id] = {
            **test, "runner": runner, "mandatory_reasons": required, "expected_seconds": seconds,
            "duration_source": "explicit" if "seconds" in rule else "history" if measured else "assumption",
            "history": timing, "defects": defects or "UNKNOWN", "importance": rule.get("importance", "UNKNOWN"),
            "evidence": {
                "static_dependency": sorted(imported), "transitive_dependency": sorted(indirect),
                "runtime_coverage": {file: sorted(coverage[file]) for file in sorted(historical_files)},
                "explicit_checks": explicit, "source_symbols": linked_symbols[:32],
                "unknown_dependency": missing_mapping, "indirect_uncertainty": missing_mapping and not own_uncertainty,
                "runtime_baseline_unreached": baseline_unreached and (path in affected or missing_mapping),
                "test_code": bool(test["assertions"]),
            },
        }
    return (candidates, models, samples, targets, impacted | required_unknown, direct, important, affected, unknown,
            {"unmatched_coverage_contexts": missed_cov, "unmatched_history_entries": missed_history})


def unverified_files(info, affected, selected, models, targets):
    linked = set().union(*(targets[id] for id in selected))
    lost = set().union(*targets.values()) - linked
    test_files = {test["file"] for test in models.values()}
    changed_source = {change["file"] for change in info["changes"]
                      if change["kind"] in {"python", "javascript", "configuration", "contract_or_schema", "unsupported_source"}
                      and change["file"] not in test_files}
    gaps = (affected & info["structures"].keys() | changed_source | lost) - linked
    return sorted(gaps - test_files)


def change_evidence(changes, selected, models):
    by_file = {}
    by_symbol = set()
    for id in selected:
        evidence = models[id]["evidence"]
        static = set(evidence["static_dependency"])
        transitive = set(evidence["transitive_dependency"])
        historical = evidence["runtime_coverage"].keys()
        for file in static | transitive | historical | {models[id]["file"]}:
            by_file.setdefault(file, []).append({"test_id": id, "static": file in static,
                                                  "transitive": file in transitive,
                                                  "historical": file in historical, "test_file": file == models[id]["file"]})
        by_symbol.update((item["file"], item["symbol"]) for item in evidence["source_symbols"])
    return [{**change, "selected_links": by_file.get(change["file"], []),
             "symbols_without_selected_call": [item["symbol"] for item in change["symbols"]
                                               if (change["file"], item["symbol"]) not in by_symbol]}
            for change in changes]


def planning_assumptions():
    return {
        "coverage": "Observed line coverage belongs to an earlier run. Static relationships indicate possible impact.",
        "checks": "Test identities and declared checks are the behavioral coverage units. Weights express priority.",
        "duration": "Serial sum of per-test durations. JUnit may include setup and teardown. Shared fixtures are considered in ordering ties.",
        "prediction": "Empirical durations and a shared triangular factor (0.5, 1, 2) for missing measurements.",
        "combination_design": "Generated inputs need expected results. Static tuples do not model operation order or concurrency schedules.",
    }


def plan_scanned(info, *, mode="standard", budget_seconds=None, fallback_seconds=5, seed=2026, semantic_query=None,
                 static_impact=False):
    start = time.monotonic()
    if mode not in MODES:
        raise ValueError(f"Choose a mode from {', '.join(MODES)}")
    time_units(fallback_seconds)
    if budget_seconds is not None:
        time_units(budget_seconds, budget=True)
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("Seed must be a 32-bit unsigned integer")
    evidence = info["evidence"] or {}
    javascript = info["javascript"]
    scan = info["scan"]
    affected_collection = any(change["kind"] == "configuration" for change in info["changes"])
    changed_files = {change["file"] for change in info["changes"]}
    collection = [id for id in evidence.get("collection", [])
                  if not affected_collection and id.partition("::")[0] not in changed_files]
    tests, hooks, pytest_collection, collection_issues = project_tests(info, evidence, collection)
    use_static_impact = bool(static_impact and pytest_collection)
    if static_impact and not use_static_impact:
        collection_issues.append("static_impact_requires_pytest_collection")
    runtime_baseline, unreached = baseline_impact(info, evidence, pytest_collection, {test["file"] for test in tests.values()})
    active = active_scopes(info, tests)
    active_runners = sorted({runner for _, runner in active})
    by_runner = Counter(test["runner"] for test in tests.values())
    javascript_scopes = {cwd for cwd, runner in active if runner != "pytest"}
    policy = evidence.get("policy", {})
    test_policy, weights, hard_checks = policy_fields(policy, tests)
    (candidates, models, samples, targets, impacted, direct, important, affected, unknown,
     artifact_gaps) = enrich_tests(tests, info, evidence, test_policy, weights, fallback_seconds,
                                  static_impact=use_static_impact, unreached=unreached,
                                  collection_files=runtime_baseline.get("collection_files", ()))

    changed_packages, package_impact, scoped_risk, global_reasons = affected_packages(info)
    broad = bool(global_reasons)
    impacted.update(id for id, test in tests.items() if test["cwd"] != "." and test["cwd"] in package_impact)
    if broad:
        impacted = set(tests)
    impacted_scopes = {test_scope(tests[id]) for id in impacted | important}
    collection_uncertain = uncertain_collections(info, active, hooks, guarded_pytest=pytest_collection is not None)
    full_scopes = {}
    for scope in active:
        cwd, _ = scope
        if mode == "full":
            full_scopes[scope] = "full_mode"
        elif info["git"]["status"] in {"metadata_limit", "conflicted_index"}:
            full_scopes[scope] = "git_incomplete"
        elif scope in collection_uncertain and (broad or cwd == "." or mode == "deep" or cwd in package_impact
                                                or scope in impacted_scopes or not scan["inventory_complete"]
                                                or scan["status"] == "time_limit"):
            full_scopes[scope] = "collection_uncertain"
        elif cwd in scoped_risk:
            full_scopes[scope] = "package_inputs_uncertain"
    if full_scopes.keys() & collection_uncertain:
        global_reasons.append("collection_uncertain")
    full_command = bool(active) and full_scopes.keys() == active
    full_ids = {id for id, test in tests.items() if test_scope(test) in full_scopes}
    impacted.update(full_ids)
    if mode == "optimized" and not full_command:
        candidates = [replace(test, mandatory=True) if test.id in full_ids else test for test in candidates]
        for id in full_ids:
            models[id]["mandatory_reasons"].append("full_collection")
    all_pool = Selection(candidates, weights, hard_checks)
    considered = scope_selection(tests, impacted, direct, important, mode, broad) | full_ids
    exact = greedy = None
    if mode == "optimized" and not full_command:
        considered = all_pool.closure(considered | all_pool.mandatory)
        # A policy-required check can live outside the change cone.
        considered |= all_pool.closure({test.id for test in candidates if test.checks & all_pool.required})
        pool = all_pool if considered == tests.keys() else Selection(
            [test for test in candidates if test.id in considered], weights, hard_checks,
        )
        optimization = pool.optimize(budget_seconds)
        selected = optimization["ordered_tests"]
        greedy, exact = optimization["greedy"], optimization["exact"]
    elif full_command:
        selected = set(tests)
    else:
        selected = considered
        # Conservative modes add any explicitly required scenarios, even outside the change cone.
        selected = set(selected) | {test.id for test in candidates if test.checks & all_pool.required}

    selection = all_pool.summary(selected, budget_seconds=budget_seconds, impacted=impacted)
    selection.update(greedy=greedy, exact=exact)
    ids = selection["ordered_tests"]
    commands, execution_targets = execution_groups(
        active, full_scopes, models, ids, javascript, changed_packages, package_impact, pytest_collection,
    )
    python_command = next((command for command in commands if command["runner"] == "pytest"), None)
    legacy = {key: python_command[key] for key in ("argv", "command", "args_file")} if python_command else command_for([])
    selected_set = set(ids)
    reasons = {}
    for id in sorted(tests.keys() - selected_set):
        test = models[id]
        if id in considered:
            reasons[id] = "budget_or_overlap" if budget_seconds is not None else "covered_checks_overlap"
        elif test["evidence"]["runtime_baseline_unreached"]:
            reasons[id] = "runtime_baseline_unreached"
        elif use_static_impact and test_scope(test) == (".", "pytest") and test["evidence"]["indirect_uncertainty"]:
            reasons[id] = "indirect_dependency_unknown"
        else:
            reasons[id] = "outside_mode_scope"
    gaps = unverified_files(info, affected, selected_set, models, targets)
    aggregate = evidence.get("aggregate_coverage", {})
    historical_lines = sum(value["executed"] for value in aggregate.values())
    measurable_lines = historical_lines + sum(value["missing"] for value in aggregate.values())
    combination = None
    if mode in {"standard", "optimized", "deep", "full"} and "combinations" in policy:
        model = policy["combinations"]
        if isinstance(model, dict) and mode == "deep" and "deep_groups" in policy:
            if not isinstance(model.get("groups", []), list) or not isinstance(policy["deep_groups"], list):
                raise ValueError("Combination groups must be arrays")
            model = {**model, "groups": [*model.get("groups", []), *policy["deep_groups"]]}
        combination = generate(CoveringSpec.from_dict(model))
    semantic = None
    if semantic_query is not None:
        from .semantic import suggest
        semantic = suggest(semantic_query, models, set(impacted))
    planning = time.monotonic() - start
    analysis = scan["seconds"]
    explicit = {id for id in ids if models[id]["duration_source"] == "explicit"}
    timing = estimate(tests, ids, samples, fallback_seconds, analysis_seconds=analysis + planning, budget=budget_seconds,
                      seed=seed, explicitly_timed=explicit)
    timing["collection_incomplete"] = bool(full_scopes.keys() & collection_uncertain) or info["git"]["status"] == "metadata_limit"
    reported_wall_clock = {}
    for observation in sorted(evidence.get("wall_clock", []), key=lambda row: cast(datetime, timestamp(row["recorded_at"])), reverse=True):
        scope = observation["cwd"], observation["runner"]
        if scope in active:
            reported_wall_clock.setdefault(scope, observation)
    timing["historical_wall_clock"] = list(reported_wall_clock.values())
    parameters = [{"file": file, **candidate}
                  for file in sorted(info["structures"], key=lambda file: (file not in affected, file))
                  for candidate in info["structures"][file]["candidates"]][:200]
    return {
        "schema_version": "kakudo.test-plan.v1" if javascript_scopes else "kakudo.pytest-plan.v1",
        "data_kind": "project", "project": info["project"],
        "mode": mode, "git": info["git"], "scan": scan, "changes": change_evidence(info["changes"], ids, models),
        "impact": {"affected_files": sorted(affected), "direct_tests": len(direct), "affected_tests": len(impacted),
                   "direct_test_ids": sorted(direct), "unknown_dependencies": len(unknown),
                   "expanded_for": global_reasons, "collection_hooks": sorted(hook for rows in hooks.values() for hook in rows),
                   "changed_packages": sorted(changed_packages), "affected_packages": sorted(package_impact),
                   "static_impact": use_static_impact,
                   "omitted_with_runtime_baseline": sum(reason == "runtime_baseline_unreached" for reason in reasons.values()),
                   "omitted_with_indirect_uncertainty": sum(reason == "indirect_dependency_unknown" for reason in reasons.values())},
        "selection": selection, "prediction": timing, "analysis_seconds": analysis, "selection_seconds": planning,
        "pytest": legacy, "full_runner_scope": full_command,
        "execution": {"runners": [{"id": runner, "label": RUNNER_LABELS[runner], "count": by_runner[runner],
                                    "unit": "test_file" if runner != "pytest" else "test"} for runner in active_runners],
                      "commands": commands, "targets": execution_targets, "javascript_script": javascript["."].declared_in,
                      "additional_javascript_flags": any(javascript[cwd].additional_flags for cwd in javascript_scopes),
                      "javascript_config_uncertain": any(javascript[cwd].uncertain_config for cwd in javascript_scopes),
                      "missing_javascript_parser": any(javascript[cwd].parser_version is None for cwd in javascript_scopes),
                      "ci_scope": compare_ci_scope(info["ci"], execution_targets)},
        "tests": models, "omitted": reasons, "unverified_files": gaps, "combinations": combination,
        "parameter_candidates": parameters, "semantic_candidates": semantic,
        "coverage": {"historical_executed_lines": historical_lines if aggregate else None,
                     "historical_measurable_lines": measurable_lines if aggregate else None,
                     "files_linked_by_selected_tests": len(set().union(*(targets[id] for id in ids))),
                     "historical_per_test_contexts": len(evidence.get("coverage", {}))},
        "evidence": {"artifacts": evidence.get("artifacts", []), "issues": [*evidence.get("issues", []), *collection_issues],
                     "runtime_baseline": runtime_baseline or None,
                     "pytest_collection": ({key: pytest_collection[key] for key in ("file", "digest", "recorded_at")}
                                           | {"count": len(pytest_collection["nodeids"])}) if pytest_collection else None,
                     "stale_collection_entries": len(evidence.get("collection", ())) - len(collection),
                     "history_without_context": sum(
                         not {"revision", "job", "environment"} <= row.keys() for row in evidence.get("history", [])
                     ),
                     "cutoff": evidence.get("cutoff"), **artifact_gaps},
        "assumptions": planning_assumptions(),
    }


def plan_project(project, *, mode="standard", budget_seconds=None, fallback_seconds=5, seed=2026,
                 semantic_query=None, static_impact=False, **scan_options):
    return plan_scanned(analyze(project, **scan_options), mode=mode, budget_seconds=budget_seconds,
                        fallback_seconds=fallback_seconds, seed=seed, semantic_query=semantic_query, static_impact=static_impact)
