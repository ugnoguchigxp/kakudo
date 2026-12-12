"""Validate the case graph and identify the exact inputs of each check."""

from collections import deque
from datetime import datetime
from graphlib import CycleError, TopologicalSorter
from math import isclose

from kakudo.project_store import canonical

from .contracts import (
    CaseState, Check, Citation, ConstraintCheck, Deadline, DesignCheck, DocumentRef, LedgerItem,
    ObservationCheck, QuestionPlan, Receipt, RecordedProgress, Step, Study, UpdateCase, VirtualCheck,
)
from .evidence import clause_key, clause_spans, contains, overlaps, scope_basis, scope_sources
from .store import CaseError, CaseStore


def within(when: datetime, deadline: Deadline) -> bool:
    return when <= deadline.at if deadline.inclusive else when < deadline.at


def _unique(items, key):
    result = {key(item): item for item in items}
    if len(result) != len(items):
        raise CaseError("duplicate_case_entry")
    return result


def _require(ids, collection, location: str):
    missing = set(ids) - collection.keys()
    if missing:
        raise CaseError("unknown_case_reference", field=location, ids=sorted(missing))


def _graph(graph: dict[str, list[str]], location: str):
    for links in graph.values():
        _require(links, graph, location)
    try:
        return tuple(TopologicalSorter(graph).static_order())
    except CycleError as error:
        raise CaseError("cyclic_case_dependencies", field=location) from error


def step_order(state: CaseState, step_ids: list[str]) -> tuple[str, ...]:
    return _graph({step_id: state.steps[step_id].after for step_id in step_ids}, "steps")


def step_basis(step: Step) -> str:
    return canonical(step.model_dump(mode="json"))[1]


def check_citations(check: Check):
    if check.valid_until:
        yield check.valid_until.citation
    if isinstance(check.engine, DesignCheck):
        yield from (expectation.citation for expectation in check.engine.expectations)
    elif isinstance(check.engine, (ObservationCheck, VirtualCheck)):
        yield check.engine.citation
        if isinstance(check.engine, ObservationCheck) and check.engine.expected_source:
            yield check.engine.expected_source


def _citations(state: CaseState):
    if state.scope_review:
        yield state.scope_review.citation
        yield from (item.source for item in state.scope_review.exclusions)
    for requirement in state.requirements.values():
        yield from requirement.citations
    for item in state.ledger.values():
        if item.citation:
            yield item.citation
    for option in state.options.values():
        if option.decide_by:
            yield option.decide_by.citation
        if option.cost_basis:
            yield option.cost_basis.citation
    for step in state.steps.values():
        if step.complete_by:
            yield step.complete_by.citation
    yield from (progress.citation for progress in state.progress.values())
    yield from (adoption.citation for adoption in state.adoptions.values())
    for actual in state.actuals.values():
        yield actual.citation
        yield from (wait.citation for wait in actual.waits)
    for window in state.windows.values():
        yield window.book_by.citation
        yield window.use_by.citation
    for receipt in state.receipts.values():
        yield receipt.citation
        yield receipt.use_by.citation
    for check in state.checks.values():
        yield from check_citations(check)
    if state.study:
        yield from (item.probability_basis for item in state.study.outcomes if item.probability_basis)
        yield from (item.switch_by.citation for item in state.study.paths if item.switch_by)
        if state.study.probability_axis and state.study.probability_axis.citation:
            yield state.study.probability_axis.citation
        if state.study.loss_basis:
            yield state.study.loss_basis
        if state.study.question_plan:
            yield from (question.citation for question in state.study.question_plan.questions)


def _ledger_ids(check: Check) -> list[str]:
    ids = [check.hypothesis_id, *check.depends_on, *(binding.ledger_id for binding in check.bindings)]
    if isinstance(check.engine, ConstraintCheck):
        ids.extend(item.ledger_id for item in check.engine.problem.requirements if item.ledger_id)
    return ids


def _receipt(receipt: Receipt, state: CaseState, when: datetime):
    _require([receipt.window_id], state.windows, "receipt.window_id")
    window = state.windows[receipt.window_id]
    extends_window = (receipt.use_by.at, receipt.use_by.inclusive) > (window.use_by.at, window.use_by.inclusive)
    if (receipt.secured_at > when or not within(receipt.secured_at, window.book_by)
            or not within(receipt.secured_at, receipt.use_by) or extends_window):
        raise CaseError("invalid_reservation_receipt", window_id=receipt.window_id)


def _validate_source_clauses(store: CaseStore, case_id: str, state: CaseState):
    cached = {}

    def validate(references, citations):
        for ref in references:
            version = ref.document_version_id
            if not any(cite.document_version_id == version and cite.start_line <= ref.line <= cite.end_line
                       for cite in citations):
                raise CaseError("clause_outside_citation", clause=ref.model_dump(mode="json"))
            if version not in cached:
                cached[version] = store.record(case_id, version, "rfp_document")["text"].split("\n")
            if ref.part > len(clause_spans(cached[version][ref.line - 1])):
                raise CaseError("unknown_source_clause", clause=ref.model_dump(mode="json"))

    for requirement in state.requirements.values():
        keys = [clause_key(ref)[:2] for ref in requirement.source_clauses]
        if len(keys) != len(set(keys)):
            raise CaseError("same_line_clauses_require_separate_requirements", requirement_id=requirement.id)
        validate(requirement.source_clauses, requirement.citations)
    if state.scope_review:
        for exclusion in state.scope_review.exclusions:
            validate(exclusion.source_clauses, [exclusion.source])


def _claim_observation_clauses(state, check, claimed):
    engine = check.engine
    if check.purpose != "verify" or engine.expected_source is None:
        return
    observed = engine.citation
    comparison = (check.option_id, observed.document_version_id, observed.start_line, observed.end_line,
                  engine.observed_pointer)
    for requirement_id in check.requirement_ids:
        for ref in state.requirements[requirement_id].source_clauses:
            key = comparison + clause_key(ref)[:2]
            part, owner = claimed.setdefault(key, (ref.part, requirement_id))
            if part != ref.part:
                raise CaseError("observation_reused_for_distinct_clauses", check_id=check.id,
                                requirement_ids=[owner, requirement_id])


def validate_state(store: CaseStore, case_id: str, state: CaseState, when: datetime, new_receipts: list[Receipt]):
    documents = {doc.document_version_id: doc.line_count for doc in state.documents.values()}
    for reference in _citations(state):
        version_id = reference.document_version_id
        if version_id not in documents:
            documents[version_id] = store.document_line_count(case_id, version_id)
        if reference.end_line > documents[version_id]:
            raise CaseError("invalid_citation", document_version_id=version_id)
    _validate_source_clauses(store, case_id, state)

    _graph({id_: [*item.depends_on, *([item.resolved_by] if item.resolved_by else [])]
            for id_, item in state.ledger.items()}, "ledger")
    _graph({id_: step.after for id_, step in state.steps.items()}, "steps")
    for requirement in state.requirements.values():
        _require(requirement.option_ids, state.options, "requirement.option_ids")
    for option in state.options.values():
        _require(option.steps, state.steps, "option.steps")
        _require(option.approval_ids, state.ledger, "option.approval_ids")
        step_order(state, option.steps)
    for step in state.steps.values():
        _require(step.approval_ids, state.ledger, "step.approval_ids")
        if step.window_id:
            _require([step.window_id], state.windows, "step.window_id")
    for receipt in new_receipts:
        _receipt(receipt, state, when)

    observed_clauses = {}
    for check in state.checks.values():
        _require([check.option_id], state.options, "check.option_id")
        _require(_ledger_ids(check), state.ledger, "check.ledger")
        _require(check.requirement_ids, state.requirements, "check.requirement_ids")
        for id_ in check.requirement_ids:
            requirement = state.requirements[id_]
            if (requirement.evidence != check.engine.operation
                    or requirement.option_ids and check.option_id not in requirement.option_ids):
                raise CaseError("check_outside_requirement_scope", check_id=check.id, requirement_id=id_)
        if state.ledger[check.hypothesis_id].kind != "hypothesis":
            raise CaseError("check_requires_hypothesis", check_id=check.id)
        if isinstance(check.engine, ConstraintCheck):
            _require(check.requirement_ids, {item.id: item for item in check.engine.problem.requirements},
                     "constraint.problem.requirements")
        elif isinstance(check.engine, DesignCheck):
            for ref in check.engine.files:
                if ref.document_version_id not in documents:
                    documents[ref.document_version_id] = store.document_line_count(case_id, ref.document_version_id)
            for expectation in check.engine.expectations:
                _require(expectation.requirement_ids, dict.fromkeys(check.requirement_ids), "design.expectations")
        elif isinstance(check.engine, ObservationCheck):
            engine = check.engine
            if engine.observed_at > when:
                raise CaseError("observation_in_future", check_id=check.id)
            if engine.expected_source is not None and (
                overlaps(engine.citation, engine.expected_source)
                or any(not any(contains(source, engine.expected_source) for source in state.requirements[id_].citations)
                       for id_ in check.requirement_ids)
            ):
                raise CaseError("observation_expectation_outside_acceptance_criterion", check_id=check.id)
            _claim_observation_clauses(state, check, observed_clauses)
    if state.study:
        _validate_study(state, state.study)


def _validate_study(state: CaseState, study: Study):
    outcomes = _unique(study.outcomes, lambda item: item.id)
    _unique(study.paths, lambda item: item.id)
    probabilities = [item.probability for item in outcomes.values()]
    known = [value for value in probabilities if value is not None]
    if len(known) == len(probabilities) and not isclose(sum(known), 1, abs_tol=1e-9):
        raise CaseError("scenario_probabilities_must_sum_to_one")
    axis = study.probability_axis
    if axis:
        if any(value is not None for value in probabilities):
            raise CaseError("scenario_probabilities_conflict_with_axis")
        for weights in (axis.when_true, axis.when_false):
            _require(weights, outcomes, "study.probability_axis")
            if not isclose(sum(weights.values()), 1, abs_tol=1e-9):
                raise CaseError("scenario_probabilities_must_sum_to_one")
    for path in study.paths:
        if path.decide_now:
            _require([path.decide_now], state.options, "study.decide_now")
            if path.start_steps or path.reserve_windows:
                raise CaseError("immediate_decision_cannot_depend_on_future_work", path_id=path.id)
        if (path.switch_costs and (path.decide_now is None or path.decide_now in path.switch_costs)
                or path.switch_by and not path.switch_costs):
            raise CaseError("invalid_switch_policy", path_id=path.id)
        _require(path.switch_costs, state.options, "study.switch_costs")
        _require(path.start_steps, state.steps, "study.start_steps")
        _require(path.reserve_windows, state.windows, "study.reserve_windows")
        if set(path.reservation_costs) - set(path.reserve_windows) or len(set(path.reserve_windows)) != len(path.reserve_windows):
            raise CaseError("invalid_reservation_attempts", path_id=path.id)
        step_order(state, path.start_steps)
    for outcome in outcomes.values():
        _require(outcome.losses, state.options, "outcome.losses")
        _require(outcome.approvals, state.ledger, "outcome.approvals")
        _require(outcome.reservations, state.windows, "outcome.reservations")
        _require(outcome.resolves, state.ledger, "outcome.resolves")
        if any(state.ledger[id_].kind != "question" for id_ in outcome.resolves):
            raise CaseError("outcome_must_resolve_questions", outcome_id=outcome.id)
        _validate_effects(state, outcome)
    if study.question_plan:
        _validate_questions(state, study.question_plan, outcomes)


def _validate_effects(state, outcome):
    for effects in (outcome.passed_requirements, outcome.failed_requirements):
        _require(effects, state.options, "outcome.option")
        for id_, requirements in effects.items():
            _require(requirements, state.requirements, "outcome.requirement_ids")
            if set(requirements) & set(outcome.passed_requirements.get(id_, ())) & set(outcome.failed_requirements.get(id_, ())):
                raise CaseError("conflicting_outcome", outcome_id=outcome.id)


def _validate_questions(state, plan: QuestionPlan, outcomes):
    questions = _unique(plan.questions, lambda question: question.id)
    for question in questions.values():
        ids = [question.id, *question.resolves]
        _require(ids, state.ledger, "question_plan.questions")
        if len(set(ids)) != len(ids) or any(state.ledger[id_].kind != "question" for id_ in ids):
            raise CaseError("question_plan_requires_distinct_questions", question_id=question.id)
    if set(plan.responses) != outcomes.keys() or any(row.keys() != questions.keys() for row in plan.responses.values()):
        raise CaseError("question_plan_must_cover_outcomes_and_questions")
    definitions = {}
    values = {}
    for row in plan.responses.values():
        for id_, answer in row.items():
            if answer is None:
                continue
            _require(answer.approvals, state.ledger, "question_plan.response.approvals")
            _validate_effects(state, answer)
            for effects in (answer.passed_requirements, answer.failed_requirements):
                for option, requirement_ids in effects.items():
                    if any((items := state.requirements[key].option_ids) and option not in items for key in requirement_ids):
                        raise CaseError("question_plan_effect_outside_option", question_id=id_, option_id=option)
            details = answer.model_dump(exclude={"available_after_seconds", "available_at", "value"})
            scalar = (type(answer.value), answer.value, answer.unit)
            definition = (scalar, details)
            if (definitions.setdefault((id_, answer.id), definition) != definition
                    or values.setdefault((id_, scalar), answer.id) != answer.id):
                raise CaseError("question_plan_ambiguous_response", question_id=id_, response_id=answer.id)


def apply_changes(state: CaseState, request: UpdateCase, documents: list[DocumentRef], answer: DocumentRef | None,
                  when: datetime) -> CaseState:
    for item in request.ledger:
        if item.observed_at is not None and item.observed_at > when:
            raise CaseError("ledger_observation_in_future", ledger_id=item.id)
    updated = state.model_copy(deep=True)
    updated.documents.update(_unique(documents, lambda item: item.document_id))
    for field in ("requirements", "ledger", "checks", "steps", "options", "windows", "receipts"):
        key = (lambda item: item.window_id) if field == "receipts" else (lambda item: item.id)
        getattr(updated, field).update(_unique(getattr(request, field), key))
    for id_, item in _unique(request.progress, lambda item: item.step_id).items():
        _require([id_], updated.steps, "progress.step_id")
        previous = updated.progress.get(id_)
        if item.observed_at > when or previous and item.observed_at < previous.observed_at:
            raise CaseError("invalid_step_progress_observation_time", step_id=id_)
        if item.citation.document_version_id not in active_documents(updated):
            raise CaseError("step_progress_source_replaced", step_id=id_)
        updated.progress[id_] = RecordedProgress(**item.model_dump(), definition_sha256=step_basis(updated.steps[id_]))
    if "study" in request.model_fields_set:
        updated.study = request.study
    if "scope_review" in request.model_fields_set:
        updated.scope_review = request.scope_review
        updated.scope_review_basis = None
        if request.scope_review:
            sources = set(scope_sources(updated))
            if (request.scope_review.citation.document_version_id in sources
                    or request.scope_review.citation.document_version_id not in active_documents(updated)
                    or any(item.source.document_version_id not in sources for item in request.scope_review.exclusions)):
                raise CaseError("invalid_scope_review_sources")
            updated.scope_review_basis = scope_basis(updated)
    if answer:
        supplied = request.answer
        assert supplied is not None  # an imported answer document exists only when the request carries an answer
        if supplied.observed_at > when:
            raise CaseError("answer_in_future")
        if supplied.fact.id in updated.ledger:
            raise CaseError("answer_requires_new_fact_id", id=supplied.fact.id)
        _require(supplied.resolves, updated.ledger, "answer.resolves")
        fact = LedgerItem(id=supplied.fact.id, kind="fact", statement=answer.label, value=supplied.fact.value,
                          unit=supplied.fact.unit, observed_at=supplied.observed_at,
                          citation=Citation(document_version_id=answer.document_version_id, **supplied.citation.model_dump()))
        updated.documents[answer.document_id] = answer
        updated.ledger[fact.id] = fact
        for target in supplied.resolves:
            if updated.ledger[target].kind == "decision":
                raise CaseError("answer_cannot_replace_decision", id=target)
            updated.ledger[target] = updated.ledger[target].model_copy(update={"resolved_by": fact.id})
    return updated


def ledger_value(state: CaseState, id_: str) -> LedgerItem:
    item = state.ledger[id_]
    while item.resolved_by:
        item = state.ledger[item.resolved_by]
    return item


def fact_available(entry: LedgerItem, when: datetime, documents: set[str] | None = None) -> bool:
    return (entry.kind == "fact" and (entry.observed_at is None or entry.observed_at <= when)
            and (documents is None or entry.citation is not None and entry.citation.document_version_id in documents))


def unconfirmed_dependencies(state: CaseState, ids: list[str], when: datetime, documents: set[str] | None = None) -> list[str]:
    pending = deque(ids)
    seen = set()
    unconfirmed = []
    while pending:
        id_ = pending.popleft()
        entry = ledger_value(state, id_)
        if entry.id in seen:
            continue
        seen.add(entry.id)
        if not fact_available(entry, when, documents):
            unconfirmed.append(id_)
        pending.extend(entry.depends_on)
    return unconfirmed


def active_documents(state: CaseState) -> set[str]:
    return {doc.document_version_id for doc in state.documents.values()}


def check_basis(state: CaseState, check: Check, engine_version: str) -> tuple[str, list[str], list[str]]:
    """Include initial questions, newly resolved facts, and all applicable document versions."""
    ledger = {}
    pending = _ledger_ids(check)
    while pending:
        id_ = pending.pop()
        if id_ not in ledger:
            item = state.ledger[id_]
            ledger[id_] = item.model_dump(mode="json")
            pending.extend(item.depends_on)
            if item.resolved_by:
                pending.append(item.resolved_by)
    requirements = {id_: state.requirements[id_].model_dump(mode="json") for id_ in check.requirement_ids}
    documents = {cite.document_version_id for cite in check_citations(check)}
    documents.update(item["citation"]["document_version_id"] for item in ledger.values() if item["citation"])
    for id_ in check.requirement_ids:
        documents.update(cite.document_version_id for cite in state.requirements[id_].citations)
    if isinstance(check.engine, DesignCheck):
        documents.update(item.document_version_id for item in check.engine.files)
    stale = sorted(documents - active_documents(state))
    _, digest = canonical({"check": check.model_dump(mode="json", by_alias=True), "ledger": ledger,
                           "requirements": requirements, "stale_documents": stale, "engine_version": engine_version})
    return digest, sorted(documents), stale
