"""Versioned SQLite storage outside the analyzed project."""

from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import sys


MODEL_VERSION = f"test-optimization-v6-{sys.version_info.major}.{sys.version_info.minor}"


@contextmanager
def open_cache(project, identity, cache_dir, enabled=True):
    if not enabled:
        yield AnalysisCache(None)
        return
    base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "kakudo" / "test-optimization"
    directory = Path(cache_dir).expanduser().resolve() if cache_dir is not None else base.resolve()
    if directory.is_relative_to(project):
        raise ValueError("Place the analysis cache outside the selected project")
    directory.mkdir(mode=0o700, exist_ok=True, parents=True)
    key = sha256(os.fsencode(project) + repr(identity).encode()).hexdigest()
    file = directory / (key + ".sqlite3")
    if file.exists() and (file.is_symlink() or file.stat().st_nlink != 1):
        raise ValueError("The analysis cache must be a regular file")
    descriptor = os.open(file, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    os.close(descriptor)
    db = sqlite3.connect(file, timeout=5)
    try:
        db.execute("PRAGMA trusted_schema = OFF")
        db.execute("""CREATE TABLE IF NOT EXISTS scan_cache (
                      key TEXT PRIMARY KEY, version TEXT NOT NULL, stamp TEXT NOT NULL, data TEXT NOT NULL
                      )""")
        store = AnalysisCache(db)
        yield store
    finally:
        db.close()


class AnalysisCache:
    def __init__(self, db):
        self.db = db

    def load(self, prefix):
        if self.db is None:
            return {}
        rows = self.db.execute(
            "SELECT key, stamp, data FROM scan_cache WHERE version = ? AND key >= ? AND key < ?",
            (MODEL_VERSION, prefix, prefix + "\U0010ffff"),
        )
        # Keep unchanged summaries serialized until they are actually needed.
        return {key[len(prefix):]: (stamp, data) for key, stamp, data in rows}

    def get(self, key, stamp):
        if self.db is None:
            return None
        row = self.db.execute("SELECT data FROM scan_cache WHERE key = ? AND version = ? AND stamp = ?",
                              (key, MODEL_VERSION, stamp)).fetchone()
        return json.loads(row[0]) if row else None

    def save(self, entries, removed=()):
        if self.db is None:
            return
        with self.db:
            self.db.executemany("DELETE FROM scan_cache WHERE key = ?", ((key,) for key in removed))
            self.db.executemany(
                "INSERT OR REPLACE INTO scan_cache VALUES (?, ?, ?, ?)",
                ((key, MODEL_VERSION, stamp, json.dumps(data, separators=(",", ":"))) for key, stamp, data in entries),
            )


def dependency_graph(cache, language, records, known, files, configuration, resolve):
    """Reuse resolved imports while their source and name resolution inputs match."""
    prefix = f"dependencies:{language}:"
    previous = cache.load(prefix) if cache else {}
    namespace = sha256(repr((configuration, sorted(known))).encode("utf-8", "surrogateescape")).hexdigest()
    forward, unresolved = {}, known - files
    updates, reused = [], 0
    for path in sorted(files):
        stamp = namespace + ":" + records[path]["oid"] + ":" + records[path].get("collection", "")
        saved = previous.get(path)
        if saved is not None and saved[0] == stamp:
            links, unknown = json.loads(saved[1])
            forward[path] = set(links)
            reused += 1
        else:
            links, unknown = resolve(path)
            forward[path] = links
            if cache:
                updates.append((prefix + path, stamp, [sorted(links), unknown]))
        if unknown:
            unresolved.add(path)
    if cache:
        cache.save(updates, (prefix + path for path in previous.keys() - files))
    return forward, unresolved, reused
