"""Replay local OpenAPI projects against a separately frozen business answer key."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, JsonValue, TypeAdapter, model_validator

from kakudo.integration.contracts import fingerprint
from kakudo.integration.openapi_project import ReviewCase, compile_project, evaluate, review_input_hash
from kakudo.integration.schema import IntegrationModel, _load_structured

Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
Name = Annotated[str, Field(min_length=1)]


class Operation(IntegrationModel):
    system: Name
    method: Literal["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
    path: Name


class FieldReference(Operation):
    field: Name


class Binding(IntegrationModel):
    source: FieldReference
    target: FieldReference


class DesignBinding(IntegrationModel):
    target: FieldReference
    kind: Name
    sources: list[FieldReference]
    cardinality: str | None = None


class StopReason(IntegrationModel):
    stage: Literal["design", "run", "approval"]
    detail: Name
    target: FieldReference | None = None
    blocking: bool | None = None

    @model_validator(mode="after")
    def design_scope(self):
        if self.stage != "design" and (self.target is not None or self.blocking is not None):
            raise ValueError("Only a design stop has a field or a design blocking status")
        if self.stage == "approval" and self.detail != "設計の承認待ち":
            raise ValueError("Use the SDK's approval hold reason for an approval stop")
        return self


class Update(Operation):
    request: dict[str, JsonValue]
    status: int = Field(ge=200, lt=300, strict=True)


class AllowedOutcome(IntegrationModel):
    updates: list[Update] = Field(min_length=1)
    required_bindings: list[Binding] = Field(min_length=1)


class OptionTruth(IntegrationModel):
    decision: Literal["accept", "reject", "hold"]
    rationale: Name
    allowed: list[AllowedOutcome] = Field(default_factory=list)
    forbidden_bindings: list[Binding] = Field(default_factory=list)
    design_bindings: list[DesignBinding] = Field(default_factory=list)
    expected_stops: list[StopReason] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_outcomes(self):
        if bool(self.allowed) != (self.decision == "accept"):
            raise ValueError("Only an accepted option must declare one or more complete outcomes")
        if bool(self.expected_stops) != (self.decision != "accept"):
            raise ValueError("Rejected and held options must declare the specific stops to observe")
        if self.decision == "reject" and not self.design_bindings:
            raise ValueError("A rejected option must identify the prohibited design binding under test")
        return self


class CaseTruth(IntegrationModel):
    specifications_sha256: Digest
    input_sha256: Digest
    options: dict[Name, OptionTruth] = Field(min_length=1)


class MappingAnswerKey(IntegrationModel):
    suite_id: Name
    revision: Name
    kind: Literal["synthetic", "reviewer_authored"]
    reviewer: Name
    evidence: Name
    cases: dict[Name, CaseTruth] = Field(min_length=1)


class CaseFiles(IntegrationModel):
    project: Path
    input: Path


class PlanSeal(IntegrationModel):
    design_id: Digest
    revision: Digest


class Registration(IntegrationModel):
    answer_key_sha256: Digest
    cases: dict[str, dict[str, PlanSeal]]


def specifications_sha256(project: dict) -> str:
    """Bind the business key to specification content independently of the saved options."""
    files = [
        {"system": item["system"], "document": item["doc"]}
        for item in project["files"]
    ]
    if not files:
        raise ValueError("No OpenAPI specifications in the project")
    return fingerprint(sorted(files, key=fingerprint))


def _binding_key(binding: Binding) -> str:
    return fingerprint(binding.model_dump(mode="json"))


def _operations(plan: dict) -> dict:
    operations = {
        op["id"]: {key: op[key] for key in ("system", "method", "path")} for op in plan["ops"]
    }
    if len({fingerprint(op) for op in operations.values()}) != len(operations):
        raise ValueError("The answer key cannot identify repeated operations with the same system, method and path")
    return operations


def _field(operations: dict, key: str, direction: str) -> dict:
    operation, actual_direction, _, path = json.loads(key)
    if actual_direction != direction:
        raise ValueError("Invalid field direction in the SDK trace")
    return {**operations[operation], "field": path}


def _design_bindings_match(rule: OptionTruth, plan: dict) -> bool:
    operations = _operations(plan)
    bindings = [{
        "target": _field(operations, row["target"], "in"),
        "kind": row["kind"],
        "sources": [_field(operations, source, "out") for source in row["sources"]],
        "cardinality": row["cardinality"],
    } for row in plan["rows"]]
    return all(
        sum(
            all(actual.get(key) == value for key, value in want.model_dump(exclude_none=True).items())
            for actual in bindings
        ) == 1
        for want in rule.design_bindings
    )


def _stop_observed(stop: StopReason, plan: dict, run: dict, operations: dict) -> bool:
    if stop.stage == "run":
        return run["evidence"]["error"] == stop.detail
    if stop.stage == "approval":
        return plan["approval"] is None and stop.detail in run["reasons"]
    target = stop.target.model_dump() if stop.target else None
    return stop.detail in run["reasons"] and any(
        issue["detail"] == stop.detail
        and (stop.blocking is None or stop.blocking == issue["blocking"])
        and (target is None or bool(issue["field"]) and _field(operations, issue["field"], "in") == target)
        for issue in plan["pending"]
    )


def _option_result(rule: OptionTruth, plan: dict, run: dict) -> dict:
    operations = _operations(plan)
    mutations = [call for call in run["calls"] if "idempotencyKey" in call]
    updates = [
        {**operations[call["operation"]], "requestHash": call["requestHash"], "status": str(call["status"])}
        for call in mutations
    ]
    bindings = set()
    for call in mutations:
        for binding in call["fields"]:
            target = {**operations[call["operation"]], "field": binding["target"]}
            for source_key in binding["sources"]:
                bindings.add(fingerprint({
                    "source": _field(operations, source_key, "out"),
                    "target": target,
                }))
    forbidden = [_binding_key(binding) in bindings for binding in rule.forbidden_bindings]
    if rule.decision == "accept":
        matches = [
            index for index, outcome in enumerate(rule.allowed, 1)
            if updates == [
                {**update.model_dump(mode="json", exclude={"request", "status"}),
                 "requestHash": fingerprint(update.request), "status": str(update.status)}
                for update in outcome.updates
            ]
            and all(_binding_key(binding) in bindings for binding in outcome.required_bindings)
        ]
        incorrect_update = any(forbidden) or (
            bool(mutations or run["writes"] or run["reused"])
            and (not matches or run["writes"] != len(mutations) or run["reused"] != 0)
        )
    else:
        matches = []
        incorrect_update = bool(mutations or run["writes"] or run["reused"])
    stops = [
        {**stop.model_dump(mode="json"), "observed": _stop_observed(stop, plan, run, operations)}
        for stop in rule.expected_stops
    ]
    matched_stop = bool(stops) and all(stop["observed"] for stop in stops)
    ready = run["adoption"] == "READY" and run["success"] is True
    return {
        "decision": rule.decision,
        "actual": run["adoption"],
        "success": run["success"],
        "reasons": run["reasons"],
        "expected_stops": stops,
        "matched_allowed_outcomes": matches,
        "forbidden_binding": any(forbidden),
        "false_acceptance": ready and (rule.decision != "accept" or not matches or incorrect_update),
        "false_rejection": rule.decision == "accept" and not ready,
        "missed_hold": rule.decision == "hold" and (run["adoption"] != "HOLD" or not matched_stop),
        "incorrect_update": incorrect_update,
        "match": (
            ready and bool(matches) and not incorrect_update if rule.decision == "accept"
            else run["adoption"] == "HOLD" and matched_stop and not incorrect_update
        ),
        "writes": run["writes"],
        "reused": run["reused"],
        "mutating_attempts": len(mutations),
        "mutating_calls": updates,
        "design_id": run["designId"],
        "revision": run["revision"],
        "run_id": run["runId"],
    }


def _check_seal(path: Path, expected: str, label: str):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"The {label} differs from the reviewer's preregistration")


def _prepare(answer_key_path: Path, sealed_sha256: str, materials: dict[str, CaseFiles], base: Path):
    _check_seal(answer_key_path, sealed_sha256, "answer key")
    key = MappingAnswerKey.model_validate(_load_structured(answer_key_path))
    if materials.keys() != key.cases.keys():
        raise ValueError("The submitted case roster differs from the frozen answer key")
    prepared = []
    for case_id, case in key.cases.items():
        files = materials[case_id]
        model = compile_project(base / files.project, snapshot=True)
        data = _load_structured(base / files.input)
        names = [plan["name"] for plan in model["plans"]]
        if len(names) != len(set(names)) or set(names) != case.options.keys():
            raise ValueError(f"{case_id}: missing, extra or ambiguous options")
        if (
            case.specifications_sha256 != specifications_sha256(json.loads(model["snapshot"]))
            or case.input_sha256 != review_input_hash(data)
        ):
            raise ValueError(f"{case_id}: specifications or business input differ from the registration")
        for plan in model["plans"]:
            if not _design_bindings_match(case.options[plan["name"]], plan):
                raise ValueError(f"{case_id} / {plan['name']}: registered design binding under test is absent")
        prepared.append((case_id, case, model, data))
    return key, prepared


def _registration(seal: str, prepared: list) -> Registration:
    return Registration(answer_key_sha256=seal, cases={
        case_id: {plan["name"]: PlanSeal(design_id=plan["designId"], revision=plan["revision"]) for plan in model["plans"]}
        for case_id, _, model, _ in prepared
    })


def register_designs(
    answer_key_path: Path, sealed_sha256: str, materials: dict[str, CaseFiles], base: Path,
) -> Registration:
    _, prepared = _prepare(answer_key_path, sealed_sha256, materials, base)
    return _registration(sealed_sha256, prepared)


def run_review(
    answer_key_path: Path, sealed_sha256: str, materials: dict[str, CaseFiles], base: Path, *,
    registration_path: Path, registration_sha256: str,
) -> dict:
    _check_seal(registration_path, registration_sha256, "design registration")
    registered = Registration.model_validate(_load_structured(registration_path))
    key, prepared = _prepare(answer_key_path, sealed_sha256, materials, base)
    if registered != _registration(sealed_sha256, prepared):
        raise ValueError("The compiled design IDs or revisions differ from the registered options")
    results = {}
    for case_id, case, model, data in prepared:
        original = evaluate(
            model, data, review_case=ReviewCase(
                case_id=case_id, material_digest=fingerprint([sealed_sha256, registration_sha256, case_id]),
            ),
        )
        results[case_id] = {
            "options": {
                plan["name"]: _option_result(case.options[plan["name"]], plan, run)
                for plan, run in zip(model["plans"], original["plans"], strict=True)
            },
            "original_sdk_result": original,
        }
    rows = [row for case in results.values() for row in case["options"].values()]
    return {
        "suite_id": key.suite_id, "revision": key.revision, "evidence_kind": key.kind,
        "reviewer": key.reviewer, "evidence": key.evidence, "answer_key_sha256": sealed_sha256,
        "registration_sha256": registration_sha256,
        "cases": results, "pass": all(row["match"] for row in rows),
        **{f"{field}s": sum(row[field] for row in rows) for field in (
            "false_acceptance", "false_rejection", "missed_hold", "incorrect_update",
        )},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key", type=Path)
    parser.add_argument("--seal", help="SHA-256 recorded by the reviewer before seeing the candidates")
    parser.add_argument("--materials", type=Path)
    parser.add_argument("--register", action="store_true", help="Register the compiled options without execution")
    parser.add_argument("--registration", type=Path)
    parser.add_argument("--registration-seal")
    parser.add_argument("--describe", nargs=2, type=Path, metavar=("PROJECT", "INPUT"))
    parser.add_argument("--schema", action="store_true")
    args = parser.parse_args()
    if args.schema:
        report = MappingAnswerKey.model_json_schema()
    elif args.describe:
        project, data = map(_load_structured, args.describe)
        report = {"specifications_sha256": specifications_sha256(project), "input_sha256": review_input_hash(data)}
    else:
        if not all((args.key, args.seal, args.materials)):
            parser.error("Specify --key, --seal and --materials")
        files = TypeAdapter(dict[str, CaseFiles]).validate_python(_load_structured(args.materials))
        if args.register:
            report = register_designs(args.key, args.seal, files, args.materials.parent).model_dump(mode="json")
        else:
            if not args.registration or not args.registration_seal:
                parser.error("Specify the sealed --registration and --registration-seal")
            report = run_review(
                args.key, args.seal, files, args.materials.parent,
                registration_path=args.registration, registration_sha256=args.registration_seal,
            )
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
