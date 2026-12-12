"""Check references within problem versions and identify affected comparisons."""

from kakudo.project_store import canonical
from kakudo.rfp.store import CaseError
from kakudo.tabular_prediction import dependency_versions

from .contracts import ObservationCheck, PredictionCheck, WorkflowCheck


def active_documents(state):
    return {document.document_version_id for document in state.documents.values()}


def check_sources(state, check):
    if isinstance(check, WorkflowCheck):
        return [state.documents[check.document_id].document_version_id]
    if isinstance(check, PredictionCheck):
        return sorted({state.documents[check.document_id].document_version_id,
                       check.confirmation.document_version_id, *(source.document_version_id for source in check.inputs)})
    return sorted({citation.document_version_id for citation in (check.source, *check.inputs)})


def check_basis(state, check, engine_version):
    documents = check_sources(state, check)
    stale = sorted(set(documents) - active_documents(state))
    conditions = {"check": check.model_dump(mode="json"), "documents": documents,
                  "stale_documents": stale, "engine_version": engine_version}
    if isinstance(check, PredictionCheck):
        conditions["prediction_dependencies"] = dependency_versions()
    _, digest = canonical(conditions)
    return digest, documents, stale


def reusable_executions(state, records, engine_version):
    bases = {key: check_basis(state, check, engine_version)[0] for key, check in state.checks.items()}
    usable = {}
    for execution_id, record in records:
        check_id = record["check_id"]
        if check_id not in usable and bases.get(check_id) == record["basis_sha256"]:
            usable[check_id] = execution_id, record
    return usable


def _check_guards(state, ids, option_id=None):
    for check_id in ids:
        check = state.checks.get(check_id)
        observation = isinstance(check, ObservationCheck) and check.option_id in (None, option_id)
        prediction = isinstance(check, PredictionCheck) and option_id is not None and check.option_id == option_id
        if not (observation or prediction):
            raise CaseError("invalid_required_check", check_id=check_id, option_id=option_id)


def validate_state(store, case_id, state):
    line_counts = {}

    def cite(source):
        if source is None:
            return
        id_ = source.document_version_id
        if id_ not in line_counts:
            line_counts[id_] = store.document_line_count(case_id, id_)
        if source.end_line > line_counts[id_]:
            raise CaseError("invalid_source_line", document_version_id=id_, end_line=source.end_line)

    if state.goal_id is not None and state.goal_id not in state.goals:
        raise CaseError("unknown_goal", goal_id=state.goal_id)
    if state.hypotheses and not any(item.unknown_other for item in state.hypotheses.values()):
        raise CaseError("unknown_other_hypothesis_required")
    for goal in state.goals.values():
        cite(goal.confirmation)
        _check_guards(state, goal.required_checks)
    for hypothesis in state.hypotheses.values():
        for source in hypothesis.citations:
            cite(source)
    for question in state.questions.values():
        cite(question.answer)
    for check in state.checks.values():
        if check.hypothesis_id and check.hypothesis_id not in state.hypotheses:
            raise CaseError("unknown_hypothesis", hypothesis_id=check.hypothesis_id)
        if isinstance(check, (WorkflowCheck, PredictionCheck)):
            if check.document_id not in state.documents:
                raise CaseError("unknown_document", document_id=check.document_id)
        if isinstance(check, (ObservationCheck, PredictionCheck)):
            cite(check.source if isinstance(check, ObservationCheck) else check.confirmation)
            for source in check.inputs:
                cite(source)
            if check.option_id and check.option_id not in state.options:
                raise CaseError("unknown_option", option_id=check.option_id)
    for option in state.options.values():
        _check_guards(state, option.required_checks, option.id)
        unknown = sorted(set(option.hypothesis_ids) - state.hypotheses.keys())
        if unknown:
            raise CaseError("unknown_hypothesis", hypothesis_ids=unknown, option_id=option.id)
        if option.reduction:
            question_id = option.reduction.question_id
            if question_id and question_id not in state.questions:
                raise CaseError("unknown_question", question_id=question_id, option_id=option.id)
            for source in option.reduction.citations:
                cite(source)
    for decision in state.decisions.values():
        cite(decision.citation)


def apply_changes(store, case_id, state, request, documents):
    state.documents.update({document.document_id: document for document in documents})
    for field in ("goals", "hypotheses", "questions", "checks", "options"):
        items = getattr(request, field)
        updates = {item.id: item for item in items}
        if len(updates) != len(items):
            raise CaseError("duplicate_updates", field=field)
        getattr(state, field).update(updates)
    if "goal_id" in request.model_fields_set:
        state.goal_id = request.goal_id

    superseded = {item.supersedes for item in state.decisions.values() if item.supersedes}
    for decision in request.decisions:
        if decision.id in state.decisions:
            raise CaseError("decision_id_already_recorded", decision_id=decision.id)
        if decision.supersedes:
            if decision.supersedes in superseded or decision.supersedes not in state.decisions:
                raise CaseError("invalid_replaced_decision", decision_id=decision.supersedes)
            superseded.add(decision.supersedes)
        state.decisions[decision.id] = decision
    validate_state(store, case_id, state)


def validate_new_decisions(store, case_id, state, decisions, executions, engine_version):
    if not decisions:
        return
    documents = active_documents(state)
    for decision in decisions:
        source_id = decision.citation.document_version_id
        if source_id not in documents:
            raise CaseError("decision_source_replaced", status="conflict", decision_id=decision.id,
                            document_version_id=source_id)
        comparison = store.record(case_id, decision.comparison_id, store.kind("proposal"))
        basis, _, _ = comparison_basis(state, comparison["selection"], executions, engine_version)
        if basis != comparison["basis_sha256"]:
            raise CaseError("comparison_requires_refresh", status="conflict", decision_id=decision.id,
                            comparison_id=decision.comparison_id)
        if decision.option_id:
            options = {row["option_id"]: row for row in comparison["result"]["data"]["options"]}
            if decision.option_id not in options:
                raise CaseError("decision_option_not_compared", option_id=decision.option_id)
            if options[decision.option_id]["status"] != "eligible_for_trial":
                raise CaseError("decision_option_not_eligible", option_id=decision.option_id)


def comparison_inputs(state, selection):
    goal = state.goals.get(selection["goal_id"] or state.goal_id)
    ids = selection["option_ids"]
    if ids is None:
        options = {key: item for key, item in state.options.items() if not item.withdrawn}
    else:
        options = {key: state.options[key] for key in ids if key in state.options}
    return goal, dict(sorted(options.items()))


def comparison_basis(state, selection, executions, engine_version):
    goal, options = comparison_inputs(state, selection)
    check_ids = {selection["workflow_check_id"]}
    citations = []
    hypotheses = set()
    questions = set()
    if goal:
        check_ids.update(goal.required_checks)
        if goal.confirmation:
            citations.append(goal.confirmation)
    for option in options.values():
        check_ids.update(option.required_checks)
        hypotheses.update(option.hypothesis_ids)
        if option.reduction:
            citations.extend(option.reduction.citations)
            if option.reduction.question_id:
                questions.add(option.reduction.question_id)
    for key in hypotheses:
        citations.extend(state.hypotheses[key].citations)
    for key in questions:
        if state.questions[key].answer:
            citations.append(state.questions[key].answer)
    runs = {id_: executions[id_][0] for id_ in sorted(check_ids) if id_ in executions}
    documents = sorted({citation.document_version_id for citation in citations})
    conditions = {
        "selection": selection, "active_goal_id": state.goal_id, "engine_version": engine_version,
        "goal": goal.model_dump(mode="json") if goal else None,
        "options": {key: item.model_dump(mode="json") for key, item in options.items()},
        "hypotheses": {key: state.hypotheses[key].model_dump(mode="json") for key in hypotheses},
        "questions": {key: state.questions[key].model_dump(mode="json") for key in questions},
        "checks": {key: check_basis(state, state.checks[key], engine_version)[0]
                   for key in sorted(check_ids) if key in state.checks},
        "stale_documents": sorted(set(documents) - active_documents(state)),
        "executions": runs,
    }
    _, digest = canonical(conditions)
    return digest, runs, documents
