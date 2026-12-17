"""Durable local records of scanned projects and the results the development suite derives from them."""

from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
from time import monotonic
import uuid

from kakudo.project_value import EVALUATION_KIND, KINDS as PROJECT_VALUE_KINDS

SCHEMA_VERSION = 2
MAX_PAYLOAD_BYTES = 64 * 1024 * 1024
KEEP_ARTIFACTS = 20
EMPTY_PROJECT_DAYS = 30
WORKLOAD_PROFILE = "kakudo.workload-profile.v1"
RFP_KINDS = {kind: f"kakudo.{kind.replace('_', '-')}.v1"
             for kind in ("rfp_document", "rfp_case_version", "rfp_execution", "rfp_proposal")}
PROBLEM_KINDS = {kind: f"kakudo.{kind.replace('_', '-')}.v1"
                 for kind in ("problem_document", "problem_case_version", "problem_execution", "problem_proposal")}
CASE_KINDS = {**RFP_KINDS, **PROBLEM_KINDS}
# Accepted contract versions per kind. Test plans are the planner's own report, which names its runners.
KINDS = {
    "openapi_project": ("kakudo.open-api-comparison.v1", "kakudo.open-api-comparison.v2"),
    "openapi_result": ("kakudo.virtual-result.v1",),
    "integration_design": ("kakudo.integration-design.v2",),
    "integration_run": ("kakudo.integration-run.v2",),
    "workload_scan": (WORKLOAD_PROFILE,),
    "workload_profile": (WORKLOAD_PROFILE,),
    "slo_evaluation": ("kakudo.slo-evaluation.v1",),
    "cloud_sizing": ("kakudo.cloud-sizing.v1",),
    "test_plan": ("kakudo.test-plan.v1", "kakudo.pytest-plan.v1"),
    **PROJECT_VALUE_KINDS,
    **{kind: (version,) for kind, version in CASE_KINDS.items()},
}
PRODUCER = re.compile(r"^[a-z][a-z0-9-]{0,39}$")
REVISION = re.compile(r"^(?:git:(?:[0-9a-f]{40}|[0-9a-f]{64})|zip:[0-9a-f]{64})$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
REPOSITORY = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$")
MAX_NAME = 160
MAX_LABEL = 200

SCHEMA = """
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE project_sources (
  id           INTEGER PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('directory', 'zip', 'github')),
  locator      TEXT NOT NULL,
  device       INTEGER,
  inode        INTEGER,
  git_root     TEXT,
  last_seen_at TEXT NOT NULL,
  UNIQUE (kind, locator)
);
CREATE INDEX project_sources_project ON project_sources(project_id);
CREATE INDEX project_sources_identity ON project_sources(device, inode) WHERE kind = 'directory';
CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  schema_version  TEXT NOT NULL,
  producer        TEXT NOT NULL,
  source_revision TEXT,
  label           TEXT,
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at      TEXT NOT NULL,
  payload         TEXT NOT NULL,
  payload_sha256  TEXT NOT NULL,
  UNIQUE (project_id, kind, payload_sha256)
);
CREATE INDEX artifacts_latest ON artifacts(project_id, kind, created_at DESC);
CREATE TABLE artifact_inputs (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  input_id    TEXT NOT NULL REFERENCES artifacts(id),
  PRIMARY KEY (artifact_id, input_id)
);
CREATE INDEX artifact_inputs_input ON artifact_inputs(input_id);
"""

RFP_SCHEMA = """
CREATE TABLE rfp_cases (
  case_id          TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  case_version_id  TEXT NOT NULL REFERENCES artifacts(id) DEFERRABLE INITIALLY DEFERRED,
  proposal_id      TEXT REFERENCES artifacts(id) DEFERRABLE INITIALLY DEFERRED,
  evidence_version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE rfp_requests (
  request_id     TEXT PRIMARY KEY,
  case_id        TEXT REFERENCES projects(id) ON DELETE CASCADE,
  fingerprint    TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  received_at    TEXT NOT NULL,
  lease_until    TEXT NOT NULL,
  result         TEXT
);
CREATE INDEX rfp_requests_case ON rfp_requests(case_id);
"""

META = """a.id, a.project_id, a.kind, a.schema_version, a.producer, a.source_revision, a.label, a.pinned,
          a.created_at, length(CAST(a.payload AS BLOB)), json_extract(a.payload, '$.name'),
          json_extract(a.payload, '$.project.name'), json_extract(a.payload, '$.profile_name'),
          json_extract(a.payload, '$.estimate_status')"""


class StoreError(ValueError):
    """A request the store refuses; the message is safe to show to the user."""


class NotFound(StoreError):
    pass


class ArtifactPayloadError(StoreError):
    """The artifact cannot be serialized or exceeds the storage limit."""


def data_directory():
    configured = os.environ.get("KAKUDO_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    base = os.environ.get("XDG_DATA_HOME")
    return (Path(base).expanduser() if base else Path.home() / ".local" / "share") / "kakudo"


def default_path():
    return data_directory() / "projects.sqlite3"


def now():
    return datetime.now(UTC).isoformat(timespec="microseconds")


def canonical(payload):
    if not isinstance(payload, dict):
        raise ArtifactPayloadError("保存する内容は JSON オブジェクトにしてください。")
    try:
        text = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as error:
        raise ArtifactPayloadError("保存する内容を JSON に変換できません。") from error
    data = text.encode("utf-8", "surrogatepass")
    if len(data) > MAX_PAYLOAD_BYTES:
        raise ArtifactPayloadError("保存する内容は 64 MiB 以下にしてください。")
    return text, sha256(data).hexdigest()


def payload_revision(kind, payload):
    if kind == "test_plan":
        git = payload.get("git")
        head = git.get("head") if isinstance(git, dict) else None
        value = "git:" + head if isinstance(head, str) else None
    else:
        holder = payload.get("project") if kind in ("workload_scan", "workload_profile") else payload
        value = holder.get("source_revision") if isinstance(holder, dict) else None
    return value if isinstance(value, str) and REVISION.match(value) else None


def _clean_name(value, fallback="プロジェクト"):
    text = value.strip()[:MAX_NAME] if isinstance(value, str) else ""
    return text or fallback


def _open_file(path):
    directory = path.parent
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
        raise StoreError("記録の保存先には通常のファイルを指定してください。")
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise StoreError("記録の保存先には通常のファイルを指定してください。")
    finally:
        os.close(descriptor)
    if path.is_symlink():
        raise StoreError("記録の保存先には通常のファイルを指定してください。")


@contextmanager
def open_store(path=None):
    file = Path(path).expanduser() if path is not None else default_path()
    file = file.parent.resolve() / file.name
    _open_file(file)
    db = sqlite3.connect(file, timeout=5, isolation_level=None)
    try:
        db.execute("PRAGMA trusted_schema = OFF")
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("PRAGMA busy_timeout = 5000")
        db.execute("PRAGMA journal_mode = WAL")
        store = ProjectStore(db, file)
        store.migrate()
        yield store
    finally:
        db.close()


class ProjectStore:
    def __init__(self, db, path):
        self.db = db
        self.path = path

    # -- transactions and schema --------------------------------------------------------------

    @contextmanager
    def write(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.execute("COMMIT")
        except BaseException:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    @contextmanager
    def read_snapshot(self):
        self.db.execute("BEGIN")
        try:
            yield
        finally:
            self.db.rollback()

    def migrate(self):
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if version > SCHEMA_VERSION:
            raise StoreError("記録の形式が新しい Kakudo で作られています。Kakudo を更新してください。")
        if version == SCHEMA_VERSION:
            return
        with self.write():
            version = self.db.execute("PRAGMA user_version").fetchone()[0]
            if version > SCHEMA_VERSION:
                raise StoreError("記録の形式が新しい Kakudo で作られています。Kakudo を更新してください。")
            if version == 0:
                for statement in filter(str.strip, SCHEMA.split(";")):
                    self.db.execute(statement)
                version = 1
            if version == 1:
                for statement in filter(str.strip, RFP_SCHEMA.split(";")):
                    self.db.execute(statement)
                self.db.execute("PRAGMA user_version = 2")

    # -- projects -----------------------------------------------------------------------------

    def _new_project(self, name, stamp):
        project_id = str(uuid.uuid4())
        self.db.execute("INSERT INTO projects VALUES (?, ?, ?, ?)", (project_id, _clean_name(name), stamp, stamp))
        return project_id

    def create_project(self, name):
        with self.write():
            project_id = self._new_project(name, now())
        return self.project(project_id)

    def _project_row(self, project_id):
        row = self.db.execute("SELECT id, name, created_at, updated_at FROM projects WHERE id = ?", (project_id,)).fetchone()
        if row is None:
            raise NotFound("プロジェクトが見つかりません。")
        return row

    def project(self, project_id):
        project_id, name, created, updated = self._project_row(project_id)
        return {"id": project_id, "name": name, "created_at": created, "updated_at": updated,
                "sources": self.sources(project_id)}

    def sources(self, project_id):
        rows = self.db.execute("""SELECT id, kind, locator, git_root, last_seen_at FROM project_sources
                                  WHERE project_id = ? ORDER BY last_seen_at DESC, id DESC""", (project_id,))
        return [{"id": source_id, "kind": kind, "locator": locator, "git_root": git_root, "last_seen_at": seen,
                 "display": f"ZIP {locator[:12]}" if kind == "zip" else locator}
                for source_id, kind, locator, git_root, seen in rows]

    def find_project(self, reference):
        return self._find("projects", reference, "プロジェクト")

    def find_artifact(self, reference):
        return self._find("artifacts", reference, "成果物")

    def _find(self, table, reference, label):
        if not isinstance(reference, str) or not re.fullmatch(r"[0-9a-f-]{4,36}", reference):
            raise NotFound(f"{label}の ID を指定してください。")
        rows = self.db.execute(f"SELECT id FROM {table} WHERE id >= ? AND id < ? LIMIT 2",
                               (reference, reference + "￿")).fetchall()
        if len(rows) != 1:
            raise NotFound(f"{label}が見つからないか、ID が複数に一致します。")
        return rows[0][0]

    def list_projects(self, include_empty=False):
        rows = self.db.execute("""SELECT id FROM projects p
                                  WHERE ? OR EXISTS (SELECT 1 FROM artifacts a WHERE a.project_id = p.id)
                                  ORDER BY updated_at DESC, id""", (int(include_empty),)).fetchall()
        latest = {}
        for meta in self._metas(f"""SELECT {META} FROM artifacts a JOIN (
                                      SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id, kind
                                        ORDER BY created_at DESC, rowid DESC) AS n FROM artifacts) r
                                    ON r.id = a.id WHERE r.n = 1""", ()):
            latest.setdefault(meta["project_id"], {})[meta["kind"]] = meta
        projects = []
        for (project_id,) in rows:
            project = self.project(project_id)
            project["latest"] = latest.get(project_id, {})
            projects.append(project)
        return projects

    def rename_project(self, project_id, name):
        with self.write():
            self._project_row(project_id)
            self.db.execute("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?",
                            (_clean_name(name), now(), project_id))
        return self.project(project_id)

    def forget_project(self, project_id):
        with self.write():
            self._project_row(project_id)
            self.db.execute("DELETE FROM projects WHERE id = ?", (project_id,))

    def merge_projects(self, source_id, target_id):
        if source_id == target_id:
            raise StoreError("統合先には別のプロジェクトを指定してください。")
        with self.write():
            self._project_row(source_id)
            self._project_row(target_id)
            case_kind = self.db.execute("""SELECT a.kind FROM rfp_cases c JOIN artifacts a ON a.id = c.case_version_id
                                           WHERE c.case_id IN (?, ?)""", (source_id, target_id)).fetchone()
            if case_kind:
                if case_kind[0] in RFP_KINDS:
                    raise StoreError("RFP 案件は個別の版と履歴を保持します。")
                raise StoreError("業務課題の案件は個別の版と履歴を保持します。")
            moving = dict(self.db.execute("SELECT id, kind || ':' || payload_sha256 FROM artifacts WHERE project_id = ?",
                                          (source_id,)).fetchall())
            existing = dict(self.db.execute("SELECT kind || ':' || payload_sha256, id FROM artifacts WHERE project_id = ?",
                                            (target_id,)).fetchall())
            # An identical result already in the target replaces the moving copy, and lineage follows it.
            same = {artifact: existing[key] for artifact, key in moving.items() if key in existing}
            # A pin on the moving copy survives on the result that replaces it.
            self.db.executemany("""UPDATE artifacts SET pinned = 1 WHERE id = ?
                                   AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND pinned = 1)""",
                                ((target, artifact) for artifact, target in same.items()))
            links = self.db.execute("""SELECT artifact_id, input_id FROM artifact_inputs
                                       WHERE artifact_id IN (SELECT id FROM artifacts WHERE project_id = ?)""",
                                    (source_id,)).fetchall()
            self.db.execute("""DELETE FROM artifact_inputs
                               WHERE artifact_id IN (SELECT id FROM artifacts WHERE project_id = ?)""", (source_id,))
            self.db.executemany("DELETE FROM artifacts WHERE id = ?", ((artifact,) for artifact in same))
            self.db.execute("UPDATE artifacts SET project_id = ? WHERE project_id = ?", (target_id, source_id))
            remapped = {(same.get(a, a), same.get(i, i)) for a, i in links}
            self.db.executemany("INSERT OR IGNORE INTO artifact_inputs VALUES (?, ?)",
                                ((a, i) for a, i in remapped if a != i))
            self.db.execute("UPDATE project_sources SET project_id = ? WHERE project_id = ?", (target_id, source_id))
            self.db.execute("DELETE FROM projects WHERE id = ?", (source_id,))
            self.db.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now(), target_id))
            for (kind,) in self.db.execute("SELECT DISTINCT kind FROM artifacts WHERE project_id = ?", (target_id,)).fetchall():
                self._prune(target_id, kind, KEEP_ARTIFACTS)
        return self.project(target_id)

    # -- source resolution --------------------------------------------------------------------

    def resolve_source(self, source):
        kind = source.get("kind") if isinstance(source, dict) else None
        stamp = now()
        if kind == "directory":
            result = self._resolve_directory(source, stamp)
        elif kind in ("zip", "github"):
            locator = source.get("sha256") if kind == "zip" else source.get("repository")
            if not isinstance(locator, str) or not (SHA256 if kind == "zip" else REPOSITORY).match(locator):
                raise StoreError("取り込んだソースを確認してください。")
            with self.write():
                row = self.db.execute("SELECT id, project_id FROM project_sources WHERE kind = ? AND locator = ?",
                                      (kind, locator)).fetchone()
                if row:
                    project_id, matched = row[1], "existing"
                    self.db.execute("UPDATE project_sources SET last_seen_at = ? WHERE id = ?", (stamp, row[0]))
                else:
                    project_id, matched = self._new_project(source.get("name") or locator, stamp), "new"
                    self.db.execute("""INSERT INTO project_sources (project_id, kind, locator, last_seen_at)
                                       VALUES (?, ?, ?, ?)""", (project_id, kind, locator, stamp))
                self.db.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (stamp, project_id))
            result = (project_id, matched)
        else:
            raise StoreError("プロジェクトのソースを確認してください。")
        self.prune_empty()
        project_id, matched = result
        return {"id": project_id, "name": self._project_row(project_id)[1], "matched": matched}

    def _resolve_directory(self, source, stamp):
        path, identity = source.get("path"), source.get("identity")
        if (not isinstance(path, str) or not Path(path).is_absolute() or not isinstance(identity, (list, tuple))
                or len(identity) != 2 or not all(isinstance(value, int) for value in identity)):
            raise StoreError("プロジェクトのフォルダを確認してください。")
        if self.path.is_relative_to(path):
            raise StoreError("記録の保存先は、選択したプロジェクトの外に置いてください。")
        device, inode = identity
        git_root = source.get("git_root") if isinstance(source.get("git_root"), str) else None
        with self.write():
            row = self.db.execute("""SELECT id, project_id FROM project_sources
                                     WHERE kind = 'directory' AND locator = ?""", (path,)).fetchone()
            matched = "existing"
            if row is None:
                # A directory that moved keeps its device and inode; a reused inode leaves the old path in place.
                for source_id, project_id, previous in self.db.execute(
                        """SELECT id, project_id, locator FROM project_sources
                           WHERE kind = 'directory' AND device = ? AND inode = ?""", (device, inode)).fetchall():
                    if not os.path.lexists(previous):
                        row = (source_id, project_id)
                        break
            if row is None:
                project_id, matched = self._new_project(source.get("name") or Path(path).name, stamp), "new"
                self.db.execute("""INSERT INTO project_sources (project_id, kind, locator, device, inode, git_root, last_seen_at)
                                   VALUES (?, 'directory', ?, ?, ?, ?, ?)""",
                                (project_id, path, device, inode, git_root, stamp))
            else:
                project_id = row[1]
                self.db.execute("""UPDATE project_sources SET locator = ?, device = ?, inode = ?, git_root = ?,
                                   last_seen_at = ? WHERE id = ?""", (path, device, inode, git_root, stamp, row[0]))
            self.db.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (stamp, project_id))
        return project_id, matched

    def prune_empty(self, days=EMPTY_PROJECT_DAYS):
        cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="microseconds")
        with self.write():
            self.db.execute("""DELETE FROM projects WHERE updated_at < ?
                               AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.project_id = projects.id)""", (cutoff,))

    # -- artifacts ----------------------------------------------------------------------------

    def save_artifact(self, project_id, kind, payload, *, producer, label=None, inputs=(), source_revision=None,
                      schema_version=None, new_project_name=None):
        """Save a result. With `project_id=None`, a project named `new_project_name` is created in the same
        transaction, so a refused result leaves nothing behind."""
        expected = KINDS.get(kind)
        if expected is None or kind in CASE_KINDS:
            raise StoreError("保存する成果物の種類を確認してください。")
        if schema_version is None and isinstance(payload, dict):
            schema_version = payload.get("schema_version")
        if schema_version not in expected:
            raise StoreError("保存する成果物の形式（schema_version）を確認してください。")
        if not isinstance(producer, str) or not PRODUCER.match(producer):
            raise StoreError("成果物の作成元を確認してください。")
        if label is not None and (not isinstance(label, str) or len(label) > MAX_LABEL):
            raise StoreError(f"ラベルは {MAX_LABEL} 文字以内にしてください。")
        inputs = list(dict.fromkeys(inputs or ()))
        if len(inputs) > 16 or not all(isinstance(value, str) for value in inputs):
            raise StoreError("成果物の入力を確認してください。")
        reference = None
        if kind in PROJECT_VALUE_KINDS:
            from kakudo.project_value.contracts import validated_artifact

            try:
                payload, reference = validated_artifact(kind, payload)
            except ValueError as error:
                raise StoreError("保存する価値評価の形式を確認してください。") from error
        text, digest = canonical(payload)
        revision = source_revision if source_revision is not None else payload_revision(kind, payload)
        if revision is not None and not REVISION.match(revision):
            raise StoreError("ソースの版を確認してください。")
        stamp = now()
        with self.write():
            if project_id is None:
                project_id = self._new_project(new_project_name, stamp)
            else:
                self._project_row(project_id)
            if kind in PROJECT_VALUE_KINDS and (inputs or producer == "project-value"):
                self._check_value_basis(project_id, inputs, reference)
            artifact_id, duplicate = self._persist_artifact(project_id, kind, text, digest, schema_version,
                                                            producer, revision, label, stamp, inputs)
            if not duplicate:
                self._prune(project_id, kind, KEEP_ARTIFACTS)
        return {**self.artifact_meta(artifact_id), "duplicate": duplicate}

    def _check_value_basis(self, project_id, inputs, reference):
        if len(inputs) != int(reference is not None):
            raise StoreError("比較または改善案に使った評価を指定してください。")
        if inputs and self.db.execute("""SELECT 1 FROM artifacts
                                        WHERE id = ? AND project_id = ? AND kind = ?
                                          AND json_extract(payload, '$.run_id') = ?""",
                                     (inputs[0], project_id, EVALUATION_KIND, reference)).fetchone() is None:
            raise StoreError("同じプロジェクトにある元の評価を指定してください。")

    def save_case_artifact(self, case_id, kind, payload, *, label=None, inputs=(), stamp):
        """Save a pinned record and its full lineage in the caller's write transaction."""
        if not self.db.in_transaction:
            raise StoreError("案件の書き込みトランザクションが必要です。")
        text, digest = canonical(payload)
        artifact_id, _ = self._persist_artifact(case_id, kind, text, digest, CASE_KINDS[kind], kind.split("_", 1)[0],
                                                None, label, stamp, list(dict.fromkeys(inputs)), pinned=True)
        return artifact_id

    def _persist_artifact(self, project_id, kind, text, digest, schema_version, producer, revision,
                          label, stamp, inputs, *, pinned=False):
        for input_id in inputs:
            owner = self.db.execute("SELECT project_id FROM artifacts WHERE id = ?", (input_id,)).fetchone()
            if owner is None or owner[0] != project_id:
                raise StoreError("入力には同じプロジェクトの成果物を指定してください。")
        row = self.db.execute("SELECT id FROM artifacts WHERE project_id = ? AND kind = ? AND payload_sha256 = ?",
                              (project_id, kind, digest)).fetchone()
        if row is None:
            artifact_id = str(uuid.uuid4())
            self.db.execute("""INSERT INTO artifacts (id, project_id, kind, schema_version, producer, source_revision,
                               label, pinned, created_at, payload, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                            (artifact_id, project_id, kind, schema_version, producer, revision,
                             label.strip() if label else None, int(pinned), stamp, text, digest))
        else:
            artifact_id = row[0]
            for input_id in inputs:
                if self._is_ancestor(artifact_id, input_id):
                    raise StoreError("入力にすると由来が循環するため、保存できません。")
        self.db.executemany("INSERT OR IGNORE INTO artifact_inputs VALUES (?, ?)",
                            ((artifact_id, input_id) for input_id in inputs if input_id != artifact_id))
        self.db.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (stamp, project_id))
        return artifact_id, row is not None

    def _is_ancestor(self, artifact_id, descendant_id):
        """True when `artifact_id` is `descendant_id` itself or one of its (transitive) inputs."""
        return self.db.execute("""WITH RECURSIVE lineage(id) AS (
                                    SELECT ? UNION SELECT i.input_id FROM artifact_inputs i JOIN lineage l ON i.artifact_id = l.id)
                                  SELECT 1 FROM lineage WHERE id = ?""", (descendant_id, artifact_id)).fetchone() is not None

    def _prune(self, project_id, kind, keep):
        rows = self.db.execute("""SELECT id FROM artifacts WHERE project_id = ? AND kind = ? AND pinned = 0
                                  ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?""",
                               (project_id, kind, keep)).fetchall()
        for (artifact_id,) in rows:
            if self.db.execute("SELECT 1 FROM artifact_inputs WHERE input_id = ?", (artifact_id,)).fetchone() is None:
                self.db.execute("DELETE FROM artifacts WHERE id = ?", (artifact_id,))

    def prune(self, project_id, kind, keep=KEEP_ARTIFACTS):
        with self.write():
            self._prune(project_id, kind, keep)

    def delete_artifact(self, artifact_id):
        with self.write():
            self._check_case_artifact(artifact_id)
            if self.db.execute("SELECT 1 FROM artifact_inputs WHERE input_id = ?", (artifact_id,)).fetchone():
                raise StoreError("ほかの成果物の入力になっているため削除できません。")
            if self.db.execute("DELETE FROM artifacts WHERE id = ?", (artifact_id,)).rowcount != 1:
                raise NotFound("成果物が見つかりません。")

    def set_pinned(self, artifact_id, pinned):
        with self.write():
            self._check_case_artifact(artifact_id)
            if self.db.execute("UPDATE artifacts SET pinned = ? WHERE id = ?", (int(bool(pinned)), artifact_id)).rowcount != 1:
                raise NotFound("成果物が見つかりません。")
        return self.artifact_meta(artifact_id)

    def _check_case_artifact(self, artifact_id):
        row = self.db.execute("SELECT kind FROM artifacts WHERE id = ?", (artifact_id,)).fetchone()
        if row and row[0] in RFP_KINDS:
            raise StoreError("RFP の資料と実行履歴は案件単位で管理します。")
        if row and row[0] in PROBLEM_KINDS:
            raise StoreError("業務課題の資料と実行履歴は案件単位で管理します。")

    def _metas(self, query, parameters):
        metas = []
        for (artifact_id, project_id, kind, schema_version, producer, revision, label, pinned, created, size,
             name, project_name, profile_name, estimate_status) in self.db.execute(query, parameters).fetchall():
            summary = {key: value for key, value in (("name", name if isinstance(name, str) else project_name),
                                                     ("profile_name", profile_name), ("estimate_status", estimate_status))
                       if isinstance(value, str)}
            metas.append({"id": artifact_id, "project_id": project_id, "kind": kind, "schema_version": schema_version,
                          "producer": producer, "source_revision": revision, "label": label, "pinned": bool(pinned),
                          "created_at": created, "size": size, "summary": summary,
                          "inputs": [row[0] for row in self.db.execute(
                              "SELECT input_id FROM artifact_inputs WHERE artifact_id = ? ORDER BY input_id", (artifact_id,))]})
        return metas

    def artifact_meta(self, artifact_id):
        metas = self._metas(f"SELECT {META} FROM artifacts a WHERE a.id = ?", (artifact_id,))
        if not metas:
            raise NotFound("成果物が見つかりません。")
        return metas[0]

    def list_artifacts(self, project_id, kind=None, limit=50):
        self._project_row(project_id)
        if kind is not None and kind not in KINDS:
            raise StoreError("成果物の種類を確認してください。")
        limit = max(1, min(int(limit), 500))
        return self._metas(f"""SELECT {META} FROM artifacts a WHERE a.project_id = ? AND (? IS NULL OR a.kind = ?)
                               ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?""", (project_id, kind, kind, limit))

    def get_artifact(self, artifact_id):
        meta = self.artifact_meta(artifact_id)
        (payload,) = self.db.execute("SELECT payload FROM artifacts WHERE id = ?", (artifact_id,)).fetchone()
        return {**meta, "payload": json.loads(payload)}

    def revision_status(self, artifact_id, seconds=3):
        """Compare the recorded commit with the current HEAD of the project's local folder."""
        meta = self.artifact_meta(artifact_id)
        recorded = meta["source_revision"]
        if not recorded or not recorded.startswith("git:"):
            return "unknown"
        from kakudo.project_files import ScanDeadline, inspect_root
        from kakudo.test_optimization.git_snapshot import Git

        rows = self.db.execute("""SELECT locator, device, inode FROM project_sources
                                  WHERE project_id = ? AND kind = 'directory' ORDER BY last_seen_at DESC""",
                               (meta["project_id"],)).fetchall()
        for locator, device, inode in rows:
            try:
                current = inspect_root(locator)
                if current["identity"] != [device, inode]:
                    continue
                head = Git(Path(current["path"]), monotonic() + seconds).read("rev-parse", "--verify", "HEAD")
            except (OSError, ValueError, ScanDeadline):
                continue
            if head:
                return "same" if "git:" + head.decode("ascii", "replace").strip() == recorded else "different"
        return "unknown"


def directory_revision(path, seconds=3):
    """Read HEAD with the hardened Git runner; repository settings cannot start other commands."""
    from kakudo.project_files import ScanDeadline
    from kakudo.test_optimization.git_snapshot import Git

    try:
        head = Git(Path(path), monotonic() + seconds).read("rev-parse", "--verify", "HEAD")
    except (OSError, ValueError, ScanDeadline):
        return None
    value = "git:" + head.decode("ascii", "replace").strip() if head else None
    return value if value and REVISION.match(value) else None


def snapshot_revision(snapshot):
    """Derive the recorded revision of an imported ZIP or GitHub snapshot."""
    if not isinstance(snapshot, dict):
        return None
    commit = snapshot.get("commit_sha")
    if isinstance(commit, str) and REVISION.match("git:" + commit):
        return "git:" + commit
    digest = snapshot.get("sha256")
    return "zip:" + digest if isinstance(digest, str) and SHA256.match(digest) else None
