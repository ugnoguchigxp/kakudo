"""Replay saved plans against observations withheld from selection."""

from collections import defaultdict
from pathlib import PurePosixPath

from .evidence import case_id, timestamp
from .javascript import safe_relative
from .selection import time_units


def full_scope_ids(plan, observed, targets):
    full = [target for target in targets if target["scope"] == "full"]
    selected = defaultdict(list)
    if not full:
        return selected
    jobs = {(step.get("cwd"), step["runner"], step["job"])
            for step in plan["execution"].get("ci_scope", {}).get("steps", ()) if step["collection_in_plan"]}
    for node, row in observed.items():
        path = PurePosixPath(node.partition("::")[0])
        case = plan["tests"].get(node) or plan["tests"].get(node.split("[", 1)[0], {})
        runner = row.get("runner") or case.get("runner") or ("pytest" if "::" in node else None)
        cwd = row.get("cwd") or case.get("cwd")
        if cwd is None:
            owners = [target["cwd"] for target in targets if (runner is None or target["runner"] == runner)
                      and path.is_relative_to(target["cwd"])]
            if not owners:
                continue
            cwd = max(owners, key=lambda owner: len(PurePosixPath(owner).parts))
        candidates = [target for target in full if target["cwd"] == cwd
                      and (runner is None or target["runner"] == runner)
                      and path.is_relative_to(cwd)]
        if len(candidates) != 1:
            continue
        target, = candidates
        declared = target.get("explicit_paths", ())
        if declared and not any(path.is_relative_to(PurePosixPath(cwd, entry)) for entry in declared):
            continue
        job = row.get("job")
        if job and (cwd, target["runner"], job) not in jobs:
            continue
        selected[cwd, target["runner"]].append(node)
    return selected


def planned_order(plan, observed):
    targets = plan.get("execution", {}).get("targets")
    ordered = plan["selection"]["ordered_tests"]
    if targets is None:
        return list(observed) if plan["full_runner_scope"] else ordered
    full = full_scope_ids(plan, observed, targets)
    partial = defaultdict(list)
    for id in ordered:
        case = plan["tests"][id]
        partial[case["cwd"], case["runner"]].append(id)
    order = []
    for target in targets:
        key = target["cwd"], target["runner"]
        order.extend(full[key] if target["scope"] == "full" else partial[key])
    return order


def replay(experiment, plans):
    cutoff = timestamp(experiment.get("as_of"))
    if cutoff is None or not isinstance(experiment.get("revision"), str):
        raise ValueError("Provide an experiment revision and an ISO 8601 as_of time")
    observed = {}
    environment = experiment.get("environment")
    for row in experiment["observations"]:
        id = case_id(row.get("nodeid"))
        when = timestamp(row.get("recorded_at"))
        if id is None or when is None or when <= cutoff or id in observed:
            raise ValueError("Each unique observed node ID needs a post-cutoff timestamp. Evaluate overlapping CI variants separately.")
        seconds = row["seconds"]
        time_units(seconds)
        outcome = row.get("outcome")
        defects = row.get("defects", [])
        if outcome not in {"failed", "passed", "skipped"} or not isinstance(defects, list) or not all(
            isinstance(defect, str) and defect for defect in defects
        ):
            raise ValueError("Observations need a test outcome and optional defect IDs")
        cwd, runner = row.get("cwd"), row.get("runner")
        if (cwd is not None and safe_relative(cwd) is None or runner is not None and not isinstance(runner, str)
                or environment is not None and row.get("environment", environment) != environment):
            raise ValueError("Observations must use relative working directories and the recorded execution environment")
        observed[id] = {**row, "seconds": seconds, "outcome": outcome, "defects": set(defects),
                        "cwd": safe_relative(cwd), "runner": runner}
    if not observed:
        raise ValueError("The baseline needs observations from the full run")
    all_defects = set().union(*(row["defects"] for row in observed.values()))
    failed_nodes = {id for id, row in observed.items() if row["outcome"] == "failed"}
    seconds = sum(row["seconds"] for row in observed.values())
    by_selector = {}
    for id in observed:
        by_selector.setdefault(id.split("[", 1)[0], []).append(id)

    strategies = {"full": (list(observed), None)}
    for label, ids in experiment.get("other_strategies", {}).items():
        if label in strategies or not isinstance(ids, list) or not all(case_id(id) for id in ids):
            raise ValueError("External strategies need a unique name and pytest node IDs")
        strategies[label] = (ids, None)
    for label, plan in plans.items():
        if label in strategies:
            raise ValueError("Strategy names must be unique")
        seen_at = timestamp(plan.get("evidence", {}).get("cutoff"))
        if plan.get("data_kind") != "project" or plan.get("git", {}).get("head") != experiment["revision"]:
            raise ValueError(f"{label}: plan and experiment revisions must match")
        if any(change["working_tree"] or change["staged"] or change.get("working_tree_unknown")
               for change in plan["changes"]):
            raise ValueError(f"{label}: the historical plan needs a clean checkout of the recorded revision")
        if seen_at != cutoff:
            raise ValueError(f"{label}: generate the plan with --history-cutoff matching as_of before replay")
        strategies[label] = (planned_order(plan, observed), plan)
        strategies.setdefault("direct_files", (plan["impact"]["direct_test_ids"], None))
    results = {}
    for label, (selectors, plan) in strategies.items():
        order = list(dict.fromkeys(node for id in selectors
                                   for node in ([id] if id in observed else by_selector.get(id, [id]))))
        cases = plan["tests"] if plan else {}
        unmatched = []
        for id in order:
            case = cases.get(id) or cases.get(id.split("[", 1)[0])
            if id not in observed or case and any(
                observed[id].get(key) and case.get(key) != observed[id][key] for key in ("cwd", "runner")
            ):
                unmatched.append(id)
        unmatched_set = set(unmatched)
        elapsed = 0
        first_failure = None
        known_order = True
        defects = set()
        for id in order:
            if id in unmatched_set:
                known_order = False
                continue
            observation = observed[id]
            elapsed += observation["seconds"]
            defects.update(observation["defects"])
            if first_failure is None and known_order and observation["outcome"] == "failed":
                first_failure = elapsed
        combined = plan.get("combinations") if plan else None
        results[label] = {
            "matched_count": len(order) - len(unmatched), "unmatched": unmatched,
            "replayed_serial_seconds": elapsed if not unmatched else None,
            "test_count_reduction": 1 - len(order) / len(observed) if not unmatched else None,
            "serial_duration_reduction": 1 - elapsed / seconds if seconds and not unmatched else None,
            "first_failure_seconds": first_failure, "detected_defects": sorted(defects),
            "missed_defects": sorted(all_defects - defects),
            "observed_failed_tests": len(failed_nodes),
            "missed_failed_tests": sorted(failed_nodes - (set(order) - unmatched_set)),
            "observed_defect_recall": len(defects) / len(all_defects) if all_defects else None,
            "analysis_seconds": plan["analysis_seconds"] if plan else None,
            "selection_seconds": plan["selection_seconds"] if plan else None,
            "design_t_way_coverage": combined["verification"]["fraction"] if combined else None,
        }
    return {"data_kind": experiment.get("data_kind", "project"), "revision": experiment["revision"],
            "as_of": experiment["as_of"], "environment": environment, "baseline_seconds": seconds, "strategies": results}
