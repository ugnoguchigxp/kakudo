"""Git baseline snapshots through commands that don't diff worktree content."""

from dataclasses import dataclass
from hashlib import new as new_hash
import os
from pathlib import Path, PurePosixPath
import subprocess
import time

from kakudo.project_files import ScanDeadline, fingerprint, regular_file


class InvalidBaseline(ValueError):
    pass


class GitMetadataLimit(ValueError):
    pass


@dataclass(frozen=True)
class GitSnapshot:
    baseline: str | None  # None when the baseline cannot be resolved (unborn HEAD)
    head: str | None
    base_tree: dict
    head_tree: dict
    index: dict
    untracked: set
    status: str
    outside_scope: bool = False
    staged_renames: tuple = ()


def blob_digest(size, hash_name):
    digest = new_hash(hash_name)
    digest.update(f"blob {size}\0".encode())
    return digest


def blob_id(data, hash_name):
    digest = blob_digest(len(data), hash_name)
    digest.update(data)
    return digest.hexdigest()


def read_blob_id(root, path, device, available, hash_name, expected, deadline):
    """Hash a working-tree file without loading it for source analysis."""
    with regular_file(root, path, device, expected) as (file, metadata, reason):
        if reason:
            return reason, None, 0
        size = metadata.st_size
        if size > available:
            return "byte_budget", None, 0
        digest = blob_digest(size, hash_name)
        count = 0
        while count < size:
            if time.monotonic() >= deadline:
                return "time_limit", None, count
            data = file.read(min(size - count, 256 * 1024))
            if not data:
                break
            digest.update(data)
            count += len(data)
        if count != size or fingerprint(os.fstat(file.fileno())) != expected:
            return "changed_during_scan", None, count
        return None, digest.hexdigest(), count


class Git:
    def __init__(self, directory, deadline):
        self.directory = directory
        self.deadline = deadline
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_OPTIONAL_LOCKS="0",
                        GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1",
                        GIT_ALLOW_PROTOCOL="", LC_ALL="C")

    def read(self, *args, limit=32 * 1024 * 1024):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ScanDeadline
        command = ["git", "--no-pager", "-C", str(self.directory), "-c", "core.fsmonitor=false",
                   "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false",
                   "-c", "protocol.allow=never", *args]
        try:
            with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  stdin=subprocess.DEVNULL, env=self.env) as child:
                try:
                    assert child.stdout is not None  # stdout=PIPE above
                    data = child.stdout.read(limit + 1)
                    if len(data) > limit:
                        raise GitMetadataLimit("Git metadata exceeds the read limit")
                    if child.wait(timeout=max(0.01, min(remaining, self.deadline - time.monotonic()))):
                        return None
                    return data
                finally:
                    if child.poll() is None:
                        child.kill()
        except FileNotFoundError:
            return None
        except subprocess.TimeoutExpired as error:
            raise ScanDeadline from error

    def tree(self, oid):
        result = {}
        records = self.read("ls-tree", "-r", "-z", "--full-tree", oid)
        if records is None:
            raise ValueError("Could not read the Git baseline tree")
        for record in filter(None, records.split(b"\0")):
            info, path = record.split(b"\t", 1)
            mode, _, blob = info.decode("ascii").split()
            result[os.fsdecode(path)] = (mode, blob)
        return result

    def root(self):
        location = self.read("rev-parse", "--show-toplevel")
        return Path(os.fsdecode(location.removesuffix(b"\n"))).resolve() if location else None

    def branch_baseline(self):
        remote_default = self.read("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
        refs = ([os.fsdecode(remote_default.rstrip(b"\n"))] if remote_default else []) + [
            "refs/heads/main", "refs/remotes/origin/main", "refs/heads/master", "refs/remotes/origin/master",
        ]
        head = self.read("rev-parse", "--verify", "HEAD")
        if not head:
            return None
        for ref in dict.fromkeys(refs):
            target = self.read("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
            if not target:
                continue
            base = self.read("merge-base", head.decode("ascii").strip(), target.decode("ascii").strip())
            if base:
                return {"ref": ref.removeprefix("refs/heads/").removeprefix("refs/remotes/"),
                        "commit": base.decode("ascii").strip()}
        return None

    def snapshot(self, baseline):
        root = self.root()
        if root is None:
            if baseline != "HEAD":
                raise InvalidBaseline("The requested baseline requires a Git working tree")
            return None
        prefix = self.directory.relative_to(root)
        self.directory = root
        head = self.read("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")
        base = head if baseline == "HEAD" else self.read("rev-parse", "--verify", "--end-of-options", f"{baseline}^{{commit}}")
        if base is None and baseline != "HEAD":
            raise InvalidBaseline("The requested Git baseline cannot be resolved")
        head = head.decode("ascii").strip() if head else None
        base = base.decode("ascii").strip() if base else None
        base_tree = self.tree(base) if base else {}
        head_tree = self.tree(head) if head and head != base else base_tree if head else {}
        index, conflicts = {}, False
        records = self.read("ls-files", "--cached", "--stage", "-z")
        if records is None:
            raise ValueError("Could not read the Git index")
        for record in filter(None, records.split(b"\0")):
            info, path = record.split(b"\t", 1)
            mode, blob, stage = info.decode("ascii").split()
            index[os.fsdecode(path)] = (mode, blob)
            conflicts |= stage != "0"
        records = self.read("ls-files", "--others", "--exclude-standard", "-z")
        if records is None:
            raise ValueError("Could not enumerate untracked Git files")
        untracked = set(map(os.fsdecode, filter(None, records.split(b"\0"))))

        renames = []
        if head and index != head_tree:
            diff = self.read("diff", "--cached", "--no-ext-diff", "--no-textconv", "-M", "--name-status", "-z", head, "--")
            entries = iter(filter(None, (diff or b"").split(b"\0")))
            # Pairs consecutive tokens from one iterator; a trailing unpaired token is dropped on purpose.
            for status, path in zip(entries, entries, strict=False):
                if status.startswith((b"R", b"C")):
                    new_path = os.fsdecode(next(entries))
                    if status.startswith(b"R"):
                        renames.append((os.fsdecode(path), new_path))

        outside = False
        if prefix.parts:
            outside = any(
                not PurePosixPath(path).is_relative_to(prefix)
                and (base_tree.get(path) != head_tree.get(path) or index.get(path) != head_tree.get(path))
                for path in base_tree.keys() | head_tree.keys() | index.keys()
            )
            # Worktree state outside the selected subtree isn't inspected.
            outside = outside or any(not PurePosixPath(path).is_relative_to(prefix) for path in index)
            def scoped(paths):
                return {str(PurePosixPath(path).relative_to(prefix)): value for path, value in paths.items()
                        if PurePosixPath(path).is_relative_to(prefix)}
            base_tree, head_tree, index = map(scoped, (base_tree, head_tree, index))
            untracked = set(scoped(dict.fromkeys(untracked)))
            renames = [(str(PurePosixPath(a).relative_to(prefix)), str(PurePosixPath(b).relative_to(prefix)))
                       for a, b in renames if all(PurePosixPath(path).is_relative_to(prefix) for path in (a, b))]
        status = "conflicted_index" if conflicts else "unborn_head" if head is None else "ok"
        return GitSnapshot(base, head, base_tree, head_tree, index, untracked, status, outside, tuple(renames))

    def blob(self, oid, limit):
        return self.read("cat-file", "blob", oid, limit=limit)
