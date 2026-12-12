"""Bounded extraction of a user-selected project ZIP into a private directory."""

from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import re
from shutil import copyfileobj
import stat
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
from zlib import error as ZlibError

from kakudo.project_files import fingerprint


MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_EXPANDED_BYTES = 128 * 1024 * 1024
MAX_ENTRIES = 30_000
MAX_PATH_DEPTH = 64


class ZipProjectError(Exception):
    pass


def member_path(member):
    name = member.orig_filename.removesuffix("/")
    parts = tuple(name.split("/"))
    if (len(parts) > MAX_PATH_DEPTH or any(part in {"", ".", ".."} for part in parts)
            or re.match(r"^[a-zA-Z]:", name) or "\\" in name or any(ord(char) < 32 for char in name)):
        raise ZipProjectError("ZIPに展開できないパスが含まれています。")
    return parts


def archive_members(archive):
    members = archive.infolist()
    if len(members) > MAX_ENTRIES:
        raise ZipProjectError("ZIP内のファイルとディレクトリは30,000項目までです。")
    entries, directories, files = set(), set(), []
    size = 0
    for member in members:
        parts = member_path(member)
        is_dir = member.is_dir()
        mode = stat.S_IFMT(member.external_attr >> 16)
        if mode not in {0, stat.S_IFDIR if is_dir else stat.S_IFREG}:
            raise ZipProjectError("ZIPにリンクまたは特殊ファイルが含まれています。")
        if member.flag_bits & 1 or member.compress_type not in {ZIP_STORED, ZIP_DEFLATED}:
            raise ZipProjectError("暗号化されていない標準のZIP（ストアまたはDeflate）を選んでください。")
        if parts in entries:
            raise ZipProjectError("ZIP内のパスが重複しています。")
        entries.add(parts)
        directories.update(parts[:depth] for depth in range(1, len(parts)))
        if is_dir:
            directories.add(parts)
        else:
            files.append((parts, member))
        size += member.file_size
        if size > MAX_EXPANDED_BYTES:
            raise ZipProjectError("ZIPの展開サイズは128 MiBまでです。")
        if len(directories) + len(files) > MAX_ENTRIES:
            raise ZipProjectError("ZIP内のファイルとディレクトリは30,000項目までです。")
    if not files:
        raise ZipProjectError("ZIPにファイルが入っていません。")
    if any(parts in directories for parts, _ in files):
        raise ZipProjectError("ZIP内でファイルとディレクトリのパスが重複しています。")
    return sorted(directories), files


def extract_project_zip(path: Path, destination: Path, expected_sha256=None):
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ZipProjectError("ローカルのZIPファイルを選んでください。")
            if info.st_size > MAX_ARCHIVE_BYTES:
                raise ZipProjectError("ZIPファイルは32 MiBまでです。")
            identity = fingerprint(info)
            data = stream.read(MAX_ARCHIVE_BYTES + 1)
            if fingerprint(os.fstat(stream.fileno())) != identity:
                raise ZipProjectError("選択したZIPの内容が変わりました。もう一度選択してください。")
    except OSError as error:
        raise ZipProjectError("ZIPファイルを読み取れませんでした。もう一度選択してください。") from error
    if len(data) > MAX_ARCHIVE_BYTES:
        raise ZipProjectError("ZIPファイルは32 MiBまでです。")
    digest = sha256(data).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256:
        raise ZipProjectError("選択したZIPの内容が変わりました。もう一度選択してください。")

    try:
        with ZipFile(BytesIO(data)) as archive:
            directories, files = archive_members(archive)
            for parts in directories:
                destination.joinpath(*parts).mkdir()
            for parts, member in files:
                with archive.open(member) as source, destination.joinpath(*parts).open("xb") as output:
                    copyfileobj(source, output, length=64 * 1024)
    except (BadZipFile, EOFError, OSError, RuntimeError, ValueError, ZlibError) as error:
        raise ZipProjectError("ZIPを展開できませんでした。ファイルと展開先の空き容量を確認してください。") from error
    return digest, ":".join(map(str, identity))
