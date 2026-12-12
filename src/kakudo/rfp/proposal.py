"""Build evidence-backed proposals and compare paths using only eligible options."""

from dataclasses import replace
from datetime import UTC, date, datetime
from time import monotonic
from typing import cast

from pydantic import JsonValue

from .calibration import corrected
from .case import ledger_value, unconfirmed_dependencies, within
from .checks import adoption_checks
from .contracts import CaseState, Option, Outcome, Receipt
from .decisions import compare
from .questions import question_priority
from .schedule import (
    Boundary, actual_context, approval_blockers, calculate_timeline, deadline_blocker, progress_review_at,
)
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
        if (check.option_id != option.id or check.engine.operation not in ("effort", "system_effort") or row["data"] is None
                or check.valid_until and not within(when, check.valid_until)):
            continue
        if check.valid_until:
            boundaries.append(Boundary(check.valid_until.at, check.valid_until.inclusive,
                                       "evidence_expired", check_id, check.valid_until))
        inputs = row["inputs"]["input"]
        if check.engine.operation == "system_effort":
            data = row["data"]
            if (data.get("currency"), data.get("effortUnit"), data.get("durationUnit")) != ("JPY", "人時", "暦日"):
                continue
            conditions = list(data["reasons"])
            if check.purpose == "explore" or not inputs.get("confirmed"):
                conditions.append("exploratory_effort")
            if row.get("premise_assumptions") or row["assumptions"]:
                conditions.append("unconfirmed_effort_inputs")
            if _past_start(data["start"], when):
                conditions.append("start_date_passed")
            if data["validUntil"] and _past_start(data["validUntil"], when):
                conditions.append("estimate_expired")
            if datetime.fromisoformat(data["asOf"]) > when:
                conditions.append("future_estimate")
            estimates.append({"execution_id": execution_id, "case_version_id": row["case_version_id"],
                              "start_date": data["start"], "system_estimate": data, "conditions": conditions,
                              "assumptions": row["assumptions"], "premise_assumptions": row.get("premise_assumptions", [])})
            continue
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
                    "cohort": inputs.get("cohort"), "dependency_wait_days": inputs["dependencyWait"],
                    "person_days": person_days, "modeled_acceptance_rate": row["data"]["acceptanceRate"],
                    "assumptions": row["assumptions"], "premise_assumptions": premise_assumptions}
        if inputs.get("dependency_wait_cause"):
            estimate["dependency_wait_cause"] = inputs["dependency_wait_cause"]
        profile = state.calibration
        if (profile and profile["status"] == "validated" and profile["kind"] == "actual"
                and profile["cohort"] == inputs.get("cohort") and profile["engine_version"] == row["engine_version"]
                and all(value is not None for value in calendar_days.values())):
            estimate.update(
                baseline_calendar_days=calendar_days, calendar_days=corrected(calendar_days, profile["offsets"]),
                calibration={"profile_sha256": profile["profile_sha256"], "cohort": profile["cohort"],
                             "training_cases": len(cast("list[JsonValue]", profile["training"])),
                             "evaluation_cases": len(cast("list[JsonValue]", profile["evaluation"]))},
            )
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


def _first_action_bound(boundaries):
    return min((item for item in boundaries if item.reason != "evidence_expired"),
               key=lambda item: (item.at, item.inclusive, not item.proven), default=None)


def _timing(timeline) -> dict:
    first = _first_action_bound(timeline.boundaries)
    kinds = {blocker["kind"] for blocker in timeline.blockers}
    status = ("expired" if "expired" in kinds else "blocked" if "failed" in kinds else
              "conditional" if kinds else "feasible")
    return {"status": status, "cutoff": first.as_data() if first else None}


def _option(state: CaseState, option: Option, records: dict, when: datetime, documents: set[str],
            receipts: dict[str, Receipt], completed: dict, scope_covered: bool, solve_until: float,
            hypothetical: Outcome | None = None) -> tuple[dict, list[Boundary]]:
    hypothetical_approvals = hypothetical.approvals if hypothetical else {}
    requirements, boundaries = _requirements(state, option, records, when, hypothetical)
    blockers = approval_blockers(state, option.approval_ids, when, documents, hypothetical_approvals)
    if not requirements:
        blockers.append({"id": option.id, "kind": "pending", "reason": "mandatory_requirements_not_defined"})
    if requirements and not scope_covered:
        blockers.append({"id": option.id, "kind": "pending", "reason": "requirement_scope_unconfirmed"})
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
    def plan(duration_bound=None):
        return calculate_timeline(state, option.steps, when, receipts, hypothetical_approvals, completed, documents,
                                  solve_until, duration_bound=duration_bound)

    timeline = plan()
    duration_comparison = None
    sensitivity_boundaries = []
    if timeline.variable_duration:
        low, high = plan("low"), plan("high")
        shorter, longer = _timing(low), _timing(high)
        sensitivity_boundaries = [replace(item, proven=False) for item in (*low.boundaries, *high.boundaries)
                                  if item.reason != "reservation_closed"]
        duration_comparison = {"shorter": shorter, "longer": longer}
        misses = {"expired", "blocked"}
        if shorter["status"] in misses:
            timeline.blockers.extend(item for item in low.blockers
                                     if item["kind"] in ("expired", "failed") and item not in timeline.blockers)
        else:
            duration_failures = [item for item in timeline.blockers
                                 if item["reason"] in ("window_use_closed", "step_deadline", "resource_schedule_infeasible")]
            crosses_deadline = longer["status"] in misses
            unconfirmed = (high.search == "unknown" or bool(duration_failures)
                           or shorter["status"] == "feasible" and longer["status"] == "conditional")
            if crosses_deadline or unconfirmed:
                reason = "duration_range_crosses_deadline" if crosses_deadline else "longer_schedule_unconfirmed"
                for issue in duration_failures:
                    issue.update(kind="pending", reason=reason)
                timeline.blockers.append({"id": option.id, "kind": "pending", "reason": reason})
        if shorter["cutoff"] != longer["cutoff"] or "unknown" in (low.search, high.search):
            timeline.boundaries = [replace(item, proven=False) if item.reason != "reservation_closed" else item
                                   for item in timeline.boundaries]
    blockers.extend(timeline.blockers)
    kinds = {blocker["kind"] for blocker in blockers}
    status = ("expired" if "expired" in kinds else "blocked" if "failed" in kinds else
              "conditional" if kinds else "available")
    boundaries.extend(timeline.boundaries)
    first = _first_action_bound(boundaries)
    row = {"id": option.id, "label": option.label, "status": status, "requirements": requirements,
           "blockers": blockers, "steps": timeline.steps,
           "ready_steps": [step["id"] for step in timeline.steps if step["status"] == "ready"],
           "latest_decision": first.as_data() if first and first.proven else None}
    if first and not first.proven:
        row["working_schedule_cutoff"] = first.as_data()
        independent = _first_action_bound([item for item in boundaries if item.proven])
        if independent:
            row["confirmed_action_cutoff"] = independent.as_data()
    if duration_comparison:
        row["duration_comparison"] = duration_comparison
    if timeline.search is not None:
        row["schedule_search"] = timeline.search
    if hypothetical is None:
        row["schedule_quote"] = _quote(state, option, status, records, when, documents, boundaries)
    return row, boundaries + sensitivity_boundaries


def evaluate(state: CaseState, records: dict, when: datetime, scope: dict, *, preview=False) -> dict:
    documents, receipts = actual_context(state, when)
    scope_covered = scope["status"] == "covered"
    solve_until = monotonic() + (0.15 if preview else 4)
    options, boundaries = {}, []
    for option in state.options.values():
        row, cutoffs = _option(state, option, records, when, documents, receipts, {}, scope_covered, solve_until)
        options[option.id] = row
        boundaries.extend(cutoffs)
    study = None
    questions = None
    if state.study and not preview:
        def evaluate_option(option, at, held, completed, outcome):
            return _option(state, option, records, at, documents, held, completed, scope_covered, solve_until, outcome)

        study, cutoffs = compare(state, options, when, documents, receipts, evaluate_option, solve_until)
        boundaries.extend(cutoffs)
        if state.study.question_plan is not None:
            questions, cutoffs = question_priority(state, when, documents, receipts, evaluate_option, solve_until)
            boundaries.extend(cutoffs)
    boundaries.extend(Boundary(receipt.use_by.at, receipt.use_by.inclusive, "receipt_expired", id_, receipt.use_by)
                      for id_, receipt in receipts.items())
    future = sorted((item for item in boundaries if not item.closed(when)), key=lambda item: (item.at, item.inclusive))
    review_at = progress_review_at(state, when, documents, include_paths=not preview)
    inputs = _important_inputs(state, options, study, when)
    if questions and questions["next_action"]:
        inputs = _ordered_questions(state, inputs, questions)
    return {"as_of": stamp(when), "next_change": future[0].as_data() if future else None,
            "progress_review_at": stamp(review_at) if review_at else None,
            "options": list(options.values()), "study": study,
            "important_inputs": inputs,
            "requirements_scope": scope, **({"question_priority": questions} if questions is not None else {})}


def decision_summary(proposal: dict, *, preview=False) -> dict:
    """Expose the next action while keeping the saved report available on demand."""
    options = []
    ready = {}
    actions = []
    confirmed_actions = []
    as_of = datetime.fromisoformat(proposal["as_of"])
    for option in proposal["options"]:
        deadline = option["latest_decision"] or option.get("working_schedule_cutoff")
        if deadline and option["status"] in ("available", "conditional"):
            at = datetime.fromisoformat(deadline["at"])
            if at > as_of or at == as_of and deadline["inclusive"]:
                actions.append({**deadline, "option_id": option["id"], "option_label": option["label"]})
            confirmed = option["latest_decision"] or option.get("confirmed_action_cutoff")
            if confirmed:
                at = datetime.fromisoformat(confirmed["at"])
                if at > as_of or at == as_of and confirmed["inclusive"]:
                    confirmed_actions.append({**confirmed, "option_id": option["id"], "option_label": option["label"]})
        if option["status"] in ("available", "conditional"):
            for step in option["steps"]:
                if step["status"] == "ready":
                    entry = ready.setdefault(step["id"], {"id": step["id"], "label": step["label"], "option_ids": []})
                    entry["option_ids"].append(option["id"])
        options.append({key: option[key] for key in (
            "id", "label", "status", "latest_decision", "working_schedule_cutoff",
            "confirmed_action_cutoff", "duration_comparison",
        ) if key in option})
        options[-1]["blockers"] = option["blockers"][:8]
        if len(option["blockers"]) > 8:
            options[-1]["blocker_count"] = len(option["blockers"])
        if not preview:
            options[-1]["schedule_quote"] = option.get("schedule_quote")
    result = {"as_of": proposal["as_of"], "options": options,
              "next_action": min(actions, key=lambda row: (row["at"], row["inclusive"]), default=None),
              "ready_work": list(ready.values()),
              "important_inputs": [_input_summary(row) for row in proposal["important_inputs"][:8]]}
    if proposal.get("progress_review_at"):
        result["progress_review_at"] = proposal["progress_review_at"]
    if confirmed_actions and (not result["next_action"] or result["next_action"].get("certainty")):
        result["next_confirmed_action"] = min(confirmed_actions, key=lambda row: (row["at"], row["inclusive"]))
    if preview:
        result["provisional"] = True
    else:
        study = proposal.get("study")
        if study:
            result["study"] = {**study, "paths": [{key: path[key] for key in (
                "id", "status", "expected_loss", "loss_range", "expected_loss_range", "decision_deadline", "blockers",
                "preparation_timing",
            ) if key in path} for path in study["paths"]]}
        if questions := proposal.get("question_priority"):
            keys = ("kind", "path_id", "question_id", "confirm_with", "deadline", "answer_by", "wait_until", "expected_loss",
                    "expected_loss_bounds", "net_value", "status", "reason", "missing_losses")
            result["question_priority"] = {**{key: questions[key] for key in (
                "status", "reason", "next_action", "loss_unit", "baseline_loss", "follow_up", "evaluations",
            ) if key in questions}, "alternatives": [
                {key: row[key] for key in keys if key in row} for row in questions["alternatives"][:8]
            ]}
    return result


def _input_summary(row):
    if "reply_timing" not in row:
        return row
    paths = []
    for branch in row["reply_timing"][:4]:
        options = [option for option in branch["options"]
                   if not row["option_ids"] or option["option_id"] in row["option_ids"]]
        paths.append({**branch, "options": options[:8]})
    return {**row, "reply_timing": paths}


def _ordered_questions(state, inputs, result):
    actions = [result["next_action"], *(row["action"] for row in result.get("follow_up", ()))]
    confirmed = {}
    for action in actions:
        if action["kind"] == "ask":
            confirmed.setdefault(action["question_id"], action)
    if not confirmed:
        return inputs
    ranked = []
    for id_, action in confirmed.items():
        matches = [row for row in inputs if row["id"] == id_]
        if not matches:
            matches = [{"id": id_, "reason": "decision_question", "option_ids": [], "decide_by": None,
                        "statement": state.ledger[id_].statement}]
        ranked.extend({**row, "question_action": action} for row in matches)
    return ranked + [row for row in inputs if row["id"] not in confirmed]


def _important_inputs(state: CaseState, options: dict[str, dict], study: dict | None, when: datetime) -> list[dict]:
    inputs = {}

    def add(option: dict, id_: str, reason: str, **details):
        deadline = option["latest_decision"] or option.get("working_schedule_cutoff")
        row = inputs.setdefault((id_, reason), {"id": id_, "reason": reason, "option_ids": [], "decide_by": None})
        for field, value in details.items():
            row.setdefault(field, value)
        if option["id"] not in row["option_ids"]:
            row["option_ids"].append(option["id"])
        previous = row.get("decision_deadline")
        if deadline and (previous is None or (deadline["at"], deadline["inclusive"])
                         < (previous["at"], previous["inclusive"])):
            row.update(decide_by=deadline["at"], decision_deadline=deadline)

    for option in options.values():
        for estimate in (option["schedule_quote"] or {}).get("estimates", ()):
            if "exploratory_effort" not in estimate["conditions"]:
                for id_ in estimate["premise_assumptions"]:
                    add(option, id_, "unconfirmed_effort_input", statement=state.ledger[id_].statement)
        if option["status"] != "conditional":
            continue
        for blocker in option["blockers"]:
            if blocker["kind"] != "pending":
                continue
            id_, reason = blocker["id"], blocker["reason"]
            details = {"statement": state.ledger[id_].statement} if reason == "approval_required" else {}
            add(option, id_, reason, **details)
        pending_requirements = {row["id"] for row in option["requirements"] if row["status"] == "pending"}
        for row in option["requirements"]:
            if row["id"] not in pending_requirements:
                continue
            for evidence in row["evidence"]:
                for missing in evidence["missing_inputs"]:
                    add(option, missing.get("ledger_id", missing["field"]), missing["reason"], field=missing["field"])
        for check in state.checks.values():
            if (check.option_id != option["id"] or check.purpose != "verify"
                    or not pending_requirements.intersection(check.requirement_ids)):
                continue
            for binding in check.bindings:
                entry = ledger_value(state, binding.ledger_id)
                if entry.kind not in ("fact", "estimate") or entry.value is None:
                    add(option, entry.id, "unresolved_input", field=binding.field, statement=entry.statement)
            dependencies = [*check.depends_on, *state.ledger[check.hypothesis_id].depends_on]
            for id_ in unconfirmed_dependencies(state, dependencies, when):
                entry = state.ledger[id_]
                add(option, entry.id, "unresolved_input", statement=entry.statement)

    if study:
        paths = {path["id"]: path for path in study["paths"]}
        axis = study["probability_axis"]
        for edge in study["probability_thresholds"]:
            id_ = edge["input_id"]
            key = (id_, "decision_reversal")
            entry = inputs.setdefault(key, {"id": id_, "reason": key[1], "option_ids": [], "decide_by": None,
                                            "loss_unit": study["loss_unit"], "comparisons": []})
            entry["comparisons"].append(edge)
            if axis:
                entry.update(statement=axis["label"], confirm_with=axis["confirm_with"])
            deadlines = [paths[key]["decision_deadline"] for key in edge["paths"] if paths[key]["decision_deadline"]]
            if entry.get("decision_deadline"):
                deadlines.append(entry["decision_deadline"])
            if deadlines:
                deadline = min(deadlines, key=lambda item: (item["at"], item["inclusive"]))
                entry.update(decide_by=deadline["at"], decision_deadline=deadline)
                if axis and deadline["reason"] == "reservation_closed":
                    entry["answer_by"] = deadline
            entry["max_loss_difference"] = max(item["max_loss_difference"] for item in entry["comparisons"])
        _add_answer_timing(inputs, state, study)
    return sorted(inputs.values(), key=lambda row: (row.get("reply_too_late", False), row["decide_by"] is None, row["decide_by"] or "",
                                                    -row.get("max_loss_difference", 0), -len(row["option_ids"]),
                                                    row["reason"] != "unresolved_input", row["id"]))


def _add_answer_timing(inputs: dict, state: CaseState, study: dict):
    by_question = {}
    for path in study["paths"]:
        for branch in path["branches"]:
            for question in branch["resolves"]:
                by_question.setdefault(question, []).append({
                    "path_id": path["id"], "outcome_id": branch["outcome_id"], "reply_at": branch["reply_at"],
                    "decision_deadline": path["decision_deadline"], "options": branch["reply_windows"],
                    "chosen_option": branch["option_id"],
                })
    for question, timing in by_question.items():
        entry = {"id": question, "reason": "scenario_answer", "statement": state.ledger[question].statement,
                 "option_ids": [], "decide_by": None}
        matching = [row for row in inputs.values() if row["id"] == question]
        if not matching:
            inputs[question, entry["reason"]] = entry
            matching.append(entry)
        for row in matching:
            relevant = [option for branch in timing for option in branch["options"]
                        if not row["option_ids"] or option["option_id"] in row["option_ids"]]
            row["reply_timing"] = timing[:16]
            row["reply_too_late"] = bool(relevant) and all(item["timely_reply"] is False for item in relevant)


def current_at(record: dict, when: datetime) -> bool:
    if when < datetime.fromisoformat(record["as_of"]):
        return False
    boundary = record.get("next_change")
    if boundary:
        at = datetime.fromisoformat(boundary["at"])
        if when > at or when == at and not boundary["inclusive"]:
            return False
    progress_review = record.get("progress_review_at")
    if progress_review and when >= datetime.fromisoformat(progress_review):
        return False
    if any(step["status"] == "in_progress" and when >= datetime.fromisoformat(step["ends_at"])
           for option in record["options"] for step in option.get("steps", ())):
        return False
    for option in record["options"]:
        for estimate in (option.get("schedule_quote") or {}).get("estimates", ()):
            expires = estimate.get("system_estimate", {}).get("validUntil")
            if expires and _past_start(expires, when) and "estimate_expired" not in estimate["conditions"]:
                return False
    return not any(_past_start(estimate["start_date"], when) and "start_date_passed" not in estimate.get("conditions", ())
                   for option in record["options"] for estimate in (option.get("schedule_quote") or {}).get("estimates", ()))
