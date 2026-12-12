"""Choose a confirmation policy over explicitly modeled joint outcomes."""

from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from math import fsum, inf, isclose
from time import monotonic
from typing import cast

from .case import fact_available, ledger_value, unconfirmed_dependencies
from .contracts import Citation, Deadline, Outcome
from .decisions import UNRESOLVED_TIMING, _booking_attempts, _mixed, _probabilities, _reply_window, _reservation_results
from .schedule import Boundary, calculate_timeline, receipts_for_decision
from .store import stamp


MAX_EVALUATIONS = 1024
LOSS_TOLERANCE = 1e-9


@dataclass
class Policy:
    action: dict
    lower: float
    upper: float = inf
    losses: dict | None = None
    branches: tuple = ()

    @property
    def exact(self):
        return self.losses is not None and isclose(self.lower, self.upper, rel_tol=0, abs_tol=LOSS_TOLERANCE)


def _best(policies):
    usable = [policy for policy in policies if policy.losses is not None]
    minimum = min((policy.upper for policy in usable), default=inf)
    best = next((policy for policy in usable if policy.upper <= minimum + LOSS_TOLERANCE), None)
    if best is None:
        best = min(policies, key=lambda policy: policy.lower)
    return replace(best, lower=min(policy.lower for policy in policies))


def _value(item):
    return type(item.value), item.value, item.unit


def _visible(row):
    return {key: row[key] for key in ("id", "status", "latest_decision", "working_schedule_cutoff",
                                     "confirmed_action_cutoff", "blockers") if key in row}


class _Search:
    def __init__(self, state, when, documents, receipts, evaluate, solve_until):
        self.state = state
        self.study = state.study
        self.plan = self.study.question_plan
        self.outcomes = {item.id: item for item in self.study.outcomes}
        self.questions = {item.id: item for item in self.plan.questions}
        self.prefix_paths = [path for path in self.study.paths if not path.decide_now
                             and (path.reserve_windows or path.start_steps)]
        self.decision_costs = {}
        for path in self.study.paths:
            if path.decide_now and not path.switch_costs:
                self.decision_costs[path.decide_now] = min(path.cost, self.decision_costs.get(path.decide_now, inf))
        self.responses = {(key, entry.id): entry for row in self.plan.responses.values()
                          for key, entry in row.items() if entry is not None}
        self.when = when
        self.documents = documents
        self.receipts = receipts
        self.evaluate = evaluate
        self.solve_until = solve_until
        self.probabilities = _probabilities(self.study, documents)
        self.boundaries = []
        self.evaluations = 0
        self.limited = False
        self.memo = {}
        self.terminals = {}
        self.prepared = {}
        self.contexts = [(receipts, {})]

    def _work(self):
        if self.evaluations >= MAX_EVALUATIONS or monotonic() >= self.solve_until:
            self.limited = True
            return False
        self.evaluations += 1
        return True

    def _average(self, ids, scores):
        total = fsum(self.probabilities.get(key, 0) for key in ids)
        if not total:
            return max(scores)
        return fsum(self.probabilities[key] / total * value for key, value in zip(ids, scores, strict=True)
                    if self.probabilities[key] > 0)

    def _lower(self, ids, spent):
        # Perfect information, with time and additional costs relaxed, is optimistic.
        options = set(self.state.options)
        minima = [min([*(self.outcomes[key].losses.get(id_, 0) for id_ in options),
                       self.outcomes[key].fallback_loss or 0]) for key in ids]
        return spent + self._average(ids, minima)

    def observed(self):
        known, groups = {}, set()
        ids = tuple(self.outcomes)
        if self.study.probability_axis:
            axis = self.study.probability_axis
            ids = tuple(key for key in ids if max(_mixed(axis, key, axis.low), _mixed(axis, key, axis.high)) > 0)
        elif self.probabilities:
            ids = tuple(key for key in ids if self.probabilities.get(key, 0) > 0)
        for id_, question in self.questions.items():
            facts = [ledger_value(self.state, key) for key in (id_, *question.resolves)]
            facts = {item.id: item for item in facts if fact_available(item, self.when, self.documents)
                     and not unconfirmed_dependencies(self.state, item.depends_on, self.when, self.documents)}
            if not facts:
                continue
            groups.add(question.source_group)
            observed = {_value(item) for item in facts.values()}
            if len(observed) != 1:
                return (), groups, known
            ids = tuple(key for key in ids if (response := self.plan.responses[key][id_]) is not None
                        and _value(response) in observed)
            known[id_] = {"fact_ids": sorted(facts), "sources": [cast(Citation, fact.citation).model_dump(mode="json") for fact in facts.values()]}
        ids = tuple(key for key in ids if all(self.outcomes[key].reservations.get(id_) is None
                    or self.outcomes[key].reservations[id_].status != "failed" for id_ in self.receipts))
        if not any(self.probabilities.get(key, 0) for key in ids):
            self.probabilities = {}
        return ids, groups, known

    def _effects(self, answers):
        if not answers:
            return None
        approvals, passed, failed = {}, defaultdict(set), defaultdict(set)
        for key in answers:
            observed = self.responses[key]
            for id_, value in observed.approvals.items():
                approvals[id_] = approvals.get(id_, True) and value
            for id_, requirements in observed.passed_requirements.items():
                passed[id_].update(requirements)
            for id_, requirements in observed.failed_requirements.items():
                failed[id_].update(requirements)
        return Outcome(id="observed-responses", available_after_seconds=0, losses={}, approvals=approvals,
                       passed_requirements={key: sorted(values - failed[key]) for key, values in passed.items()},
                       failed_requirements={key: sorted(values) for key, values in failed.items()})

    def _cost(self, ids, spent, option=None):
        spent += self.decision_costs.get(option, 0)
        outcomes = [self.outcomes[key] for key in ids]
        values = [item.losses.get(option) if option is not None else item.fallback_loss for item in outcomes]
        if self.study.max_loss is not None and any(spent + (value or 0) > self.study.max_loss for value in values):
            return None, inf
        if any(value is None for value in values):
            return None, self._average(ids, [spent + (value or 0) for value in values])
        scores = [spent + value for value in values]
        return dict(zip(ids, scores, strict=True)), self._average(ids, scores)

    def _terminal(self, context, at, ids, answers, spent):
        key = (context, at, ids, answers, spent)
        if key in self.terminals:
            return self.terminals[key]
        receipts, completed = self.contexts[context]
        held = receipts_for_decision(self.state, at, receipts)
        effects = self._effects(answers)
        choices, timing, rows = [], [], []
        unpriced = {}
        usable = False
        for option in self.state.options.values():
            if not self._work():
                return Policy({"kind": "undecided", "at": stamp(at)}, self._lower(ids, spent))
            row, cutoffs = self.evaluate(option, at, held, completed, effects)
            rows.append(_visible(row))
            self.boundaries.extend(boundary.shifted(at - self.when) for boundary in cutoffs
                                   if boundary.proven and not boundary.closed(at))
            if row["status"] == "available":
                losses, cost = self._cost(ids, spent, option.id)
                if cost < inf:
                    usable = True
                    action = {"kind": "decide", "option_id": option.id, "at": stamp(at)}
                    if losses is None:
                        unpriced[option.id] = [key for key in ids if option.id not in self.outcomes[key].losses]
                    choices.append(Policy(action, cost, cost if losses is not None else inf, losses))
            elif row["status"] == "conditional" and any(item["reason"] in UNRESOLVED_TIMING for item in row["blockers"]):
                timing.append(self._cost(ids, spent, option.id)[1])
        if not usable:
            losses, cost = self._cost(ids, spent)
            if all(self.outcomes[key].fallback_loss is None for key in ids):
                cost = inf
            choices.append(Policy({"kind": "fallback", "at": stamp(at)}, cost, cost if losses is not None else inf, losses))
        best = _best(choices)
        if timing:
            best = replace(best, lower=min(best.lower, *timing))
        if unpriced and not best.exact:
            best.action.update(reason="loss_missing", missing_losses=unpriced)
        if best.action["kind"] == "decide":
            row = next(item for item in rows if item["id"] == best.action["option_id"])
            if row.get("latest_decision"):
                best.action["deadline"] = row["latest_decision"]
            if cost := self.decision_costs.get(row["id"]):
                best.action["cost"] = cost
        best.action["options"] = rows
        self.terminals[key] = best
        return best

    def _question(self, id_, context, at, ids, used, answers, spent):
        question = self.questions[id_]
        action = {"kind": "ask", "question_id": id_, "confirm_with": question.confirm_with, "at": stamp(at),
                  "source": question.citation.model_dump(mode="json"), "cost": question.cost}
        if question.citation.document_version_id not in self.documents:
            return Policy({**action, "reason": "question_source_replaced"}, spent)
        paid = spent + question.cost
        if self.study.max_loss is not None and paid > self.study.max_loss:
            return Policy({**action, "reason": "risk_limit_exceeded"}, inf)
        if not self._work():
            return Policy(action, self._lower(ids, paid))
        stop_at = at + timedelta(seconds=question.wait_seconds)
        action["wait_until"] = stamp(stop_at)
        grouped = defaultdict(list)
        for key in ids:
            reply = self.plan.responses[key][id_]
            received = ((reply.available_at or at + timedelta(seconds=reply.available_after_seconds))
                        if reply is not None else stop_at)
            in_time = reply is not None and at <= received <= stop_at
            if reply is not None and reply.available_at is not None and received >= at:
                change_at = received if in_time else received - (stop_at - at)
                reason = "question_reply_time" if in_time else "question_reply_enters_wait_window"
                deadline = Deadline(at=change_at, inclusive=in_time, citation=question.citation)
                self.boundaries.append(Boundary(change_at, in_time, reason, id_, deadline).shifted(at - self.when))
            group = (received, reply.id) if reply is not None and in_time else (stop_at, None)
            grouped[group].append(key)
        branches = []
        deadlines = []
        for (when, response), compatible in grouped.items():
            next_answers = answers
            handled = used | {question.source_group}
            if response is not None:
                next_answers = tuple(sorted((*answers, (id_, response))))
                handled |= {self.questions[key].source_group for key in question.resolves if key in self.questions}
            keys = tuple(compatible)
            branch = self._search(context, when, keys, handled, next_answers, paid)
            event = {"response_id": response, "status": "answered" if response is not None else "unanswered",
                     "at": stamp(when), "outcome_ids": compatible}
            terminal = self.terminals.get((context, when, keys, next_answers, paid))
            if terminal:
                windows = [_reply_window(row["id"], when, row.get("latest_decision") or row.get("working_schedule_cutoff"),
                                         row["status"], row.get("confirmed_action_cutoff"))
                           for row in terminal.action.get("options", ())]
                event["reply_windows"] = windows
                if response is not None:
                    deadlines.extend(window["answer_by"] for window in windows if window["answer_by"]
                                     and not window["answer_by"].get("certainty")
                                     and self._affects(id_, response, window["option_id"]))
            branches.append((event, branch))
        if deadlines:
            action["answer_by"] = min(deadlines, key=lambda item: (datetime.fromisoformat(item["at"]), item["inclusive"]))
        return self._join(action, ids, branches)

    def _affects(self, question, response, option_id):
        effects = self.responses[question, response]
        option = self.state.options[option_id]
        approvals = set(option.approval_ids)
        for step in option.steps:
            approvals.update(self.state.steps[step].approval_ids)
        return (bool(approvals.intersection(effects.approvals)) or option_id in effects.passed_requirements
                or option_id in effects.failed_requirements)

    def _join(self, action, ids, branches):
        if any(branch.lower == inf for _, branch in branches):
            return Policy(action, inf, branches=tuple(branches))
        bounds = {key: branch.lower for event, branch in branches for key in event["outcome_ids"]}
        lower = self._average(ids, [bounds[key] for key in ids])
        if any(branch.losses is None for _, branch in branches):
            return Policy(action, lower, branches=tuple(branches))
        losses = {key: loss for _, branch in branches for key, loss in branch.losses.items()}
        return Policy(action, lower, self._average(ids, [losses[key] for key in ids]), losses, tuple(branches))

    def _search(self, context, at, ids, used, answers, spent):
        key = (context, at, ids, used, answers, spent)
        if key in self.memo:
            return self.memo[key]
        stop = self._terminal(context, at, ids, answers, spent)
        if self.limited:
            return replace(stop, lower=min(stop.lower, self._lower(ids, spent)))
        candidates = [stop]
        if context == 0:
            candidates.extend(self._prefix_policy(path, at, ids, used, answers, spent, research=True)
                              for path in self.prefix_paths)
        for id_, question in self.questions.items():
            if question.source_group not in used:
                candidates.append(self._question(id_, context, at, ids, used, answers, spent))
        best = _best(candidates)
        self.memo[key] = best
        return best

    def _prepare(self, path, when, ids, answers, spent):
        if not self._work():
            return None, self._lower(ids, spent), []
        held = receipts_for_decision(self.state, when, self.receipts)
        ready, attempts, blockers, limits = _booking_attempts(
            self.state, path, when, self.documents, held)
        if blockers:
            unknown = any(item["kind"] == "pending" for item in blockers)
            return None, self._lower(ids, spent) if unknown else inf, blockers
        cost = path.cost + fsum(path.reservation_costs.get(id_, 0) for id_ in attempts)
        paid = spent + cost
        if self.study.max_loss is not None and paid > self.study.max_loss:
            return None, inf, [{"reason": "risk_limit_exceeded"}]
        groups = {}
        for key in ids:
            receipts, at, reservations = _reservation_results(self.state, self.outcomes[key], attempts, ready, held)
            if any(row["status"] in ("unknown", "pending") for row in reservations):
                return None, self._lower(ids, paid), [{"reason": "reservation_outcome_unknown"}]
            signature = (at, tuple((row["window_id"], row["status"], row["known_at"]) for row in reservations))
            event, held = groups.setdefault(signature, (
                {"at": stamp(at), "outcome_ids": [], "reservations": reservations}, receipts))
            event["outcome_ids"].append(key)
        action = {"kind": "reserve" if attempts else "prepare", "path_id": path.id, "at": stamp(when),
                  "reservation_ids": list(attempts), "steps": path.start_steps, "cost": cost}
        rows = []
        effects = self._effects(answers)
        for (at, _), (event, receipts) in groups.items():
            if not self._work():
                return None, self._lower(ids, paid), []
            hypothetical = effects.approvals if effects else {}
            timeline = calculate_timeline(self.state, path.start_steps, at, receipts, hypothetical, {},
                                          self.documents, self.solve_until)
            if not attempts and all(step["status"] == "completed" for step in timeline.steps):
                return None, inf, [{"reason": "preparation_already_satisfied"}]
            limits.extend(item.shifted(at - when) for item in timeline.boundaries if item.proven)
            known_failure = {row["window_id"] for row in event["reservations"] if row["status"] == "failed"}
            uncertain = [row for row in timeline.blockers if row["kind"] == "pending"
                         and row["reason"] != "prerequisite_blocked"
                         and (row["id"] not in known_failure or row["reason"] != "reservation_receipt_required")]
            if timeline.variable_duration:
                uncertain.append({"reason": "preparation_duration_unconfirmed"})
            if uncertain:
                return None, self._lower(ids, paid), uncertain
            event["preparation_blockers"] = timeline.blockers
            completed = {} if timeline.blockers else timeline.finished
            finished = max([at, *completed.values()])
            event["at"] = stamp(finished)
            context = len(self.contexts)
            self.contexts.append((receipts, completed))
            rows.append((event, context, finished, tuple(event["outcome_ids"])))
        limit = min((item for item in limits if item.proven), key=lambda item: (item.at, item.inclusive), default=None)
        if limit:
            action["deadline"] = limit.as_data()
            self.boundaries.append(limit.shifted(when - self.when))
        return (action, paid, rows), 0, []

    def _prefix_policy(self, path, at, ids, used, answers, spent, *, research):
        key = (path.id, at, ids, answers, spent)
        if key not in self.prepared:
            self.prepared[key] = self._prepare(path, at, ids, answers, spent)
        prepared, lower, blockers = self.prepared[key]
        if prepared is None:
            return Policy({"kind": "reserve" if path.reserve_windows else "prepare", "path_id": path.id,
                           "blockers": blockers}, lower)
        action, paid, rows = prepared
        branches = [(event, self._search(context, when, keys, used, answers, paid) if research
                     else self._terminal(context, when, keys, answers, paid)) for event, context, when, keys in rows]
        return self._join(action, ids, branches)

    def compare(self, ids, used):
        stop = self._terminal(0, self.when, ids, (), 0)
        baseline = _best([stop, *(self._prefix_policy(path, self.when, ids, used, (), 0, research=False)
                                  for path in self.prefix_paths)])
        alternatives = [stop]
        alternatives.extend(self._prefix_policy(path, self.when, ids, used, (), 0, research=True)
                            for path in self.prefix_paths)
        alternatives.extend(self._question(id_, 0, self.when, ids, used, (), 0) for id_, question in self.questions.items()
                            if question.source_group not in used)
        return baseline, alternatives


def _details(policy, weighted, *, depth=1):
    result = {**policy.action,
              "expected_loss": policy.upper if weighted and policy.losses is not None else None,
              "loss_range": [min(policy.losses.values()), max(policy.losses.values())] if policy.losses is not None else None,
              "expected_loss_bounds": [None if policy.lower == inf else policy.lower,
                                       None if policy.upper == inf else policy.upper] if weighted else None,
              "status": ("unavailable" if policy.lower == inf else "probability_unknown" if not weighted else
                         "compared" if policy.exact else "conditional")}
    if depth and policy.branches:
        result["branches"] = [{**event, "next": _details(branch, weighted, depth=depth - 1)}
                              for event, branch in policy.branches]
    return result


def question_priority(state, when, documents, receipts, evaluate, solve_until):
    search = _Search(state, when, documents, receipts, evaluate, solve_until)
    ids, used, known = search.observed()
    base = {"loss_unit": search.study.loss_unit, "horizon": search.study.horizon, "observed": known,
            "next_action": None, "alternatives": [], "policy": None}
    if not ids:
        return {**base, "status": "needs_confirmation", "reason": "observations_conflict_with_question_outcomes"}, []

    baseline, alternatives = search.compare(ids, frozenset(used))
    weighted = bool(search.probabilities)
    best = _best(alternatives)
    if weighted:
        alternatives.sort(key=lambda policy: policy.upper)
    confirmed = weighted and best.exact
    baseline_value = baseline.upper if weighted and baseline.exact else None
    rows = []
    for policy in alternatives:
        row = _details(policy, weighted, depth=2)
        row["net_value"] = baseline_value - policy.upper if baseline_value is not None and policy.exact else None
        rows.append(row)
    next_action = {key: value for key, value in best.action.items() if key != "options"} if confirmed else None
    follow_up = [{"after": {key: value for key, value in event.items() if key != "reply_windows"},
                  "action": {key: value for key, value in branch.action.items() if key != "options"}}
                 for event, branch in best.branches] if confirmed else []
    reason = "search_limit" if search.limited else "probability_not_established" if not weighted else None
    return {**base, "status": "compared" if confirmed else "conditional" if weighted else "probability_unknown",
            "reason": reason, "evaluations": search.evaluations,
            "next_action": next_action, "follow_up": follow_up, "alternatives": rows, "baseline_loss": baseline_value,
            "policy": _details(best, weighted, depth=len(search.questions) + 2) if best.losses is not None else None}, search.boundaries
