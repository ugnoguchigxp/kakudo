"""Read evaluation evidence from the selected project without following links."""

from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, replace
from hashlib import sha256
from itertools import islice
import json
import os
from pathlib import Path

from kakudo.project_files import SECRET_NAME, ScanDeadline, deadline_alarm, directory, fingerprint, inspect_root, read_file
from kakudo.project_store import directory_revision

from .contracts import CollectedEvidence


DOCUMENTS = ("README.md", "README.rst", "README", "LLM_CONTEXT.md", "AGENTS.md",
             "pyproject.toml", "package.json", "Cargo.toml", "go.mod")
OMIT = {"node_modules", "dist", "build", "target", "vendor", "__pycache__", "local"}
KEY_SUFFIXES = {".key", ".pem", ".p12", ".pfx", ".jks"}
OVERVIEW_BYTES = 48 * 1024
ADDITIONAL_BYTES = 128 * 1024
MAX_ENTRIES = 800
EVIDENCE_SCOPE = "repository-context/v2"


class SourceError(ValueError):
    """The selection could not be read as a stable source."""


@dataclass(frozen=True)
class Source:
    path: str
    identity: list[int]
    revision: str | None
    evidence: list[CollectedEvidence]
    documents: dict[str, str]
    file_list: list[str]
    file_list_truncated: bool
    omitted_documents: list[str]


def _file_list(fd):
    files = []
    pending = deque([()])
    remaining = MAX_ENTRIES
    truncated = False
    device = os.fstat(fd).st_dev
    while pending and remaining:
        parts = pending.popleft()
        try:
            with directory(fd, parts) as current, os.scandir(current) as entries:
                if os.fstat(current).st_dev != device:
                    continue
                names = sorted(islice(entries, remaining + 1), key=lambda entry: entry.name)
                for entry in names[:remaining]:
                    name = entry.name
                    if (name.startswith(".") or name in OMIT or SECRET_NAME.search(name) or
                            not name.isprintable() or "\\" in name):
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        pending.append((*parts, name))
                    elif entry.is_file(follow_symlinks=False) and Path(name).suffix.lower() not in KEY_SUFFIXES:
                        files.append("/".join((*parts, name)))
                truncated |= len(names) > remaining
                remaining -= min(remaining, len(names))
        except OSError:
            continue
    return files, truncated or bool(pending)


def _evidence(path, text, kind, truncated=False):
    return CollectedEvidence(path=path, sha256=sha256(text.encode("utf-8")).hexdigest(), kind=kind,
                             truncated=truncated)


@contextmanager
def _open_source(path, identity, revision):
    with deadline_alarm(12), directory(None, Path(path).parts[1:]) as fd:
        info = os.fstat(fd)
        if identity != [info.st_dev, info.st_ino] or revision != directory_revision(path):
            raise SourceError("資料の収集中に対象が変わりました。評価をやり直してください。")
        yield fd
        if revision != directory_revision(path) or inspect_root(path)["identity"] != identity:
            raise SourceError("資料の収集中に対象が変わりました。評価をやり直してください。")


def _read_documents(fd, paths, available, max_file_bytes):
    documents, evidence, omitted = {}, [], []
    device = os.fstat(fd).st_dev
    for name in paths:
        path = Path(name)
        if not available:
            omitted.append(name)
            continue
        try:
            with directory(fd, path.parts[:-1]) as parent:
                info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                reason, data = read_file(parent, Path(path.name), device, available,
                                         max_file_bytes=max_file_bytes, expected=fingerprint(info), prefix_only=True)
        except OSError:
            reason, data = "read_error", b""
        if reason:
            omitted.append(name)
            continue
        available -= len(data)
        documents[name] = data.decode("utf-8", errors="replace")
        evidence.append(_evidence(name, documents[name], "document", truncated=len(data) < info.st_size))
    return documents, evidence, omitted


def collect_source(path, identity=None) -> Source:
    try:
        root = inspect_root(path)
        if identity is not None and (root["path"] != str(path) or root["identity"] != list(identity)):
            raise SourceError("フォルダの内容が入れ替わりました。評価するフォルダを選び直してください。")
        revision = directory_revision(root["path"])
        with _open_source(root["path"], root["identity"], revision) as fd:
            files, truncated = _file_list(fd)
            documents, evidence, omitted = _read_documents(
                fd, (name for name in DOCUMENTS if name in files), OVERVIEW_BYTES, 16 * 1024)
        evidence.append(_evidence(".", json.dumps(files, ensure_ascii=False), "file_list", truncated))
        return Source(root["path"], root["identity"], revision, evidence, documents, files, truncated, omitted)
    except (OSError, ScanDeadline) as error:
        raise SourceError("評価するフォルダを読み取れませんでした。") from error


def read_selected(source: Source, requested: list[str]) -> Source:
    """Read only catalogued relative paths using the same open-directory checks."""
    allowed = set(source.file_list)
    candidates = [name for name in dict.fromkeys(requested) if name not in source.documents]
    skipped = [name for name in candidates if name not in allowed]
    try:
        with _open_source(source.path, source.identity, source.revision) as fd:
            documents, evidence, omitted = _read_documents(
                fd, (name for name in candidates if name in allowed), ADDITIONAL_BYTES, 32 * 1024)
    except (OSError, ScanDeadline) as error:
        raise SourceError("追加の評価資料を読み取れませんでした。") from error
    missing = [name for name in dict.fromkeys([*source.omitted_documents, *skipped, *omitted])
               if name not in documents]
    return replace(source, evidence=[*source.evidence, *evidence],
                   documents=source.documents | documents, omitted_documents=missing)
