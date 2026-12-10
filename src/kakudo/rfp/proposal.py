"""Build evidence-backed proposals and compare paths using only eligible options."""

from datetime import UTC, date, datetime, timedelta
from itertools import combinations
from math import fsum

from .case import ledger_value, within
from .checks import adoption_checks
from .contracts import CaseState, Option, Outcome, Receipt
from .schedule import Boundary, actual_context, approval_blockers, calculate_timeline, deadline_blocker
from .store import stamp


def _requirements(state: CaseState, option: Option, executions: dict, when: datetime, hypothetical: Outcome | None):
    records = []
    boundaries = []
    for requirement in state.requirements.values():
        if not requirement.mandatory or requirement.option_ids and option.id not in requirement.option_ids:
            continue
        scope = {id_: check for id_, check in state.checks.items()
                 if check.option_id == option.id and requirement.id in check.requirement_ids}
        required = adoption_checks(scope)
        evidence = []
        for check_id, (execution_id, row) in executions.items():
            check = scope.get(check_id)
            if check is None:
                continue
            if check.valid_until:
                if not within(when, check.valid_until):
                    continue
                boundaries.append(Boundary(check.valid_until.at, check.valid_until.inclusive,
                                           "evidence_expired", check_id, check.valid_until))
            evidence.append({"execution_id": execution_id, "case_version_id": row["case_version_id"],
                             "basis_sha256": row["basis_sha256"], "check_id": check_id, "verdict": row["verdict"],
                             "adoption_basis": check_id in required,
                             "missing_inputs": row["missingInputs"], "assumptions": row["assumptions"]})
        verdicts = {item["check_id"]: item["verdict"] for item in evidence if item["adoption_basis"]}
        if "failed" in verdicts.values():
            status = "failed"
        elif required and all(verdicts.get(id_) == "verified" for id_ in required):
            status = "verified"
        else:
            status = "pending"
        if hypothetical and status != "failed":
            if requirement.id in hypothetical.failed_requirements.get(option.id, ()):
                status = "scenario_failed"
            elif status == "pending" and requirement.id in hypothetical.passed_requirements.get(option.id, ()):
                status = "scenario_verified"
        records.append({"id": requirement.id, "statement": requirement.statement, "status": status, "evidence": evidence,
                        "citations": [ref.model_dump(mode="json") for ref in requirement.citations]})
    return records, boundaries


def _past_start(start_date: str, when: datetime) -> bool:
    return date.fromisoformat(start_date) < when.astimezone(UTC).date()


def _quote(state: CaseState, option: Option, status: str, executions: dict, when: datetime,
           documents: set[str], boundaries: list[Boundary]) -> dict | None:
    if status not in ("available", "conditional"):
        return None
    estimates = []
    for check_id, (execution_id, row) in executions.items():
        check = state.checks[check_id]
        if (check.option_id != option.id or check.engine.operation != "effort" or row["data"] is None
                or check.valid_until and not within(when, check.valid_until)):
            continue
        if check.valid_until:
            boundaries.append(Boundary(check.valid_until.at, check.valid_until.inclusive,
                                       "evidence_expired", check_id, check.valid_until))
        inputs = row["inputs"]["input"]
        person_days = row["data"]["acceptedPersonDays"]
        calendar_days = row["data"]["completionCalendarDays"]
        premise_assumptions = row.get("premise_assumptions", [])
        conditions = ["exploratory_effort"] if check.purpose == "explore" else []
        if (premise_assumptions or any(item["count"] is None for item in inputs["items"])
                or inputs["dependency"] == "unknown"
                or inputs["dependency"] == "required" and inputs["dependencyWait"] is None):
            conditions.append("unconfirmed_effort_inputs")
        if _past_start(inputs["startDate"], when):
            conditions.append("start_date_passed")
        if calendar_days["p80"] is None:
            conditions.append("schedule_range_unavailable")
        estimate = {"execution_id": execution_id, "case_version_id": row["case_version_id"],
                    "start_date": inputs["startDate"], "calendar_days": calendar_days, "conditions": conditions,
                    "person_days": person_days, "modeled_acceptance_rate": row["data"]["acceptanceRate"],
                    "assumptions": row["assumptions"], "premise_assumptions": premise_assumptions}
        basis = option.cost_basis
        if basis and basis.citation.document_version_id in documents:
            estimate["modeled_cost"] = {"basis": basis.model_dump(mode="json"),
                                        **{key: None if days is None else basis.per_person_day * days + basis.fixed_cost
                                           for key, days in person_days.items()}}
        estimates.append(estimate)
    if not estimates:
        return None
    backed = status == "available" and all(not estimate["conditions"] for estimate in estimates)
    return {"status": "evidence_backed" if backed else "conditional", "estimates": estimates}


def _option(state: CaseState, option: Option, records: dict, when: datetime, documents: set[str],
            receipts: dict[str, Receipt], completed: dict, hypothetical: Outcome | None = None) -> tuple[dict, list[Boundary]]:
    hypothetical_approvals = hypothetical.approvals if hypothetical else {}
    requirements, boundaries = _requirements(state, option, records, when, hypothetical)
    blockers = approval_blockers(state, option.approval_ids, when, documents, hypothetical_approvals)
    if not requirements:
        blockers.append({"id": option.id, "kind": "pending", "reason": "mandatory_requirements_not_defined"})
    for item in requirements:
        if item["status"] in ("failed", "scenario_failed", "pending"):
            failed = item["status"] != "pending"
            blockers.append({"id": item["id"], "kind": "failed" if failed else "pending",
                             "reason": "requirement_failed" if failed else "requirement_evidence_required"})
    if option.decide_by:
        issue = deadline_blocker(option.decide_by, when, "decision_closed", option.id, documents)
        if issue:
            blockers.append(issue)
        if option.decide_by.citation.document_version_id in documents:
            boundaries.append(Boundary(option.decide_by.at, option.decide_by.inclusive,
                                       "decision_closed", option.id, option.decide_by))
    timeline = calculate_timeline(state, option.steps, when, receipts, hypothetical_approvals, completed, documents)
    blockers.extend(timeline.blockers)
    kinds = {blocker["kind"] for blocker in blockers}
    status = ("expired" if "expired" in kinds else "blocked" if "failed" in kinds else
              "conditional" if kinds else "available")
    boundaries.extend(timeline.boundaries)
    action_deadlines = sorted((item for item in boundaries if item.reason != "evidence_expired"),
                              key=lambda item: (item.at, item.inclusive))
    row = {"id": option.id, "label": option.label, "status": status, "requirements": requirements,
           "blockers": blockers, "steps": timeline.steps,
           "ready_steps": [step["id"] for step in timeline.steps if step["status"] == "ready"],
           "latest_decision": action_deadlines[0].as_data() if action_deadlines else None}
    if hypothetical is None:
        row["schedule_quote"] = _quote(state, option, status, records, when, documents, boundaries)
    return row, boundaries


def _prefix(state: CaseState, path, when: datetime, documents: set[str], receipts: dict[str, Receipt]):
    """Evaluate one common action sequence before consulting any outcome."""
    starts = when
    boundaries = []
    blockers = []
    held = receipts.copy()
    for id_ in path.reserve_windows:
        if id_ in held and within(starts, held[id_].use_by):
            continue
        window = state.windows[id_]
        starts += timedelta(seconds=window.booking_seconds)
        for deadline, reason in ((window.book_by, "reservation_closed"), (window.use_by, "window_use_closed")):
            issue = deadline_blocker(deadline, starts, reason, id_, documents)
            if issue:
                blockers.append(issue)
            else:
                boundaries.append(Boundary(deadline.at, deadline.inclusive, reason, id_, deadline).shifted(starts - when))
        if not blockers:
            held[id_] = Receipt(window_id=id_, secured_at=starts, use_by=window.use_by, citation=window.book_by.citation)
    prepared = calculate_timeline(state, path.start_steps, starts, held, {}, {}, documents)
    blockers.extend(prepared.blockers)
    boundaries.extend(item.shifted(starts - when) for item in prepared.boundaries)
    finish = max(prepared.finished.values(), default=starts)
    return finish, held, prepared, blockers, boundaries


def _outcome_choice(outcome: Outcome, available: list[str]) -> dict:
    unpriced = [id_ for id_ in available if id_ not in outcome.losses]
    if unpriced:
        return {"status": "loss_unknown", "option_id": None, "loss": None, "unpriced_options": unpriced}
    if available:
        best = min(available, key=lambda id_: (outcome.losses[id_], id_))
        return {"status": "option", "option_id": best, "loss": outcome.losses[best]}
    if outcome.fallback_loss is not None:
        return {"status": "fallback", "option_id": None, "loss": outcome.fallback_loss}
    return {"status": "no_option", "option_id": None, "loss": None}


def _study(state: CaseState, records: dict, options: dict[str, dict], when: datetime,
           documents: set[str], receipts: dict[str, Receipt]) -> tuple[dict, list[Boundary]]:
    study = state.study
    has_weights = all(outcome.probability is not None and outcome.probability_basis is not None
                      and outcome.probability_basis.document_version_id in documents for outcome in study.outcomes)
    outcomes = [outcome for outcome in study.outcomes if not has_weights or outcome.probability > 0]
    weight = fsum(item.probability for item in outcomes) if has_weights else None
    paths = []
    boundaries = []
    for path in study.paths:
        ready, held, prepared, blockers, cutoffs = _prefix(state, path, when, documents, receipts)
        boundaries.extend(cutoffs)
        if path.decide_now and options[path.decide_now]["status"] != "available":
            blockers.append({"id": path.decide_now, "reason": "immediate_option_unavailable"})
        base = {"id": path.id, "cost": path.cost, "decide_now": path.decide_now, "reserve_windows": path.reserve_windows,
                "prior_steps": prepared.steps, "blockers": blockers}
        if blockers:
            status = "unavailable" if path.decide_now or any(i.get("kind") != "pending" for i in blockers) else "conditional"
            paths.append({**base, "status": status, "expected_loss": None, "branches": [], "loss_range": None})
            continue
        branches = []
        for outcome in outcomes:
            if path.decide_now:
                decision_at = when
                available = [path.decide_now]
                excluded = []
            else:
                if outcome.available_at is not None:
                    decision_at = max(ready, outcome.available_at)
                    lag = ready - when
                else:
                    lag = max(ready - when, timedelta(seconds=outcome.available_after_seconds))
                    decision_at = when + lag
                available, excluded = [], []
                for option in state.options.values():
                    row, cutoffs = _option(state, option, records, decision_at, documents, held, prepared.finished, outcome)
                    boundaries.extend(item.shifted(lag) for item in cutoffs if not item.closed(decision_at))
                    if row["status"] == "available":
                        available.append(option.id)
                    else:
                        excluded.append({"option_id": option.id, "status": row["status"], "blockers": row["blockers"]})
            branches.append({"outcome_id": outcome.id, "probability": outcome.probability if has_weights else None,
                             "decision_at": stamp(decision_at), "available_options": available,
                             "excluded_options": excluded, **_outcome_choice(outcome, available)})
        losses = [branch["loss"] for branch in branches]
        if all(loss is not None for loss in losses):
            loss_range = [path.cost + min(losses), path.cost + max(losses)]
            expected = (path.cost + fsum(branch["probability"] * branch["loss"] for branch in branches) / weight
                        if has_weights else None)
            status = "compared" if has_weights else "probability_unknown"
        else:
            loss_range = expected = None
            status = "unavailable" if any(branch["status"] == "no_option" for branch in branches) else "loss_unknown"
        paths.append({**base, "status": status, "expected_loss": expected, "loss_range": loss_range, "branches": branches})
    comparable = [path for path in paths if path["status"] == "compared"]
    fully_priced = all(path["status"] in ("unavailable", "compared") for path in paths)
    recommendation = min(comparable, key=lambda path: (path["expected_loss"], path["id"]))["id"] if comparable and fully_priced else None
    thresholds = _thresholds(paths, outcomes) if not has_weights and len(outcomes) == 2 else []
    return {"loss_unit": study.loss_unit, "recommended_path_id": recommendation, "paths": paths,
            "probability_thresholds": thresholds}, boundaries


def _thresholds(paths: list[dict], outcomes: list[Outcome]) -> list[dict]:
    thresholds = []
    known = [path for path in paths if path["loss_range"] is not None]
    for left, right in combinations(known, 2):
        first, second = [left["cost"] - right["cost"] + a["loss"] - b["loss"]
                         for a, b in zip(left["branches"], right["branches"])]
        if first * second < 0:
            thresholds.append({"paths": [left["id"], right["id"]], "outcome_id": outcomes[0].id,
                               "tie_probability": second / (second - first)})
    return thresholds


def evaluate(state: CaseState, records: dict, when: datetime) -> dict:
    documents, receipts = actual_context(state, when)
    options, boundaries = {}, []
    for option in state.options.values():
        row, cutoffs = _option(state, option, records, when, documents, receipts, {})
        options[option.id] = row
        boundaries.extend(cutoffs)
    study = None
    if state.study:
        study, cutoffs = _study(state, records, options, when, documents, receipts)
        boundaries.extend(cutoffs)
    boundaries.extend(Boundary(receipt.use_by.at, receipt.use_by.inclusive, "receipt_expired", id_, receipt.use_by)
                      for id_, receipt in receipts.items())
    future = sorted((item for item in boundaries if not item.closed(when)), key=lambda item: (item.at, item.inclusive))
    return {"as_of": stamp(when), "next_change": future[0].as_data() if future else None,
            "options": list(options.values()), "study": study, "important_inputs": _important_inputs(state, options)}


def _important_inputs(state: CaseState, options: dict[str, dict]) -> list[dict]:
    inputs = {}

    def add(option: dict, id_: str, reason: str, **details):
        deadline = option["latest_decision"]
        due = deadline["at"] if deadline else None
        row = inputs.setdefault((id_, reason), {"id": id_, "reason": reason, "option_ids": [], "decide_by": due, **details})
        if option["id"] not in row["option_ids"]:
            row["option_ids"].append(option["id"])
        if due is not None and (row["decide_by"] is None or due < row["decide_by"]):
            row["decide_by"] = due

    for option in options.values():
        for estimate in (option["schedule_quote"] or {}).get("estimates", ()):
            if "exploratory_effort" not in estimate["conditions"]:
                for id_ in estimate["premise_assumptions"]:
                    add(option, id_, "unconfirmed_effort_input", statement=state.ledger[id_].statement)
        if option["status"] != "conditional":
            continue
        for blocker in option["blockers"]:
            if blocker["kind"] == "pending":
                add(option, blocker["id"], blocker["reason"])
        pending_requirements = {row["id"] for row in option["requirements"] if row["status"] == "pending"}
        for row in option["requirements"]:
            if row["id"] not in pending_requirements:
                continue
            for evidence in row["evidence"]:
                for missing in evidence["missing_inputs"]:
                    add(option, missing.get("ledger_id", missing["field"]), missing["reason"], field=missing["field"])
        for check in state.checks.values():
            if check.option_id != option["id"] or not pending_requirements.intersection(check.requirement_ids):
                continue
            for binding in check.bindings:
                entry = ledger_value(state, binding.ledger_id)
                if entry.kind not in ("fact", "estimate") or entry.value is None:
                    add(option, entry.id, "unresolved_input", field=binding.field, statement=entry.statement)

    return sorted(inputs.values(), key=lambda row: (row["decide_by"] is None, row["decide_by"] or "",
                                                    -len(row["option_ids"]), row["reason"] != "unresolved_input", row["id"]))


def current_at(record: dict, when: datetime) -> bool:
    if when < datetime.fromisoformat(record["as_of"]):
        return False
    boundary = record.get("next_change")
    if boundary:
        at = datetime.fromisoformat(boundary["at"])
        if when > at or when == at and not boundary["inclusive"]:
            return False
    return not any(_past_start(estimate["start_date"], when) and "start_date_passed" not in estimate.get("conditions", ())
                   for option in record["options"] for estimate in (option.get("schedule_quote") or {}).get("estimates", ()))
