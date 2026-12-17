"""Check the frozen public views and the independent documentation roster."""

import shutil

import pytest

from benchmarks.semantic_integration_public_openapi import (
    DATA,
    PublicCatalog,
    PublicLabels,
    _link,
    _public_control,
    run,
)
from kakudo.integration import MiddlewareCatalog, SelectionPolicy, load_openapi_system, optimize_topology_cpsat


def test_public_update_controls_survive_overlapping_create_operations():
    result = run(DATA)
    assert result["public_families"] == 5
    assert result["documentation_targets"] == result["documented_top3"] == 15
    assert result["formal_calibration_observations"] == result["formal_held_out_series"] == 0
    for family, operation in (("github", "issues/update-label"), ("stripe", "PostProductsId")):
        targets = result["controls"][family]["fields"]
        assert sum(field["top3"] is True for field in targets.values()) == 3 - (family == "stripe")
        assert all(f":{operation}:" in target for target in targets)
    required = result["comparisons"]["required_create"]
    assert required["strict_automatic"] == required["business_labels"] == 0
    assert all(len(missing) == 1 for missing in required["strict_missing_required"].values())
    assert len(required["topologies"]) == 3
    assert all((row["required"], row["covered_required_preview"]) == (2, 2) for row in required["topologies"].values())


def test_registered_target_with_no_candidates_is_still_scored():
    sources = PublicCatalog.model_validate_json((DATA / "sources.json").read_bytes())
    spec = next(spec for spec in sources.sources if spec.family == "github")
    system = load_openapi_system(DATA / "views" / spec.view_name, comparison_request_media=spec.request_media)
    link = _link(system, system, spec.resource)
    plan = optimize_topology_cpsat(
        {system.system_id: system}, [link], MiddlewareCatalog(), topology="direct_mesh",
        policy=SelectionPolicy(), preview=False,
    )
    target = next(key for key in plan.links[0].review["fields"] if key.endswith(".color"))
    del plan.links[0].review["fields"][target]
    labels = PublicLabels.model_validate_json((DATA / "documentation-labels.json").read_bytes())
    claims = [claim for claim in labels.claims if claim.family == "github"]
    fields, _ = _public_control(plan.links[0], system, link.source_api_ids[0], claims)
    assert fields[target]["review_missing"] and fields[target]["candidate_missing"]
    assert fields[target]["top3"] is False
    assert sum(field["top3"] is not None for field in fields.values()) == len(claims)


def test_public_snapshot_hash_is_required_even_without_originals(tmp_path):
    copied = tmp_path / "public"
    shutil.copytree(DATA, copied)
    path = copied / "views" / "stripe.json"
    path.write_bytes(path.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="differs from the frozen view SHA-256"):
        run(copied)
