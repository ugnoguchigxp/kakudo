"""Shared, read-only filesystem primitives for local project analysis."""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import signal
import stat
import threading


SECRET_NAME = re.compile(r"(?:^|[._-])(?:secrets?|credentials?|private[_-]?keys?|id_rsa|id_ed25519)(?:$|[._-])", re.I)
DIR_FLAGS = getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)


class ScanDeadline(Exception):
    pass


@contextmanager
def directory(root, parts):
    """Walk from an open directory without following symlinks."""
    fd = os.dup(root) if root is not None else os.open("/", DIR_FLAGS)
    try:
        for part in parts:
            parent = fd
            fd = os.open(part, DIR_FLAGS, dir_fd=parent)
            os.close(parent)
        yield fd
    finally:
        os.close(fd)


def fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode, info.st_nlink)


@contextmanager
def regular_file(root, path, device, expected):
    with directory(root, path.parts[:-1]) as parent:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as file:
            metadata = os.fstat(fd)
            reason = None
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_dev != device or metadata.st_nlink != 1:
                reason = "skip_link_or_special"
            elif expected is not None and fingerprint(metadata) != expected:
                reason = "changed_during_scan"
            yield file, metadata, reason


def read_file(root, path, device, available, *, max_file_bytes=256 * 1024, expected=None, prefix_only=False):
    """Read a complete file within the limits, or a bounded prefix for identification."""
    with regular_file(root, path, device, expected) as (file, metadata, reason):
        if reason:
            return reason, b""
        if not prefix_only:
            if metadata.st_size > max_file_bytes:
                return "file_size_limit", b""
            if metadata.st_size > available:
                return "byte_budget", b""
        limit = min(max_file_bytes, available)
        data = file.read(limit if prefix_only else limit + 1)
        if expected is not None and fingerprint(os.fstat(file.fileno())) != expected:
            return "changed_during_scan", b""
        if len(data) > limit:
            return "file_size_limit" if limit == max_file_bytes else "byte_budget", data
        if b"\0" in data:
            return "skip_binary", data
        return None, data


@contextmanager
def deadline_alarm(seconds):
    if seconds <= 0:
        raise ScanDeadline
    if not hasattr(signal, "SIGALRM") or threading.current_thread() is not threading.main_thread():
        yield
        return

    def expire(*_args):
        raise ScanDeadline

    previous = signal.signal(signal.SIGALRM, expire)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def inspect_root(path):
    root = Path(path).resolve(strict=True)
    if not root.name:
        raise ValueError("Select a project directory")
    with directory(None, root.parts[1:]) as fd:
        info = os.fstat(fd)
    return {"path": str(root), "name": root.name, "identity": [info.st_dev, info.st_ino]}
