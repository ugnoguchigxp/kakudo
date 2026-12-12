"""Import and quote immutable UTF-8 documents within registered directories."""

from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path

from kakudo.project_files import directory, fingerprint, regular_file
from kakudo.project_store import MAX_PAYLOAD_BYTES

from .contracts import DocumentInput, ReadDocument, RegisteredFile, TextDocument


@dataclass(frozen=True)
class ImportRoot:
    path: Path
    identity: tuple[int, int]


class DocumentError(ValueError):
    def __init__(self, code: str, **details):
        super().__init__(code)
        self.code = code
        self.details = details


@dataclass(frozen=True)
class ImportedDocument:
    label: str
    text: str
    sha256: str
    line_count: int
    byte_count: int
    source: dict


def _check_size(size: int, remaining: int) -> None:
    if size > MAX_PAYLOAD_BYTES:
        raise DocumentError("document_too_large")
    if size > remaining:
        raise DocumentError("document_batch_too_large")


def read_registered_file(source: RegisteredFile, roots: dict[str, ImportRoot], remaining: int) -> bytes:
    root = roots.get(source.import_root_id)
    parts = source.relative_path.split("/")
    if root is None or any(part in ("", ".", "..") or "\0" in part for part in parts):
        raise DocumentError("invalid_import_path")
    try:
        with directory(None, root.path.parts[1:]) as fd:
            root_info = os.fstat(fd)
            if (root_info.st_dev, root_info.st_ino) != root.identity:
                raise DocumentError("import_root_changed")
            with regular_file(fd, Path(*parts), root_info.st_dev, None) as (file, before, reason):
                if reason:
                    raise DocumentError("invalid_import_file")
                _check_size(before.st_size, remaining)
                contents = file.read(remaining + 1)
                _check_size(len(contents), remaining)
                if fingerprint(os.fstat(file.fileno())) != fingerprint(before):
                    raise DocumentError("import_file_changed")
    except OSError as error:
        raise DocumentError("import_file_unavailable") from error
    if sha256(contents).hexdigest() != source.sha256:
        raise DocumentError("document_hash_mismatch")
    return contents


def utf8_document(label: str, content: bytes, origin: dict, remaining: int) -> ImportedDocument:
    _check_size(len(content), remaining)
    try:
        text = content.decode("utf-8")
    except UnicodeError as error:
        raise DocumentError("invalid_utf8") from error
    if not content:
        raise DocumentError("document_is_empty")
    lines = content.count(b"\n") + int(not content.endswith(b"\n"))
    return ImportedDocument(label, text, sha256(content).hexdigest(), lines, len(content), origin)


def import_document(source: DocumentInput, roots: dict[str, ImportRoot], *, remaining: int | None = None) -> ImportedDocument:
    remaining = MAX_PAYLOAD_BYTES if remaining is None else remaining
    if isinstance(source, TextDocument):
        try:
            content = source.text.encode("utf-8")
        except UnicodeError as error:
            raise DocumentError("invalid_utf8") from error
        origin = {"kind": "text"}
    else:
        content = read_registered_file(source, roots, remaining)
        origin = {"kind": "file", "import_root_id": source.import_root_id, "relative_path": source.relative_path}
    return utf8_document(source.label, content, origin, remaining)


def import_documents(sources: list[DocumentInput], roots: dict[str, ImportRoot]) -> list[ImportedDocument]:
    documents = []
    remaining = MAX_PAYLOAD_BYTES
    for source in sources:
        document = import_document(source, roots, remaining=remaining)
        documents.append(document)
        remaining -= document.byte_count
    return documents


def _line_end(data: bytes, count: int, start: int = 0) -> int:
    for _ in range(count):
        found = data.find(b"\n", start)
        if found == -1:
            return len(data)
        start = found + 1
    return start


def utf8_page(data: bytes, start: int, end: int, max_bytes: int) -> tuple[str, int | None]:
    if not 0 <= start < end or data[start] & 0xC0 == 0x80:
        raise DocumentError("invalid_cursor")
    stop = min(end, start + max_bytes)
    while stop < end and data[stop] & 0xC0 == 0x80:
        stop -= 1
    return data[start:stop].decode("utf-8"), stop if stop < end else None


def quote(record: dict, request: ReadDocument) -> dict:
    data = record["text"].encode("utf-8")
    last_line = request.end_line or record["line_count"]
    if not request.start_line <= last_line <= record["line_count"]:
        raise DocumentError("invalid_line_range")
    first = _line_end(data, request.start_line - 1)
    end = _line_end(data, last_line - request.start_line + 1, first)
    start = first if request.cursor is None else request.cursor
    if start < first:
        raise DocumentError("invalid_document_cursor")
    try:
        text, next_cursor = utf8_page(data, start, end, request.max_bytes)
    except DocumentError as error:
        raise DocumentError("invalid_document_cursor") from error
    return {
        "document_id": record["document_id"], "document_version_id": request.document_version_id,
        "label": record["label"], "sha256": record["sha256"], "line_count": record["line_count"],
        "start_line": request.start_line, "end_line": last_line, "text": text,
        "next_cursor": next_cursor, "available_at": record["available_at"],
    }
