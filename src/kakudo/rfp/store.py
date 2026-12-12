"""Transactions, immutable records, and request leases over Project Store."""

from dataclasses import dataclass
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
import json
from uuid import uuid4

from kakudo.project_store import ProjectStore, canonical

from .contracts import CaseResult, CaseState, CaseStatus, DocumentRef, Request
from .documents import ImportedDocument


def stamp(when: datetime) -> str:
    return when.astimezone(UTC).isoformat(timespec="microseconds")


class CaseError(ValueError):
    def __init__(self, code: str, *, status: CaseStatus = "failed", **details):
        super().__init__(code)
        self.result = CaseResult(status=status, data={"reason": code, **details})


@dataclass(frozen=True)
class Claim:
    request_id: str
    generation: int
    received_at: datetime


@dataclass(frozen=True)
class CaseHead:
    case_version_id: str
    proposal_id: str | None
    evidence_version: int


class CaseStore:
    domain = "rfp"
    state_model = CaseState
    result_model = CaseResult
    clearable_fields = ("study",)
    explicit_clear_fields = ("calibration", "scope_review")

    def __init__(self, project_store: ProjectStore):
        self.projects = project_store
        self.db = project_store.db

    def head(self, case_id: str) -> CaseHead:
        # The original RFP heads table also holds problem heads. The artifact kind isolates their contracts.
        row = self.db.execute("""SELECT c.case_version_id, c.proposal_id, c.evidence_version
                                 FROM rfp_cases c JOIN artifacts a ON a.id = c.case_version_id
                                 WHERE c.case_id = ? AND a.kind = ?""",
                              (case_id, self.kind("case_version"))).fetchone()
        if row is None:
            raise CaseError("case_not_found")
        return CaseHead(*row)

    def kind(self, record_type: str) -> str:
        return f"{self.domain}_{record_type}"

    def record_text(self, case_id: str, artifact_id: str, kind: str) -> str:
        row = self.db.execute("SELECT payload FROM artifacts WHERE project_id = ? AND id = ? AND kind = ?",
                              (case_id, artifact_id, kind)).fetchone()
        if row is None:
            raise CaseError("record_not_found", record_id=artifact_id)
        return row[0]

    def record(self, case_id: str, artifact_id: str, kind: str) -> dict:
        return json.loads(self.record_text(case_id, artifact_id, kind))

    def document_line_count(self, case_id: str, document_version_id: str) -> int:
        row = self.db.execute("""SELECT json_extract(payload, '$.line_count') FROM artifacts
                                 WHERE project_id = ? AND id = ? AND kind = ?""",
                              (case_id, document_version_id, self.kind("document"))).fetchone()
        if row is None:
            raise CaseError("record_not_found", record_id=document_version_id)
        return row[0]

    def version(self, case_id: str, version_id: str):
        record = self.record(case_id, version_id, self.kind("case_version"))
        return record, self.state_model.model_validate_json(json.dumps(record["state"]))

    def claim(self, operation: str, request: Request, when: datetime, lease_seconds: int) -> Claim | CaseResult:
        args = request.model_dump(mode="json", by_alias=True, exclude_unset=True)
        # For fields that a patch can clear, explicit null and omission have different effects.
        fingerprint_args = request.model_dump(mode="json", by_alias=True)
        for field in self.clearable_fields:
            if field not in args:
                fingerprint_args.pop(field, None)
        for key, default in (("check_ids", None), ("decision_preview", False), ("summary", False)):
            if key in fingerprint_args and fingerprint_args[key] == default:
                fingerprint_args.pop(key)
        fingerprint = {"operation": operation, "arguments": fingerprint_args}
        _, legacy_digest = canonical(fingerprint)
        digest = legacy_digest
        if any(key in fingerprint_args for key in self.explicit_clear_fields):
            # Mark patched requests, including those that leave every field unchanged.
            cleared = [key for key in self.explicit_clear_fields if key in args and args[key] is None]
            _, digest = canonical({**fingerprint, "cleared": cleared})
        case_id = getattr(request, "case_id", None)
        expiry = stamp(when + timedelta(seconds=lease_seconds))
        received = stamp(when)
        with self.projects.write():
            row = self.db.execute("""SELECT fingerprint, generation, received_at, lease_until, result
                                     FROM rfp_requests WHERE request_id = ?""", (request.request_id,)).fetchone()
            if row is None:
                if case_id is not None:
                    self.head(case_id)
                self.db.execute("INSERT INTO rfp_requests VALUES (?, ?, ?, 1, ?, ?, NULL)",
                                (request.request_id, case_id, digest, received, expiry))
                return Claim(request.request_id, 1, when)
            saved_digest, generation, original, lease_until, result = row
            if saved_digest not in (digest, legacy_digest):
                raise CaseError("request_id_conflict", status="conflict", request_id=request.request_id)
            if result is not None:
                return self.result_model.model_validate_json(result)
            if lease_until > received:
                return self.result_model(status="running", data={"request_id": request.request_id,
                                                                  "generation": generation})
            generation += 1
            self.db.execute("UPDATE rfp_requests SET fingerprint = ?, generation = ?, lease_until = ? WHERE request_id = ?",
                            (digest, generation, expiry, request.request_id))
            return Claim(request.request_id, generation, datetime.fromisoformat(original))

    def finish(self, claim: Claim, action) -> CaseResult:
        with self.projects.write():
            row = self.db.execute("SELECT generation, result FROM rfp_requests WHERE request_id = ?",
                                  (claim.request_id,)).fetchone()
            if not row or row[0] != claim.generation:
                raise CaseError("request_superseded", status="conflict", request_id=claim.request_id)
            if row[1] is not None:
                return self.result_model.model_validate_json(row[1])
            result = action()
            self.db.execute("UPDATE rfp_requests SET case_id = COALESCE(case_id, ?), result = ? WHERE request_id = ?",
                            ((result.data or {}).get("case_id"), result.model_dump_json(), claim.request_id))
            return result

    def release(self, claim: Claim, when: datetime) -> None:
        with self.projects.write():
            self.db.execute("""UPDATE rfp_requests SET lease_until = ?
                               WHERE request_id = ? AND generation = ? AND result IS NULL""",
                            (stamp(when), claim.request_id, claim.generation))

    def new_case(self, name: str, when: datetime) -> str:
        return self.projects._new_project(name, stamp(when))

    def save_document(self, case_id: str, document: ImportedDocument, document_id: str | None,
                      previous: str | None, request_id: str, observed: datetime, when: datetime) -> DocumentRef:
        payload = {"document_id": document_id or str(uuid4()), "label": document.label, "text": document.text,
                   "sha256": document.sha256, "line_count": document.line_count, "source": document.source,
                   "request_id": request_id, "observed_at": stamp(observed), "available_at": stamp(when)}
        created = self.projects.save_case_artifact(case_id, self.kind("document"), payload, label=document.label,
                                                   inputs=[previous] if previous else [], stamp=stamp(when))
        return DocumentRef(document_version_id=created, **{key: payload[key] for key in (
            "document_id", "label", "sha256", "line_count", "available_at")})

    def version_inputs(self, state):
        inputs = [*state.adoptions, *state.poc_timings]
        for decision in state.poc_decisions.values():
            inputs.extend([decision.proposal_id, decision.citation.document_version_id, *decision.execution_ids])
        for timing in state.poc_timings.values():
            inputs.append(timing.citation.document_version_id)
        for observation in state.production_observations.values():
            inputs.extend([observation.proposal_id, observation.execution_id, observation.citation.document_version_id])
        return inputs

    def save_version(self, case_id: str, parent: str | None, state, request_id: str, when: datetime,
                     inherited: Sequence[str] = ()) -> str:
        payload = {"parent_case_version_id": parent, "available_at": stamp(when), "request_id": request_id,
                   "inherited_execution_ids": list(inherited), "state": state.model_dump(mode="json", by_alias=True)}
        inputs = [doc.document_version_id for doc in state.documents.values()]
        inputs.extend(self.version_inputs(state))
        inputs.extend(inherited)
        if parent is not None:
            inputs.append(parent)
        version_id = self.projects.save_case_artifact(case_id, self.kind("case_version"), payload, inputs=inputs,
                                                       stamp=stamp(when))
        if parent is None:
            self.db.execute("INSERT INTO rfp_cases (case_id, case_version_id) VALUES (?, ?)", (case_id, version_id))
        else:
            self.db.execute("""UPDATE rfp_cases SET case_version_id = ?, proposal_id = NULL, evidence_version = 0
                               WHERE case_id = ?""",
                            (version_id, case_id))
        return version_id

    def executions(self, case_id: str, version_id: str, record: dict, as_of: datetime, *,
                   omit_traces: bool = False) -> list[tuple[str, dict]]:
        inherited = record["inherited_execution_ids"]
        payload = "json_remove(payload, '$.result.data.traces')" if omit_traces else "payload"
        rows = self.db.execute(f"""SELECT id, {payload} FROM artifacts
                                   WHERE project_id = ? AND kind = ? AND created_at <= ?
                                   AND (json_extract(payload, '$.case_version_id') = ?
                                        OR id IN (SELECT value FROM json_each(?)))
                                   ORDER BY created_at DESC, rowid DESC""",
                               (case_id, self.kind("execution"), stamp(as_of), version_id, json.dumps(inherited)))
        return [(id_, json.loads(payload)) for id_, payload in rows]

    def save_execution(self, case_id: str, record: dict, inputs: list[str], when: datetime) -> str:
        artifact = self.projects.save_case_artifact(case_id, self.kind("execution"), record, inputs=inputs, stamp=stamp(when))
        self.db.execute("""UPDATE rfp_cases SET evidence_version = evidence_version + 1
                           WHERE case_id = ? AND case_version_id = ?""", (case_id, record["case_version_id"]))
        return artifact

    def save_proposal(self, case_id: str, record: dict, inputs: list[str], when: datetime) -> str:
        return self.projects.save_case_artifact(case_id, self.kind("proposal"), record, inputs=inputs, stamp=stamp(when))

    def promote(self, case_id: str, basis: CaseHead, proposal_id: str) -> bool:
        return self.db.execute("""UPDATE rfp_cases SET proposal_id = ?
                                  WHERE case_id = ? AND case_version_id = ? AND proposal_id IS ? AND evidence_version = ?""",
                               (proposal_id, case_id, basis.case_version_id, basis.proposal_id,
                                basis.evidence_version)).rowcount == 1
