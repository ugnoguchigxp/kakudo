"""Host-owned paths for the local MCP server."""

import os
from dataclasses import dataclass, field
from pathlib import Path

from pydantic import Field

from kakudo.project_files import inspect_root
from kakudo.rfp.documents import ImportRoot

from .contracts import PROJECT_ID, SHORT_TEXT, Contract


class Project(Contract):
    id: PROJECT_ID
    name: SHORT_TEXT
    root: str


class ImportDirectory(Contract):
    id: PROJECT_ID
    root: str


class Configuration(Contract):
    kakudoRoot: str
    nodePath: str
    typescriptModule: str | None = None
    projects: list[Project] = Field(default_factory=list)
    importRoots: list[ImportDirectory] = Field(default_factory=list)


def absolute(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise ValueError("absolute path required")
    return path


@dataclass(frozen=True)
class RegisteredProject:
    name: str
    root: Path
    identity: tuple[int, int]


@dataclass(frozen=True)
class HostConfiguration:
    checkout: Path
    node: Path
    typescript: Path | None
    projects: dict[str, RegisteredProject]
    import_roots: dict[str, ImportRoot] = field(default_factory=dict)

    def worker_environment(self) -> dict[str, str]:
        environment = {key: os.environ[key] for key in ("HOME", "TMPDIR", "XDG_CACHE_HOME") if key in os.environ}
        environment["PATH"] = os.pathsep.join((str(self.node.parent), os.defpath))
        environment["PYTHONUTF8"] = "1"
        if self.typescript is not None:
            environment["KAKUDO_TYPESCRIPT_MODULE"] = str(self.typescript)
        return environment


def load_config(path: Path) -> HostConfiguration:
    with path.open("rb") as file:
        raw = file.read(65537)
    if len(raw) > 65536:
        raise ValueError("configuration too large")
    config = Configuration.model_validate_json(raw)
    checkout = absolute(config.kakudoRoot).resolve(strict=True)
    for module in (
        "src/kakudo/js/performance/slo.js",
        "src/kakudo/js/effort/legacy-input.js",
        "src/kakudo/js/effort/system-draft-builder.js",
        "src/kakudo/js/estimation/fermi.js",
        "src/kakudo/js/information-value/plan.js",
        "src/kakudo/js/workload/simulation.js",
    ):
        if not (checkout / module).is_file():
            raise ValueError("Kakudo source checkout required")
    node = absolute(config.nodePath)
    if node.name != "node" or not node.is_file() or not os.access(node, os.X_OK):
        raise ValueError("node executable required")
    compiler = absolute(config.typescriptModule) if config.typescriptModule else None
    projects = {}
    for registration in config.projects:
        if registration.id in projects:
            raise ValueError("duplicate project ID")
        root = inspect_root(absolute(registration.root))
        projects[registration.id] = RegisteredProject(registration.name, Path(root["path"]), tuple(root["identity"]))
    import_roots = {}
    for registration in config.importRoots:
        if registration.id in import_roots:
            raise ValueError("duplicate import root ID")
        root = inspect_root(absolute(registration.root))
        import_roots[registration.id] = ImportRoot(Path(root["path"]), tuple(root["identity"]))
    return HostConfiguration(checkout, node, compiler, projects, import_roots)
