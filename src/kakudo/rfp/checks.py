"""Prepare verified inputs and execute the existing Kakudo engines."""

from dataclasses import dataclass
from datetime import datetime
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, overload

from pydantic import TypeAdapter, ValidationError

from kakudo.constraint_repair import diagnose
from kakudo.design import run_design
from kakudo.design_report import build_report
from kakudo.integration.adoption import decision
from kakudo.integration.simulator import IntegrationExecutor, VirtualSystemA, VirtualSystemB

from .case import check_basis, fact_available, ledger_value, unconfirmed_dependencies, within
from .contracts import CaseState, Check, ConstraintCheck, DesignCheck, Engine, ObservationCheck, SloCheck, VirtualCheck
from .evidence import cited_value
from .store import CaseError

ENGINE = TypeAdapter(Engine)
SLO_UNITS = {
    "input.arrivalRps": {"rps", "req/s", "requests/s", "回/秒", "件/秒"},
    "input.workers": {"worker", "workers", "台", "人", "並列"},
    "input.serviceMs": {"ms", "ミリ秒"},
    "input.targetMs": {"ms", "ミリ秒"},
}


@dataclass(frozen=True)
class PreparedCheck:
    basis: str
    document_ids: list[str]
    engine: Engine | None
    assumptions: list[str]
    missing: list[dict]


@overload
def _index(container: list[Any] | tuple[Any, ...], segment: str) -> int: ...
@overload
def _index(container: object, segment: str) -> int | str: ...
def _index(container, segment: str):
    if isinstance(container, (list, tuple)):
        index = int(segment)
        if index < 0 or str(index) != segment:
            raise ValueError("list indexes must be nonnegative decimal integers")
        return index
    return segment


def _bind(payload: dict, field: str, value):
    parts = field.split(".")
    parent = payload
    try:
        for part in parts[:-1]:
            parent = parent[_index(parent, part)]
        key = _index(parent, parts[-1])
        previous = parent[key]
        if isinstance(previous, (dict, list)):
            raise TypeError("binding replaces a scalar field")
        parent[key] = value
    except (IndexError, KeyError, TypeError, ValueError) as error:
        raise CaseError("invalid_input_binding", field=field) from error


def _bound_index(field: str) -> int | None:
    parts = field.split(".")
    if len(parts) == 5 and parts[:2] == ["problem", "requirements"] and parts[3:] == ["bound", "value"]:
        try:
            return _index([], parts[2])
        except ValueError:
            pass
    return None


def _valid_engine_unit(check: Check, field: str, unit: str | None) -> bool:
    if isinstance(check.engine, SloCheck):
        return (unit or "").casefold() in SLO_UNITS.get(field, ())
    if not isinstance(check.engine, ConstraintCheck):
        return True
    problem = check.engine.problem
    index = _bound_index(field)
    if index is not None:
        bound = problem.requirements[index].bound if index < len(problem.requirements) else None
        if bound is None:
            raise CaseError("invalid_input_binding", field=field)
        return unit == problem.variable(bound.variable).unit
    parts = field.split(".")
    if len(parts) == 4 and parts[:2] == ["problem", "variables"] and parts[3] in ("min", "max"):
        try:
            variable = problem.variables[_index(problem.variables, parts[2])]
        except (IndexError, ValueError) as error:
            raise CaseError("invalid_input_binding", field=field) from error
        return unit == variable.unit
    return True


def _constraint_assumptions(check: Check, state: CaseState, payload: dict, bound_sources: dict, when: datetime) -> list[str]:
    if not isinstance(check.engine, ConstraintCheck):
        return []
    assumptions = []
    units = {item.id: item.unit for item in check.engine.problem.variables}
    for index, requirement in enumerate(payload["problem"]["requirements"]):
        if requirement["ledger_id"] is None:
            continue
        binding = bound_sources.get(f"problem.requirements.{index}.bound.value")
        resolved = binding or ledger_value(state, requirement["ledger_id"])
        bound = requirement["bound"]
        confirmed = fact_available(resolved, when) and not unconfirmed_dependencies(state, resolved.depends_on, when)
        measured_bound = (confirmed and bound and type(resolved.value) is int
                          and resolved.value == bound["value"] and resolved.unit == units.get(bound["variable"]))
        if requirement["class"] == "unconfirmed" and measured_bound:
            requirement.update({"class": "hard", "relax": None, "remove_cost": None})
        elif (requirement["class"] == "unconfirmed" or not confirmed or resolved.value is False
              or bound and type(resolved.value) is int and not measured_bound):
            assumptions.append(requirement["ledger_id"])
    return assumptions


def prepare(state: CaseState, check: Check, when: datetime, engine_version: str) -> PreparedCheck:
    basis, documents, stale = check_basis(state, check, engine_version)
    try:
        check.validate_bindings()
    except ValueError as error:
        return PreparedCheck(basis, documents, None, [],
                             [{"field": check.id, "reason": "invalid_input_binding", "detail": str(error)}])
    missing = [{"field": id_, "reason": "document_replaced"} for id_ in stale]
    if check.valid_until and not within(when, check.valid_until):
        missing.append({"field": check.id, "reason": "check_evidence_expired"})
    assumed = []
    bound_sources = {}
    payload = check.engine.model_dump(mode="json", by_alias=True)
    for binding in check.bindings:
        entry = ledger_value(state, binding.ledger_id)
        if entry.value is None or entry.kind not in ("fact", "estimate") or entry.observed_at and entry.observed_at > when:
            missing.append({"field": binding.field, "reason": "unresolved_input", "ledger_id": binding.ledger_id})
        elif binding.unit != entry.unit or not _valid_engine_unit(check, binding.field, entry.unit):
            missing.append({"field": binding.field, "reason": "unit_mismatch", "ledger_id": binding.ledger_id})
        else:
            _bind(payload, binding.field, entry.value)
            bound_sources[binding.field] = entry
            assumed.extend(unconfirmed_dependencies(state, [binding.ledger_id], when))
    dependencies = [*check.depends_on, *state.ledger[check.hypothesis_id].depends_on]
    assumed.extend(unconfirmed_dependencies(state, dependencies, when))
    assumed.extend(_constraint_assumptions(check, state, payload, bound_sources, when))
    engine = None
    if not missing:
        try:
            engine = ENGINE.validate_json(json.dumps(payload, allow_nan=False))
        except ValidationError as error:
            missing.extend({"field": ".".join(map(str, issue["loc"])), "reason": "invalid_engine_input"}
                           for issue in error.errors(include_url=False, include_context=False, include_input=False))
    return PreparedCheck(basis, documents, engine, list(dict.fromkeys(assumed)), missing)


def _same_constraint_preview(preview: Check, verification: Check) -> bool:
    """Recognize a fixed-value copy of the same model with a registered live binding."""
    if (preview.bindings or preview.depends_on or not verification.bindings
            or preview.hypothesis_id != verification.hypothesis_id
            or preview.valid_until != verification.valid_until
            or not isinstance(preview.engine, ConstraintCheck) or not isinstance(verification.engine, ConstraintCheck)):
        return False
    fixed = preview.engine.problem.model_dump(mode="json")
    live = verification.engine.problem.model_dump(mode="json")
    for binding in verification.bindings:
        index = _bound_index(binding.field)
        if index is None or index >= min(len(fixed["requirements"]), len(live["requirements"])):
            return False
        old, new = fixed["requirements"][index], live["requirements"][index]
        if (old["bound"] is None or new["bound"] is None or old["ledger_id"] is not None
                or old["classification"] != "hard" or new["classification"] != "unconfirmed"):
            return False
        new.update({key: old[key] for key in ("classification", "ledger_id", "relax", "remove_cost")})
        new["bound"]["value"] = old["bound"]["value"]
    return fixed == live


def adoption_checks(scope: dict[str, Check]) -> set[str]:
    verifying = [check for check in scope.values() if check.purpose == "verify"]
    bound = [check for check in verifying if check.bindings]
    return {check.id for check in verifying if not any(_same_constraint_preview(check, live) for live in bound)}


def _equal(actual, expected) -> bool:
    # In Python, True == 1. JSON business values keep those types distinct.
    if isinstance(actual, bool) or isinstance(expected, bool):
        return type(actual) is type(expected) and actual == expected
    if isinstance(actual, dict) and isinstance(expected, dict):
        return actual.keys() == expected.keys() and all(_equal(value, expected[key]) for key, value in actual.items())
    if isinstance(actual, list) and isinstance(expected, list):
        return len(actual) == len(expected) and all(_equal(a, b) for a, b in zip(actual, expected, strict=True))
    return actual == expected


def _observation_check(engine: ObservationCheck, fetch_document):
    data = {"passed": None, "observed": engine.observed, "expected": engine.expected,
            "observed_at": engine.observed_at.isoformat(), "citation": engine.citation.model_dump(mode="json"),
            "expected_source": engine.expected_source.model_dump(mode="json") if engine.expected_source else None}
    missing = []
    sources = (
        ("observed", engine.citation, engine.observed_pointer, engine.observed),
        ("expected", engine.expected_source, engine.expected_pointer, engine.expected),
    )
    for field, source, pointer, supplied in sources:
        if source is None:
            missing.append({"field": field, "reason": "acceptance_criterion_source_required"})
            continue
        try:
            value = cited_value(fetch_document, source, pointer)
        except (IndexError, KeyError, TypeError, ValueError, RecursionError):
            missing.append({"field": field, "reason": "source_value_unreadable"})
            continue
        if not _equal(value, supplied):
            missing.append({"field": field, "reason": "source_value_mismatch", "document_version_id": source.document_version_id})
    if missing:
        return data, "conditional", missing
    passed = _equal(engine.observed, engine.expected)
    data["passed"] = passed
    return data, "verified" if passed else "failed", missing


def local_check(prepared: PreparedCheck, check: Check, fetch_document) -> dict:
    engine = prepared.engine
    missing = []
    if isinstance(engine, ConstraintCheck):
        data = diagnose(engine.problem)
        covered = {item.id for item in engine.problem.requirements if item.classification == "hard"}
        if data["proof"] == "UNSAT":
            verdict = "failed"
        elif data["status"] == "consistent" and set(check.requirement_ids) <= covered:
            verdict = "verified"
        else:
            verdict = "conditional"
    elif isinstance(engine, DesignCheck):
        data, verdict = _design_check(engine, check.requirement_ids, fetch_document)
    elif isinstance(engine, VirtualCheck):
        result = IntegrationExecutor(VirtualSystemA(), VirtualSystemB()).execute_order_to_outbound(
            engine.flow, engine.mappings, engine.order_no,
            accepted_assumptions=engine.accepted_assumptions, fault=engine.fault,
        )
        data = result.model_dump(mode="json")
        passed = (
            bool(engine.flow.design_id)
            and engine.flow.design_id == engine.flow.signature(engine.mappings)
            and result.success == engine.expect_success
            and (engine.expect_output is None or _equal(result.transformed_payload, engine.expect_output))
            and (engine.expect_error is None or engine.expect_error in (result.error or ""))
        )
        # A negative test can be verified while the design itself remains held.
        data.update(decision(["設計の承認は別途必要です",*result.losses],run=result.success and passed))
        verdict = "verified" if passed else "failed"
    elif isinstance(engine, ObservationCheck):
        data, verdict, missing = _observation_check(engine, fetch_document)
    else:
        raise CaseError("unsupported_local_check", check_id=check.id)
    if prepared.assumptions and verdict in ("verified", "failed"):
        verdict = "conditional"
    return {"verdict": verdict, "status": verdict if verdict in ("conditional", "partial") else "complete",
            "data": data, "missingInputs": missing}


def _design_check(engine: DesignCheck, requirement_ids: list[str], fetch_document) -> tuple[dict, str]:
    accepted_errors = {item.sample_index: rejection for item in engine.expectations
                       if (rejection := item.expected_rejection) is not None}
    with TemporaryDirectory(prefix="kakudo-rfp-") as directory:
        root = Path(directory)
        for ref in engine.files:
            (root / ref.name).write_bytes(fetch_document(ref.document_version_id)["text"].encode("utf-8"))
        design_path = root / "case-design.json"
        if design_path.exists():
            raise CaseError("reserved_design_filename")
        design_path.write_text(engine.design.model_dump_json(exclude_unset=True), encoding="utf-8")
        data = build_report(run_design(design_path, engine.case_id), expected_sample_errors=accepted_errors)
    samples = data["samples"]
    comparisons = []
    for item in engine.expectations:
        result = samples[item.sample_index]["result"] if item.sample_index < len(samples) else None
        expected_outcome = "error" if item.expected_rejection is not None else "output"
        actual_outcome = None
        if result is not None:
            actual_outcome = "error" if "error" in result else "output"
        actual = result["output"] if result is not None and actual_outcome == "output" else result
        passed = expected_outcome == actual_outcome and _equal(actual, item.expected)
        comparisons.append({"sample_index": item.sample_index, "expected": item.expected, "actual": actual,
                            "expected_outcome": expected_outcome, "actual_outcome": actual_outcome,
                            "passed": passed, "requirement_ids": item.requirement_ids,
                            "citation": item.citation.model_dump(mode="json")})
    data["business_checks"] = comparisons
    covered = {id_ for item in comparisons if item["passed"] for id_ in item["requirement_ids"]}
    if data["adoption"] != "adoptable":
        verdict = "partial"
    elif any(not item["passed"] for item in comparisons):
        verdict = "failed"
    elif not comparisons or not set(requirement_ids) <= covered:
        verdict = "partial"
    else:
        verdict = "verified"
    return data, verdict


def reusable_executions(state: CaseState, records: list[tuple[str, dict]], as_of: datetime,
                        engine_version: str | None) -> dict[str, tuple[str, dict]]:
    selected = {}
    for record_id, row in records:
        check_id = row["check_id"]
        if check_id not in state.checks or check_id in selected:
            continue
        check = state.checks[check_id]
        if check.valid_until and not within(as_of, check.valid_until):
            continue
        version = engine_version or row["engine_version"]
        basis, _, _ = check_basis(state, check, version)
        if row["basis_sha256"] == basis:
            selected[check_id] = record_id, row
    return selected
