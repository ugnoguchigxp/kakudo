"""Compare actions chosen now with choices that depend on later observations."""

from dataclasses import replace
from datetime import datetime, timedelta
from itertools import combinations
from math import fsum, isclose

from .case import within
from .contracts import Outcome, Receipt
from .schedule import Boundary, calculate_timeline, deadline_blocker, receipts_for_decision
from .store import stamp


UNRESOLVED_TIMING = frozenset({
    "duration_range_crosses_deadline", "longer_schedule_unconfirmed", "resource_schedule_search_incomplete",
    "resource_progress_unknown", "step_progress_update_required",
})


def _booking_attempts(state, path, when, documents, receipts):
    starts = when
    attempts, blockers, boundaries = {}, [], []
    for id_ in path.reserve_windows:
        receipt = receipts.get(id_)
        if receipt and within(starts, receipt.use_by):
            continue
        window = state.windows[id_]
        starts += timedelta(seconds=window.booking_seconds)
        attempts[id_] = starts
        for deadline, reason in ((window.book_by, "reservation_closed"), (window.use_by, "window_use_closed")):
            issue = deadline_blocker(deadline, starts, reason, id_, documents)
            if issue:
                blockers.append(issue)
            else:
                boundaries.append(Boundary(deadline.at, deadline.inclusive, reason, id_, deadline).shifted(starts - when))
    return starts, attempts, blockers, boundaries


def _prefix(state, path, when, documents, receipts, solve_until):
    """Plan the common work before using any outcome-specific information."""
    starts, attempts, blockers, boundaries = _booking_attempts(state, path, when, documents, receipts)
    prepared = calculate_timeline(state, path.start_steps, starts, receipts, {}, {}, documents, solve_until)
    duration_variants = {}
    if not blockers and prepared.variable_duration:
        for name, bound in (("shorter", "low"), ("longer", "high")):
            alternate = calculate_timeline(state, path.start_steps, starts, receipts, {}, {}, documents, solve_until,
                                           duration_bound=bound)
            duration_variants[name] = (max([starts, *alternate.finished.values()]), alternate)
            boundaries.extend(replace(item, proven=False).shifted(starts - when) for item in alternate.boundaries
                              if item.reason != "reservation_closed")
    blockers.extend(prepared.blockers)
    boundaries.extend(item.shifted(starts - when) for item in prepared.boundaries)
    return max([starts, *prepared.finished.values()]), attempts, prepared, blockers, boundaries, duration_variants


def _choice(outcome: Outcome, available: list[str], switch_costs: dict) -> dict:
    unpriced = [id_ for id_ in available if id_ not in outcome.losses]
    if unpriced:
        return {"status": "loss_unknown", "option_id": None, "loss": None, "unpriced_options": unpriced}
    if available:
        losses = {id_: outcome.losses[id_] + switch_costs.get(id_, 0) for id_ in available}
        best = min(losses, key=lambda id_: (losses[id_], id_))
        return {"status": "option", "option_id": best, "loss": losses[best]}
    if outcome.fallback_loss is not None:
        return {"status": "fallback", "option_id": None, "loss": outcome.fallback_loss}
    return {"status": "no_option", "option_id": None, "loss": None}


def _reservation_results(state, outcome, attempts, ready, receipts):
    held, results = receipts.copy(), []
    for id_, attempted in attempts.items():
        observation = outcome.reservations.get(id_)
        if observation is None:
            results.append({"window_id": id_, "status": "unknown", "attempted_at": stamp(attempted)})
            continue
        known_at = attempted + timedelta(seconds=observation.confirmation_seconds)
        ready = max(ready, known_at)
        results.append({"window_id": id_, "status": observation.status, "attempted_at": stamp(attempted),
                        "known_at": stamp(known_at)})
        if observation.status == "secured":
            window = state.windows[id_]
            held[id_] = Receipt(window_id=id_, secured_at=attempted, use_by=window.use_by, citation=window.book_by.citation)
    return held, ready, results


def _reply_window(option_id, reply: datetime, cutoff: dict | None, status: str, confirmed: dict | None = None) -> dict:
    timely = None
    if cutoff and not cutoff.get("certainty"):
        confirmed = cutoff
    if confirmed:
        at = datetime.fromisoformat(confirmed["at"])
        before = reply < at or reply == at and confirmed["inclusive"]
        if confirmed == cutoff or not before:
            timely = before
    result = {"option_id": option_id, "answer_by": cutoff, "timely_reply": timely, "option_status": status}
    if confirmed and confirmed != cutoff:
        result["confirmed_answer_cutoff"] = confirmed
    return result


def _branch(state, path, outcome, when, ready, attempts, receipts, prepared, probability, documents, evaluate_option):
    held, ready, reservations = _reservation_results(state, outcome, attempts, ready, receipts)
    reply = outcome.available_at or when + timedelta(seconds=outcome.available_after_seconds)
    decision_at = when if path.decide_now and not path.switch_costs else max(ready, reply)
    lag = ready - when if outcome.available_at else decision_at - when
    held = receipts_for_decision(state, decision_at, held)
    available = [path.decide_now] if path.decide_now else []
    candidates = path.switch_costs if path.decide_now else state.options
    excluded, boundaries, reply_windows = [], [], []
    timing_unconfirmed = []
    switch_closed = None
    switch_cutoff = None
    if path.switch_by:
        switch_closed = deadline_blocker(path.switch_by, decision_at, "switch_closed", path.id, documents)
        if path.switch_by.citation.document_version_id in documents:
            limit = path.switch_by
            boundary = Boundary(limit.at, limit.inclusive, "switch_closed", path.id, limit)
            switch_cutoff = boundary.as_data()
            if switch_closed is None:
                boundaries.append(boundary.shifted(lag))
    for id_ in candidates:
        if switch_closed:
            excluded.append({"option_id": id_, "status": switch_closed["kind"], "blockers": [switch_closed]})
            reply_windows.append(_reply_window(id_, reply, switch_cutoff, switch_closed["kind"]))
            continue
        row, cutoffs = evaluate_option(state.options[id_], decision_at, held, prepared.finished, outcome)
        boundaries.extend(item.shifted(lag) for item in cutoffs if not item.closed(decision_at))
        cutoff = row["latest_decision"] or row.get("working_schedule_cutoff")
        candidates_cutoffs = [item for item in (cutoff, switch_cutoff) if item]
        earliest = min(candidates_cutoffs, key=lambda item: (item["at"], item["inclusive"]), default=None)
        firm_cutoffs = [item for item in (row.get("confirmed_action_cutoff"), switch_cutoff) if item]
        firm = min(firm_cutoffs, key=lambda item: (item["at"], item["inclusive"]), default=None)
        reply_windows.append(_reply_window(id_, reply, earliest, row["status"], firm))
        if row["status"] == "available":
            available.append(id_)
        else:
            excluded.append({"option_id": id_, "status": row["status"], "blockers": row["blockers"]})
            reasons = {item["reason"] for item in row["blockers"]}
            if (row["status"] == "conditional" and reasons & UNRESOLVED_TIMING
                    and reasons <= UNRESOLVED_TIMING | {"prerequisite_blocked"}):
                timing_unconfirmed.append(id_)
    result = _choice(outcome, available, path.switch_costs)
    if any(item["status"] == "unknown" for item in reservations):
        result = {"status": "reservation_outcome_unknown", "option_id": None, "loss": None}
    elif timing_unconfirmed:
        could_change = [id_ for id_ in timing_unconfirmed if result["loss"] is None or id_ not in outcome.losses
                        or outcome.losses[id_] + path.switch_costs.get(id_, 0) < result["loss"]]
        if could_change:
            if result["status"] != "loss_unknown":
                result = {"status": "timing_unconfirmed", "option_id": None, "loss": None}
            result["uncertain_options"] = could_change
    return {"outcome_id": outcome.id, "probability": probability, "decision_at": stamp(decision_at),
            "reply_at": stamp(reply), "resolves": outcome.resolves, "reply_windows": reply_windows,
            "available_options": available, "excluded_options": excluded, "reservations": reservations,
            **result}, boundaries


def _timing_result(blockers, branches):
    if blockers:
        return "blocked", {(item["id"], item.get("kind"), item["reason"]) for item in blockers}
    return "outcomes", [(row["status"], row["available_options"], row["loss"]) for row in branches]


def _preparation_sensitivity(variants, nominal, evaluate_branches):
    summary, changed = {}, False
    for name, (ready, prep) in variants.items():
        branches = [] if prep.blockers else evaluate_branches(ready, prep)
        changed |= nominal != _timing_result(prep.blockers, branches)
        summary[name] = {"ready_at": stamp(ready), "blockers": prep.blockers,
                         "branches": [{key: row[key] for key in ("outcome_id", "status", "option_id", "loss")}
                                      for row in branches]}
    return summary, changed


def _probabilities(study, documents):
    axis = study.probability_axis
    if axis:
        if axis.citation and axis.citation.document_version_id in documents and axis.estimate is not None:
            return {item.id: _mixed(axis, item.id, axis.estimate) for item in study.outcomes}
    elif all(item.probability is not None and item.probability_basis is not None
             and item.probability_basis.document_version_id in documents for item in study.outcomes):
        total = fsum(item.probability for item in study.outcomes)
        return {item.id: item.probability / total for item in study.outcomes}
    return {}


def _mixed(axis, key, chance):
    return chance * axis.when_true.get(key, 0) + (1 - chance) * axis.when_false.get(key, 0)


def _mean(cost, branches, probabilities):
    return cost + fsum(row["loss"] * probabilities.get(row["outcome_id"], 0) for row in branches)


def _axis_losses(axis, path, chance):
    return _mean(path["cost"], path["branches"], {row["outcome_id"]: _mixed(axis, row["outcome_id"], chance)
                                                  for row in path["branches"]})


def _thresholds(paths, outcomes, axis, probabilities):
    known = [path for path in paths if path["loss_range"] is not None and path["status"] != "risk_limit_exceeded"]
    thresholds = []
    for left, right in combinations(known, 2):
        if axis:
            low, high = axis.low, axis.high
            pairs = [(_axis_losses(axis, left, value), _axis_losses(axis, right, value)) for value in (low, high)]
        elif not probabilities and len(outcomes) == 2:
            low, high = 0, 1
            pairs = [(left["cost"] + left["branches"][i]["loss"], right["cost"] + right["branches"][i]["loss"])
                     for i in (1, 0)]
        else:
            continue
        (left_low, right_low), (left_high, right_high) = pairs
        first, second = left_low - right_low, left_high - right_high
        if first * second < 0:
            thresholds.append({"paths": [left["id"], right["id"]], "outcome_id": None if axis else outcomes[0].id,
                               "input_id": axis.id if axis else outcomes[0].id,
                               "tie_probability": low + (high - low) * first / (first - second),
                               "favored_below": left["id"] if first < 0 else right["id"],
                               "favored_above": left["id"] if second < 0 else right["id"],
                               "max_loss_difference": max(abs(first), abs(second))})
    return thresholds


def _robust_path(paths, axis):
    if not paths or any(row["loss_range"] is None for row in paths):
        return None
    losses = {}
    for row in paths:
        losses[row["id"]] = ([_axis_losses(axis, row, p) for p in (axis.low, axis.high)] if axis
                              else [row["cost"] + branch["loss"] for branch in row["branches"]])
    for id_, values in losses.items():
        # strict=False keeps the existing truncating comparison; branch counts are not validated to match here.
        comparisons = [(left, right) for other, scores in losses.items() if id_ != other
                       for left, right in zip(values, scores, strict=False)]
        if comparisons and all(left <= right for left, right in comparisons) and any(left < right for left, right in comparisons):
            return id_
    return None


def compare(state, options, when: datetime, documents, receipts, evaluate_option, solve_until: float):
    study = state.study
    axis = study.probability_axis
    probabilities = _probabilities(study, documents)
    if axis:
        outcomes = [item for item in study.outcomes if max(_mixed(axis, item.id, p) for p in (axis.low, axis.high)) > 0]
    else:
        outcomes = [item for item in study.outcomes if not probabilities or probabilities[item.id] > 0]
    paths, boundaries = [], []
    for path in study.paths:
        ready, attempts, prepared, blockers, cutoffs, variants = _prefix(state, path, when, documents, receipts, solve_until)
        boundaries.extend(cutoffs)
        if path.decide_now and options[path.decide_now]["status"] != "available":
            blockers.append({"id": path.decide_now, "reason": "immediate_option_unavailable"})
        first = min(cutoffs, key=lambda item: (item.at, item.inclusive, not item.proven), default=None)
        decision_deadline = first.as_data() if first else None
        if path.decide_now:
            immediate = options[path.decide_now]
            decision_deadline = immediate["latest_decision"] or immediate.get("working_schedule_cutoff")
        cost = path.cost + fsum(path.reservation_costs.get(id_, 0) for id_ in attempts)
        row = {"id": path.id, "cost": cost, "decide_now": path.decide_now, "reserve_windows": path.reserve_windows,
               "prior_steps": prepared.steps, "blockers": blockers, "expected_loss": None, "loss_range": None,
               "expected_loss_range": None, "branches": [], "decision_deadline": decision_deadline}
        by_ready_time = {}

        # Bind this iteration's path state: the function is memoized per path and passed to the timing check.
        def evaluate_branches(ready_at, preparation, path=path, attempts=attempts, by_ready_time=by_ready_time):
            if ready_at in by_ready_time:
                return by_ready_time[ready_at]
            branches = []
            for outcome in outcomes:
                branch, cutoffs = _branch(state, path, outcome, when, ready_at, attempts, receipts, preparation,
                                           probabilities.get(outcome.id), documents, evaluate_option)
                branches.append(branch)
                boundaries.extend(cutoffs)
            by_ready_time[ready_at] = branches
            return branches

        if not blockers:
            row["branches"] = evaluate_branches(ready, prepared)
        timing_sensitive = False
        if variants:
            nominal = _timing_result(blockers, row["branches"])
            row["preparation_timing"], timing_sensitive = _preparation_sensitivity(variants, nominal, evaluate_branches)
        if timing_sensitive:
            row["blockers"].append({"id": path.id, "kind": "pending", "reason": "preparation_duration_changes_outcome"})
            row["status"] = "conditional"
        elif blockers:
            row["status"] = "conditional" if all(item.get("kind") == "pending" for item in blockers) else "unavailable"
        else:
            losses = [branch["loss"] for branch in row["branches"]]
            if any(loss is None for loss in losses):
                row["status"] = "loss_unknown"
                uncertain = sorted({id_ for branch in row["branches"] for id_ in branch.get("uncertain_options", ())})
                if uncertain:
                    row["blockers"].append({"id": path.id, "kind": "pending", "reason": "timing_unconfirmed",
                                            "option_ids": uncertain})
            else:
                row["loss_range"] = [cost + min(losses), cost + max(losses)]
                if axis:
                    row["expected_loss_range"] = sorted(_axis_losses(axis, row, p) for p in (axis.low, axis.high))
                if study.max_loss is not None and row["loss_range"][1] > study.max_loss:
                    row["status"] = "risk_limit_exceeded"
                else:
                    row["status"] = "compared" if probabilities else "probability_unknown"
                    if probabilities:
                        row["expected_loss"] = _mean(cost, row["branches"], probabilities)
        paths.append(row)

    comparable = [path for path in paths if path["status"] == "compared"]
    fully_priced = all(path["status"] in ("unavailable", "compared", "risk_limit_exceeded") for path in paths)
    tied = []
    if comparable and fully_priced:
        best = min(row["expected_loss"] for row in comparable)
        tied = sorted(row["id"] for row in comparable if isclose(row["expected_loss"], best, rel_tol=0, abs_tol=1e-9))
    viable = [row for row in paths if row["status"] not in ("unavailable", "risk_limit_exceeded")]
    return {"loss_unit": study.loss_unit, "horizon": study.horizon, "max_loss": study.max_loss,
            "loss_basis": study.loss_basis.model_dump(mode="json") if study.loss_basis else None,
            "recommended_path_id": tied[0] if len(tied) == 1 else None,
            "tied_paths": tied if len(tied) > 1 else [], "robust_path_id": _robust_path(viable, axis), "paths": paths,
            "probability_axis": axis.model_dump(mode="json") if axis else None,
            "probability_thresholds": _thresholds(paths, outcomes, axis, probabilities)}, boundaries
