"""Run the demo's re-optimization and virtual execution for the local app."""

from functools import cache
import json
from pathlib import Path
import sys

from kakudo.integration import (
    CandidateSynthesizer,
    FaultInjector,
    HybridRetriever,
    IntegrationExecutor,
    OptimizationWeights,
    RuriSnapshotProvider,
    VirtualSystemA,
    VirtualSystemB,
    compile_integration_flow,
    load_openapi_system,
    optimize_mapping_cpsat,
)

DEMO = Path(__file__).resolve().parent
SPECS = DEMO / "specs"
SNAPSHOT = DEMO / "benchmark" / "ruri-snapshot.json"


@cache
def _get_context():
    sys_a = load_openapi_system(SPECS / "system-a-erp-v1.openapi.yaml", SPECS / "system-a-erp-v1.semantics.yaml")
    sys_b = load_openapi_system(SPECS / "system-b-wms-v1.openapi.yaml", SPECS / "system-b-wms-v1.semantics.yaml")
    source_api = sys_a.get_api("erp_get_order")
    target_api = sys_b.get_api("wms_create_outbound_order")
    api_index = {a.api_id: a for a in [*sys_a.apis, *sys_b.apis]}
    ruri = RuriSnapshotProvider(SNAPSHOT) if SNAPSHOT.is_file() else None
    retriever = HybridRetriever(shortlist_k=15, top_k=8, ruri=ruri)
    read_sources = [f for api in sys_a.apis if api.access_mode == "read" for f in api.response_fields]
    ret = retriever.retrieve(read_sources, target_api.request_fields, api_index)
    synth = CandidateSynthesizer().synthesize(sys_a, sys_b, source_api, target_api, ret)
    return source_api, target_api, api_index, synth.candidates


def reoptimize(body: dict) -> dict:
    weights = OptimizationWeights.model_validate(body.get("weights", {}))
    _, target_api, api_index, candidates = _get_context()
    result = optimize_mapping_cpsat(
        target_api.request_fields, candidates, api_index,
        weights=weights, allow_confirmations=bool(body.get("allow_confirmations", True)),
    )
    return result.model_dump(mode="json")


def execute(body: dict) -> dict:
    fault = FaultInjector(scenario=body.get("fault", "none"), stale_cache_pieces_per_box=99)
    source_api, target_api, api_index, candidates = _get_context()
    opt = optimize_mapping_cpsat(target_api.request_fields, candidates, api_index, allow_confirmations=True)
    flow = compile_integration_flow("master_lookup", "live", source_api, target_api, opt, api_index)
    executor = IntegrationExecutor(VirtualSystemA(), VirtualSystemB())
    result = executor.execute_order_to_outbound(
        flow, opt.selected_mappings, str(body.get("order_no", "ORD-2026-0001")),
        accepted_assumptions=body.get("assumptions", {"warehouse_id": "WH-TOKYO-01"}), fault=fault,
    )
    return result.model_dump(mode="json")


OPERATIONS = {"reoptimize": reoptimize, "execute": execute}


def main() -> None:
    operation = OPERATIONS[sys.argv[1]]
    try:
        body = json.load(sys.stdin)
        if not isinstance(body, dict):
            raise ValueError("JSON body must be an object")
        payload = {"result": operation(body)}
    except ValueError as exc:
        payload = {"error": str(exc), "status": 400}
    json.dump(payload, sys.stdout, separators=(",", ":"), allow_nan=False)


if __name__ == "__main__":
    main()
