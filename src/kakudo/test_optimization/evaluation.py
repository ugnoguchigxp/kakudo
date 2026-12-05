"""Replay saved plans against observations withheld from selection."""

from .evidence import case_id, timestamp
from .selection import time_units


def replay(experiment, plans):
    cutoff = timestamp(experiment.get("as_of"))
    if cutoff is None or not isinstance(experiment.get("revision"), str):
        raise ValueError("Provide an experiment revision and an ISO 8601 as_of time")
    observed = {}
    for row in experiment["observations"]:
        id = case_id(row.get("nodeid"))
        when = timestamp(row.get("recorded_at"))
        if id is None or when is None or when <= cutoff or id in observed:
            raise ValueError("Each unique observed node ID needs a post-cutoff timestamp")
        seconds = row["seconds"]
        time_units(seconds)
        outcome = row.get("outcome")
        defects = row.get("defects", [])
        if outcome not in {"failed", "passed", "skipped"} or not isinstance(defects, list) or not all(
            isinstance(defect, str) and defect for defect in defects
        ):
            raise ValueError("Observations need a test outcome and optional defect IDs")
        observed[id] = (seconds, outcome, set(defects))
    if not observed:
        raise ValueError("The baseline needs observations from the full run")
    all_defects = set().union(*(row[2] for row in observed.values()))
    seconds = sum(row[0] for row in observed.values())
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
        if any(change["working_tree"] or change["staged"] for change in plan["changes"]):
            raise ValueError(f"{label}: the historical plan needs a clean checkout of the recorded revision")
        if seen_at != cutoff:
            raise ValueError(f"{label}: generate the plan with --history-cutoff matching as_of before replay")
        ids = list(observed) if plan["full_runner_scope"] else plan["selection"]["ordered_tests"]
        strategies[label] = (ids, plan)
        strategies.setdefault("direct_files", (plan["impact"]["direct_test_ids"], None))
    results = {}
    for label, (selectors, plan) in strategies.items():
        order = list(dict.fromkeys(node for id in selectors
                                   for node in ([id] if id in observed else by_selector.get(id, [id]))))
        unmatched = [node for node in order if node not in observed]
        elapsed = 0
        first_failure = None
        known_order = True
        defects = set()
        for id in order:
            if id not in observed:
                known_order = False
                continue
            duration, outcome, found = observed[id]
            elapsed += duration
            defects.update(found)
            if first_failure is None and known_order and outcome == "failed":
                first_failure = elapsed
        combined = plan.get("combinations") if plan else None
        results[label] = {
            "matched_count": len(order) - len(unmatched), "unmatched": unmatched,
            "replayed_serial_seconds": elapsed if not unmatched else None,
            "test_count_reduction": 1 - len(order) / len(observed) if not unmatched else None,
            "serial_duration_reduction": 1 - elapsed / seconds if seconds and not unmatched else None,
            "first_failure_seconds": first_failure, "detected_defects": sorted(defects),
            "missed_defects": sorted(all_defects - defects),
            "observed_defect_recall": len(defects) / len(all_defects) if all_defects else None,
            "analysis_seconds": plan["analysis_seconds"] if plan else None,
            "selection_seconds": plan["selection_seconds"] if plan else None,
            "design_t_way_coverage": combined["verification"]["fraction"] if combined else None,
        }
    return {"data_kind": experiment.get("data_kind", "project"), "revision": experiment["revision"],
            "as_of": experiment["as_of"], "baseline_seconds": seconds, "strategies": results}
