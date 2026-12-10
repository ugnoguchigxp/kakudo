"""Transactions, immutable records, and request leases over Project Store."""

from dataclasses import dataclass
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
import json
from uuid import uuid4

from kakudo.project_store import ProjectStore, canonical

from .contracts import CaseResult, CaseState, DocumentRef, Request
from .documents import ImportedDocument


def stamp(when: datetime) -> str:
    return when.astimezone(UTC).isoformat(timespec="microseconds")


class CaseError(ValueError):
    def __init__(self, code: str, *, status="failed", **details):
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
    def __init__(self, project_store: ProjectStore):
        self.projects = project_store
        self.db = project_store.db

    def head(self, case_id: str) -> CaseHead:
        row = self.db.execute("SELECT case_version_id, proposal_id, evidence_version FROM rfp_cases WHERE case_id = ?",
                              (case_id,)).fetchone()
        if row is None:
            raise CaseError("case_not_found")
        return CaseHead(*row)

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
                                 WHERE project_id = ? AND id = ? AND kind = 'rfp_document'""",
                              (case_id, document_version_id)).fetchone()
        if row is None:
            raise CaseError("record_not_found", record_id=document_version_id)
        return row[0]

    def version(self, case_id: str, version_id: str) -> tuple[dict, CaseState]:
        record = self.record(case_id, version_id, "rfp_case_version")
        return record, CaseState.model_validate_json(json.dumps(record["state"]))

    def claim(self, operation: str, request: Request, when: datetime, lease_seconds: int) -> Claim | CaseResult:
        args = request.model_dump(mode="json", by_alias=True, exclude_unset=True)
        # Explicit defaults are equivalent to omitted defaults except for an update that clears a study.
        fingerprint_args = request.model_dump(mode="json", by_alias=True)
        if "study" in fingerprint_args and "study" not in args:
            fingerprint_args.pop("study")
        _, digest = canonical({"operation": operation, "arguments": fingerprint_args})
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
            if saved_digest != digest:
                raise CaseError("request_id_conflict", status="conflict", request_id=request.request_id)
            if result is not None:
                return CaseResult.model_validate_json(result)
            if lease_until > received:
                return CaseResult(status="running", data={"request_id": request.request_id, "generation": generation})
            generation += 1
            self.db.execute("UPDATE rfp_requests SET generation = ?, lease_until = ? WHERE request_id = ?",
                            (generation, expiry, request.request_id))
            return Claim(request.request_id, generation, datetime.fromisoformat(original))

    def finish(self, claim: Claim, action) -> CaseResult:
        with self.projects.write():
            row = self.db.execute("SELECT generation, result FROM rfp_requests WHERE request_id = ?",
                                  (claim.request_id,)).fetchone()
            if not row or row[0] != claim.generation:
                raise CaseError("request_superseded", status="conflict", request_id=claim.request_id)
            if row[1] is not None:
                return CaseResult.model_validate_json(row[1])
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
        created = self.projects.save_case_artifact(case_id, "rfp_document", payload, label=document.label,
                                                   inputs=[previous] if previous else [], stamp=stamp(when))
        return DocumentRef(document_version_id=created, **{key: payload[key] for key in (
            "document_id", "label", "sha256", "line_count", "available_at")})

    def save_version(self, case_id: str, parent: str | None, state: CaseState, request_id: str, when: datetime,
                     inherited: Sequence[str] = ()) -> str:
        payload = {"parent_case_version_id": parent, "available_at": stamp(when), "request_id": request_id,
                   "inherited_execution_ids": list(inherited), "state": state.model_dump(mode="json", by_alias=True)}
        inputs = [doc.document_version_id for doc in state.documents.values()]
        inputs.extend(inherited)
        if parent is not None:
            inputs.append(parent)
        version_id = self.projects.save_case_artifact(case_id, "rfp_case_version", payload, inputs=inputs,
                                                       stamp=stamp(when))
        if parent is None:
            self.db.execute("INSERT INTO rfp_cases (case_id, case_version_id) VALUES (?, ?)", (case_id, version_id))
        else:
            self.db.execute("""UPDATE rfp_cases SET case_version_id = ?, proposal_id = NULL, evidence_version = 0
                               WHERE case_id = ?""",
                            (version_id, case_id))
        return version_id

    def executions(self, case_id: str, version_id: str, record: dict, as_of: datetime) -> list[tuple[str, dict]]:
        inherited = record["inherited_execution_ids"]
        rows = self.db.execute("""SELECT id, payload FROM artifacts
                                  WHERE project_id = ? AND kind = 'rfp_execution' AND created_at <= ?
                                  AND (json_extract(payload, '$.case_version_id') = ?
                                       OR id IN (SELECT value FROM json_each(?)))
                                  ORDER BY created_at DESC, rowid DESC""",
                               (case_id, stamp(as_of), version_id, json.dumps(inherited)))
        return [(id_, json.loads(payload)) for id_, payload in rows]

    def save_execution(self, case_id: str, record: dict, inputs: list[str], when: datetime) -> str:
        artifact = self.projects.save_case_artifact(case_id, "rfp_execution", record, inputs=inputs, stamp=stamp(when))
        self.db.execute("""UPDATE rfp_cases SET evidence_version = evidence_version + 1
                           WHERE case_id = ? AND case_version_id = ?""", (case_id, record["case_version_id"]))
        return artifact

    def save_proposal(self, case_id: str, record: dict, inputs: list[str], when: datetime) -> str:
        return self.projects.save_case_artifact(case_id, "rfp_proposal", record, inputs=inputs, stamp=stamp(when))

    def promote(self, case_id: str, basis: CaseHead, proposal_id: str) -> bool:
        return self.db.execute("""UPDATE rfp_cases SET proposal_id = ?
                                  WHERE case_id = ? AND case_version_id = ? AND proposal_id IS ? AND evidence_version = ?""",
                               (proposal_id, case_id, basis.case_version_id, basis.proposal_id,
                                basis.evidence_version)).rowcount == 1
