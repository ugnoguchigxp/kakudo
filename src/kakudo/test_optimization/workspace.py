"""Package boundaries and dependencies derived from local project metadata."""

from collections import defaultdict
from pathlib import PurePosixPath
import re
import tomllib

from kakudo.project_files import read_file

from .javascript import MAX_CONFIG_BYTES


COLLECTION_FILES = ("pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg")
PYTHON_MANIFESTS = frozenset(COLLECTION_FILES)


def package_roots(paths, manifests):
    return {"."} | {str(path.parent) for name in paths if (path := PurePosixPath(name)).name in manifests}


def package_owner(path, roots):
    return next((str(parent) for parent in PurePosixPath(path).parents if str(parent) in roots), ".")


def python_package(root, device, folder):
    """Read distribution names from PEP 621 metadata, without loading build configuration."""
    try:
        reason, raw = read_file(root, PurePosixPath(folder, "pyproject.toml"), device, MAX_CONFIG_BYTES,
                                max_file_bytes=MAX_CONFIG_BYTES)
        if reason:
            return "", ()
        project = tomllib.loads(raw.decode("utf-8-sig")).get("project", {})
        if not isinstance(project, dict):
            return "", ()
        name = project.get("name")
        dependencies = project.get("dependencies", [])
        extras = project.get("optional-dependencies", {})
        groups = [dependencies, *(extras.values() if isinstance(extras, dict) else ())]
        required = {
            normalize_distribution(match[0]) for group in groups if isinstance(group, list)
            for item in group if isinstance(item, str) and (match := re.match(r"[a-zA-Z0-9._-]+", item))
        }
        return (normalize_distribution(name) if isinstance(name, str) else ""), tuple(sorted(required))
    except (OSError, ValueError, RecursionError):
        return "", ()


def normalize_distribution(name):
    return re.sub(r"[_.-]+", "-", name).lower()


def package_dependents(javascript, python):
    reverse = defaultdict(set)
    for declarations in (
        {path: (settings.package_name, settings.dependencies) for path, settings in javascript.items()},
        python,
    ):
        by_name = defaultdict(set)
        for path, (name, _) in declarations.items():
            if name:
                by_name[name].add(path)
        for path, (_, names) in declarations.items():
            for name in names:
                for dependency in by_name.get(name, ()):
                    if dependency != path:
                        reverse[dependency].add(path)
    return reverse
