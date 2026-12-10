"""Build an evidence-linked report from a connection design run."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Mapping

from pydantic import TypeAdapter

from .design import DesignRun, dependencies, typed_entry
from .design_constraints import audit_constraints
from .ledger import Candidate, CandidateDependency, Estimate, Fact, Question
from .mapping.dsl import references
from .mapping.records import sample_result

REJECTION_REASONS = {
    "required_output_may_be_missing": "元の項目が欠ける場合に、出力先の必須項目を埋められません。",
    "incompatible_output_type": "入力元と出力先で項目の型が異なり、この対応では値を渡せません。",
    "incompatible_output_unit": "入力元と出力先で単位が異なり、この対応では値を渡せません。",
    "output_may_be_null": "空の値を受け付けない出力項目に、空の値が渡る可能性があります。",
    "record_key_preservation_not_guaranteed": "この対応では、同じレコードを特定するためのキーを引き継げません。",
}
SAMPLE_INPUT = TypeAdapter(dict)


def _candidate_rows(run: DesignRun, audit: dict) -> list[dict]:
    checked = {candidate.ledger_id: candidate for candidate in run.problem.candidates}
    selected = set(run.solution.selection or ())
    diagnostics = {item.subject: item.detail for item in run.problem.diagnostics if item.code == "candidate_rejected"}
    applied = {row["id"] for row in audit["ledger"] if row["status"] == "applied"}
    blocked: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for entry in run.constraint_plan.rules:
        rule = entry.rule
        if isinstance(rule, CandidateDependency) and entry.id in applied and rule.required_candidate_id not in checked:
            blocked[rule.candidate_id].append((entry.id, rule.required_candidate_id))

    rows = []
    for id_, proposed in sorted(run.design.candidates.items()):
        entry = typed_entry(run.entries, id_, Candidate)
        candidate = checked.get(id_)
        template_id = f"template:{id_}"
        ledger_ids = [id_, *candidate.ledger_ids] if candidate is not None else [id_]
        entries = dependencies(run.entries, ledger_ids)
        evidence = [] if candidate is None else [item.model_dump(mode="json") for item in candidate.unconfirmed_evidence]
        reason_ids = []
        if id_ not in run.case.candidates:
            state, reason = "out_of_scope", "この入力範囲の候補に含めていません。"
        elif template_id in selected:
            state, reason = "selected", ""
        elif id_ in blocked:
            required_ids = sorted({required_id for _, required_id in blocked[id_]})
            state, reason = "blocked", f"前提の {'、'.join(required_ids)} を使えないため、この候補を選べません。"
            reason_ids = [constraint_id for constraint_id, _ in blocked[id_]] + required_ids
        elif candidate is None:
            detail = diagnostics.get(template_id, "")
            state, reason = "rejected", REJECTION_REASONS.get(detail.rpartition(": ")[2], detail)
        elif run.solution.status == "unknown":
            state, reason = "not_selected", "探索と検証の結果が未判定です。"
        elif run.solution.status == "infeasible":
            state, reason = "not_selected", "すべての制約を満たす組み合わせがありません。"
        else:
            state, reason = "not_selected", "今回の組み合わせには含まれませんでした。"
        rows.append({
            "id": id_, "statement": entry.statement, "state": state, "reason": reason, "reason_ids": reason_ids,
            "inputs": list(entry.input_fields), "outputs": list(entry.output_fields),
            "ledger_ids": [item.id for item in entries if item.id != id_],
            "question_ids": [item.id for item in entries if isinstance(item, Question)],
            "stale_basis_ids": [item.id for item in entries if item.id != id_ and item.status != "active"],
            "unconfirmed_evidence": evidence,
            "cost_estimate_ids": proposed.cost_estimate_ids,
        })
    return rows


def _implementation_cost(run: DesignRun, selected: list[dict]) -> dict:
    estimates = {}
    missing = []
    for candidate in selected:
        entries = [typed_entry(run.entries, id_, Estimate) for id_ in candidate["cost_estimate_ids"]]
        if not entries or any(entry.status != "active" for entry in entries):
            missing.append(candidate["id"])
        estimates.update({entry.id: entry for entry in entries if entry.status == "active"})
    by_unit: dict[str, list[Estimate]] = defaultdict(list)
    for entry in estimates.values():
        by_unit[entry.unit].append(entry)
    totals = [
        {"unit": unit, **{key: format(sum(getattr(item, key) for item in items), "f") for key in ("low", "typical", "high")}}
        for unit, items in sorted(by_unit.items())
    ]
    return {
        "estimates": [estimates[id_].model_dump(
            mode="json", include={"id", "statement", "basis", "low", "typical", "high", "unit"},
        ) for id_ in sorted(estimates)],
        "totals": totals,
        "missing_candidate_ids": missing,
    }


def build_report(run: DesignRun, *, expected_sample_errors: Mapping[int, dict] | None = None) -> dict:
    solution, problem = run.solution, run.problem
    checked_ids = {candidate.ledger_id for candidate in problem.candidates if candidate.ledger_id is not None}
    scoped_questions = {
        entry.id for candidate in problem.candidates
        for entry in dependencies(run.entries, candidate.ledger_ids)
        if isinstance(entry, Question)
    }
    active_facts = {entry.id for entry in run.entries.values() if isinstance(entry, Fact) and entry.status == "active"}
    active_questions = {id_ for id_ in scoped_questions if run.entries[id_].status == "active"}
    audit = audit_constraints(
        run.constraint_plan, problem.spec, solution.model_constraints, checked_ids, scoped_questions, active_questions, active_facts,
    )
    candidates = _candidate_rows(run, audit)
    selected = [row for row in candidates if row["state"] == "selected"]
    selected_by_output = {field: row for row in selected for field in row["outputs"]}
    applied_rule_ids = [item["id"] for item in audit["ledger"] if item["status"] == "applied"]
    rule_dependencies = dependencies(run.entries, applied_rule_ids)
    rule_questions = {entry.id for entry in rule_dependencies if isinstance(entry, Question)}
    selected_question_ids = rule_questions | {id_ for row in selected for id_ in row["question_ids"]}
    question_ids = sorted(rule_questions | {id_ for row in candidates for id_ in row["question_ids"]})
    questions = [typed_entry(run.entries, id_, Question) for id_ in question_ids]

    unresolved = [row for row in candidates if row["id"] in checked_ids and (row["question_ids"] or row["unconfirmed_evidence"])]
    audit_incomplete = any(item["status"] == "missing_ledger_basis" for item in audit["model"]) or any(
        item["status"] == "not_applied" for item in audit["ledger"]
    )
    design_dependencies = dependencies(run.entries, [run.design.basis])
    selected_basis_ids = {id_ for row in selected for id_ in row["ledger_ids"]}
    decision_basis_ids = selected_basis_ids | {entry.id for entry in (*design_dependencies, *rule_dependencies)}
    changed_ids = {item.fact_id for item in run.schema_versions if item.changed}
    stale_design_ids = {entry.id for entry in design_dependencies if entry.status != "active"}
    stale_versions = changed_ids & decision_basis_ids
    stale_ids = sorted(stale_design_ids | stale_versions | {entry.id for entry in rule_dependencies if entry.status != "active"}
                       | {id_ for row in selected for id_ in row["stale_basis_ids"]})
    samples = [
        {"input": SAMPLE_INPUT.dump_python(sample, mode="json"),
         "result": sample_result(problem.spec, solution.mapping, sample)}
        for sample in run.case.samples
    ] if solution.selection is not None else []
    accepted_errors = expected_sample_errors or {}
    unexpected_errors = any("error" in sample["result"] and sample["result"] != accepted_errors.get(index)
                            for index, sample in enumerate(samples))
    if solution.selection is None:
        adoption = "no_plan"
    elif stale_design_ids or stale_versions or unexpected_errors:
        adoption = "review_required"
    elif selected_question_ids or solution.partial:
        adoption = "partial"
    elif audit_incomplete or stale_ids:
        adoption = "review_required"
    else:
        adoption = "adoptable"

    inputs = {field.id: field.description or field.id for field in problem.spec.source}
    covered = {field for candidate in problem.candidates for field in candidate.outputs}
    mapping, unmapped = [], []
    for field in sorted(problem.spec.target, key=lambda field: (not field.required, field.id)):
        if field.excluded:
            continue
        evidence = field.evidence or problem.spec.evidence
        field_row = {"field": field.id, "label": field.description or field.id, "required": field.required}
        if field.id in solution.mapping:
            expr = solution.mapping[field.id]
            candidate = selected_by_output[field.id]
            mapping.append({
                **field_row, "candidate_id": candidate["id"], "ledger_ids": candidate["ledger_ids"],
                "inputs": [{"field": id_, "label": inputs[id_]} for id_ in sorted(references(expr))],
                "expression": expr.model_dump(mode="json", exclude_unset=True),
            })
        else:
            if field.id not in covered:
                reason = "no_candidate"
            elif solution.selection is None:
                reason = "unsolved"
            else:
                reason = "not_selected"
            unmapped.append({**field_row, "reason": reason, "ledger_ids": [evidence.ledger_id] if evidence.ledger_id else []})

    conflict = None
    if solution.status == "infeasible":
        basis = {(row["kind"], tuple(row["subjects"]), row["limit"]): row["ledger_ids"] for row in audit["model"]}
        conflict = {"status": "unknown", "constraints": []} if solution.conflict is None else {
            "status": "found",
            "constraints": [
                {"kind": item.kind, "subjects": list(item.subjects), "limit": item.limit,
                 "ledger_ids": basis.get((item.kind, item.subjects, item.limit), [])}
                for item in solution.conflict
            ],
        }

    referenced = {run.design.basis, *applied_rule_ids, *(id_ for row in candidates for id_ in row["ledger_ids"])}
    referenced.update(id_ for condition in run.design.conditions for id_ in condition.ledger_ids)
    facts = [entry for entry in dependencies(run.entries, sorted(referenced)) if isinstance(entry, Fact)]
    return {
        "schema_version": 1,
        "design_id": run.design.id, "title": run.design.title, "case_id": run.case_id,
        "decision": run.case.decision, "scope": run.case.scope, "adoption": adoption,
        "selected_candidate_ids": [row["id"] for row in selected],
        "solve": {"status": solution.status, "search_status": solution.search_status, "score": solution.score,
                  "proof": solution.proof.model_dump(mode="json")},
        "mapping": mapping,
        "candidates": candidates,
        "unmapped": unmapped,
        "candidate_shortages": [item for item in unmapped if item["reason"] == "no_candidate"],
        "meaning_unconfirmed": [{"candidate_id": row["id"], "question_ids": row["question_ids"],
                                 "evidence": row["unconfirmed_evidence"], "selected": row["state"] == "selected"}
                                for row in unresolved],
        "confirmations": [{**question.model_dump(mode="json", include={"id", "contact", "question", "fallback", "status"}),
                           "affects_selection": solution.selection is not None and question.id in selected_question_ids}
                          for question in questions],
        "cost": _implementation_cost(run, selected),
        "change_conditions": [entry.model_dump(mode="json") for entry in run.design.conditions],
        "constraint_audit": audit,
        **({"conflict": conflict} if conflict is not None else {}),
        "stale_basis_ids": stale_ids,
        **({"schema_versions": [
            {"fact_id": item.fact_id, "document": item.document, "expected": item.expected, "actual": item.actual,
             "status": "changed" if item.changed else "current"}
            for item in run.schema_versions
        ]} if run.schema_versions else {}),
        "basis": [entry.model_dump(mode="json", include={"id", "statement", "evidence", "status"}) for entry in facts],
        "diagnostics": [item.model_dump(mode="json") for item in problem.diagnostics],
        "samples": samples,
    }


def _with_sample_counts(row: dict) -> dict:
    shared = row.copy()
    samples = shared.pop("samples")
    failed = sum("error" in sample["result"] for sample in samples)
    shared["sample_checks"] = {"passed": len(samples) - failed, "failed": failed}
    return shared


def shareable_report(report: dict) -> dict:
    """Omit sample values and error locations, including in compared plans."""
    shared = _with_sample_counts(report)
    if "comparison" in shared:
        comparison = shared["comparison"]
        shared["comparison"] = {**comparison, "plans": [_with_sample_counts(plan) for plan in comparison["plans"]]}
    return shared
