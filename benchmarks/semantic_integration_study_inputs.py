"""Identify an evaluated architecture from its registered input and connected APIs."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from kakudo.integration.contracts import fingerprint
from kakudo.integration.schema import IntegrationModel
from kakudo.integration.topology import IntegrationLinkSpec, TopologyKind

Shape = Literal["unidirectional", "bidirectional", "four_system"]
Digest = r"^[a-f0-9]{64}$"
Node = tuple[str, str]


class StudySystem(IntegrationModel):
    specification: str = Field(pattern=Digest)
    overlay: str | None = Field(default=None, pattern=Digest)
    reads: list[str]
    writes: list[str]


class StudyInputs(IntegrationModel):
    """System/API identities from loaded specifications, including the applied overlays."""

    systems: dict[str, StudySystem]
    middleware: tuple[str, StudySystem] | None = None
    links: list[IntegrationLinkSpec] = Field(min_length=1)
    topology: TopologyKind
    spec_id: str = Field(pattern=Digest)

    def digest(self) -> str:
        return fingerprint(self.model_dump(mode="json"))

    @model_validator(mode="after")
    def valid_links(self):
        self.shape()
        return self

    def shape(self) -> Shape:
        hub = self.middleware[0] if self.middleware else None
        systems = dict(self.systems)
        if self.middleware:
            if self.middleware[0] in systems:
                raise ValueError("Middleware ID conflicts with an external system")
            systems[self.middleware[0]] = self.middleware[1]
        if len({link.link_id for link in self.links}) != len(self.links):
            raise ValueError("Study links must have distinct IDs")
        edges: dict[Node, set[Node]] = {}

        def node(system_id: str, api: str) -> Node:
            # Each staging table is a separate connection through the middleware.
            if system_id != hub:
                return system_id, ""
            kind, _, resource = api.partition(":")
            if kind not in {"staging_db", "staging_write"} or not resource:
                raise ValueError("Unknown middleware staging API")
            return system_id, resource

        for link in self.links:
            target = systems.get(link.target_system_id)
            if not target or link.target_api_id not in target.writes:
                raise ValueError(f"{link.link_id}: target must be a declared write API with inputs")
            if not link.source_system_ids or len(set(link.source_system_ids)) != len(link.source_system_ids):
                raise ValueError(f"{link.link_id}: declare distinct source systems")
            if not link.source_api_ids or len(set(link.source_api_ids)) != len(link.source_api_ids):
                raise ValueError(f"{link.link_id}: declare distinct source APIs")
            active_sources = {
                api: [
                    system_id for system_id in link.source_system_ids
                    if system_id in systems and api in systems[system_id].reads
                ]
                for api in link.source_api_ids
            }
            if any(len(ids) != 1 for ids in active_sources.values()) or {
                system_id for ids in active_sources.values() for system_id in ids
            } != set(link.source_system_ids):
                raise ValueError(f"{link.link_id}: source APIs do not resolve to every declared read system")
            destination = node(link.target_system_id, link.target_api_id)
            for api, (system_id,) in active_sources.items():
                edges.setdefault(node(system_id, api), set()).add(destination)
            edges.setdefault(destination, set())

        via_hub = any(
            source[0] == hub and dest and any(source in targets for targets in edges.values())
            for source, dest in edges.items()
        )
        direct = any(
            source[0] != hub and any(target[0] != hub and target != source for target in dest)
            for source, dest in edges.items()
        )
        if (
            (self.topology == "direct_mesh" and any(source[0] == hub for source in edges))
            or (self.topology != "direct_mesh" and not via_hub)
            or (self.topology == "hybrid_hub" and not direct)
            or (self.topology == "canonical_hub_outbox" and direct)
        ):
            raise ValueError("Study topology does not match its active links")

        external = {(system_id, "") for system_id in self.systems if (system_id, "") in edges}
        paths = {source: reachable(edges, source) & (external - {source}) for source in external}
        if len(external) == 2:
            directions = sum(bool(others) for others in paths.values())
            if directions:
                return "bidirectional" if directions == 2 else "unidirectional"
        if len(external) == 4:
            undirected = {
                source: dest | {peer for peer, targets in paths.items() if source in targets}
                for source, dest in paths.items()
            }
            if reachable(undirected, next(iter(external))) == external:
                return "four_system"
        raise ValueError("Active links must form a one-way pair, a two-way pair or a connected four-system architecture")


def reachable(edges: dict[Node, set[Node]], source: Node) -> set[Node]:
    visited: set[Node] = set()
    pending = {source}
    while pending:
        node = pending.pop()
        visited.add(node)
        pending.update(edges[node] - visited)
    return visited
