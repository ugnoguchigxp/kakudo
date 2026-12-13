"""Run the demo's re-optimization and virtual execution for the local app."""

import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

from kakudo.integration import (
    Calibration,
    CandidateSynthesizer,
    FaultInjector,
    HybridRetriever,
    IntegrationExecutor,
    OptimizationWeights,
    RuriSnapshotProvider,
    VirtualSystemA,
    VirtualSystemB,
    classify_fit_gap,
    compile_integration_flow,
    load_openapi_system,
)
from kakudo.integration.adoption import decision, network_decision
from kakudo.integration.contracts import fingerprint
from kakudo.integration.exporter import (
    execute_network_bundle,
    network_design_id,
    network_spec_id,
)
from kakudo.integration.optimizer import OptimizationResult
from kakudo.integration.planner import IntegrationFlow
from kakudo.integration.review import (
    Approval,
    SelectionPolicy,
    field_changes,
    select_review,
)
from kakudo.integration.verifier import FormalVerifier
from kakudo.project_store import open_store

DEMO = Path(__file__).resolve().parent
SPECS = DEMO / "specs"
SNAPSHOT = DEMO / "benchmark" / "ruri-snapshot.json"


def _calibration() -> Calibration | None:
    """Read offline labels from a trusted local file, never from the review request."""
    path = os.environ.get("KAKUDO_INTEGRATION_CALIBRATION")
    if not path:
        return None
    try:
        return Calibration.model_validate_json(Path(path).read_bytes())
    except (OSError, ValueError) as exc:
        raise ValueError("校正資料を読み込めません。校正版とデータ形式を確認してください") from exc


def _read_specs(version):
    if version not in {"v1", "v2"}:
        raise ValueError("Unknown WMS version")
    sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
    sys_b = load_openapi_system(
        SPECS / f"system-b-wms-{version}.openapi.yaml", SPECS / f"system-b-wms-{version}.semantics.yaml"
    )
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    return sys_a, sys_b, source_api, target_api, api_index


def _get_context(version):
    sys_a, sys_b, source_api, target_api, api_index = _read_specs(version)
    ruri = RuriSnapshotProvider(SNAPSHOT) if SNAPSHOT.is_file() else None
    retriever = HybridRetriever(shortlist_k=15, top_k=8, ruri=ruri)
    read_sources = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    ret = retriever.retrieve(
        read_sources,
        target_api.request_fields,
        api_index,
        known_conversions={("BOX", "PCS"), ("kg", "g")},
        use_embedding=version == "v1",
        use_reranker=version == "v1",
    )
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    return (
        source_api,
        target_api,
        api_index,
        synth.candidates,
        {fid: [c.model_dump(mode="json") for c in cs] for fid, cs in ret.candidates_by_target.items()},
    )


def _load(body):
    if not all(isinstance(body.get(k), str) and body[k] for k in ("artifact_id", "project_id", "design_id")):
        raise ValueError("案件・設計・保存版のIDを指定してください")
    with open_store() as store:
        meta = store.get_artifact(body["artifact_id"])
    data = meta["payload"]
    if (
        meta["project_id"] != body["project_id"]
        or meta["kind"] != "integration_design"
        or meta["producer"] != "semantic-integration"
        or data.get("design_id") != body["design_id"]
    ):
        raise ValueError("案件・設計の版が一致しません")
    if data.get("checksum") != fingerprint({k: v for k, v in data.items() if k != "checksum"}):
        raise ValueError("設計ファイルが変更されています")
    return data


def _decision(old, entry, history):
    fid = entry.get("target")
    field = old["review"]["fields"].get(fid, {})
    chosen = next(
        (
            c
            for c in field.get("candidates", [])
            if c["candidate_id"] == entry.get("candidate_id")
            and c["revision"] == entry.get("revision")
            and c["status"] != "excluded"
        ),
        None,
    )
    if not chosen or chosen["candidate_id"] != field["selected_id"]:
        raise ValueError("選択中の保存版と候補が一致しません")
    item = Approval.model_validate(
        {
            **entry,
            "timestamp": datetime.now(UTC).isoformat(),
            "design_id": old["design_id"],
            "link_id": old.get("link_id"),
        }
    )
    if not all(s.strip() for s in (item.reviewer, item.evidence, item.answer)):
        raise ValueError("回答・回答者・根拠を入力してください")
    if item.revoked and field["status"] != "confirmed":
        raise ValueError("取消対象の承認がありません")
    history.append(item)


def _spec_id(apis):
    return fingerprint({key: api.model_dump(mode="json") for key, api in apis.items()})


def reoptimize(body: dict) -> dict:
    old = _load(body) if body.get("design_id") or body.get("artifact_id") else {}
    if old and body.get("scenario", old["scenario"]) != old["scenario"]:
        raise ValueError("別シナリオの設計です")
    if body.get("export") and old:
        if body["export"] == "yaml":
            import yaml

            return {"text": yaml.safe_dump(old, sort_keys=False, allow_unicode=True)}
        return {"text": json.dumps(old, ensure_ascii=False, indent=2)}
    if body.get("reload"):
        if not old:
            raise ValueError("保存版がありません")
        if old.get("network") and body.get("link_id"):
            lid = body["link_id"]
            part = next((l for l in old["network"]["links"] if l["link_id"] == lid), None)
            if part is None:
                raise ValueError("Unknown link")
            old = {**old, **part, "changes": old["link_changes"][lid]}
        return {**old, "artifact_id": body["artifact_id"], "project_id": body["project_id"]}
    if body.get("scenario", old.get("scenario", "uni")) != "uni":
        return _reoptimize_network(body, old)
    version = body.get("version", old.get("version", "v1"))
    source, target, apis, pool, retrieval = _get_context(version)
    architecture = body.get("architecture", old.get("architecture", "master_lookup"))
    if architecture == "direct":
        pool = [c for c in pool if set(c.required_apis) <= {source.api_id, target.api_id}]
    history = [Approval.model_validate(a) for a in old.get("history", [])]
    if "decision" in body:
        if (
            not old
            or version != old["version"]
            or _spec_id(apis) != old["spec_id"]
            or architecture != old["architecture"]
        ):
            raise ValueError("仕様を再計算してから回答してください")
        _decision(old, body["decision"], history)
    weights = OptimizationWeights.model_validate(body.get("weights", old.get("weights", {})))
    policy = SelectionPolicy.model_validate(body.get("policy", old.get("review", {}).get("policy", {})))
    if version != old.get("version", version) or architecture != old.get("architecture", architecture):
        policy = policy.model_copy(update={"pins": {}, "exclude": set()})
    permissions = body.get("permissions", old.get("permissions"))
    allowed = None if permissions is None else set(permissions)
    opt, review = select_review(
        target.request_fields,
        pool,
        apis,
        policy,
        weights=weights,
        approvals=history,
        calibration=_calibration(),
        preview=bool(body.get("preview", old.get("review", {}).get("preview", True))),
        available_permissions=allowed,
        allow_confirmations=bool(body.get("allow_confirmations", True)),
    )
    if policy.pins and old and set(opt.missing_required_fields) - set(old.get("missing_required_fields", [])):
        raise ValueError("必須項目が不足するため候補を固定できません。API上限をご確認ください")
    if "decision" in body and review["fields"][history[-1].target]["stale"]:
        raise ValueError("承認した候補の版が失効しました")
    flow = compile_integration_flow(
        architecture, "片方向・試算", source, target, opt, apis, available_permissions=allowed
    )
    verification = FormalVerifier().verify_design(
        {f.field_id: f for a in apis.values() for f in a.all_fields}, target.request_fields, opt
    )
    basis = {
        "schema_version": "kakudo.integration-design.v2",
        "scenario": "uni",
        "version": version,
        "spec_id": _spec_id(apis),
        "weights": weights.model_dump(mode="json"),
        "permissions": permissions,
        "architecture": architecture,
        "review": review,
        "parent": old.get("design_id"),
        "history": [a.model_dump(mode="json") for a in history],
    }
    flow.basis_id = fingerprint(basis)
    flow.design_id = flow.signature(opt.selected_mappings)
    changes = field_changes(old.get("review", {}).get("fields", {}), review["fields"])
    data = {
        **basis,
        **opt.model_dump(mode="json"),
        "design_id": flow.design_id,
        "changes": changes,
        "flow": flow.model_dump(mode="json"),
        "verification": verification.model_dump(mode="json"),
        **decision(
            (["必須不足または確認待ち"] if review["missing"] or review["counts"]["review"] else [])
            + ([] if flow.executable else ["実行できない設計です"]),
            run=None,
            preview=review["preview"],
            required_proofs=(
                (p.property_name, p.status)
                for p in verification.proofs
                if p.property_name != "external_api_runtime_behavior"
            ),
        ),
    }
    data["retrieval_candidates"] = retrieval
    data["target_fields"] = [f.model_dump(mode="json") for f in target.request_fields]
    data["fit_gap_items"] = [
        i.model_dump(mode="json") for i in classify_fit_gap(target.request_fields, opt, pool).items
    ]
    data["estimate"] = {
        "ms": sum(s.estimated_latency_ms for s in flow.steps),
        "cost": sum(apis[s.api_id].cost_per_call for s in flow.steps if s.api_id in apis),
    }
    return _save(body, data)


def _save(body, data):
    data["checksum"] = fingerprint(data)
    with open_store() as store:
        meta = store.save_artifact(
            body.get("project_id"),
            "integration_design",
            data,
            producer="semantic-integration",
            new_project_name="異種システムIF連携設計",
            label=f"{data['scenario']} {data['version']}",
        )
        if "decision" in body:
            store.set_pinned(meta["id"], True)
    return {**data, "artifact_id": meta["id"], "project_id": meta["project_id"]}


def execute(body: dict) -> dict:
    data = _load(body)
    if any(k in body and body[k] != data[k] for k in ("version", "architecture", "scenario")):
        raise ValueError("実行対象の仕様が一致しません")
    if data["scenario"] != "uni":
        return _execute_network(body, data)
    flow = IntegrationFlow.model_validate(data["flow"])
    opt = OptimizationResult.model_validate({k: data[k] for k in OptimizationResult.model_fields})
    if flow.signature(opt.selected_mappings) != data["design_id"] or flow.design_id != data["design_id"]:
        raise ValueError("実行手順と候補の版が一致しません")
    *_, apis = _read_specs(data["version"])
    if data["spec_id"] != _spec_id(apis) or data["version"] != "v1":
        raise ValueError("この仕様版に対応する仮想APIがありません")
    fault = FaultInjector(scenario=body.get("fault", "none"), stale_cache_pieces_per_box=99)
    assumptions = body.get("assumptions", {})
    result = IntegrationExecutor(VirtualSystemA(), VirtualSystemB()).execute_order_to_outbound(
        flow,
        opt.selected_mappings,
        str(body.get("order_no", "ORD-2026-0001")),
        accepted_assumptions=assumptions,
        fault=fault,
    )
    run = {
        **result.model_dump(mode="json"),
        "schema_version": "kakudo.integration-run.v2",
        "assumptions": assumptions,
        "fault": fault.scenario,
        "preview": data["review"]["preview"],
        **decision(
            data.get("reasons", ["未検証の保存版"]) + result.losses,
            run=result.success,
            preview=data["review"]["preview"],
        ),
    }
    return _save_run(body, run)


def _save_run(body, run):
    with open_store() as store:
        ref = store.save_artifact(
            body["project_id"], "integration_run", run, producer="semantic-integration", inputs=[body["artifact_id"]]
        )
    return {**run, "run_artifact_id": ref["id"]}


def _network_context(scenario, architecture="canonical_hub_outbox"):
    from kakudo.integration import (
        default_bidirectional_hub_links,
        default_four_system_hub_links,
        default_four_system_direct_links,
        default_four_system_hybrid_links,
        load_middleware_catalog,
    )

    if scenario not in {"bidirectional", "four_system"}:
        raise ValueError("対象外のシナリオです")
    catalog = load_middleware_catalog(
        SPECS / "middleware-hub-v1.yaml", scope="bidirectional" if scenario == "bidirectional" else None
    )
    names = ["a-erp", "b-wms"]
    if scenario == "bidirectional":
        links = default_bidirectional_hub_links()
    else:
        names += ["c-tms", "d-billing"]
        links = {
            "canonical_hub_outbox": default_four_system_hub_links,
            "direct_mesh": default_four_system_direct_links,
            "hybrid_hub": default_four_system_hybrid_links,
        }[architecture]()
    systems = {catalog.hub_id: catalog.to_hub_system_spec()}
    for name in names:
        spec = load_openapi_system(
            SPECS / f"system-{name}-v1.openapi.yaml", SPECS / f"system-{name}-v1.semantics.yaml"
        )
        systems[spec.system_id] = spec
    spec_id = network_spec_id(systems, catalog)
    return systems, links, catalog, spec_id


def _reoptimize_network(body, old):
    from kakudo.integration import optimize_topology_cpsat

    scenario = body.get("scenario", old.get("scenario"))
    architecture = body.get("architecture", old.get("architecture", "canonical_hub_outbox"))
    if (
        architecture not in {"canonical_hub_outbox", "direct_mesh", "hybrid_hub"}
        or scenario == "bidirectional"
        and architecture != "canonical_hub_outbox"
        or architecture != old.get("architecture", architecture)
        or body.get("version", "v1") != "v1"
    ):
        raise ValueError("対象外または保存版と異なる構成です")
    systems, links, catalog, spec_id = _network_context(scenario, architecture)
    lid = body.get("link_id", old.get("link_id", links[0].link_id))
    policies = dict(old.get("policies", {}))
    if body.get("apply_to_all_links"):
        project_policy = SelectionPolicy.model_validate(body["project_policy"])
        for override in policies.values():
            override.update(mode=project_policy.mode, minimum_pct=project_policy.minimum_pct)
    if "policy" in body:
        policies[lid] = SelectionPolicy.model_validate(body["policy"]).model_dump(mode="json")
    history = [Approval.model_validate(a) for a in old.get("history", [])]
    if "decision" in body:
        if not old or spec_id != old["spec_id"]:
            raise ValueError("対象の接続を再計算してから回答してください")
        part = next((l for l in old["network"]["links"] if l["link_id"] == lid), None)
        if not part:
            raise ValueError("Unknown link")
        _decision({**part, "design_id": old["design_id"]}, body["decision"], history)
    policy = SelectionPolicy.model_validate(body.get("project_policy", old.get("project_policy", {})))
    plan = optimize_topology_cpsat(
        systems,
        links,
        catalog,
        topology=architecture,
        allow_proposed_tables=architecture != "direct_mesh",
        policy=policy,
        preview=body.get("preview", old.get("review", {}).get("preview", True)),
        link_policies={k: SelectionPolicy.model_validate(v) for k, v in policies.items()},
        approvals=history,
        calibration=_calibration(),
        ruri=RuriSnapshotProvider(SNAPSHOT) if SNAPSHOT.is_file() else None,
    )
    by_id = {l.link_id: l for l in plan.links}
    if lid not in by_id:
        raise ValueError("Unknown link")
    current = by_id[lid]
    if old and policies.get(lid, {}).get("pins"):
        previous_missing = {fid for link in old["network"]["links"] for fid in link["missing_required_fields"]}
        if {fid for link in plan.links for fid in link.missing_required_fields} - previous_missing:
            raise ValueError("候補の固定により必須項目が不足します")
    if "decision" in body and current.review["fields"][history[-1].target]["stale"]:
        raise ValueError("候補の版が失効しました")
    previous = {link["link_id"]: link for link in old.get("network", {}).get("links", [])}
    changes = {
        key: field_changes(previous.get(key, {}).get("review", {}).get("fields", {}), link.review["fields"])
        for key, link in by_id.items()
    }
    m = plan.metrics
    data = {
        "schema_version": "kakudo.integration-design.v2",
        "scenario": scenario,
        "parent": old.get("design_id"),
        "version": "v1",
        "architecture": plan.topology,
        "spec_id": spec_id,
        "network": plan.model_dump(mode="json"),
        "policies": policies,
        "project_policy": policy.model_dump(mode="json"),
        "link_id": lid,
        "history": [a.model_dump(mode="json") for a in history],
        "changes": changes[lid],
        "link_changes": changes,
        "estimate": {
            "ms": m.estimated_e2e_latency_ms,
            "cost": m.setup_cost_hours,
            "monthly": m.monthly_maintenance_hours,
        },
        "solver_status": plan.solver_status,
        **network_decision(plan),
        **current.model_dump(mode="json"),
    }
    data["design_id"] = network_design_id(data, plan)
    return _save(body, data)


def _execute_network(body, data):
    systems, _, catalog, _ = _network_context(data["scenario"])
    result = execute_network_bundle(
        data, systems, catalog, body.get("order_no", "ORD-2026-0001"), fault=body.get("fault", "none")
    )
    return _save_run(body, result)


OPERATIONS = {"reoptimize": reoptimize, "execute": execute}


def main() -> None:
    operation = OPERATIONS[sys.argv[1]]
    try:
        body = json.load(sys.stdin)
        if not isinstance(body, dict):
            raise ValueError("JSON body must be an object")
        payload = {"result": operation(body)}
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        payload = {"error": str(exc), "status": 400}
    json.dump(payload, sys.stdout, separators=(",", ":"), allow_nan=False)


if __name__ == "__main__":
    main()
