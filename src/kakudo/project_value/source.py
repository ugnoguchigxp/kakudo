"""Collect a bounded, read-only snapshot of the material sent to the evaluator."""

from dataclasses import dataclass
from hashlib import sha256
from itertools import islice
import json
import os
from pathlib import Path

from kakudo.project_files import SECRET_NAME, ScanDeadline, deadline_alarm, directory, fingerprint, inspect_root, read_file
from kakudo.project_store import directory_revision

from .contracts import Evidence


DOCUMENTS = ("README.md", "README.rst", "README", "LLM_CONTEXT.md", "AGENTS.md",
             "pyproject.toml", "package.json", "Cargo.toml", "go.mod")
OMIT = {"node_modules", "dist", "build", "target", "vendor", "__pycache__", "local"}
MAX_DOCUMENT_BYTES = 96 * 1024
MAX_ENTRIES = 160
EVIDENCE_SCOPE = "repository-context/v1"


class SourceError(ValueError):
    """The selection could not be read as a stable source."""


@dataclass(frozen=True)
class Source:
    revision: str | None
    evidence: list[Evidence]
    documents: dict[str, str]
    file_list: list[str]
    omitted_documents: list[str]


def _entries(fd):
    with os.scandir(fd) as entries:
        for entry in sorted(islice(entries, MAX_ENTRIES * 2), key=lambda value: value.name):
            name = entry.name
            if name.startswith(".") or name in OMIT or SECRET_NAME.search(name) or not name.isprintable():
                continue
            if entry.is_dir(follow_symlinks=False):
                yield name, True
            elif entry.is_file(follow_symlinks=False):
                yield name, False


def _file_list(fd):
    results = []
    for name, is_directory in _entries(fd):
        if len(results) >= MAX_ENTRIES:
            break
        results.append(name + "/" if is_directory else name)
        if is_directory:
            try:
                with directory(fd, (name,)) as child:
                    results.extend(f"{name}/{item}" + ("/" if subdir else "")
                                   for item, subdir in islice(_entries(child), MAX_ENTRIES - len(results)))
            except OSError:
                continue
    return results


def _evidence(path, text, kind):
    return Evidence(path=path, sha256=sha256(text.encode("utf-8")).hexdigest(), kind=kind)


def collect_source(path, identity=None) -> Source:
    try:
        with deadline_alarm(12):
            root = inspect_root(path)
            if identity is not None and (root["path"] != str(path) or root["identity"] != list(identity)):
                raise SourceError("フォルダの内容が入れ替わりました。評価するフォルダを選び直してください。")
            revision = directory_revision(root["path"])
            documents, evidence, omitted = {}, [], []
            available = MAX_DOCUMENT_BYTES
            with directory(None, Path(root["path"]).parts[1:]) as fd:
                info = os.fstat(fd)
                if root["identity"] != [info.st_dev, info.st_ino]:
                    raise SourceError("評価するフォルダを選び直してください。")
                for name in DOCUMENTS:
                    try:
                        expected = fingerprint(os.stat(name, dir_fd=fd, follow_symlinks=False))
                        reason, data = read_file(fd, Path(name), info.st_dev, available,
                                                 max_file_bytes=32 * 1024, expected=expected)
                    except FileNotFoundError:
                        continue
                    except OSError:
                        reason, data = "read_error", b""
                    if reason:
                        omitted.append(name)
                        continue
                    available -= len(data)
                    documents[name] = data.decode("utf-8", errors="replace")
                    evidence.append(_evidence(name, documents[name], "document"))
                files = _file_list(fd)
            evidence.append(_evidence(".", json.dumps(files, ensure_ascii=False), "file_list"))
            if revision != directory_revision(root["path"]) or inspect_root(root["path"])["identity"] != root["identity"]:
                raise SourceError("資料の収集中に対象が変わりました。評価をやり直してください。")
            return Source(revision, evidence, documents, files, omitted)
    except (OSError, ScanDeadline) as error:
        raise SourceError("評価するフォルダを読み取れませんでした。") from error
