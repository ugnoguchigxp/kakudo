"""Read a bounded, representative catalog and evaluation evidence from a local project."""

from collections import Counter, deque
from contextlib import contextmanager
from dataclasses import dataclass, replace
import errno
from hashlib import sha256
from itertools import islice
import json
import os
from pathlib import Path
import stat
from time import monotonic

from kakudo.project_files import SECRET_NAME, ScanDeadline, deadline_alarm, directory, fingerprint, inspect_root, read_file
from kakudo.project_store import directory_revision

from .contracts import AreaCoverage, CollectedEvidence, Coverage, UnreadReason, evidence_area


DOCUMENTS = ("README.md", "README.rst", "README", "LLM_CONTEXT.md", "AGENTS.md",
             "pyproject.toml", "package.json", "Cargo.toml", "go.mod")
OMIT = {"node_modules", "dist", "build", "target", "vendor", "__pycache__", "local"}
KEY_SUFFIXES = {".key", ".pem", ".p12", ".pfx", ".jks"}
OVERVIEW_BYTES = 48 * 1024
ADDITIONAL_BYTES = 128 * 1024
MAX_SCANNED = 4096
ROOT_ENTRIES = MAX_SCANNED // 2
MAX_DIRECTORY_ENTRIES = 512
MAX_CANDIDATES = 800
MAX_ADDITIONAL = 24
EVIDENCE_SCOPE = "repository-context/v4"
DEADLINE_SECONDS = 12
_CHANGED = "資料の収集中に対象が変わりました。評価をやり直してください。"
Fingerprint = tuple[int, ...]


class SourceError(ValueError):
    """The selection could not be read as a stable source."""


@dataclass(frozen=True)
class Source:
    path: str
    identity: list[int]
    revision: str | None
    evidence: list[CollectedEvidence]
    documents: dict[str, str]
    catalog: dict[str, Fingerprint]
    discovered: dict[str, int]
    unexplored: set[str]
    unread: dict[str, UnreadReason]
    outside: int = 0
    additional_files: int = 0
    additional_bytes: int = 0

    @property
    def file_list(self) -> list[str]:
        return list(self.catalog)

    @property
    def file_list_truncated(self) -> bool:
        return bool(self.unexplored) or sum(self.discovered.values()) > len(self.catalog)

    def coverage(self) -> Coverage:
        candidates = Counter(map(evidence_area, self.catalog))
        full = Counter(evidence_area(item.path) for item in self.evidence if item.kind == "document" and not item.truncated)
        partial = Counter(evidence_area(item.path) for item in self.evidence if item.kind == "document" and item.truncated)
        unread: dict[str, Counter[UnreadReason]] = {}
        for path in self.catalog.keys() - self.documents.keys():
            unread.setdefault(evidence_area(path), Counter())[self.unread.get(path, "not_selected")] += 1
        return Coverage(
            areas=[AreaCoverage(directory=area, discovered=self.discovered.get(area, 0),
                                candidates=candidates[area], full=full[area], partial=partial[area],
                                unread=dict(unread.get(area, {})), unexplored=area in self.unexplored)
                   for area in sorted(self.discovered.keys() | self.unexplored | {"."})],
            requests_outside_catalog=self.outside,
        )


def _allowed_name(name: str) -> bool:
    return not (name.startswith(".") or name != name.strip() or name in OMIT or SECRET_NAME.search(name) or
                not name.isprintable() or "\\" in name or Path(name).suffix.lower() in KEY_SUFFIXES)


def _candidate(info, device):
    return stat.S_ISREG(info.st_mode) and info.st_dev == device and info.st_nlink == 1


def _round_robin(groups):
    pending = deque(deque(group) for group in groups if group)
    while pending:
        group = pending.popleft()
        yield group.popleft()
        if group:
            pending.append(group)


def _file_choices(discovered, overview):
    groups = []
    for _, files in sorted(discovered.items()):
        directories = {}
        for name in sorted(files.keys() - overview.keys(), key=lambda name: (name.count("/"), name)):
            directories.setdefault(name.rpartition("/")[0], []).append(name)
        groups.append(list(_round_robin(directories.values())))
    return _round_robin(groups)


def _check_deadline(deadline):
    if monotonic() >= deadline:
        raise ScanDeadline


def _catalog(fd, deadline):
    device = os.fstat(fd).st_dev
    discovered: dict[str, dict[str, Fingerprint]] = {".": {}}
    unexplored: set[str] = set()
    remaining = MAX_SCANNED

    def scan(parts, area, quota):
        nonlocal remaining
        _check_deadline(deadline)
        children = []
        try:
            with directory(fd, parts) as current, os.scandir(current) as entries:
                if os.fstat(current).st_dev != device:
                    unexplored.add(area)
                    return children
                limit = min(remaining, quota)
                batch = sorted(islice(entries, limit), key=lambda entry: entry.name)
                remaining -= len(batch)
                if len(batch) == limit:
                    unexplored.add(area)
                for entry in batch:
                    _check_deadline(deadline)
                    if not _allowed_name(entry.name):
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        unexplored.add(area)
                        continue
                    relative = (*parts, entry.name)
                    if stat.S_ISDIR(info.st_mode) and len("/".join(relative)) <= 4000:
                        children.append(relative)
                    elif _candidate(info, device):
                        name = "/".join(relative)
                        if len(name) <= 4000:
                            discovered[area][name] = fingerprint(info)
                        else:
                            unexplored.add(area)
        except OSError:
            unexplored.add(area)
        return children

    pending = deque()
    for parts in scan((), ".", ROOT_ENTRIES):
        area = parts[0]
        discovered[area] = {}
        pending.append((area, deque([parts])))
    while pending and remaining:
        area, paths = pending.popleft()
        # Reserve entries for the other waiting areas before inspecting this directory.
        share = max(1, remaining // (len(pending) + 1))
        paths.extend(scan(paths.popleft(), area, min(MAX_DIRECTORY_ENTRIES, share)))
        if paths:
            pending.append((area, paths))
    unexplored.update(area for area, _ in pending)

    # Overview documents are also checked by name so a full root directory cannot hide them.
    overview = {}
    for name in DOCUMENTS:
        _check_deadline(deadline)
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        except OSError:
            unexplored.add(".")
            continue
        if _candidate(info, device):
            entry = fingerprint(info)
            if discovered["."].get(name, entry) != entry:
                raise SourceError(_CHANGED)
            overview[name] = discovered["."][name] = entry

    catalog = dict(overview)
    for name in islice(_file_choices(discovered, overview), MAX_CANDIDATES - len(catalog)):
        catalog[name] = discovered[evidence_area(name)][name]
    return catalog, {area: len(files) for area, files in discovered.items()}, unexplored


def _evidence(path, text, kind, truncated=False):
    return CollectedEvidence(path=path, sha256=sha256(text.encode("utf-8")).hexdigest(), kind=kind,
                             truncated=truncated)


@contextmanager
def _open_source(path, identity, revision):
    deadline = monotonic() + DEADLINE_SECONDS
    with deadline_alarm(DEADLINE_SECONDS), directory(None, Path(path).parts[1:]) as fd:
        info = os.fstat(fd)
        if identity != [info.st_dev, info.st_ino] or revision != directory_revision(path):
            raise SourceError(_CHANGED)
        yield fd, deadline
        _check_deadline(deadline)
        if revision != directory_revision(path) or inspect_root(path)["identity"] != identity:
            raise SourceError(_CHANGED)


def _checked_file(fd, name, expected):
    path = Path(name)
    try:
        with directory(fd, path.parts[:-1]) as parent:
            info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
    except OSError as error:
        if error.errno in {errno.ENOENT, errno.ENOTDIR, errno.ELOOP}:
            raise SourceError(_CHANGED) from error
        raise
    if fingerprint(info) != expected:
        raise SourceError(_CHANGED)
    return path, info


def _read_documents(fd, deadline, paths, catalog, available, max_file_bytes):
    documents, evidence, unread = {}, [], {}
    device = os.fstat(fd).st_dev
    initial = available
    for name in paths:
        _check_deadline(deadline)
        if not available:
            unread[name] = "byte_budget"
            continue
        info = None
        try:
            path, info = _checked_file(fd, name, catalog[name])
            reason, data = read_file(fd, path, device, available, max_file_bytes=max_file_bytes,
                                     expected=catalog[name], prefix_only=True)
        except OSError:
            try:
                _checked_file(fd, name, catalog[name])
            except OSError:
                pass
            reason, data = "read_error", b""
        if reason == "changed_during_scan":
            raise SourceError(_CHANGED)
        available -= len(data)
        if reason:
            unread[name] = reason
            continue
        assert info is not None  # an unread file has a reason and was skipped above
        truncated = len(data) < info.st_size
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as error:
            if not truncated or error.reason != "unexpected end of data":
                unread[name] = "encoding"
                continue
            text = data[:error.start].decode("utf-8")
        documents[name] = text
        evidence.append(_evidence(name, text, "document", truncated=truncated))
    return documents, evidence, unread, initial - available


def _check_documents(fd, deadline, documents, catalog):
    for name in documents:
        _check_deadline(deadline)
        _checked_file(fd, name, catalog[name])


def collect_source(path, identity=None) -> Source:
    try:
        root = inspect_root(path)
        if identity is not None and (root["path"] != str(path) or root["identity"] != list(identity)):
            raise SourceError("フォルダの内容が入れ替わりました。評価するフォルダを選び直してください。")
        revision = directory_revision(root["path"])
        with _open_source(root["path"], root["identity"], revision) as (fd, deadline):
            catalog, discovered, unexplored = _catalog(fd, deadline)
            documents, evidence, unread, _ = _read_documents(
                fd, deadline, (name for name in DOCUMENTS if name in catalog), catalog, OVERVIEW_BYTES, 16 * 1024)
            _check_documents(fd, deadline, documents, catalog)
        source = Source(root["path"], root["identity"], revision, evidence, documents, catalog, discovered, unexplored, unread)
        evidence.append(_evidence(".", json.dumps(source.file_list, ensure_ascii=False), "file_list",
                                  source.file_list_truncated))
        return source
    except ScanDeadline as error:
        raise SourceError("評価資料の探索が制限時間を超えました。対象フォルダを絞ってください。") from error
    except OSError as error:
        raise SourceError("評価するフォルダを読み取れませんでした。") from error


def read_selected(source: Source, requested: list[str]) -> Source:
    """Read only catalogued relative paths and keep the original file identities."""
    candidates = [name for name in dict.fromkeys(requested) if name not in source.documents and name not in source.unread]
    allowed = [name for name in candidates if name in source.catalog]
    if source.additional_files + len(allowed) > MAX_ADDITIONAL:
        raise SourceError("追加で読み取る評価資料は24件までです。")
    try:
        with _open_source(source.path, source.identity, source.revision) as (fd, deadline):
            documents, evidence, unread, spent = _read_documents(
                fd, deadline, allowed, source.catalog, ADDITIONAL_BYTES - source.additional_bytes, 32 * 1024)
            _check_documents(fd, deadline, source.documents | documents, source.catalog)
    except ScanDeadline as error:
        raise SourceError("追加の評価資料の読取が制限時間を超えました。") from error
    except OSError as error:
        raise SourceError("追加の評価資料を読み取れませんでした。") from error
    return replace(source, evidence=[*source.evidence, *evidence], documents=source.documents | documents,
                   unread=source.unread | unread, outside=source.outside + len(candidates) - len(allowed),
                   additional_files=source.additional_files + len(allowed), additional_bytes=source.additional_bytes + spent)
