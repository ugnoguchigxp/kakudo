"""Run the RFP workflow with short transactions around the existing engines."""

import asyncio
from datetime import UTC, datetime
from functools import partial
import sqlite3

from pydantic import ValidationError

from kakudo.project_store import StoreError, open_store

from .case import apply_changes, validate_state
from .checks import local_check, prepare, reusable_executions
from .contracts import (
    CaseResult, CaseState, CheckCase, CreateCase, EffortCheck, ProposeCase, ReadCase, ReadDocument,
    SloCheck, TestPlanCheck, UpdateCase,
)
from .documents import DocumentError, import_document, import_documents, quote, utf8_page
from .proposal import current_at, evaluate
from .store import CaseError, CaseHead, CaseStore, Claim, stamp


def _with_store(action, *args, snapshot=False):
    with open_store() as projects:
        store = CaseStore(projects)
        if snapshot:
            with projects.read_snapshot():
                return action(store, *args)
        return action(store, *args)


class RfpService:
    def __init__(self, config, calculations, engine_version: str, clock=None):
        self.roots = config.import_roots
        self.calculations = calculations
        self.engine_version = engine_version
        self.clock = clock or partial(datetime.now, UTC)

    async def call(self, operation: str, request) -> CaseResult:
        if isinstance(request, (ReadCase, ReadDocument)):
            try:
                return await asyncio.to_thread(_with_store, self._read, request, snapshot=True)
            except CaseError as error:
                return error.result
            except DocumentError as error:
                return CaseResult(status="failed", data={"reason": error.code})

        lease = 620 if isinstance(request, CheckCase) else 60
        try:
            claimed = await asyncio.to_thread(_with_store, CaseStore.claim, operation, request, self.clock(), lease)
        except CaseError as error:
            return error.result
        if not isinstance(claimed, Claim):
            return claimed
        try:
            return await self._mutate(request, claimed)
        except (CaseError, DocumentError, ValidationError, StoreError) as error:
            if isinstance(error, CaseError):
                result = error.result
            elif isinstance(error, DocumentError):
                result = CaseResult(status="failed", data={"reason": error.code})
            else:
                result = CaseResult(status="failed", data={"reason": "case_data_invalid_or_too_large"})
            try:
                return await asyncio.to_thread(_with_store, CaseStore.finish, claimed, lambda: result)
            except CaseError as superseded:
                return superseded.result
        finally:
            try:
                await asyncio.to_thread(_with_store, CaseStore.release, claimed, self.clock())
            except (OSError, sqlite3.Error, StoreError):
                # The lease also recovers a request if the process or connection was lost.
                pass

    async def _mutate(self, request, claim: Claim) -> CaseResult:
        if isinstance(request, CreateCase):
            document = await asyncio.to_thread(import_document, request.rfp, self.roots)
            return await asyncio.to_thread(self._finish, claim, self._create, request, document)
        if isinstance(request, UpdateCase):
            sources = [change.document for change in request.documents]
            if request.answer:
                sources.append(request.answer.document)
            documents = await asyncio.to_thread(import_documents, sources, self.roots)
            answer = documents.pop() if request.answer else None
            return await asyncio.to_thread(self._finish, claim, self._update, request, documents, answer)
        if isinstance(request, CheckCase):
            check, prepared = await asyncio.to_thread(_with_store, self._prepare, request)
            result = await self._check(request.case_id, check, prepared)
            return await asyncio.to_thread(self._finish, claim, self._save_check, request, check, prepared, result)
        draft = await asyncio.to_thread(_with_store, self._propose, request, claim.received_at)
        return await asyncio.to_thread(self._finish, claim, self._save_proposal, request, draft)

    def _finish(self, claim: Claim, action, *args) -> CaseResult:
        with open_store() as projects:
            store = CaseStore(projects)
            return store.finish(claim, lambda: action(store, self.clock(), *args))

    def _create(self, store: CaseStore, when: datetime, request: CreateCase, document) -> CaseResult:
        case_id = store.new_case(request.name, when)
        rfp = store.save_document(case_id, document, None, None, request.request_id, when, when)
        state = CaseState(rfp_document_id=rfp.document_id, documents={rfp.document_id: rfp})
        version_id = store.save_version(case_id, None, state, request.request_id, when)
        return CaseResult(status="complete", data={"case_id": case_id, "case_version_id": version_id,
                                                   "rfp": rfp.model_dump(mode="json")})

    def _update(self, store: CaseStore, when: datetime, request: UpdateCase, documents, answer) -> CaseResult:
        case_id = request.case_id
        head = store.head(case_id)
        parent_id = request.base_case_version_id
        if head.case_version_id != parent_id:
            raise CaseError("case_version_conflict", status="conflict", case_id=case_id,
                            case_version_id=head.case_version_id)
        parent, state = store.version(case_id, parent_id)
        added = []
        for change, document in zip(request.documents, documents):
            previous = state.documents.get(change.document_id) if change.document_id else None
            if change.document_id and previous is None:
                raise CaseError("document_not_in_case", document_id=change.document_id)
            added.append(store.save_document(case_id, document, change.document_id,
                                             previous.document_version_id if previous else None,
                                             request.request_id, when, when))
        answer_ref = (store.save_document(case_id, answer, None, None, request.request_id, request.answer.observed_at, when)
                      if answer else None)
        state = apply_changes(state, request, added, answer_ref, when)
        validate_state(store, case_id, state, when, request.receipts)

        records = store.executions(case_id, parent_id, parent, when)
        reusable = reusable_executions(state, records, when, self.engine_version)
        inherited = {id_: execution_id for id_, (execution_id, _) in reusable.items()}
        version_id = store.save_version(case_id, parent_id, state, request.request_id, when, list(inherited.values()))
        return CaseResult(status="complete", data={"case_id": case_id, "case_version_id": version_id,
                                                   "documents": [item.model_dump(mode="json") for item in added],
                                                   "answer": answer_ref.model_dump(mode="json") if answer_ref else None,
                                                   "recheck_ids": sorted(state.checks.keys() - reusable.keys()),
                                                   "reused_executions": inherited})

    def _read(self, store: CaseStore, request: ReadCase | ReadDocument) -> CaseResult:
        case_id = request.case_id
        if isinstance(request, ReadDocument):
            record = store.record(case_id, request.document_version_id, "rfp_document")
            data = quote(record, request)
        elif request.cursor is not None:
            selected = (("case_version_id", "rfp_case_version"), ("execution_id", "rfp_execution"),
                        ("proposal_id", "rfp_proposal"))
            key, kind = next((key, kind) for key, kind in selected if getattr(request, key) is not None)
            record_id = getattr(request, key)
            raw = store.record_text(case_id, record_id, kind).encode("utf-8")
            text, next_cursor = utf8_page(raw, request.cursor, len(raw), request.max_bytes)
            data = {key: record_id, "text": text, "next_cursor": next_cursor}
        elif request.execution_id is not None:
            data = {"execution_id": request.execution_id, **store.record(case_id, request.execution_id, "rfp_execution")}
        elif request.proposal_id is not None:
            data = {"proposal_id": request.proposal_id, **store.record(case_id, request.proposal_id, "rfp_proposal")}
        else:
            head = store.head(case_id)
            version_id = request.case_version_id or head.case_version_id
            record, state = store.version(case_id, version_id)
            when = self.clock()
            executions = store.executions(case_id, version_id, record, when)
            usable = reusable_executions(state, executions, when, self.engine_version)
            data = {"case_version_id": version_id, **record, "recheck_ids": sorted(state.checks.keys() - usable.keys()),
                    "executions": {id_: execution_id for id_, (execution_id, _) in usable.items()}}
            if request.case_version_id is None:
                proposal = store.record(case_id, head.proposal_id, "rfp_proposal") if head.proposal_id else None
                data["current_proposal_id"] = head.proposal_id
                data["proposal_status"] = ("current" if proposal and proposal["engine_version"] == self.engine_version
                                           and current_at(proposal, when)
                                           and proposal["evidence_version"] == head.evidence_version else "reevaluate")
        return CaseResult(status="complete", data={"case_id": case_id, **data})

    def _prepare(self, store: CaseStore, request: CheckCase):
        _, state = store.version(request.case_id, request.case_version_id)
        check = state.checks.get(request.check_id)
        if check is None:
            raise CaseError("check_not_found", check_id=request.check_id)
        return check, prepare(state, check, self.clock(), self.engine_version)

    async def _check(self, case_id, check, prepared):
        engine = prepared.engine
        if engine is None:
            return {"status": "needs_input", "verdict": "needs_input", "data": None}
        if isinstance(engine, EffortCheck):
            raw = await self.calculations.compute("effort", engine.input)
            return {**raw, "verdict": "needs_input" if raw["status"] == "needs_input" else "supporting"}
        if isinstance(engine, SloCheck):
            raw = await self.calculations.compute("slo", engine.input)
            verdict = "conditional" if prepared.assumptions else "verified" if raw["data"]["status"] == "within" else "failed"
            return {**raw, "verdict": verdict}
        if isinstance(engine, TestPlanCheck):
            raw = await self.calculations.test_plan(engine.input, record=False)
            return {**raw, "verdict": "needs_input" if raw["status"] == "needs_input" else "supporting"}

        def execute(store):
            return local_check(prepared, check, lambda id_: store.record(case_id, id_, "rfp_document"))

        async with self.calculations.instant_slots:
            try:
                return await asyncio.to_thread(_with_store, execute)
            except (OSError, ValueError) as error:
                if isinstance(error, CaseError):
                    raise
                return {"status": "partial", "verdict": "partial", "data": None,
                        "missingInputs": [{"field": check.id, "reason": "check_engine_rejected_input"}]}

    def _save_check(self, store: CaseStore, when: datetime, request: CheckCase, check, prepared, result: dict) -> CaseResult:
        case_id = request.case_id
        operation = check.engine.operation
        assumptions = [*prepared.assumptions, *result.get("assumptions", [])]
        missing = [*prepared.missing, *result.get("missingInputs", [])]
        inputs = prepared.engine.model_dump(mode="json", by_alias=True) if prepared.engine else None
        verdict = "conditional" if check.purpose == "explore" and result["verdict"] in ("failed", "verified") else result["verdict"]
        status = "conditional" if verdict == "conditional" else result["status"]
        record = {"case_version_id": request.case_version_id, "request_id": request.request_id,
                  "check_id": check.id, "hypothesis_id": check.hypothesis_id, "option_id": check.option_id,
                  "requirement_ids": check.requirement_ids, "operation": operation, "purpose": check.purpose,
                  "engine_version": self.engine_version,
                  "basis_sha256": prepared.basis, "documents": prepared.document_ids, "inputs": inputs,
                  "status": status, "verdict": verdict, "data": result["data"],
                  "assumptions": assumptions, "premise_assumptions": prepared.assumptions,
                  "missingInputs": missing, "recorded_at": stamp(when),
                  "seed": result.get("seed"), "trials": result.get("trials")}
        execution_id = store.save_execution(case_id, record, [request.case_version_id, *prepared.document_ids], when)
        return CaseResult(status=status, assumptions=assumptions, missingInputs=missing,
                          provenance={"engine_version": self.engine_version, "basis_sha256": prepared.basis,
                                      "documents": prepared.document_ids, "seed": record["seed"], "trials": record["trials"]},
                          data={"case_id": case_id, "case_version_id": request.case_version_id, "execution_id": execution_id,
                                "check_id": check.id, "option_id": check.option_id, "verdict": verdict,
                                "operation": operation, "report": _check_summary(operation, result["data"])})

    def _propose(self, store: CaseStore, request: ProposeCase, received_at: datetime) -> dict:
        as_of = request.as_of or received_at
        record, state = store.version(request.case_id, request.case_version_id)
        if as_of < datetime.fromisoformat(record["available_at"]):
            raise CaseError("case_version_not_available_at_evaluation_time")
        records = store.executions(request.case_id, request.case_version_id, record, as_of)
        evidence_version = sum(row["case_version_id"] == request.case_version_id for _, row in records)
        current_version = self.engine_version if request.as_of is None else None
        reusable = reusable_executions(state, records, as_of, current_version)
        data = evaluate(state, reusable, as_of)
        return {**data, "case_version_id": request.case_version_id, "request_id": request.request_id,
                "evidence_version": evidence_version, "engine_version": self.engine_version,
                "executions": {id_: execution_id for id_, (execution_id, _) in reusable.items()},
                "recheck_ids": sorted(state.checks.keys() - reusable.keys())}

    def _save_proposal(self, store: CaseStore, when: datetime, request: ProposeCase, draft: dict) -> CaseResult:
        case_id = request.case_id
        proposal_id = store.save_proposal(case_id, draft, [request.case_version_id, *draft["executions"].values()], when)
        basis = CaseHead(request.case_version_id, request.expected_proposal_id, draft["evidence_version"])
        if request.as_of is not None:
            promotion = "replay"
        elif not current_at(draft, self.clock()):
            promotion = "deadline_changed"
        else:
            promotion = "current" if store.promote(case_id, basis, proposal_id) else "case_or_evidence_changed"
        status = "partial" if draft["recheck_ids"] or not draft["options"] else "complete"
        return CaseResult(status=status, data={"case_id": case_id, "proposal_id": proposal_id,
                                              "promotion": promotion, **draft})


def _check_summary(operation: str, data: dict | None) -> dict | None:
    if data is None:
        return None
    fields = {
        "constraint": ("status", "proof", "conflicts", "repair", "confirmations"),
        "design": ("adoption", "solve", "candidate_shortages", "confirmations", "business_checks"),
        "virtual_if": ("scenario", "success", "error", "state_assertions"),
        "effort": ("acceptedPersonDays", "completionCalendarDays", "acceptanceRate"),
        "test_plan": ("projectId", "projectName", "plannedTime"),
    }.get(operation)
    return {key: data[key] for key in fields if key in data} if fields else data
