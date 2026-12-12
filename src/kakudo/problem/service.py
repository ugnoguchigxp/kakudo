"""Local problem cases over the shared version and execution store."""

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from typing import cast
import json
import sqlite3

from pydantic import ValidationError

from kakudo.project_store import StoreError, open_store
from kakudo.rfp.documents import DocumentError, ImportedDocument, import_document, quote, utf8_page
from kakudo.rfp.store import CaseError, CaseStore, Claim, stamp

from .case import (
    active_documents, apply_changes, check_basis, comparison_basis, comparison_inputs, reusable_executions,
    validate_new_decisions,
)
from .checks import run_check
from .comparison import evaluate_comparison
from .contracts import (
    Check, CheckEditedPrediction, CheckProblem, CreateProblem, PredictionCheck, ProblemResult, ProblemState,
    ReadProblem, ReadProblemSource, UpdateProblem, WorkflowCheck,
)
from .prediction import PredictionUnavailable, PredictionWorker

REQUEST_LEASE_SECONDS = 120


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

    def prediction_history(self, case_id: str, check_id: str) -> list[dict]:
        rows = self.db.execute("""SELECT id, created_at, json_extract(payload, '$.result.verdict'),
                                          json_extract(payload, '$.case_version_id')
                                   FROM artifacts WHERE project_id = ? AND kind = ?
                                   AND json_extract(payload, '$.check_id') = ?
                                   AND json_extract(payload, '$.input.operation') = 'prediction'
                                   ORDER BY created_at DESC, rowid DESC LIMIT 30""",
                               (case_id, self.kind("execution"), check_id))
        return [{"execution_id": id_, "recorded_at": when, "verdict": verdict, "case_version_id": version_id}
                for id_, when, verdict, version_id in rows]


def _error(error):
    if isinstance(error, CaseError):
        return ProblemResult(status=error.result.status, data=error.result.data)
    if isinstance(error, DocumentError):
        return ProblemResult(status="failed", data={"reason": error.code, **error.details})
    return ProblemResult(status="failed", data={"reason": "case_data_invalid_or_too_large"})


def _with_store(action, *args, snapshot=False):
    with open_store() as projects:
        store = ProblemStore(projects)
        if snapshot:
            with projects.read_snapshot():
                return action(store, *args)
        return action(store, *args)


@dataclass(frozen=True)
class CheckContext:
    version: dict
    state: ProblemState
    check: Check
    basis: str
    documents: list[str]
    stale: list[str]


class ProblemService:
    def __init__(self, config, engine_version: str, clock=None, *, run_worker):
        self.roots = config.import_roots
        self.engine_version = engine_version
        self.clock = clock or partial(datetime.now, UTC)
        self.prediction = PredictionWorker(run_worker)

    async def call(self, operation, request, *, edited_table: ImportedDocument | None = None) -> ProblemResult:
        try:
            if isinstance(request, (ReadProblem, ReadProblemSource)):
                return await asyncio.to_thread(_with_store, self._read, request, snapshot=True)
            claim = await asyncio.to_thread(_with_store, ProblemStore.claim, operation, request, self.clock(),
                                            REQUEST_LEASE_SECONDS)
        except (CaseError, DocumentError, StoreError, ValidationError) as error:
            return _error(error)
        if not isinstance(claim, Claim):
            return cast(ProblemResult, claim)  # ProblemStore.result_model is ProblemResult
        try:
            return cast(ProblemResult, await self._mutate(request, claim, edited_table))
        except PredictionUnavailable as error:
            data = {"case_id": request.case_id, **error.details}
            if isinstance(request, CheckProblem):
                data["check_id"] = request.check_id
            return ProblemResult(status="failed", data=data)
        except (CaseError, DocumentError, StoreError, ValidationError) as error:
            try:
                return await asyncio.to_thread(_with_store, ProblemStore.finish, claim, partial(_error, error))
            except CaseError as superseded:
                return _error(superseded)
        finally:
            try:
                await asyncio.to_thread(_with_store, ProblemStore.release, claim, self.clock())
            except (OSError, sqlite3.Error, StoreError):
                pass  # An unfinished request also becomes reclaimable at lease expiry.

    async def _mutate(self, request, claim, edited_table):
        if isinstance(request, CreateProblem):
            document = await asyncio.to_thread(import_document, request.concern, self.roots)
            return await asyncio.to_thread(self._finish, claim, self._create, request, document)
        if isinstance(request, UpdateProblem):
            documents = await self.prediction.import_sources([change.document for change in request.documents], self.roots)
            return await asyncio.to_thread(self._finish, claim, self._update, request, documents)
        if isinstance(request, CheckEditedPrediction):
            return await self._check_edited_prediction(request, claim, edited_table)
        if isinstance(request, CheckProblem):
            return await self._check(request, claim)
        return await asyncio.to_thread(_with_store, self._compare, request, claim)

    def _finish(self, claim, action, *args):
        with open_store() as projects:
            store = ProblemStore(projects)
            return store.finish(claim, lambda: action(store, *args, self.clock()))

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
        for change, document in zip(request.documents, documents, strict=True):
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
            data = {"case_id": case_id, **quote(record, request)}
            if record.get("source", {}).get("kind") == "spreadsheet":
                data["source"] = record["source"]
            return ProblemResult(status="complete", data=data)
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

    def _prepare_check(self, store, request):
        case_id, version_id = request.case_id, request.case_version_id
        with store.projects.read_snapshot():
            version, state = store.version(case_id, version_id)
            check = state.checks.get(request.check_id)
            if check is None:
                raise CaseError("check_not_found", check_id=request.check_id)
            basis, documents, stale = check_basis(state, check, self.engine_version)
            reusable = self._executions(store, case_id, version_id, version, state, self.clock())
            if (existing := reusable.get(check.id)) is not None:
                return existing, None, None
            context = CheckContext(version, state, check, basis, documents, stale)
            if isinstance(check, PredictionCheck) and not stale:
                return None, context, None
        result = run_check(check, documents, stale, lambda id_: store.record(case_id, id_, store.kind("document")))
        return None, context, result

    async def _check(self, request, claim):
        existing, context, result = await asyncio.to_thread(_with_store, self._prepare_check, request)
        if existing is not None:
            return await self._reuse_check(request, claim, existing)
        if isinstance(context.check, PredictionCheck) and not context.stale:
            return await self._prediction_check(request, claim, context)
        return await asyncio.to_thread(self._finish, claim, self._save_check, request, context, result)

    async def _reuse_check(self, request, claim, existing):
        response = self._check_response(request, *existing, reused=True)
        return await asyncio.to_thread(_with_store, ProblemStore.finish, claim, lambda: response)

    def _prediction_inputs(self, store, request, context):
        executions = self._executions(store, request.case_id, request.case_version_id,
                                      context.version, context.state, self.clock())
        if (existing := executions.get(context.check.id)) is not None:
            return existing, None
        table_id = context.state.documents[context.check.document_id].document_version_id
        return None, store.record(request.case_id, table_id, store.kind("document"))

    async def _prediction_check(self, request, claim, context):
        # Hold the worker slot through the save so a queued request can reuse the result.
        async with self.prediction.reserve_prediction():
            existing, table = await asyncio.to_thread(_with_store, self._prediction_inputs, request, context, snapshot=True)
            if existing is not None:
                return await self._reuse_check(request, claim, existing)
            result = await self.prediction.evaluate(context.check, table)
            return await asyncio.to_thread(self._finish, claim, self._save_check, request, context, result)

    def _editable_prediction(self, store, request):
        case_id = request.case_id
        head = store.head(case_id)
        if head.case_version_id != request.case_version_id:
            raise CaseError("case_version_conflict", status="conflict", case_id=case_id, case_version_id=head.case_version_id)
        version, state = store.version(case_id, request.case_version_id)
        check = state.checks.get(request.check_id)
        if not isinstance(check, PredictionCheck):
            raise CaseError("check_not_found", check_id=request.check_id)
        original = state.documents[check.document_id]
        if original.document_version_id != request.document_version_id:
            raise CaseError("prediction_document_changed", status="conflict", document_version_id=original.document_version_id)
        _, _, stale = check_basis(state, check, self.engine_version)
        if stale:
            raise CaseError("prediction_source_replaced", status="conflict")
        return head, version, state, check, original

    async def _check_edited_prediction(self, request, claim, table):
        if table is None or table.sha256 != request.snapshot_sha256:
            raise CaseError("prediction_snapshot_mismatch")
        async with self.prediction.reserve_prediction():
            _, _, _, check, _ = await asyncio.to_thread(_with_store, self._editable_prediction, request, snapshot=True)
            result = await self.prediction.evaluate(check, {"text": table.text, "source": table.source})
            return await asyncio.to_thread(self._finish, claim, self._save_edited_prediction, request, table, result)

    def _save_edited_prediction(self, store, request, table, result, when):
        case_id = request.case_id
        head, version, state, check, original = self._editable_prediction(store, request)
        if result["status"] != "complete":
            return ProblemResult(status=result["status"], missingInputs=result["missingInputs"], data={
                "case_id": case_id, "case_version_id": request.case_version_id, "check_id": request.check_id,
                "preview": result,
            })

        # Keep the registered document and its citations available to the rest of the case.
        saved = store.save_document(case_id, table, None, original.document_version_id, request.request_id, when, when)
        state.documents[saved.document_id] = saved
        check = check.model_copy(update={"document_id": saved.document_id})
        state.checks[check.id] = check
        state.previous_comparison_id = head.proposal_id or state.previous_comparison_id
        executions = self._executions(store, case_id, head.case_version_id, version, state, when)
        inherited = [item[0] for item in executions.values()]
        new_version_id = store.save_version(case_id, head.case_version_id, state, request.request_id, when, inherited)
        new_version = store.record(case_id, new_version_id, store.kind("case_version"))
        basis, documents, stale = check_basis(state, check, self.engine_version)
        context = CheckContext(new_version, state, check, basis, documents, stale)
        return self._save_check(store, request.model_copy(update={"case_version_id": new_version_id}), context, result, when)

    def _save_check(self, store, request, context, result, when):
        case_id, version_id = request.case_id, request.case_version_id
        latest = self._executions(store, case_id, version_id, context.version, context.state, when)
        if (existing := latest.get(context.check.id)) is not None:
            return self._check_response(request, *existing, reused=True)
        record = {"request_id": request.request_id, "case_version_id": version_id, "check_id": context.check.id,
                  "basis_sha256": context.basis, "engine_version": self.engine_version,
                  "document_version_ids": context.documents, "input": context.check.model_dump(mode="json"),
                  "recorded_at": stamp(when), "result": result}
        execution_id = store.save_execution(case_id, record, [version_id, *context.documents], when)
        return self._check_response(request, execution_id, record)

    @staticmethod
    def _check_response(request, execution_id, record, *, reused=False):
        result = record["result"]
        data = result["data"]
        if record["input"]["operation"] in {"workflow", "prediction"} and data is not None:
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
