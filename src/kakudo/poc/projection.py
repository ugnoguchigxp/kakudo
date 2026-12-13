"""Project immutable case records into compact search and reporting data."""

import json

from kakudo.integration.adoption import VIRTUAL_RESULT_FIELDS
from kakudo.rfp.case import check_citations
from kakudo.rfp.contracts import CaseState, Citation
from kakudo.rfp.evidence import cited_measurement
from kakudo.rfp.poc_records import production_source_matches


def project_version(payload, fetch_document):
    state = CaseState.model_validate_json(json.dumps(payload["state"], ensure_ascii=False))
    checks = {}
    for check in state.checks.values():
        hypothesis = state.ledger[check.hypothesis_id]
        requirements = [state.requirements[key] for key in check.requirement_ids]
        citations = [citation for requirement in requirements for citation in requirement.citations]
        citations.extend(check_citations(check))
        if hypothesis.citation:
            citations.append(hypothesis.citation)
        engine = check.engine
        checks[check.id] = {
            "check_id": check.id,
            "hypothesis_id": check.hypothesis_id,
            "hypothesis": hypothesis.statement,
            "option_id": check.option_id,
            "option": state.options[check.option_id].label,
            "requirements": [{"id": row.id, "statement": row.statement} for row in requirements],
            "operation": engine.operation,
            "purpose": check.purpose,
            "valid_until": check.valid_until.model_dump(mode="json") if check.valid_until else None,
            "context": check.poc.model_dump(mode="json") if check.poc else {},
            "citations": _citations(citations),
        }
    return {
        "checks": checks,
        "inherited_executions": payload.get("inherited_execution_ids", []),
        "active_documents": sorted(doc.document_version_id for doc in state.documents.values()),
        "adoptions": _dump_records(state.adoptions),
        "actuals": _dump_records(state.actuals),
        "timings": _dump_records(state.poc_timings),
        "decisions": _dump_records(state.poc_decisions),
        "production": {key: {**item.model_dump(mode="json"), "source_verified": (
            item.status == "observed" and production_source_matches(fetch_document, item)
        )} for key, item in state.production_observations.items()},
    }


def _citations(citations):
    unique = {(item.document_version_id, item.start_line, item.end_line): item for item in citations}
    return [item.model_dump(mode="json") for item in unique.values()]


def _dump_records(records):
    return {key: item.model_dump(mode="json") for key, item in records.items()}


EVIDENCE_KINDS = {
    "constraint": "calculation",
    "slo": "calculation",
    "effort": "calculation",
    "design": "simulation",
    "virtual_if": "simulation",
    "observation": "observation",
    "test_plan": "plan",
}


def _condition(name, value, unit):
    return {"name": name, "value": value, "unit": unit}


def _input_conditions(operation, inputs):
    if not inputs:
        return []
    if operation == "slo":
        values = inputs["input"]
        return [_condition(key, values[key], unit) for key, unit in (
            ("arrivalRps", "requests/s"), ("serviceMs", "ms"), ("workers", "workers"), ("targetMs", "ms"),
        ) if key in values]
    if operation == "constraint":
        problem = inputs["problem"]
        units = {row["id"]: row["unit"] for row in problem["variables"]}
        fixed = [_condition(row["id"], row["min"], row["unit"])
                 for row in problem["variables"] if row["min"] == row["max"]]
        bounds = []
        for requirement in problem["requirements"]:
            bound = requirement.get("bound")
            if bound is not None and requirement["class"] == "hard":
                condition = _condition(f"requirements.{requirement['id']}", bound["value"], units[bound["variable"]])
                bounds.append({**condition, "operator": bound["operator"]})
        return [*fixed, *bounds]
    return []


RESULT_FIELDS = {
    "constraint": ("status", "proof", "conflicts", "assignments"),
    "slo": ("status", "p95Ms", "sloLimitRps"),
    "effort": ("completionCalendarDays", "acceptedPersonDays"),
    "design": ("adoption", "business_checks"),
    "virtual_if": VIRTUAL_RESULT_FIELDS,
    "observation": ("observed", "expected", "passed", "observed_at"),
    "test_plan": ("projectName", "plannedTime"),
}


def _measurement_payload(value):
    if type(value) in (int, float):
        return value
    if not isinstance(value, dict) or "unit" not in value or type(value.get("value")) not in (int, float):
        return None
    unit = value["unit"]
    return {"value": value["value"], "unit": unit if isinstance(unit, str) and len(unit) <= 160 else None}


def _measurements(observed):
    measurement = _measurement_payload(observed)
    if measurement is not None or not isinstance(observed, dict):
        return measurement
    return {key: value for key, item in observed.items()
            if len(key) <= 80 and (value := _measurement_payload(item)) is not None}


def _observation_measurements(result, inputs, fetch_document):
    observed = result.get("observed")
    pointer = (inputs or {}).get("observed_pointer", "")
    if type(observed) in (int, float) and pointer.endswith("/value"):
        try:
            observed = cited_measurement(fetch_document, Citation.model_validate(inputs["citation"]), pointer)
        except (IndexError, KeyError, TypeError, ValueError, RecursionError):
            return None
    return _measurements(observed)


def project_execution(payload, fetch_document):
    operation = payload["operation"]
    result = payload.get("data") or {}
    # Keep a compact representation of the result. Full observations and logs remain in the case.
    preview = {key: result[key] for key in RESULT_FIELDS.get(operation, ()) if key in result}
    summary = json.dumps(preview, ensure_ascii=False, separators=(",", ":"))
    measured = _observation_measurements(result, payload["inputs"], fetch_document) if operation == "observation" else None
    return {
        **{key: payload[key] for key in ("case_version_id", "check_id", "option_id", "operation",
                                        "purpose", "engine_version", "basis_sha256", "verdict", "documents")},
        "kind": EVIDENCE_KINDS.get(operation),
        "conditions": _input_conditions(operation, payload["inputs"]),
        "measured": measured,
        "result": summary if len(summary) <= 600 else summary[:597] + "…",
    }


def project_proposal(payload, _fetch_document):
    options = []
    for option in payload["options"]:
        evidence = {}
        for requirement in option["requirements"]:
            for proof in requirement["evidence"]:
                if proof["adoption_basis"]:
                    evidence.setdefault(proof["execution_id"], []).append(requirement["id"])
        estimates = (option.get("schedule_quote") or {}).get("estimates", [])
        options.append({"id": option["id"], "status": option["status"], "evidence": evidence,
                        "estimates": [item["execution_id"] for item in estimates]})
    return {"case_version_id": payload["case_version_id"], "as_of": payload["as_of"],
            "promotion": payload.get("promotion"), "executions": list(payload["executions"].values()),
            "options": options}


PROJECTIONS = {
    "rfp_case_version": project_version,
    "rfp_execution": project_execution,
    "rfp_proposal": project_proposal,
}
