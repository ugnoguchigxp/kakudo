"""Execute checks using a versioned source and a registered calculation."""

import operator

from kakudo.rfp.evidence import cited_value

from .contracts import WorkflowCheck
from .workflow import WorkflowInputError, measure_workflow

RELATIONS = {"eq": operator.eq, "lt": operator.lt, "le": operator.le, "gt": operator.gt, "ge": operator.ge}


def _missing(*issues: dict) -> dict:
    return {"status": "needs_input", "verdict": "needs_input", "data": None, "missingInputs": list(issues)}


def _value_matches_unit(value, unit):
    if unit == "boolean":
        return type(value) is bool
    if unit == "cases" and type(value) is not int:
        return False
    return type(value) in (int, float) and 0 <= value <= 10**15


def _observe(check, fetch_document):
    try:
        observation = cited_value(fetch_document, check.source, check.pointer)
    except (IndexError, KeyError, TypeError, ValueError, RecursionError):
        return _missing({"field": "source", "reason": "observation_value_unreadable",
                         "document_version_id": check.source.document_version_id})
    if (not isinstance(observation, dict) or observation.get("unit") != check.unit
            or not _value_matches_unit(observation.get("value"), check.unit)):
        return _missing({"field": "source", "reason": "observation_value_or_unit_mismatch",
                         "document_version_id": check.source.document_version_id, "expected_unit": check.unit})
    value = observation["value"]
    passed = RELATIONS[check.relation](value, check.target)
    return {"status": "complete", "verdict": "verified" if passed else "failed", "missingInputs": [],
            "data": {"value": value, "unit": check.unit, "relation": check.relation, "target": check.target,
                     "method": check.method, "source": check.source.model_dump(mode="json"),
                     "inputs": [item.model_dump(mode="json") for item in check.inputs]}}


def run_check(check, document_ids, stale, fetch_document) -> dict:
    if stale:
        return _missing(*({"field": "source", "reason": "source_replaced", "document_version_id": id_}
                         for id_ in stale))
    if isinstance(check, WorkflowCheck):
        try:
            data = measure_workflow(fetch_document(document_ids[0])["text"], check)
        except WorkflowInputError as error:
            return _missing(error.details)
        status = "partial" if data["summary"]["diagnostic_counts"] else "complete"
        return {"status": status, "verdict": "measured", "data": data, "missingInputs": []}
    return _observe(check, fetch_document)
