"""Run the synthetic load decision table against the public virtual executor."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from benchmarks.semantic_integration_routes import ROOT, plans
from kakudo.integration import IntegrationExecutor, MultiSystemOrchestrator, VirtualSystemA, VirtualSystemB
from kakudo.integration.benchmark import _score_mappings, score_decision_cases
from kakudo.integration.candidates import MappingCandidate
from kakudo.integration.contracts import fingerprint
from kakudo.integration.dsl import DslNode
from kakudo.integration.planner import IntegrationFlow

TABLE = ROOT / "benchmark/mixed-load.json"
DECISIONS = ROOT / "benchmark/mapping-decisions.json"


def run_loads() -> dict:
    table = json.loads(TABLE.read_bytes())
    _, plan, original = next(p for p in plans() if p[0] == "canonical_hub_outbox")
    rows = []
    for case, expected in table["expected"].items():
        for reverse in (False, True):
            with TemporaryDirectory(prefix="kakudo-mixed-load-") as directory:
                state = str(Path(directory) / "resume.sqlite")
                catalog = original.model_copy(deep=True)
                if case in ("split", "unresolved", "undefined", "missing_route"):
                    catalog = original.model_validate({
                        **original.model_dump(), "split_load_rules": [table["split_rule"]],
                    })
                if case == "unresolved":
                    catalog.split_load_rules[0].unresolved = ["仕訳の承認"]
                if case == "missing_route":
                    del catalog.get_table("mw_tbl_carrier_service_map").entries["東京都|CHILLED"]
                run = run_load_trial(plan, catalog, table, case, expected, reverse, state)
                rows.append(run)
    orch = MultiSystemOrchestrator(original)
    try:
        with orch._open_hub() as hub:
            warehouses = [
                {**row, "actual": hub.lookup_table("mw_tbl_warehouse_routing", row["key"])}
                for row in table["warehouse_checks"]
            ]
    finally:
        orch.close()
    mapping = run_mapping_cases()
    return {
        "kind": table["kind"], "version": table["version"], "decision_table": fingerprint(table),
        "design_id": plan.signature(), "trials": rows, "warehouse_checks": warehouses,
        "mapping_decisions": mapping,
        "pass": mapping["pass"] and all(r["pass"] for r in rows) and all(r["actual"] == r["expected"] for r in warehouses)
        and all(a["references"] == b["references"] for a, b in zip(rows[::2], rows[1::2], strict=True)),
    }


def run_mapping_cases() -> dict:
    table = json.loads(DECISIONS.read_bytes())
    drafts = {
        "order-total": ("declared_value_jpy", "order.total_amount"),
        "invoice-as-order": ("declared_value_jpy", "invoice.amount"),
        "shipment-as-product": ("item_cd", "shipment.shipment_id"),
        "delivery-as-shipment": ("shipped_at", "tracking.delivered_at"),
    }
    candidates: dict[str, MappingCandidate | None] = {
        case: MappingCandidate(
            candidate_id=case, target_field_id=target, source_field_ids=[source], pattern="1:1",
            dsl=DslNode(op="Copy", field_id=source), semantic_score=10000,
        )
        for case, (target, source) in drafts.items()
    }
    candidates["line-total"] = MappingCandidate(
        candidate_id="line-total", target_field_id="declared_value_jpy",
        source_field_ids=["order.lines.amount"], pattern="aggregate", semantic_score=10000,
        dsl=DslNode(op="Aggregate", agg_op="sum", target_type="integer", args=[
            DslNode(op="Copy", field_id="order.lines.amount"),
        ]),
    )
    candidates["undecided-split"] = None
    return {"version": table["version"], "digest": fingerprint(table), **score_decision_cases(table["cases"], candidates)}


def run_mapping_mutations(bundle: dict) -> dict:
    saved = {key: value for key, value in bundle.items() if key != "checksum"}
    if fingerprint(saved) != bundle["checksum"]:
        raise ValueError("Saved design checksum differs")
    truth = json.loads((ROOT / "benchmark/ground_truth.json").read_bytes())["target_expectations"]
    flow = IntegrationFlow.model_validate(bundle["flow"])
    fields = flow.target_contract
    original = {
        field: MappingCandidate.model_validate(candidate)
        for field, candidate in bundle["optimization"]["selected_mappings"].items()
    }
    mutations = {
        "order_status": lambda node: node.mapping.update({"20": "DRAFT", "10": "RELEASED"}),
        "priority_level": lambda node: node.mapping.update({"A": 3, "C": 1}),
        "quantity_pcs": lambda node: setattr(node, "args", node.args[:1]),
        "total_quantity_pcs": lambda node: setattr(node, "agg_op", "count"),
        "ship_to_address": lambda node: node.args.reverse(),
        "partner_id": lambda node: setattr(node, "lookup_key", "unrelated_ref"),
        "sku_id": lambda node: setattr(node, "lookup_key", "unrelated_ref"),
    }
    baseline = _score_mappings(fields, original, truth)["f1"]
    rows = []
    for name, mutate in mutations.items():
        candidate_map = dict(original)
        field = next(key for key in candidate_map if key.endswith("." + name))
        chosen = candidate_map[field] = original[field].model_copy(deep=True)
        mutate(chosen.dsl)
        changed = flow.model_copy(deep=True)
        changed.design_id = changed.signature(candidate_map)
        a, b = VirtualSystemA(), VirtualSystemB()
        result = IntegrationExecutor(a, b).execute_order_to_outbound(
            changed, candidate_map, "ORD-2026-0001", accepted_assumptions=bundle["assumptions"],
        )
        rows.append({
            "field": field, "f1": _score_mappings(fields, candidate_map, truth)["f1"],
            "success": result.success, "new_outbound": len(b.outbound_orders), "error": result.error,
        })
    return {
        "baseline_f1": baseline,
        "trials": rows,
        "pass": baseline == 0.9333 and all(
            row["f1"] == 0.8667 and not row["success"] and row["new_outbound"] == 0 for row in rows
        ),
    }


def run_load_trial(plan, catalog, table, case, expected, reverse, state) -> dict:
    orch = MultiSystemOrchestrator(catalog, design=plan, db_path=state)
    order_no = table["order"]
    order = orch.sys_a.orders[order_no]
    if case in ("ambient", "chilled"):
        wanted = expected[0]["lines"]
        order["lines"] = [line for line in order["lines"] if line["line_no"] in wanted]
        order["total_amount"] = sum(line["line_amount"] for line in order["lines"])
    if case == "undefined":
        orch.sys_a.products["ITM-1002"]["temp_zone"] = "FROZEN"
    if reverse:
        order["lines"].reverse()
    if case == "split":
        deliver = orch.sys_c.create_dispatch

        def lose_ack(payload, *, idempotency_key):
            receipt = deliver(payload, idempotency_key=idempotency_key)
            if payload["temp_control_zone"] == ("CHILLED" if reverse else "AMBIENT"):
                raise TimeoutError("ACK_LOST")
            return receipt

        orch.sys_c.create_dispatch = lose_ack
    first = orch.execute_end_to_end(order_no)
    first_count = updates(orch)
    if case == "split":
        orch = MultiSystemOrchestrator(catalog, design=plan, db_path=state)
    final = orch.execute_end_to_end(order_no)
    actual = [
        {k: sorted(p.lines) if k == "lines" else getattr(p, k) for k in expected[0]}
        for p in final.partitions
    ] if expected else [p.model_dump(mode="json", include={"zone"}) for p in final.partitions]
    waiting = [r for r in final.db_snapshots["outbox_events"] if r["status"] != "DELIVERED"]
    passed = (
        final.success == bool(expected) and actual == expected
        and updates(orch) == [len(expected)] * 3 and not waiting
    )
    if case == "split":
        passed &= not first.success and "ACK_LOST" in (first.error or "") and first_count == [2, 2, 1]
    elif expected:
        passed &= first.success and first_count == [1, 1, 1]
    else:
        passed &= not first.success and first_count == [0, 0, 0]
    return {
        "case": case, "reordered": reverse, "pass": passed, "input_digest": fingerprint(order),
        "initial_error": first.error, "first_updates": first_count, "updates": updates(orch),
        "expected": expected, "actual": actual, "references": [p.reference for p in final.partitions],
        "receipts": [{k: final_id(v) for k, v in p.receipts.items()} for p in final.partitions],
        "delivery_requests": final.db_snapshots["delivery_requests"],
        "audit": final.db_snapshots["delivery_audit"],
        "balances": orch.sys_b.balances,
    }


def final_id(receipt):
    return next(receipt[k] for k in ("outbound_id", "dispatch_id", "journal_no") if k in receipt)


def updates(orch):
    return [len(r) for r in (orch.sys_b.outbound_orders, orch.sys_c.dispatches, orch.sys_d.journals)]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--mapping-design", type=Path, help="再生成した片方向の integration-design.json")
    args = parser.parse_args()
    result = run_loads()
    if args.mapping_design:
        result["mapping_mutations"] = run_mapping_mutations(json.loads(args.mapping_design.read_bytes()))
        result["pass"] &= result["mapping_mutations"]["pass"]
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if not result["pass"]:
        raise SystemExit("The virtual execution differs from the synthetic decision table")
