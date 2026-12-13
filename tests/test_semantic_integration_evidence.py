"""Regression checks for the road map's evidence tools."""

import hashlib
import json
import os
import subprocess
import sys
from copy import deepcopy

import pytest
import yaml

from benchmarks.semantic_integration_operations import Operations, Recalculation, compare_operations
from benchmarks.semantic_integration_quality import TARGETS, Inventory, capture_reviews, phase_times, CaseReview
from benchmarks.semantic_integration_routes import ROOT, ROUTES
from benchmarks.semantic_integration_study_inputs import StudyInputs, StudySystem
from benchmarks.semantic_integration_study_runs import StudyDesign, generate, load_study_inputs
from kakudo.integration import (
    default_bidirectional_hub_links,
    default_four_system_hub_links,
    load_middleware_catalog,
    load_openapi_system,
)
from kakudo.integration.contracts import fingerprint
from kakudo.integration.topology import IntegrationLinkSpec


def catalog_system(tag):
    directory = ROOT / "specs"
    path = directory / f"system-{tag}-v1.openapi.yaml"
    return load_openapi_system(path, directory / f"system-{tag}-v1.semantics.yaml")


@pytest.mark.parametrize("scenario", ["uni", "bidirectional", "four_system"])
def test_capture_saved_sdk_choices_for_three_policies(scenario, tmp_path):
    shape = "unidirectional" if scenario == "uni" else scenario
    wms = catalog_system("b-wms")
    required = wms.get_api("wms_create_outbound_order").request_fields
    targets = [(field.field_id, field.required) for field in required]
    if scenario != "uni":
        bidi = scenario == "bidirectional"
        catalog = load_middleware_catalog(
            ROOT / "specs/middleware-hub-v1.yaml", scope="bidirectional" if bidi else None,
        )
        systems = [wms, catalog_system("a-erp"), catalog.to_hub_system_spec()]
        if not bidi:
            systems.extend(catalog_system(tag) for tag in ("c-tms", "d-billing"))
        index = {s.system_id: s for s in systems}
        links = default_bidirectional_hub_links() if bidi else default_four_system_hub_links()
        targets = [
            (f"{link.link_id}|{field.field_id}", field.required)
            for link in links
            for field in index[link.target_system_id].get_api(link.target_api_id).request_fields
        ]
    env = dict(os.environ, KAKUDO_DATA_DIR=str(tmp_path))
    env.pop("KAKUDO_INTEGRATION_CALIBRATION", None)
    outputs = {}
    inventory = Inventory.model_validate({
        "version": "synthetic", "kind": "synthetic", "fixed_at": "2026-12-13T00:00:00+09:00",
        "evaluator": "fixture", "source": "request field inventory",
        "series": [dict(family="demo", split="held_out", reference="bundled demo", specification_digests=[fingerprint(shape)])],
        "targets": [dict(family="demo", shape=shape, target=key, required=required) for key, required in targets],
        "groups": [], "cases": [],
    })
    for mode in TARGETS:
        body = {"scenario": scenario, "preview": False, "policy" if scenario == "uni" else "project_policy": {"mode": mode}}
        run = subprocess.run(
            [sys.executable, str(ROOT / "worker.py"), "reoptimize"],
            input=json.dumps(body), capture_output=True, text=True, check=True, env=env,
        )
        reply = json.loads(run.stdout)
        assert "result" in reply, reply
        outputs[mode] = reply["result"]
    with pytest.raises(ValueError, match="接続と入力仕様"):
        capture_reviews(inventory, {"demo": outputs})
    recorded = capture_reviews(inventory, {"demo": outputs}, diagnostic=True)
    assert recorded.inventory_digest == inventory.digest()
    assert len(recorded.targets) == len(targets)
    assert any(t.ranked for t in recorded.targets) and any(not t.ranked for t in recorded.targets)
    assert all(v is None for target in recorded.targets for v in target.selected.values())
    assert all(v is None for target in recorded.targets for v in target.confidence.values())
    assert not recorded.study_inputs


def test_generate_and_capture_local_yaml_and_json(tmp_path):
    assets = ROOT.parents[1] / "spec/assets/semantic-integration-openapi"
    hr, iam = tmp_path / "hr.yaml", tmp_path / "iam.json"
    hr.write_bytes((assets / "hr.yaml").read_bytes())
    iam.write_text(json.dumps(yaml.safe_load((assets / "iam.yaml").read_text()), ensure_ascii=False))
    required = load_openapi_system(iam).get_api("createAccount").request_fields
    inventory = Inventory.model_validate({
        "version": "synthetic", "kind": "synthetic", "fixed_at": "2026-12-13T00:00:00+09:00",
        "evaluator": "fixture", "source": "request fields",
        "series": [{
            "family": "onboarding", "split": "held_out", "reference": "local demo",
            "specification_digests": [hashlib.sha256(p.read_bytes()).hexdigest() for p in (hr, iam)],
        }],
        "targets": [
            dict(
                family="onboarding", target=f"account|{field.field_id}",
                shape="unidirectional", required=field.required,
            )
            for field in required
        ],
        "groups": [], "cases": [],
    })
    designs = [StudyDesign.model_validate({
        "family": "onboarding", "shape": "unidirectional", "specs": [{"openapi": p.name} for p in (hr, iam)],
        "links": [{
            "link_id": "account", "label": "Create account", "source_system_ids": ["hr"],
            "source_api_ids": ["listEmployees"], "target_system_id": "iam", "target_api_id": "createAccount",
            "trigger_event": "onboard",
        }],
    })]
    inputs, _, _ = load_study_inputs(designs[0], tmp_path)
    inventory.series[0].design_digest = inputs.digest()
    runs = generate(designs, inventory, base=tmp_path)
    capture = capture_reviews(inventory, runs)
    assert len(capture.targets) == len(required)
    assert capture.study_inputs["onboarding"].shape() == "unidirectional"
    for other in ("bidirectional", "four_system"):
        disguised = designs[0].model_copy(update={"shape": other})
        with pytest.raises(ValueError, match="declared shape does not match"):
            generate([disguised], inventory, base=tmp_path)
        reclassified = deepcopy(runs)
        for report in reclassified["onboarding"].values():
            report["scenario"] = other
            report["checksum"] = fingerprint({k: v for k, v in report.items() if k != "checksum"})
        with pytest.raises(ValueError, match="保存した形態"):
            capture_reviews(inventory, reclassified)
    changed = deepcopy(runs)
    comparison = changed["onboarding"]["balanced"]
    comparison["network"]["links"][0]["review"]["policy"]["max_api_budget"] = 1
    comparison["checksum"] = fingerprint({k: v for k, v in comparison.items() if k != "checksum"})
    with pytest.raises(ValueError, match="自動選択方針"):
        capture_reviews(inventory, changed)
    # A semantically equivalent added overlay is still a different input revision.
    (tmp_path / "overlay.json").write_text("{}")
    update = designs[0].model_copy(deep=True)
    update.specs[0].overlay = "overlay.json"
    with pytest.raises(ValueError, match="補足定義"):
        generate([update], inventory, base=tmp_path)
    changed_inventory = inventory.model_copy(deep=True)
    updated_inputs, _, _ = load_study_inputs(update, tmp_path)
    changed_inventory.series[0].design_digest = updated_inputs.digest()
    updated_runs = generate([update], changed_inventory, base=tmp_path)
    with pytest.raises(ValueError, match="補足定義"):
        capture_reviews(inventory, updated_runs)
    hr.write_bytes(hr.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="registered checksums"):
        generate(designs, inventory, base=tmp_path)


def test_shape_uses_only_connected_business_systems_and_matching_staging_tables():
    systems = {
        key: StudySystem(specification=fingerprint(key), reads=[f"read_{key}"], writes=[f"write_{key}"])
        for key in "abcd"
    }
    hub = ("hub", StudySystem(
        specification=fingerprint("hub"),
        reads=["staging_db:orders", "staging_db:results"],
        writes=["staging_write:orders", "staging_write:results"],
    ))

    def link(key, source, target, source_api=None, target_api=None):
        return IntegrationLinkSpec(
            link_id=key, label=key, source_system_ids=[source],
            source_api_ids=[source_api or f"read_{source}"], target_system_id=target,
            target_api_id=target_api or f"write_{target}", trigger_event=key,
        )

    outbound = [link("store", "a", "hub", target_api="staging_write:orders"),
                link("deliver", "hub", "b", source_api="staging_db:orders")]
    inbound = [link("store_result", "b", "hub", target_api="staging_write:results"),
               link("deliver_result", "hub", "a", source_api="staging_db:results")]

    def shape(links):
        return StudyInputs(
            systems=systems, middleware=hub, links=links,
            topology="canonical_hub_outbox", spec_id=fingerprint("compiled"),
        ).shape()

    assert shape(outbound) == "unidirectional"  # Two unused specifications and the hub do not count.
    assert shape(outbound + inbound) == "bidirectional"
    wrong_table = inbound[-1].model_copy(update={"source_api_ids": ["staging_db:orders"]})
    assert shape(outbound + [inbound[0], wrong_table]) == "unidirectional"
    extra_targets = [link(f"deliver_{key}", "hub", key, source_api="staging_db:orders") for key in "cd"]
    with pytest.raises(ValueError, match="connected four-system"):
        shape(outbound + extra_targets[:1])  # Three business systems plus middleware.
    assert shape(outbound + extra_targets) == "four_system"
    invalid = extra_targets[-1].model_copy(update={"source_api_ids": ["staging_db:missing"]})
    with pytest.raises(ValueError, match="source APIs do not resolve"):
        shape(outbound + extra_targets[:1] + [invalid])


def operation_fixture() -> Operations:
    bounds = {"direct_mesh": (40, 8), "canonical_hub_outbox": (64, 4), "hybrid_hub": (52, 7), "shared": (1, 1)}
    latencies = {"direct_mesh": 185, "canonical_hub_outbox": 190, "hybrid_hub": 140}
    inputs = {
        condition: dict(
            input_digest=fingerprint(condition), final_digest=fingerprint("correct"),
            condition=condition, orders=1,
        )
        for condition in ("normal", "master_update", "offline", "lost_ack")
    }
    reference = dict(reference="合成データ", start="2026-12-12", end="2026-12-13", observed_orders=4)
    routes = []
    for route in ROUTES:
        samples = [
            dict(
                **inputs[condition], trial_id=condition, completed=1, window_ms=200,
                latency_ms=[latencies[route]], freshness_ms=[16], final_pending=0, critical_errors=0,
                **(dict(affected=["TMS"], pending=1, oldest_pending_ms=7, recovery_ms=8)
                   if condition in {"offline", "lost_ack"} else dict(pending=0)),
            )
            for condition in inputs
        ]
        routes.append(dict(id=route, source=reference, required_passed=34,
                           approvals=["synthetic"], work=["shared", "shared", route], trials=samples))
    return Operations.model_validate(dict(
        kind="synthetic", workload_ref="same", rights_ref="same", retry_ref="same", reviewer="fixture",
        rubric_ref="fixture", required_count=34, max_latency_ms=200, max_freshness_ms=16, months=6,
        trials=inputs, routes=routes,
        work={k: dict(**reference, owner="fixture", category="shared_table" if k == "shared" else "existing_api",
                      gap=k, setup=[a - 1, a, a + 1], monthly=[b] * 3)
              for k, (a, b) in bounds.items()},
    ))


def test_operations_enforce_freshness_and_reproduce_the_labor_tie():
    evidence = operation_fixture()
    reports = []
    for months in (5, 6, 7):
        evidence.months = months
        reports.append(compare_operations(evidence)["costs"]["central"])
    assert [r["recommended"] for r in reports] == [
        ["direct_mesh"], ["direct_mesh", "canonical_hub_outbox"], ["canonical_hub_outbox"],
    ]
    assert reports[1]["crossings"] == [dict(a="direct_mesh", b="canonical_hub_outbox", months=6)]
    evidence.months = 6
    result = compare_operations(evidence)
    assert result["recalculation"]["central"]["hours"]["direct_mesh"] == 95
    for limit, requested in ((180, ["hybrid_hub"]), (140, ["hybrid_hub"]), (139, [])):
        evidence.max_latency_ms = limit
        assert compare_operations(evidence)["costs"]["central"]["recommended"] == requested
    evidence.max_latency_ms = 200
    evidence.max_freshness_ms = 15
    assert not compare_operations(evidence)["costs"]["central"]["recommended"]
    evidence.max_freshness_ms = 16
    check = Recalculation.model_validate({
        "reviewer": "another", "reference": "synthetic comparison", "bands": result["recalculation"],
    })
    assert compare_operations(evidence, check)["independent_check"] is True
    assert compare_operations(evidence, check)["15"] == "evidence_required"
    check.bands["central"].hours["direct_mesh"] += 1
    assert compare_operations(evidence, check)["independent_check"] is False
    wrong = evidence.model_dump()
    wrong["routes"][0]["trials"][0]["input_digest"] = fingerprint("different")
    with pytest.raises(ValueError, match="input conditions differ"):
        Operations.model_validate(wrong)


def test_all_six_time_phases_are_counted_without_overlap():
    review = CaseReview.model_validate_json(json.dumps({
        "participant": "p", "method": "manual", "order": 1, "preparation_seconds": 12, "review_seconds": 19,
        "reused_design": False, "answers": {}, "phases": [
            dict(name=phase, start=10 * i, end=10 * (i + 1))
            for i, phase in enumerate(("preparation", "normalization", "candidates", "ledger", "decision", "report"))
        ],
    }))
    assert sum(phase_times(review.phases).values()) == 60
    review.phases[-1].start -= 1
    assert phase_times(review.phases) is None
    assert phase_times(review.phases[:-1]) is None
