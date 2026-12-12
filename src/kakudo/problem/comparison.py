"""Compare the agent's explicit interval reductions on a common observed cohort."""

from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from itertools import accumulate

from .case import active_documents
from .contracts import Metric, Reduction
from .workflow import SECOND_US, is_late


@dataclass(frozen=True)
class Cohort:
    metric: Metric
    inclusive: bool
    traces: list[dict]
    baseline: int

    def public_value(self, value: int):
        return value if self.metric == "late_cases" else value / SECOND_US


def cohort(workflow: dict, metric: Metric) -> Cohort:
    traces = workflow["traces"]
    inclusive = workflow["summary"]["inclusive_deadline"]
    if metric == "late_cases":
        traces = [row for row in traces if row["slack_us"] is not None]
        baseline = sum(is_late(row["slack_us"], inclusive) for row in traces)
    else:
        baseline = sum(row["elapsed_us"] for row in traces)
    return Cohort(metric, inclusive, traces, baseline)


class Projection:
    def __init__(self, group: Cohort, reduction: Reduction):
        self.group = group
        self.reduction = reduction
        self.caps = sorted(row["intervals"][reduction.stage][reduction.interval] for row in group.traces)
        self.prefix = list(accumulate(self.caps, initial=0))
        self.thresholds = sorted(self._recovery_thresholds()) if group.metric == "late_cases" else []

    def _recovery_thresholds(self):
        reduction = self.reduction
        for row in self.group.traces:
            slack = row["slack_us"]
            cap = row["intervals"][reduction.stage][reduction.interval]
            if is_late(slack, self.group.inclusive) and not is_late(slack + cap, self.group.inclusive):
                if self.group.inclusive:
                    yield (-slack + SECOND_US - 1) // SECOND_US
                else:
                    yield -slack // SECOND_US + 1

    def value(self, seconds: int) -> int:
        if self.group.metric == "late_cases":
            return self.group.baseline - bisect_right(self.thresholds, seconds)
        microseconds = seconds * SECOND_US
        bounded = bisect_right(self.caps, microseconds)
        saved = self.prefix[bounded] + (len(self.caps) - bounded) * microseconds
        return self.group.baseline - saved

    def first_better(self, target: int) -> int | None:
        low, high = self.reduction.low_seconds, self.reduction.high_seconds
        if self.value(high) >= target:
            return None
        while low < high:
            middle = (low + high) // 2
            if self.value(middle) < target:
                high = middle
            else:
                low = middle + 1
        return low

    def report(self) -> dict:
        low, high = self.reduction.low_seconds, self.reduction.high_seconds
        return {"metric_range": {"best": self.group.public_value(self.value(high)),
                                  "worst": self.group.public_value(self.value(low))},
                "first_improvement_seconds": self.first_better(self.group.baseline),
                "stage": self.reduction.stage, "interval": self.reduction.interval,
                "low_seconds": low, "high_seconds": high, "basis": self.reduction.basis}


def _boundary(option_id, candidate, reference, other_id=None, reductions=(None, None)):
    crossing = candidate.first_better(reference)
    if crossing is None or crossing <= candidate.reduction.low_seconds:
        return None
    return {"option_id": option_id, "other_option_id": other_id,
            "other_reduction_low_seconds": reductions[0], "other_reduction_high_seconds": reductions[-1],
            "minimum_reduction_seconds": crossing, "question_id": candidate.reduction.question_id}


def _boundaries(projections: dict[str, Projection], eligible: dict[str, Projection]) -> tuple[list[dict], list[dict]]:
    boundaries = []
    relevant = []
    worst = {key: item.value(item.reduction.low_seconds) for key, item in eligible.items()}
    for option_id, candidate in projections.items():
        baseline = candidate.group.baseline
        other_worst = {key: value for key, value in worst.items() if key != option_id}
        has_baseline_boundary = False
        for other_id, other in projections.items():
            if option_id == other_id:
                continue
            best_guaranteed = min((value for key, value in other_worst.items() if key != other_id), default=baseline)
            endpoints = defaultdict(list)
            for seconds in (other.reduction.low_seconds, other.reduction.high_seconds):
                endpoints[other.value(seconds)].append(seconds)
            for reference, reductions in endpoints.items():
                boundary = _boundary(option_id, candidate, reference, other_id, (reductions[0], reductions[-1]))
                if boundary is not None:
                    boundaries.append(boundary)
                    has_baseline_boundary |= reference == baseline
                    if reference <= best_guaranteed:
                        relevant.append(boundary)
        if not has_baseline_boundary and (boundary := _boundary(option_id, candidate, baseline)) is not None:
            boundaries.append(boundary)
            if min(other_worst.values(), default=baseline) == baseline:
                relevant.append(boundary)
    return boundaries, relevant


def _preferred(projections: dict[str, Projection]) -> str | None:
    for option_id, candidate in projections.items():
        worst = candidate.value(candidate.reduction.low_seconds)
        if worst < candidate.group.baseline and all(
            worst < other.value(other.reduction.high_seconds)
            for other_id, other in projections.items() if other_id != option_id
        ):
            return option_id
    return None


def evaluate_comparison(state, goal, options, workflow_check, executions) -> dict:
    missing = []
    if goal is None:
        missing.append({"field": "goal_id", "reason": "choose_a_goal"})
    if not options:
        missing.append({"field": "options", "reason": "register_trial_options"})
    workflow_execution = executions.get(workflow_check.id)
    workflow = workflow_execution[1]["result"]["data"] if workflow_execution else None
    if workflow is None:
        reason = "run_workflow_check" if workflow_execution is None else "workflow_input_needs_review"
        entry = {"field": "workflow_check_id", "reason": reason, "check_id": workflow_check.id}
        if workflow_execution:
            entry["execution_id"] = workflow_execution[0]
            entry["inputs"] = workflow_execution[1]["result"]["missingInputs"]
        missing.append(entry)
    if missing:
        return {"status": "needs_input", "data": {"options": [], "boundaries": []}, "missingInputs": missing}
    assert goal is not None and workflow is not None and workflow_execution is not None, "checked by missing"

    group = cohort(workflow, goal.metric)
    summary = workflow["summary"]
    excluded = summary["items"] - len(group.traces)
    incomplete = bool(excluded or summary["unidentified_rows"])
    if incomplete:
        missing.append({"field": "workflow_check_id", "reason": "incomplete_workflow_coverage",
                        "check_id": workflow_check.id, "execution_id": workflow_execution[0],
                        "excluded_cases": excluded, "unidentified_rows": summary["unidentified_rows"],
                        "diagnostic_counts": summary["diagnostic_counts"]})
    active_docs = active_documents(state)
    if goal.confirmation is None or goal.confirmation.document_version_id not in active_docs:
        missing.append({"field": "goal_id", "reason": "goal_confirmation_required", "goal_id": goal.id})
    confirmed_goal = bool(goal.confirmation and goal.confirmation.document_version_id in active_docs)

    rows = []
    projections = {}
    eligible = {}
    for option_id, option in options.items():
        blockers, failed = _option_conditions(goal, option, executions, active_docs)
        row = {"option_id": option_id, "statement": option.statement, "blockers": blockers,
               "trial_acceptance": option.trial_acceptance, "hypothesis_ids": option.hypothesis_ids,
               "status": "excluded" if failed else "conditional", "projection": None}
        reduction = option.reduction
        if not failed and reduction and reduction.stage in workflow_check.stages and group.traces:
            projection = Projection(group, reduction)
            projections[option_id] = projection
            row["projection"] = projection.report()
            if confirmed_goal and not incomplete and not blockers:
                row["status"] = "eligible_for_trial"
                eligible[option_id] = projection
        elif not failed:
            blockers.append({"field": "reduction", "reason": "comparable_interval_required",
                             "option_id": option_id})
        if not failed:
            missing.extend(blockers)
        rows.append(row)

    boundaries, relevant = _boundaries(projections, eligible)
    important = []
    for boundary in relevant:
        question_id = boundary["question_id"]
        if question_id is None:
            continue
        question = state.questions[question_id]
        cited = question.answer in options[boundary["option_id"]].reduction.citations
        answered = bool(question.answer and question.answer.document_version_id in active_docs)
        if not (cited and answered):
            important.append({**boundary, "question": question.question, "confirm_with": question.confirm_with,
                              "reason": "review_new_answer" if answered else "answer_needed"})

    data = {"goal_id": goal.id, "metric": goal.metric,
            "baseline": group.public_value(group.baseline) if group.traces else None,
            "compared_cases": len(group.traces), "excluded_cases": excluded,
            "unidentified_rows": summary["unidentified_rows"], "options": rows,
            "preferred_trial_id": _preferred(eligible) if len(eligible) == len(projections) and not missing else None,
            "boundaries": boundaries, "important_inputs": important}
    status = "needs_input" if not group.traces else "conditional" if missing else "complete"
    assumptions = ["Subsequent stages move by the saved time on each recorded serial path, with other durations and gaps fixed.",
                   "The modeled reduction is capped by the observed interval. Effects outside the recorded cohort require observation."]
    return {"status": status, "data": data, "missingInputs": missing, "assumptions": assumptions}


def _option_conditions(goal, option, executions, active_docs):
    if option.withdrawn:
        return [{"field": "option_id", "option_id": option.id, "reason": "option_withdrawn"}], True
    issues = []
    failed = False
    for check_id in dict.fromkeys([*goal.required_checks, *option.required_checks]):
        item = executions.get(check_id)
        result = item[1]["result"] if item else None
        if result and result.get("verdict") == "failed":
            failed = True
            reason = "required_check_failed"
        elif result and result.get("verdict") == "verified":
            continue
        else:
            reason = "required_check_missing"
        issues.append({"field": "required_checks", "reason": reason, "option_id": option.id,
                       "check_id": check_id, "execution_id": item[0] if item else None})
    if not option.trial_acceptance:
        issues.append({"field": "trial_acceptance", "reason": "trial_acceptance_required", "option_id": option.id})
    if option.reduction:
        for source in option.reduction.citations:
            if source.document_version_id not in active_docs:
                issues.append({"field": "reduction.citations", "reason": "reduction_source_replaced",
                               "option_id": option.id, "document_version_id": source.document_version_id})
    return issues, failed
