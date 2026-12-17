"""Reproduce the local candidate audit on pinned public OpenAPI documents."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from collections import Counter
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urljoin

import yaml
from pydantic import Field, model_validator

from kakudo.integration import IntegrationLinkSpec, MiddlewareCatalog, compare_topologies, load_openapi_system
from kakudo.integration.review import GENERATOR, REVIEW_RULES, THRESHOLDS, Calibration, Observation, SelectionPolicy
from kakudo.integration.schema import IntegrationModel, _resolve_pointer
from kakudo.integration.topology import optimize_topology_cpsat


ROOT = Path(__file__).resolve().parents[1] / "spec"
DATA = ROOT / "semantic-integration-validation/2026-12-13-split-and-public/public"
GROUPS = ROOT / "assets/semantic-integration-calibration-2026-12-13.csv"


class SourceFile(IntegrationModel):
    path: str
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class WriteProjection(IntegrationModel):
    path: str
    method: Literal["post", "put", "patch"]
    fields: list[str] = Field(min_length=1)


class PublicSpec(IntegrationModel):
    family: str
    repository: str
    revision: str = Field(pattern=r"^[a-f0-9]{40}$")
    original: SourceFile
    references: list[SourceFile] = Field(default_factory=list)
    license_file: SourceFile
    repository_license: str
    format: Literal["json", "yaml"]
    api_version: str
    openapi: str
    resource: str
    write_method: Literal["post", "put", "patch"]
    request_media: str
    response_fields: list[str] = Field(min_length=1)
    request_fields: list[str] = Field(min_length=1)
    omissions: dict[str, str] = Field(default_factory=dict)
    extra_writes: list[WriteProjection] = Field(default_factory=list)
    view_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")

    @property
    def view_name(self) -> str:
        return f"{self.family}.{self.format}"

    @property
    def sources(self) -> list[SourceFile]:
        return [self.original, *self.references, self.license_file]


class ComparisonLink(IntegrationModel):
    source: str
    target: str
    write_path: str | None = None


class PublicCatalog(IntegrationModel):
    sources: list[PublicSpec] = Field(min_length=2)
    comparisons: dict[str, list[ComparisonLink]] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_families(self):
        if len({spec.family for spec in self.sources}) != len(self.sources):
            raise ValueError("A revision cannot count as another public family")
        if len({spec.repository for spec in self.sources}) != len(self.sources):
            raise ValueError("A publisher's repository cannot count twice")
        specs = {spec.family for spec in self.sources}
        if any(link.source == link.target or not {link.source, link.target} <= specs
               for links in self.comparisons.values() for link in links):
            raise ValueError("Invalid cross-service comparison")
        return self


class DocumentationClaim(IntegrationModel):
    family: str
    read_operation: str
    write_operation: str
    response: str
    request: str
    forbidden_responses: list[str] = Field(default_factory=list)
    evidence: list[str] = Field(min_length=1)
    scope: str = Field(min_length=1)


class PublicLabels(IntegrationModel):
    revision: str
    claims: list[DocumentationClaim]


def file_sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def cache_name(spec: PublicSpec, path: str) -> str:
    return spec.family + "-" + path.replace("/", "_")


class Documents:
    def __init__(self, spec: PublicSpec, source_dir: Path):
        self.docs: dict[str, dict] = {}
        for file in spec.sources:
            raw = (source_dir / cache_name(spec, file.path)).read_bytes()
            if file_sha(raw) != file.sha256:
                raise ValueError(f"{spec.family}: public source changed: {file.path}")
            if file != spec.license_file:
                self.docs[file.path] = json.loads(raw) if file.path.endswith(".json") else yaml.safe_load(raw)

    def resolve(self, file: str, node: dict, seen: frozenset = frozenset()) -> tuple[str, dict]:
        if "$ref" not in node:
            return file, node
        location, _, pointer = node["$ref"].partition("#")
        origin = urljoin(file, location) if location else file
        identity = origin, pointer
        if identity in seen or origin not in self.docs:
            raise ValueError(f"Unregistered or cyclic source reference: {origin}#{pointer}")
        target, _ = _resolve_pointer(self.docs[origin], "#" + pointer, ())
        return self.resolve(origin, target, seen | {identity})


def _properties(docs: Documents, file: str, schema: dict) -> tuple[dict[str, tuple[str, dict]], set[str]]:
    file, schema = docs.resolve(file, schema)
    if any(key in schema for key in ("oneOf", "anyOf", "not")):
        raise ValueError(f"Ambiguous projected object in {file}")
    properties = {name: (file, leaf) for name, leaf in schema.get("properties", {}).items()}
    required = set(schema.get("required", []))
    for branch in schema.get("allOf", []):
        fields, keys = _properties(docs, file, branch)
        if any(fields[name] != properties[name] for name in fields.keys() & properties.keys()):
            raise ValueError(f"Conflicting allOf properties in {file}")
        properties.update(fields)
        required.update(keys)
    return properties, required


def _project(docs: Documents, file: str, schema: dict, paths: list[str]) -> dict:
    properties, required = _properties(docs, file, schema)
    requested: dict[str, list[str]] = {}
    for path in paths:
        field, _, tail = path.partition(".")
        requested.setdefault(field, []).append(tail)
    output: dict[str, Any] = {"type": "object", "properties": {}}
    for field, suffixes in sorted(requested.items()):
        location, member = properties[field]
        if suffixes != [""]:
            projected = _project(docs, location, member, suffixes)
        else:
            _, projected = docs.resolve(location, member)
            kind = projected.get("type")
            types = kind if isinstance(kind, list) else [kind]
            if not set(types) <= {"string", "integer", "number", "boolean", "null"}:
                raise ValueError(f"{location}: expected a scalar at {field}")
            if any(key in projected for key in ("allOf", "oneOf", "anyOf", "not")):
                raise ValueError(f"{location}: unsupported scalar constraints at {field}")
        output["properties"][field] = projected
    if requested.keys() & required:
        output["required"] = sorted(requested.keys() & required)
    return output


def build_view(spec: PublicSpec, source_dir: Path) -> dict:
    docs = Documents(spec, source_dir)
    root = spec.original.path
    original = docs.docs[root]
    if original["openapi"] != spec.openapi or str(original["info"]["version"]) != spec.api_version:
        raise ValueError(f"{spec.family}: public API version changed")
    item = original["paths"][spec.resource]
    file, read = docs.resolve(root, item["get"])
    response_file, response = docs.resolve(file, read["responses"]["200"])
    read_schema = _project(
        docs, response_file, response["content"]["application/json"]["schema"], spec.response_fields,
    )
    paths = {spec.resource: {"get": {
        "operationId": read["operationId"],
        "responses": {"200": {"description": "Projected response", "content": {
            "application/json": {"schema": read_schema},
        }}},
    }}}
    for projection in [
        WriteProjection(path=spec.resource, method=spec.write_method, fields=spec.request_fields), *spec.extra_writes,
    ]:
        file, write = docs.resolve(root, original["paths"][projection.path][projection.method])
        request_file, request = docs.resolve(file, write["requestBody"])
        schema = _project(docs, request_file, request["content"][spec.request_media]["schema"], projection.fields)
        paths.setdefault(projection.path, {})[projection.method] = {
            "operationId": write["operationId"],
            "requestBody": {"required": request.get("required", False), "content": {
                spec.request_media: {"schema": schema},
            }},
            "responses": {
                str(status): {"description": "Response outside projection"} for status in write["responses"]
                if str(status).startswith("2")
            },
        }
    return {
        "openapi": spec.openapi,
        "info": {key: original["info"][key] for key in ("title", "version", "license") if key in original["info"]},
        "x-system-id": spec.family,
        "x-scope": "Selected scalar properties of upstream operations for offline comparison",
        "x-source-revision": spec.revision,
        "x-source-sha256": spec.original.sha256,
        "paths": paths,
    }


def _view_bytes(spec: PublicSpec, view: dict) -> bytes:
    text = json.dumps(view, indent=2, ensure_ascii=False) if spec.format == "json" else yaml.safe_dump(
        view, allow_unicode=True, sort_keys=False,
    )
    return (text.rstrip() + "\n").encode()


def _link(source, target, write_path: str) -> IntegrationLinkSpec:
    read = next(api for api in source.apis if api.access_mode == "read")
    write = next(api for api in target.apis if api.access_mode == "write" and api.path == write_path)
    return IntegrationLinkSpec(
        link_id=f"{source.system_id}->{target.system_id}", label=f"{read.api_id} -> {write.api_id}",
        source_system_ids=[source.system_id], source_api_ids=[read.api_id],
        target_system_id=target.system_id, target_api_id=write.api_id, trigger_event="offline-schema-comparison",
    )


def _public_control(link, system, read_api, claims):
    fields = {(field.api_id, field.json_path): field.field_id for field in system.all_fields(direction="response")}
    target_fields = system.get_api(link.target_api_id).request_fields
    targets = {(field.api_id, field.json_path): field.field_id for field in target_fields}
    if any((row.read_operation, row.write_operation) != (read_api, link.target_api_id) for row in claims):
        raise ValueError(f"{system.system_id}: a documentation claim belongs to a different operation")
    labels = {targets[row.write_operation, row.request]: row for row in claims}
    review_fields = link.review["fields"]
    if len(labels) != len(claims) or not review_fields.keys() <= set(targets.values()):
        raise ValueError(f"{system.system_id}: diagnostic target roster differs from the registered operations")
    output = {}
    observations = []
    for field in target_fields:
        target = field.field_id
        review = review_fields.get(target, {"candidates": []})
        truth = labels.get(target)
        allowed = fields[truth.read_operation, truth.response] if truth else None
        forbidden = {fields[truth.read_operation, field] for field in truth.forbidden_responses} if truth else set()
        candidates = []
        eligible = [row for row in review["candidates"] if row["status"] != "excluded"]
        for rank, row in enumerate(eligible, 1):
            correct = None
            if row["operation"] == "Copy" and truth:
                if row["sources"] == [allowed]:
                    correct = True
                elif len(row["sources"]) == 1 and row["sources"][0] in forbidden:
                    correct = False
            if correct is not None:
                observations.append(Observation(family=system.system_id, target=target, group=row["group"], correct=correct))
            candidates.append({key: row[key] for key in ("sources", "operation", "group", "score", "confirmation", "status")}
                              | {"rank": rank, "documented_correct": correct})
        output[target] = {
            "required": field.required, "allowed_copy_source": allowed, "review_missing": target not in review_fields,
            "candidates": candidates,
            "top3": any(candidate["documented_correct"] is True for candidate in candidates[:3]) if truth else None,
            "candidate_missing": not any(candidate["documented_correct"] is True for candidate in candidates) if truth else None,
        }
    if sum(row["allowed_copy_source"] is not None for row in output.values()) != len(claims):
        raise ValueError(f"{system.system_id}: not every documentation claim was scored")
    return output, observations


def run(data_dir: Path, source_dir: Path | None = None) -> dict:
    catalog = PublicCatalog.model_validate_json((data_dir / "sources.json").read_bytes())
    raw_labels = (data_dir / "documentation-labels.json").read_bytes()
    labels = PublicLabels.model_validate_json(raw_labels)
    label_keys = {(row.family, row.write_operation, row.request) for row in labels.claims}
    if len(label_keys) != len(labels.claims) or not {row.family for row in labels.claims} <= {
        spec.family for spec in catalog.sources
    }:
        raise ValueError("Invalid documentation label roster")
    systems = {}
    digests = {}
    specs = {spec.family: spec for spec in catalog.sources}
    for spec in catalog.sources:
        path = data_dir / "views" / spec.view_name
        if source_dir:
            raw = _view_bytes(spec, build_view(spec, source_dir))
        else:
            raw = path.read_bytes()
        digests[spec.family] = file_sha(raw)
        if digests[spec.family] != spec.view_sha256:
            raise ValueError(f"{spec.family}: projected OpenAPI differs from the frozen view SHA-256")
        if source_dir:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
        system = load_openapi_system(path, comparison_request_media=spec.request_media)
        if system.system_id != spec.family or system.version != spec.api_version:
            raise ValueError(f"{spec.family}: unexpected system or version in view")
        systems[spec.family] = system

    controls = {}
    observations = []
    for family, system in systems.items():
        link = _link(system, system, specs[family].resource)
        args = ([link], MiddlewareCatalog())
        policies = {
            mode: optimize_topology_cpsat(
                {family: system}, *args, topology="direct_mesh", policy=SelectionPolicy(mode=mode),
                preview=False, family=family,
            ).links[0] for mode in THRESHOLDS
        }
        candidates, documented = _public_control(
            policies["balanced"], system, link.source_api_ids[0], [row for row in labels.claims if row.family == family],
        )
        controls[family] = {
            "read": link.source_api_ids[0], "write": link.target_api_id,
            "fields": candidates,
            "source_omissions": specs[family].omissions,
            "automatic": {mode: sum(c["status"] == "automatic" for f in result.review["fields"].values()
                                   for c in f["candidates"]) for mode, result in policies.items()},
        }
        observations.extend(documented)
    diagnostic = Calibration(version=labels.revision, generator=GENERATOR, observations=observations)
    no_calibration = Calibration(version="unmeasured", generator=GENERATOR, observations=[])
    counts = Counter(c["group"] for result in controls.values() for f in result["fields"].values() for c in f["candidates"])
    with GROUPS.open(encoding="utf-8-sig") as source:
        groups = [{
            "group": row["校正区分ID"], "reference_candidates": int(row["有効候補数（延べ）"]),
            "public_candidates": counts[row["校正区分ID"]],
            "documentation_control": diagnostic.estimate(row["校正区分ID"], generator=GENERATOR, family="bundled-demo"),
            "formal": no_calibration.estimate(row["校正区分ID"], generator=GENERATOR, family="bundled-demo"),
        } for row in csv.DictReader(source)]
    comparisons = {}
    for name, study in catalog.comparisons.items():
        scope = {family: systems[family] for row in study for family in (row.source, row.target)}
        links = [
            _link(systems[row.source], systems[row.target], row.write_path or specs[row.target].resource)
            for row in study
        ]
        comparison = compare_topologies(scope, links, MiddlewareCatalog())
        strict = optimize_topology_cpsat(
            scope, links, MiddlewareCatalog(), topology="direct_mesh", policy=SelectionPolicy(), preview=False,
            family="cross-service-diagnostic",
        )
        comparisons[name] = {
            "links": [link.link_id for link in links],
            "operations": {link.link_id: link.label for link in links},
            "business_labels": 0,
            "strict_automatic": sum(len(link.selected_mappings) for link in strict.links),
            "strict_missing_required": {link.link_id: link.missing_required_fields for link in strict.links},
            "topologies": {
                plan.topology: {
                    "required": sum(link.total_required for link in plan.links),
                    "covered_required_preview": sum(link.covered_required for link in plan.links),
                    "eligible_candidates": sum(c["status"] != "excluded" for link in plan.links
                                               for field in link.review["fields"].values() for c in field["candidates"]),
                    "missing_required": {link.link_id: link.missing_required_fields for link in plan.links},
                } for plan in comparison.topologies
            },
            "recommended": comparison.recommended_topology,
        }
    scored = [field for control in controls.values() for field in control["fields"].values() if field["top3"] is not None]
    if len(scored) != len(labels.claims):
        raise ValueError("The scored documentation targets differ from the frozen roster")
    return {
        "purpose": "same-resource documentation controls and unlabelled cross-service comparisons",
        "generator": GENERATOR, "rules": REVIEW_RULES, "labels_sha256": file_sha(raw_labels),
        "source_roster_sha256": file_sha((data_dir / "sources.json").read_bytes()),
        "view_sha256": digests,
        "public_families": len(systems), "focus_groups": [row["group"] for row in groups[:2]],
        "controls": controls, "comparisons": comparisons, "calibration_groups": groups,
        "documentation_targets": len(scored), "documented_top3": sum(row["top3"] for row in scored),
        "documented_candidates_missing": sum(row["candidate_missing"] for row in scored),
        "formal_calibration_observations": 0, "formal_held_out_series": 0,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=DATA)
    parser.add_argument("--source-dir", type=Path, help="Rebuild views from the SHA-256-pinned upstream files")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    result = json.dumps(run(args.data_dir, args.source_dir), ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.write_text(result, encoding="utf-8")
    else:
        print(result, end="")
