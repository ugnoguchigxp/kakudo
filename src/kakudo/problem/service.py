"""Local problem cases over the shared version and execution store."""

import asyncio
from datetime import UTC, datetime
from functools import partial
import json
import sqlite3

from pydantic import ValidationError

from kakudo.project_store import StoreError, open_store
from kakudo.rfp.documents import DocumentError, import_document, import_documents, quote, utf8_page
from kakudo.rfp.store import CaseError, CaseStore, Claim, stamp

from .case import (
    active_documents, apply_changes, check_basis, comparison_basis, comparison_inputs, reusable_executions,
    validate_new_decisions,
)
from .checks import run_check
from .comparison import evaluate_comparison
from .contracts import (
    CheckProblem, CompareProblem, CreateProblem, ProblemResult, ProblemState, ReadProblem, ReadProblemSource,
    UpdateProblem, WorkflowCheck,
)


class ProblemStore(CaseStore):
    domain = "problem"
    state_model = ProblemState
    result_model = ProblemResult
    clearable_fields = ("goal_id",)

    def version_inputs(self, state):
        references = [decision.comparison_id for decision in state.decisions.values()]
        if state.previous_comparison_id:
            references.append(state.previous_comparison_id)
        return references


def _error(error):
    if isinstance(error, CaseError):
        return ProblemResult(status=error.result.status, data=error.result.data)
    if isinstance(error, DocumentError):
        return ProblemResult(status="failed", data={"reason": error.code})
    return ProblemResult(status="failed", data={"reason": "case_data_invalid_or_too_large"})


class ProblemService:
    def __init__(self, config, engine_version: str, clock=None):
        self.roots = config.import_roots
        self.engine_version = engine_version
        self.clock = clock or partial(datetime.now, UTC)

    async def call(self, operation, request) -> ProblemResult:
        return await asyncio.to_thread(self._call, operation, request)

    def _call(self, operation, request) -> ProblemResult:
        with open_store() as projects:
            store = ProblemStore(projects)
            try:
                if isinstance(request, (ReadProblem, ReadProblemSource)):
                    with projects.read_snapshot():
                        return self._read(store, request)
                claim = store.claim(operation, request, self.clock(), 120)
            except (CaseError, DocumentError, StoreError, ValidationError) as error:
                return _error(error)
            if not isinstance(claim, Claim):
                return claim
            try:
                return self._mutate(store, request, claim)
            except (CaseError, DocumentError, StoreError, ValidationError) as error:
                try:
                    return store.finish(claim, lambda: _error(error))
                except CaseError as superseded:
                    return _error(superseded)
            finally:
                try:
                    store.release(claim, self.clock())
                except (OSError, sqlite3.Error, StoreError):
                    pass  # An unfinished request also becomes reclaimable at lease expiry.

    def _mutate(self, store, request, claim):
        if isinstance(request, CreateProblem):
            document = import_document(request.concern, self.roots)
            return store.finish(claim, lambda: self._create(store, request, document, self.clock()))
        if isinstance(request, UpdateProblem):
            documents = import_documents([change.document for change in request.documents], self.roots)
            return store.finish(claim, lambda: self._update(store, request, documents, self.clock()))
        if isinstance(request, CheckProblem):
            return self._check(store, request, claim)
        return self._compare(store, request, claim)

    def _create(self, store, request, concern, when):
        case_id = store.new_case(request.name, when)
        document = store.save_document(case_id, concern, None, None, request.request_id, when, when)
        state = ProblemState(concern_id=document.document_id, documents={document.document_id: document})
        version_id = store.save_version(case_id, None, state, request.request_id, when)
        return ProblemResult(status="complete", data={"case_id": case_id, "case_version_id": version_id,
                                                      "concern": document.model_dump(mode="json")})

    def _update(self, store, request, documents, when):
        case_id = request.case_id
        head = store.head(case_id)
        if head.case_version_id != request.base_case_version_id:
            raise CaseError("case_version_conflict", status="conflict", case_id=case_id,
                            case_version_id=head.case_version_id)
        previous, state = store.version(case_id, head.case_version_id)
        changing = [item.document_id for item in request.documents if item.document_id is not None]
        if len(set(changing)) != len(changing):
            raise CaseError("duplicate_updates", field="documents")
        saved = []
        for change, document in zip(request.documents, documents):
            old = state.documents.get(change.document_id)
            if change.document_id and old is None:
                raise CaseError("unknown_document", document_id=change.document_id)
            saved.append(store.save_document(case_id, document, change.document_id,
                                             old.document_version_id if old else None, request.request_id,
                                             when, when))
        apply_changes(store, case_id, state, request, saved)
        state.previous_comparison_id = head.proposal_id or state.previous_comparison_id
        executions = self._executions(store, case_id, head.case_version_id, previous, state, when)
        validate_new_decisions(store, case_id, state, request.decisions, executions, self.engine_version)
        inherited = {key: value[0] for key, value in executions.items()}
        version_id = store.save_version(case_id, head.case_version_id, state, request.request_id, when,
                                        list(inherited.values()))
        return ProblemResult(status="complete", data={"case_id": case_id, "case_version_id": version_id,
                                                      "documents": [item.model_dump(mode="json") for item in saved],
                                                      "reused_executions": inherited,
                                                      "recheck_ids": sorted(state.checks.keys() - inherited.keys()),
                                                      "reassessments": self._reassess(store, case_id, state, executions)})

    def _executions(self, store, case_id, version_id, record, state, when):
        records = store.executions(case_id, version_id, record, when, omit_traces=True)
        return reusable_executions(state, records, self.engine_version)

    def _read(self, store, request):
        case_id = request.case_id
        if isinstance(request, ReadProblemSource):
            record = store.record(case_id, request.document_version_id, store.kind("document"))
            return ProblemResult(status="complete", data={"case_id": case_id, **quote(record, request)})
        selections = (("case_version_id", "case_version"), ("execution_id", "execution"), ("comparison_id", "proposal"))
        for key, kind in selections:
            if (record_id := getattr(request, key)) is not None:
                raw = store.record_text(case_id, record_id, store.kind(kind)).encode("utf-8")
                if request.cursor is not None or len(raw) > request.max_bytes:
                    text, cursor = utf8_page(raw, request.cursor or 0, len(raw), request.max_bytes)
                    data = {"text": text, "next_cursor": cursor}
                else:
                    data = json.loads(raw)
                return ProblemResult(status="complete", data={**data, "case_id": case_id, key: record_id})
        head = store.head(case_id)
        record, state = store.version(case_id, head.case_version_id)
        executions = self._executions(store, case_id, head.case_version_id, record, state, self.clock())
        last_comparison_id = head.proposal_id or state.previous_comparison_id
        current_comparison_id = None
        if last_comparison_id is not None:
            comparison = store.record(case_id, last_comparison_id, store.kind("proposal"))
            basis, _, _ = comparison_basis(state, comparison["selection"], executions, self.engine_version)
            if basis == comparison["basis_sha256"]:
                current_comparison_id = last_comparison_id
        return ProblemResult(status="complete", data={
            "case_id": case_id, "case_version_id": head.case_version_id, "state": record["state"],
            "current_comparison_id": current_comparison_id,
            "last_comparison_id": last_comparison_id,
            "comparison_status": "current" if current_comparison_id else "reevaluate",
            "executions": {key: value[0] for key, value in executions.items()},
            "recheck_ids": sorted(state.checks.keys() - executions.keys()),
            "reassessments": self._reassess(store, case_id, state, executions),
        })

    def _check(self, store, request, claim):
        case_id, version_id = request.case_id, request.case_version_id
        with store.projects.read_snapshot():
            version, state = store.version(case_id, version_id)
            check = state.checks.get(request.check_id)
            if check is None:
                raise CaseError("check_not_found", check_id=request.check_id)
            basis, documents, stale = check_basis(state, check, self.engine_version)
            reusable = self._executions(store, case_id, version_id, version, state, self.clock())
        if (existing := reusable.get(check.id)) is not None:
            execution_id, record = existing
            return store.finish(claim, lambda: self._check_response(request, execution_id, record, reused=True))

        result = run_check(check, documents, stale, lambda id_: store.record(case_id, id_, store.kind("document")))

        def save():
            when = self.clock()
            latest = self._executions(store, case_id, version_id, version, state, when)
            if (existing := latest.get(check.id)) is not None:
                return self._check_response(request, *existing, reused=True)
            record = {"request_id": request.request_id, "case_version_id": version_id, "check_id": check.id,
                      "basis_sha256": basis, "engine_version": self.engine_version, "document_version_ids": documents,
                      "input": check.model_dump(mode="json"), "recorded_at": stamp(when), "result": result}
            execution_id = store.save_execution(case_id, record, [version_id, *documents], when)
            return self._check_response(request, execution_id, record)

        return store.finish(claim, save)

    @staticmethod
    def _check_response(request, execution_id, record, *, reused=False):
        result = record["result"]
        data = result["data"]
        if record["input"]["operation"] == "workflow" and data is not None:
            data = data["summary"]
        return ProblemResult(status=result["status"], missingInputs=result["missingInputs"], data={
            "case_id": request.case_id, "case_version_id": request.case_version_id, "execution_id": execution_id,
            "check_id": request.check_id, "reused": reused, "verdict": result["verdict"], "result": data,
        }, provenance={"document_version_ids": record["document_version_ids"],
                       "engine_version": record["engine_version"], "basis_sha256": record["basis_sha256"]})

    def _compare(self, store, request, claim):
        case_id, version_id = request.case_id, request.case_version_id
        with store.projects.read_snapshot():
            head = store.head(case_id)
            version, state = store.version(case_id, version_id)
            executions = self._executions(store, case_id, version_id, version, state, self.clock())
        check = state.checks.get(request.workflow_check_id)
        if not isinstance(check, WorkflowCheck):
            raise CaseError("workflow_check_not_found", check_id=request.workflow_check_id)
        if request.goal_id and request.goal_id not in state.goals:
            raise CaseError("unknown_goal", goal_id=request.goal_id)
        if request.option_ids is not None:
            unknown = sorted(set(request.option_ids) - state.options.keys())
            if unknown:
                raise CaseError("unknown_options", option_ids=unknown)
        selection = {"workflow_check_id": check.id, "goal_id": request.goal_id,
                     "option_ids": sorted(set(request.option_ids)) if request.option_ids is not None else None}
        goal, options = comparison_inputs(state, selection)
        if len(options) > 16:
            raise CaseError("select_at_most_16_options", status="needs_input")
        digest, runs, documents = comparison_basis(state, selection, executions, self.engine_version)
        workflow = executions.get(check.id)
        if goal and options and workflow and workflow[1]["result"]["data"] is not None:
            execution_id = workflow[0]
            executions[check.id] = execution_id, store.record(case_id, execution_id, store.kind("execution"))
        result = evaluate_comparison(state, goal, options, check, executions)

        def save():
            when = self.clock()
            record = {"request_id": request.request_id, "case_version_id": version_id, "selection": selection,
                      "active_goal_id": state.goal_id, "basis_sha256": digest, "engine_version": self.engine_version,
                      "executions": runs, "recorded_at": stamp(when), "result": result}
            comparison_id = store.save_proposal(case_id, record, [version_id, *runs.values(), *documents], when)
            applies_to_head = version_id == head.case_version_id and request.goal_id in (None, state.goal_id)
            promoted = applies_to_head and store.promote(case_id, head, comparison_id)
            return ProblemResult(status=result["status"], missingInputs=result["missingInputs"],
                                 assumptions=result.get("assumptions", []), data={
                "case_id": case_id, "case_version_id": version_id, "comparison_id": comparison_id,
                "promotion": "current" if promoted else "historical", **result["data"],
            }, provenance={"basis_sha256": digest, "engine_version": self.engine_version, "executions": runs})

        return store.finish(claim, save)

    def _reassess(self, store, case_id, state, executions):
        replaced = {decision.supersedes for decision in state.decisions.values() if decision.supersedes}
        documents = active_documents(state)
        results = []
        for decision_id, decision in state.decisions.items():
            if decision_id in replaced:
                continue
            comparison = store.record(case_id, decision.comparison_id, store.kind("proposal"))
            basis, runs, _ = comparison_basis(state, comparison["selection"], executions, self.engine_version)
            basis_changed = basis != comparison["basis_sha256"]
            source_id = decision.citation.document_version_id
            if basis_changed or source_id not in documents:
                old_runs = comparison["executions"]
                issue = {"decision_id": decision_id, "comparison_id": decision.comparison_id,
                         "previous_goal_id": comparison["active_goal_id"], "current_goal_id": state.goal_id,
                         "changed_check_ids": sorted(key for key in runs.keys() | old_runs.keys()
                                                     if runs.get(key) != old_runs.get(key)),
                         "reason": "comparison_basis_changed" if basis_changed else "decision_source_replaced"}
                if source_id not in documents:
                    issue["document_version_id"] = source_id
                results.append(issue)
        return results
