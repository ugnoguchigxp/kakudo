"""Generate saved policy runs for independently inventoried local OpenAPI specifications."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

from pydantic import Field, TypeAdapter

from benchmarks.semantic_integration_quality import Inventory, Record, Shape
from benchmarks.semantic_integration_study_inputs import StudyInputs, StudySystem
from kakudo.integration.contracts import fingerprint
from kakudo.integration.exporter import network_spec_id
from kakudo.integration.middleware import MiddlewareCatalog, load_middleware_catalog
from kakudo.integration.review import GENERATOR, REVIEW_RULES, THRESHOLDS, Calibration, Mode, SelectionPolicy
from kakudo.integration.schema import SystemSpec, load_openapi_system
from kakudo.integration.topology import IntegrationLinkSpec, TopologyKind, optimize_topology_cpsat


class Specification(Record):
    openapi: str = Field(min_length=1)
    overlay: str | None = None


class StudyDesign(Record):
    family: str = Field(min_length=1)
    shape: Shape
    topology: TopologyKind = "direct_mesh"
    specs: list[Specification] = Field(min_length=2)
    links: list[IntegrationLinkSpec] = Field(min_length=1)
    middleware: str | None = None


def load_study_inputs(design: StudyDesign, base: Path) -> tuple[StudyInputs, dict[str, SystemSpec], MiddlewareCatalog]:
    def identify(system: SystemSpec, specification: Path, overlay: Path | None = None) -> StudySystem:
        return StudySystem(
            specification=hashlib.sha256(specification.read_bytes()).hexdigest(),
            overlay=hashlib.sha256(overlay.read_bytes()).hexdigest() if overlay else None,
            reads=sorted(api.api_id for api in system.apis if api.access_mode == "read" and api.response_fields),
            writes=sorted(api.api_id for api in system.apis if api.access_mode == "write" and api.request_fields),
        )

    sources = {}
    systems = {}
    for spec in design.specs:
        file = base / spec.openapi
        overlay = base / spec.overlay if spec.overlay else None
        system = load_openapi_system(file, overlay)
        if system.system_id in systems:
            raise ValueError(f"{design.family}: duplicate system ID {system.system_id}")
        systems[system.system_id] = system
        sources[system.system_id] = identify(system, file, overlay)
    catalog = load_middleware_catalog(base / design.middleware) if design.middleware else MiddlewareCatalog()
    hub = None
    if catalog.hub_id in systems:
        raise ValueError(f"{design.family}: middleware ID conflicts with a system ID")
    if design.middleware:
        system = catalog.to_hub_system_spec()
        systems[system.system_id] = system
        hub = (system.system_id, identify(system, base / design.middleware))
    inputs = StudyInputs(
        systems=sources, middleware=hub, links=design.links, topology=design.topology,
        spec_id=network_spec_id(systems, catalog),
    )
    if inputs.shape() != design.shape:
        raise ValueError(f"{design.family}: declared shape does not match active links ({inputs.shape()})")
    return inputs, systems, catalog


def generate(
    designs: list[StudyDesign], inventory: Inventory, *, base: Path, calibration: Calibration | None = None
) -> dict:
    families = {s.family: s for s in inventory.series if s.split == "held_out"}
    if len(designs) != len(families) or {d.family for d in designs} != families.keys():
        raise ValueError("The supplied designs differ from the registered held-out families")
    if calibration and (
        (calibration.version, calibration.rules, calibration.generator) != (inventory.version, REVIEW_RULES, GENERATOR)
        or {o.family for o in calibration.observations} != {s.family for s in inventory.series if s.split == "calibration"}
    ):
        raise ValueError("The calibration version or series differ from the frozen inventory")

    result = {}
    for design in designs:
        inputs, systems, catalog = load_study_inputs(design, base)
        families[design.family].validate_inputs(inputs)
        result[design.family] = {
            mode: policy_run(design, systems, catalog, inputs, mode, calibration)
            for mode in THRESHOLDS
        }
    return result


def policy_run(design, systems, catalog, inputs: StudyInputs, mode: Mode, calibration):
    plan = optimize_topology_cpsat(
        systems, design.links, catalog, topology=design.topology,
        policy=SelectionPolicy(mode=mode), family=design.family, calibration=calibration, preview=False,
    )
    # Reuse the saved review structure used by the demo and accepted by capture_reviews.
    report = {
        "scenario": "uni" if design.shape == "unidirectional" else design.shape,
        "spec_id": inputs.spec_id, "history": [], "network": plan.model_dump(mode="json"),
        "study_inputs": inputs.model_dump(mode="json"),
        "design_id": fingerprint([inputs.digest(), mode, plan.signature(), {link.link_id: link.review for link in plan.links}]),
    }
    return {**report, "checksum": fingerprint(report)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("designs", type=Path, nargs="?")
    parser.add_argument("--schema", action="store_true")
    parser.add_argument("--describe-inputs", action="store_true", help="事前登録に使う入力とハッシュを候補生成なしで出力")
    parser.add_argument("--inventory", type=Path)
    parser.add_argument("--calibration", type=Path)
    args = parser.parse_args()
    design_list = TypeAdapter(list[StudyDesign])
    if args.schema:
        output = design_list.json_schema()
    elif args.describe_inputs and args.designs:
        output = {}
        for design in design_list.validate_json(args.designs.read_bytes()):
            if design.family in output:
                parser.error("Series must be unique")
            inputs, _, _ = load_study_inputs(design, args.designs.parent)
            output[design.family] = {
                "shape": inputs.shape(),
                "specification_digests": sorted(s.specification for s in inputs.systems.values()),
                "design_digest": inputs.digest(),
                "inputs": inputs.model_dump(mode="json"),
            }
    else:
        if not args.designs or not args.inventory:
            parser.error("Specify the local designs and the frozen --inventory")
        output = generate(
            design_list.validate_json(args.designs.read_bytes()),
            Inventory.model_validate_json(args.inventory.read_bytes()), base=args.designs.parent,
            calibration=Calibration.model_validate_json(args.calibration.read_bytes()) if args.calibration else None,
        )
    print(json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False))
