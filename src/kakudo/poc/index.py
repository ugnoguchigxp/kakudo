"""Read one Project Store snapshot and cache compact immutable projections in SQLite."""

from contextlib import closing
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
import json
import sqlite3
from time import perf_counter

from kakudo.project_store import _open_file, canonical, open_store
from kakudo.rfp.store import CaseStore, stamp

from .projection import PROJECTIONS

INDEX_VERSION = 4
INDEX_FILENAME = "poc-index.sqlite3"


@dataclass(frozen=True)
class Record:
    id: str
    available_at: str
    data: dict


@dataclass
class CaseHistory:
    id: str
    name: str
    versions: dict[str, Record] = field(default_factory=dict)
    executions: dict[str, Record] = field(default_factory=dict)
    proposals: dict[str, Record] = field(default_factory=dict)
    documents: set[str] = field(default_factory=set)

    @property
    def current(self):
        return next(reversed(self.versions.values()))


def _remove_deleted(source, cache):
    ids = [row[0] for row in cache.execute("SELECT id FROM projections")]
    if not ids:
        return
    # Use the current store, including records later than a historical query's cutoff.
    present = {row[0] for row in source.execute(
        """SELECT a.id FROM json_each(?) AS wanted
           JOIN artifacts a ON a.id = wanted.value
           JOIN rfp_cases c ON c.case_id = a.project_id""", (json.dumps(ids),)
    )}
    cache.executemany("DELETE FROM projections WHERE id = ?", ((id_,) for id_ in ids if id_ not in present))


def _cached_projection(cache, id_, digest):
    row = cache.execute("SELECT payload FROM projections WHERE id = ? AND digest = ? AND version = ?",
                        (id_, digest, INDEX_VERSION)).fetchone()
    if row is None:
        return None
    try:
        data = json.loads(row[0])
        return data if isinstance(data, dict) and data else None
    except (ValueError, RecursionError):
        return None


def _snapshot(store, cache, as_of, case_ids):
    source = store.db
    cases = CaseStore(store)
    histories = {}
    hits = misses = 0
    rows = source.execute(
        """SELECT a.id, a.project_id, p.name, a.kind, a.created_at, a.payload_sha256
           FROM artifacts a JOIN rfp_cases c ON c.case_id = a.project_id
           JOIN projects p ON p.id = a.project_id
           WHERE a.created_at <= ? AND a.kind IN ('rfp_case_version', 'rfp_execution', 'rfp_proposal', 'rfp_document')
             AND (? OR a.project_id IN (SELECT value FROM json_each(?)))
           ORDER BY a.created_at, a.rowid""",
        (stamp(as_of), not case_ids, json.dumps(case_ids)),
    )
    collections = {
        "rfp_case_version": "versions",
        "rfp_execution": "executions",
        "rfp_proposal": "proposals",
    }
    for id_, case_id, name, kind, available_at, digest in rows:
        if case_id not in histories:
            histories[case_id] = CaseHistory(case_id, name)
        case = histories[case_id]
        if kind == "rfp_document":
            case.documents.add(id_)
            continue
        projected = _cached_projection(cache, id_, digest)
        if projected is not None:
            hits += 1
        else:
            raw = cases.record(case_id, id_, kind)
            projected = PROJECTIONS[kind](raw, partial(cases.record, case_id, kind="rfp_document"))
            cache.execute("INSERT OR REPLACE INTO projections VALUES (?, ?, ?, ?)",
                          (id_, digest, INDEX_VERSION, canonical(projected)[0]))
            misses += 1
        records = getattr(case, collections[kind])
        records[id_] = Record(id_, available_at, projected)
    complete = [case for case in histories.values() if case.versions]
    return complete, {"index_version": INDEX_VERSION, "reused_artifacts": hits, "projected_artifacts": misses}


def read_cases(as_of: datetime, case_ids: list[str]):
    started = perf_counter()
    with open_store() as store:
        index = store.path.with_name(INDEX_FILENAME)
        _open_file(index)
        with closing(sqlite3.connect(index, timeout=5)) as cache, cache:
            cache.execute("""CREATE TABLE IF NOT EXISTS projections (
                             id TEXT PRIMARY KEY, digest TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL)""")
            # Acquire the index writer before opening the source snapshot. No model work holds this lock.
            cache.execute("BEGIN IMMEDIATE")
            with store.read_snapshot():
                _remove_deleted(store.db, cache)
                cases, provenance = _snapshot(store, cache, as_of, case_ids)
    return cases, {**provenance, "index_ms": round((perf_counter() - started) * 1000, 3)}
