"""Assemble executable runner plans and report what the available evidence supports."""

from pathlib import PurePosixPath
import shlex
import time

from .ci_scope import compare_ci_scope
from .covering import CoveringSpec, generate
from .impact import graph_impact, history_for, resolve_reports, test_cases
from .javascript import RUNNER_LABELS, candidate_file, javascript_tests
from .project import COMMON, analyze
from .runtime import estimate, typical
from .selection import MODES, Candidate, Selection, time_units


def strings(items, field):
    if not isinstance(items, list) or len(items) > 10_000 or not all(isinstance(item, str) and item.strip() for item in items):
        raise ValueError(f"{field} must be an array of nonempty strings")
    return items


def command_for(ids, *, full=False):
    if full:
        return {"argv": ["python", "-m", "pytest"], "command": "python -m pytest", "args_file": None}
    if not ids:
        return {"argv": [], "command": None, "args_file": None}
    args = ["--", *(f"./{id}" if id.startswith(("-", "@")) else id for id in ids)]
    argv = ["python", "-m", "pytest", *args]
    if sum(len(arg.encode()) + 1 for arg in args) > 24_000:
        return {"argv": argv, "command": "python -m pytest @pytest-args.txt", "args_file": "\n".join(args) + "\n"}
    return {"argv": argv, "command": shlex.join(argv), "args_file": None}


def runner_commands(runner, ids, full, scopes):
    if runner == "pytest":
        command = command_for(ids, full=full)
        return [{**command, "runner": runner, "args_filename": "pytest-args.txt"}] if command["argv"] else []
    base = ["bun", "test"] if runner == "bun" else ["node", "--test"]
    if full:
        arguments = ["./" + path for path in scopes] if runner == "bun" else []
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


def scope_selection(tests, impacted, direct, important, mode, broad):
    if mode in {"deep", "full"} or (broad and mode != "optimized"):
        return set(tests)
    if mode == "quick":
        return direct | important
    return impacted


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


def enrich_tests(tests, info, evidence, test_policy, weights, fallback_seconds):
    runtime, history, missed_cov, missed_history = resolve_reports(tests, evidence)
    structures = info["structures"]
    forward, affected, unresolved, changed, test_files, conftests, change_links = graph_impact(
        structures, info["changes"], tests, info["javascript"],
    )
    sources = structures.keys() - test_files - conftests
    symbols = {path: {entry["name"].rsplit("::", 1)[-1]: entry for entry in structure["symbols"]}
               for path, structure in structures.items()}
    unknown, direct, impacted, important = set(), set(), set(), set()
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
        missing_mapping = test["dynamic"] or path in unresolved or not imported
        if missing_mapping:
            unknown.add(id)
        is_direct = path in changed or bool(drivers or historical_files & changed)
        if is_direct:
            direct.add(id)
        if is_direct or path in affected:
            impacted.add(id)
        timing = history_for(history.get(id, ()))
        measured = timing.pop("durations")
        samples[id] = measured if "seconds" not in rule else [rule["seconds"]]
        seconds = typical(samples[id], fallback_seconds)
        importance = rule.get("importance", 0)
        defects = rule.get("defects", [])
        required = []
        if path in changed:
            required.append("changed_test")
        if missing_mapping:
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
        if required or importance >= 4 or "security" in test["markers"]:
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
        if any(prereq in tests and tests[prereq].get("runner", "pytest") != runner for prereq in requires):
            raise ValueError(f"Test prerequisites must use the same runner: {id}")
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
                "unknown_dependency": missing_mapping, "test_code": bool(test["assertions"]),
            },
        }
    return (candidates, models, samples, targets, impacted | unknown, direct, important, affected, unknown,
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


def plan_scanned(info, *, mode="standard", budget_seconds=None, fallback_seconds=5, seed=2026, semantic_query=None):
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
    python = {path: row for path, row in info["structures"].items() if "imports" in row}
    tests, hooks = test_cases(python, collection)
    if javascript.present:
        tests.update(javascript_tests(info["records"], info["structures"], javascript))
    by_runner = {runner: sum(test.get("runner", "pytest") == runner for test in tests.values()) for runner in RUNNER_LABELS}
    detected_js = {runner for runner in ("bun", "node") if by_runner[runner] or runner == javascript.runner}
    active_runners = sorted(detected_js | ({"pytest"} if by_runner["pytest"] or scan["python_files"] else set()))
    policy = evidence.get("policy", {})
    test_policy, weights, hard_checks = policy_fields(policy, tests)
    (candidates, models, samples, targets, impacted, direct, important, affected, unknown,
     artifact_gaps) = enrich_tests(tests, info, evidence, test_policy, weights, fallback_seconds)

    global_reasons = []
    for change in info["changes"]:
        path = PurePosixPath(change["file"])
        source_change = change["kind"] == "python" or change["kind"] == "javascript" and bool(detected_js)
        if not source_change or any(COMMON.match(part) for part in path.parts):
            global_reasons.append(change["file"])
    if info["git"]["status"] != "ok":
        global_reasons.append(info["git"]["status"])
    if info["git"]["outside_scope"]:
        global_reasons.append("outside_git_scope")
    if scan["unanalysed"]:
        global_reasons.append("unanalysed_files")

    js_uncertain = bool(detected_js) and (javascript.uncertain_config or javascript.additional_flags)
    collection_uncertain = (bool(hooks) or info["collection"].custom or not scan["inventory_complete"] or js_uncertain
                            or any(info["collection"].is_test_file(PurePosixPath(item["file"]))
                                   or detected_js and candidate_file(PurePosixPath(item["file"]))
                                   or item["reason"] in {"directory_unreadable", "unreadable", "time_limit"}
                                   for item in scan["unanalysed"]))
    if collection_uncertain:
        global_reasons.append("collection_uncertain")
    broad = bool(global_reasons)
    if broad:
        impacted = set(tests)
    full_command = bool(active_runners) and (mode == "full" or collection_uncertain)
    all_pool = Selection(candidates, weights, hard_checks)
    considered = scope_selection(tests, impacted, direct, important, mode, broad)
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
    commands = [command for runner in active_runners for command in runner_commands(
        runner, [id for id in ids if models[id]["runner"] == runner], full_command, javascript.scopes,
    )]
    python_command = next((command for command in commands if command["runner"] == "pytest"), None)
    legacy = {key: python_command[key] for key in ("argv", "command", "args_file")} if python_command else command_for([])
    selected_set = set(ids)
    reasons = {id: "budget_or_overlap" if id in considered and budget_seconds is not None else
               "covered_checks_overlap" if id in considered else "outside_mode_scope"
               for id in sorted(tests.keys() - selected_set)}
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
    parameters = [{"file": file, **candidate}
                  for file in sorted(info["structures"], key=lambda file: (file not in affected, file))
                  for candidate in info["structures"][file]["candidates"]][:200]
    return {
        "schema_version": "kakudo.test-plan.v1" if detected_js else "kakudo.pytest-plan.v1",
        "data_kind": "project", "project": info["project"],
        "mode": mode, "git": info["git"], "scan": scan, "changes": change_evidence(info["changes"], ids, models),
        "impact": {"affected_files": sorted(affected), "direct_tests": len(direct), "affected_tests": len(impacted),
                   "direct_test_ids": sorted(direct), "unknown_dependencies": len(unknown),
                   "expanded_for": global_reasons, "collection_hooks": hooks},
        "selection": selection, "prediction": timing, "analysis_seconds": analysis, "selection_seconds": planning,
        "pytest": legacy, "full_runner_scope": full_command,
        "execution": {"runners": [{"id": runner, "label": RUNNER_LABELS[runner], "count": by_runner[runner],
                                    "unit": "test_file" if runner != "pytest" else "test"} for runner in active_runners],
                      "commands": commands, "javascript_script": javascript.declared_in,
                      "additional_javascript_flags": javascript.additional_flags,
                      "javascript_config_uncertain": javascript.uncertain_config,
                      "missing_javascript_parser": bool(detected_js) and javascript.parser_version is None,
                      "ci_scope": compare_ci_scope(info.get("ci", {"status": "incomplete", "steps": []}), active_runners, full_command)},
        "tests": models, "omitted": reasons, "unverified_files": gaps, "combinations": combination,
        "parameter_candidates": parameters, "semantic_candidates": semantic,
        "coverage": {"historical_executed_lines": historical_lines if aggregate else None,
                     "historical_measurable_lines": measurable_lines if aggregate else None,
                     "files_linked_by_selected_tests": len(set().union(*(targets[id] for id in ids))),
                     "historical_per_test_contexts": len(evidence.get("coverage", {}))},
        "evidence": {"artifacts": evidence.get("artifacts", []), "issues": evidence.get("issues", []),
                     "stale_collection_entries": len(evidence.get("collection", ())) - len(collection),
                     "cutoff": evidence.get("cutoff"), **artifact_gaps},
        "assumptions": planning_assumptions(),
    }


def plan_project(project, *, mode="standard", budget_seconds=None, fallback_seconds=5, seed=2026,
                 semantic_query=None, **scan_options):
    return plan_scanned(analyze(project, **scan_options), mode=mode, budget_seconds=budget_seconds,
                        fallback_seconds=fallback_seconds, seed=seed, semantic_query=semantic_query)
