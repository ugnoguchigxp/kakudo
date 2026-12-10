"""Attach PoC judgments and sourced outcomes to the existing case history."""

from datetime import datetime

from .case import active_documents
from .evidence import cited_measurement, cited_value, measurement_number
from .store import CaseError


def _source(store, case_id, active, citation, when):
    record = store.record(case_id, citation.document_version_id, "rfp_document")
    if (citation.document_version_id not in active or citation.end_line > record["line_count"]
            or datetime.fromisoformat(record["available_at"]) > when):
        raise CaseError("invalid_poc_source", document_version_id=citation.document_version_id)
    return record


def _source_value(record, citation, pointer, read=cited_value):
    try:
        return read(lambda _: record, citation, pointer)
    except (IndexError, KeyError, TypeError, ValueError, RecursionError) as error:
        raise CaseError("poc_source_value_unreadable", document_version_id=citation.document_version_id) from error


def _matches_number(actual, expected):
    return type(actual) in (int, float) and actual == expected


def production_source_matches(fetch_document, observation):
    try:
        value = cited_measurement(fetch_document, observation.citation, observation.pointer)
    except (IndexError, KeyError, TypeError, ValueError, RecursionError):
        return False
    return _matches_measurement(value, observation)


def _matches_measurement(value, observation):
    return _matches_number(measurement_number(value, observation.criterion.unit), observation.value)


def _execution(store, case_id, execution_id, when):
    execution = store.record(case_id, execution_id, "rfp_execution")
    if datetime.fromisoformat(execution["recorded_at"]) > when:
        raise CaseError("poc_execution_not_available", execution_id=execution_id)
    return execution


def _proposal_execution(store, case_id, proposal, execution_id, option_id, when):
    execution = _execution(store, case_id, execution_id, when)
    if execution_id not in proposal["executions"].values() or execution["option_id"] != option_id:
        raise CaseError("poc_execution_outside_proposal", execution_id=execution_id)
    return execution


def _record_timing(store, case_id, state, active, timing, when):
    _execution(store, case_id, timing.execution_id, when)
    source = _source(store, case_id, active, timing.citation, when)
    measured = _source_value(source, timing.citation, timing.pointer)
    for field in ("work_seconds", "wait_seconds"):
        duration = getattr(timing, field)
        if duration is not None and (not isinstance(measured, dict) or not _matches_number(measured.get(field), duration)):
            raise CaseError("poc_timing_source_mismatch", field=field, execution_id=timing.execution_id)
    state.poc_timings[timing.execution_id] = timing


def _record_decision(store, case_id, state, active, decision, when):
    proposal = store.record(case_id, decision.proposal_id, "rfp_proposal")
    recorded = datetime.fromisoformat(proposal.get("recorded_at", proposal["as_of"]))
    if not recorded <= decision.decided_at <= when:
        raise CaseError("invalid_poc_decision_time", proposal_id=decision.proposal_id)
    if not any(option["id"] == decision.option_id for option in proposal["options"]):
        raise CaseError("decision_option_not_in_proposal", option_id=decision.option_id)
    if decision.status == "adopted":
        adoption = state.adoptions.get(decision.proposal_id)
        if adoption is None or (adoption.option_id, adoption.decided_at) != (decision.option_id, decision.decided_at):
            raise CaseError("poc_decision_requires_matching_adoption", proposal_id=decision.proposal_id)
    previous = state.poc_decisions.get(decision.id)
    if previous and (previous.proposal_id, previous.option_id, previous.decided_at) != (
        decision.proposal_id, decision.option_id, decision.decided_at
    ):
        raise CaseError("poc_decision_identity_changed", id=decision.id)
    if len(set(decision.execution_ids)) != len(decision.execution_ids):
        raise CaseError("duplicate_poc_execution_reference", id=decision.id)
    for execution_id in decision.execution_ids:
        _proposal_execution(store, case_id, proposal, execution_id, decision.option_id, decision.decided_at)
    _source(store, case_id, active, decision.citation, when)
    state.poc_decisions[decision.id] = decision


def _record_production(store, case_id, state, active, observation, when):
    adoption = state.adoptions.get(observation.proposal_id)
    if adoption is None:
        raise CaseError("production_requires_adoption", proposal_id=observation.proposal_id)
    if (not adoption.decided_at <= observation.observed_at <= when
            or observation.period_start is not None and observation.period_start < adoption.decided_at):
        raise CaseError("invalid_production_observation_time", id=observation.id)
    proposal = store.record(case_id, observation.proposal_id, "rfp_proposal")
    execution = _proposal_execution(store, case_id, proposal, observation.execution_id, adoption.option_id,
                                    adoption.decided_at)
    _, version = store.version(case_id, execution["case_version_id"])
    check = version.checks[execution["check_id"]]
    if not check.poc or not check.poc.criterion or check.poc.criterion.metric != observation.criterion.metric:
        raise CaseError("production_metric_not_in_check", execution_id=observation.execution_id)
    delivery = state.actuals.get(observation.proposal_id)
    if delivery and delivery.kind != observation.kind:
        raise CaseError("production_kind_mismatch", proposal_id=observation.proposal_id)
    previous = state.production_observations.get(observation.id)
    if previous and ((previous.proposal_id, previous.execution_id, previous.kind) != (
        observation.proposal_id, observation.execution_id, observation.kind
    ) or observation.observed_at < previous.observed_at):
        raise CaseError("production_observation_identity_changed", id=observation.id)
    if observation.status == "withdrawn" and previous is None:
        raise CaseError("production_observation_not_found", id=observation.id)
    source = _source(store, case_id, active, observation.citation, when)
    if observation.status == "observed":
        measured = _source_value(source, observation.citation, observation.pointer, cited_measurement)
        if not _matches_measurement(measured, observation):
            raise CaseError("production_value_source_mismatch", id=observation.id)
    state.production_observations[observation.id] = observation


def record_poc(store, case_id, state, request, when):
    active = active_documents(state)
    for records, key, save in (
        (request.poc_timings, "execution_id", _record_timing),
        (request.poc_decisions, "id", _record_decision),
        (request.production_observations, "id", _record_production),
    ):
        if len({getattr(record, key) for record in records}) != len(records):
            raise CaseError("duplicate_case_entry")
        for record in records:
            save(store, case_id, state, active, record, when)
    delivery_kinds = {actual.proposal_id: actual.kind for actual in request.actuals}
    for observation in state.production_observations.values():
        if (observation.status == "observed" and observation.citation.document_version_id in active
                and delivery_kinds.get(observation.proposal_id, observation.kind) != observation.kind):
            raise CaseError("production_kind_mismatch", proposal_id=observation.proposal_id)
