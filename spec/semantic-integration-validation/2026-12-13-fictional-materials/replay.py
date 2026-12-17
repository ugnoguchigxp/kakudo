"""Recheck the fictional study locally. No external services or production writes."""

import argparse
import csv
import hashlib
import json
import subprocess
import sys
from copy import deepcopy
from itertools import accumulate
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

from benchmarks import semantic_integration_quality as q
from benchmarks.semantic_integration_mapping_review import CaseFiles, run_review
from benchmarks.semantic_integration_operations import (
    Operations,
    Recalculation,
    compare_operations,
)
from benchmarks.semantic_integration_study_runs import (
    StudyDesign,
    generate,
    load_study_inputs,
    policy_run,
)
from kakudo.integration import (
    MultiSystemOrchestrator,
    load_middleware_catalog,
    load_split_shipment_batch,
)
from kakudo.integration.contracts import fingerprint
from kakudo.integration.hub_simulator import VirtualMiddlewareHub
from kakudo.integration.openapi_project import (
    ReviewCase,
    compile_project,
    evaluate,
    review_input_hash,
)
from kakudo.integration.review import GENERATOR, REVIEW_RULES, Calibration, Observation
from kakudo.integration.topology import TopologyResult

BASE = Path(__file__).resolve().parent
EXAMPLE = BASE.parents[2] / "examples/semantic-integration"


def read(path):
    return json.loads((BASE / path).read_bytes())


def check(condition, context):
    if not condition:
        raise ValueError(context)


def current_demo():
    # The snapshot committed for the browser predates the current group catalogue.
    with TemporaryDirectory() as directory:
        subprocess.run(
            [
                sys.executable,
                str(EXAMPLE / "run_simulation.py"),
                "--use-snapshot",
                "--skip-benchmark",
                "--output-dir",
                directory,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        return read(Path(directory) / "artifacts/scenarios-summary.json")


def check_routes(make, counts, truth):
    controls = read("controls/routes.json")
    outcome = {}
    for variant, spec in controls["variants"].items():
        for reverse in (False, True):
            app = make()
            try:
                order = app.sys_a.orders[truth["order"]]
                lines = order["lines"]
                if len(spec["items"]) == 2:
                    lines = [lines[0], lines[-1]]
                for row, code in zip(lines, spec["items"], strict=True):
                    row["item_cd"] = code
                order["lines"] = list(reversed(lines)) if reverse else lines
                order["total_amount"] = sum(r["line_amount"] for r in lines)
                for item, zone in spec.get("changed_temperatures", {}).items():
                    app.sys_a.products[item]["temp_zone"] = zone
                with VirtualMiddlewareHub(app.catalog) as hub:
                    for region, wh in controls["warehouse"].items():
                        check(hub.lookup_table("mw_tbl_warehouse_routing", region) == wh, region)
                result = app.execute_end_to_end(truth["order"])
                expected = spec["zones"]
                check(result.success == bool(expected), (variant, result.error))
                if not expected:
                    check(spec["expected_error"] in str(result.error), result.error)
                actual = {p.zone: [p.quantity, p.amount_jpy] for p in result.partitions}
                check(actual == expected and counts(app)[:3] == [len(expected)] * 3, (variant, actual))
                for part in result.partitions:
                    check(
                        [part.warehouse, part.carrier, part.account] == truth["routes"][part.zone][:3]
                        and part.tax_category == "TAX-10",
                        variant,
                    )
                record = dict(actual=actual, counts=counts(app), error=result.error)
                check(record == outcome.setdefault(variant, record), "line order dependence")
            finally:
                app.close()
    return outcome


def exercise_shipments(demo):
    rule = read("business/routing.json")
    order = read("business/order.json")
    truth = read("business/expected.json")
    order_id = truth["order"]
    topologies = demo["scenarios"]["four_system"]["comparison"]["report"]
    design = next(t for t in topologies["topologies"] if t["topology"] == "canonical_hub_outbox")
    first = load_split_shipment_batch(BASE / "business/first.yaml")
    rest = load_split_shipment_batch(BASE / "business/remaining.json")

    def make(db=":memory:"):
        catalog = load_middleware_catalog(EXAMPLE / "specs/middleware-hub-v1.yaml")
        catalog = catalog.model_validate({**catalog.model_dump(), "split_load_rules": [deepcopy(rule)]})
        app = MultiSystemOrchestrator(catalog, design=TopologyResult.model_validate(design), db_path=str(db))
        app.sys_a.orders[order_id] = {
            **deepcopy(app.sys_a.orders["ORD-2026-0001"]),
            **deepcopy(order),
        }
        return app

    def counts(app):
        return [
            len(records)
            for records in (
                app.sys_b.outbound_orders,
                app.sys_c.dispatches,
                app.sys_d.journals,
                app.sys_b._shipments,
                app.sys_a.shipments_by_ref,
            )
        ]

    def submit(app, batch):
        return app.execute_end_to_end(order_id, split_shipments=batch)

    variants = check_routes(make, counts, truth)
    rejected = {}
    for fault in ("unknown_rule", "unresolved", "excess_last_row", "wrong_tax"):
        app = make()
        batch = first.model_copy(deep=True)
        batch.shipments += deepcopy(rest.shipments)
        if fault == "unknown_rule":
            batch.rule_revision = "not-effective"
        if fault == "unresolved":
            app.catalog.split_load_rules[0].settlement.unresolved.append("運賃の課税が未決")
            batch = None
        if fault == "excess_last_row":
            max(batch.shipments, key=lambda r: r.sequence).quantities_pcs["0022"] += 1
        if fault == "wrong_tax":
            batch.tax_jpy += 1
        outcome = submit(app, batch)
        check(not outcome.success and not any(counts(app)), fault)
        rejected[fault] = outcome.error
        app.close()

    with TemporaryDirectory() as session:
        db = Path(session) / "journal.sqlite"
        app = make(db)
        partial = submit(app, first)
        check(
            partial.success and partial.split_shipments[0].erp["remaining_pcs"] == 43,
            partial.error,
        )
        changed = first.model_copy(deep=True)
        changed.shipments[0].quantities_pcs["0011"] += 1
        before = counts(app)
        conflict = submit(app, changed)
        check(not conflict.success and counts(app) == before, "conflicting replay")
        rejected["replay_with_different_quantity"] = conflict.error
        post = app.sys_a.post_shipment_result

        def lose_response(body):
            post(body)
            raise TimeoutError("KT simulated acknowledgement loss")

        app.sys_a.post_shipment_result = lose_response
        lost = submit(app, rest)
        check(not lost.success and "KT simulated" in str(lost.error), lost.error)
        app.close()
        app = make(db)
        done = submit(app, None)
        check(done.success, done.error)
        reopened = make(db)
        replay = submit(reopened, rest)
        check(
            replay.success and replay.split_shipments == done.split_shipments,
            replay.error,
        )
        check(
            done.db_snapshots["delivery_audit"] == replay.db_snapshots["delivery_audit"],
            "duplicate receipt",
        )
        check(counts(app) == counts(reopened) == truth["receiver_counts"], "record counts")
        routes = {p.zone: [p.warehouse, p.carrier, p.account, p.amount_jpy] for p in done.partitions}
        check(routes == truth["routes"], "routing")
        receipts = []
        for r in done.split_shipments:
            erp = r.erp
            check(erp["order_no"] == order_id, "original order")
            lines = {line["line_no"]: [line[k] for k in truth["columns"]] for line in erp["lines"]}
            receipts.append(
                dict(
                    ref=erp["shipment_ref_no"],
                    jst=erp["shipped_at_jst"],
                    lines=lines,
                    remaining=erp["remaining_pcs"],
                    status=erp["status_cd"],
                )
            )
        totals = [sum(col) for col in zip(*(v for r in receipts for v in r["lines"].values()), strict=True)]
        check(
            receipts == truth["receipts"] and totals == truth["total"],
            "shipment totals or original lines",
        )
        check(sum(totals[1:]) == truth["gross_jpy"], "gross amount")
        check(
            set(rejected) | {"replay_after_reopen"} == set(truth["no_new_writes"]),
            "negative case roster",
        )
        final_counts = counts(app)
        app.close()
        reopened.close()
        return dict(
            receipts=receipts,
            routing_controls=variants,
            routes=routes,
            total=totals,
            replay_new_receipts=0,
            receiver_counts=final_counts,
            rejected=rejected,
        )


def exercise_costs():
    inputs = read("operations/workload.json")
    plan = Operations.model_validate(read("operations/measurements.json"))
    check(plan.kind == "synthetic", "Only exercise data is allowed")
    for key, expected in plan.trials.items():
        order = inputs["inputs"][key]
        for name, field in (("order", "order_sha256"), ("routing", "route_sha256")):
            check(sha(BASE / f"business/{name}.json") == order[field], field)
        check(fingerprint(order) == expected.input_digest, key)
        check(fingerprint(inputs["expected"]) == expected.final_digest, key)
    report = compare_operations(plan, Recalculation.model_validate(read("operations/recalc.json")))
    check(report["independent_check"] is True, "recalculation")
    check(
        all(not v["mismatches"] for r in report["routes"].values() for v in r["measurements"].values()),
        "totals",
    )
    limits = {}
    for month, latency, wanted in [
        (5, 230, ["direct_mesh"]),
        (6, 230, ["direct_mesh", "canonical_hub_outbox"]),
        (7, 230, ["canonical_hub_outbox"]),
        (9, 160, ["hybrid_hub"]),
        (9, 120, []),
    ]:
        case = plan.model_copy(update={"months": month, "max_latency_ms": latency})
        selected = compare_operations(case)["costs"]["central"]["recommended"]
        check(sorted(wanted) == sorted(selected), (month, latency))
        limits[f"{month} months / {latency} ms"] = selected
    return dict(
        hours=report["recalculation"],
        boundary_checks=limits,
        measurements={k: v["measurements"] for k, v in report["routes"].items()},
        formal={key: report[key] for key in ("15", "16")},
    )


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


STUDY = BASE / "assessment"
COLLECTION = BASE.parents[1] / "assets/semantic-integration-calibration-2026-12-13.csv"


def table(path):
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def load_yaml(path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def mapping_run(p, raw):
    review = run_review(
        p / "answers.yaml",
        sha(p / "answers.yaml"),
        {key: CaseFiles.model_validate(value) for key, value in read(p / "materials.json").items()},
        p,
        registration_path=p / "registration.json",
        registration_sha256=sha(p / "registration.json"),
    )
    check(review["evidence_kind"] == "synthetic", "source")
    if raw:
        save(raw / f"mapping-{p.name}.json", review)
    return review


def exercise_mapping(raw):
    folder = BASE / "projects/deposit"
    docs = {f["name"]: f["doc"] for f in read(folder / "project.json")["files"]}
    check(docs == {p.name: load_yaml(p) for p in folder.glob("api-*")}, "deposit specs")
    review = mapping_run(folder, raw)
    check(review["pass"], "deposit")
    rows = review["cases"]["deposit"]["options"]
    counts = sorted((r["actual"], r["writes"], r["mutating_attempts"]) for r in rows.values())
    check(counts == [("HOLD", 0, 0)] * 2 + [("READY", 1, 1)] * 2, counts)
    return {
        name: {
            k: v[k]
            for k in (
                "decision",
                "actual",
                "writes",
                "mutating_attempts",
                "match",
                "matched_allowed_outcomes",
                "forbidden_binding",
                "expected_stops",
            )
        }
        for name, v in rows.items()
    }


def check_equal_amount(raw):
    # This deliberately misapproved design MUST be detected as a failed business case.
    report = mapping_run(BASE / "controls", raw)
    stats = {
        k: report[k] for k in ("pass", "false_acceptances", "incorrect_updates", "false_rejections", "missed_holds")
    }
    rows = report["cases"]["deposit"]["options"]
    rejected = [row for row in rows.values() if row["decision"] == "reject"]
    check(
        not report["pass"]
        and len(rejected) == 1
        and rejected[0]["forbidden_binding"]
        and report["false_acceptances"] == report["incorrect_updates"] == 1
        and report["false_rejections"] == report["missed_holds"] == 0
        and all(row["match"] for row in rows.values() if row["decision"] != "reject"),
        stats,
    )
    check(rejected[0]["writes"] == rejected[0]["mutating_attempts"] == 1, "control update")
    return dict(**stats, forbidden_source_detected=True, writes=rejected[0]["writes"])


def prepare_projects():
    folder = BASE / "projects"
    records = load_yaml(folder / "records.yaml")
    keys = load_yaml(folder / "keys.yaml")
    check(
        records["kind"] == "synthetic" and records["cases"].keys() == keys.keys(),
        "case roster",
    )
    for order, (case_id, row) in enumerate(records["cases"].items(), 1):
        p = folder / case_id
        paths = [
            folder / "業務依頼書.md",
            p / "project.json",
            p / "input.json",
            *sorted(p.glob("api-*")),
        ]
        material = fingerprint([sha(item) for item in paths])
        docs = {f["name"]: f["doc"] for f in read(paths[1])["files"]}
        check(
            docs == {item.name: load_yaml(item) for item in paths[3:]},
            f"{case_id} specs",
        )
        model = compile_project(paths[1])
        data = read(paths[2])
        answers = keys[case_id]
        reviews = []
        assignments = []
        for person, method, durations, reply in row["responses"]:
            role = dict(
                participant=person,
                method=method,
                order=order,
                experience="演習用の担当者役",
            )
            assignments.append(role)
            times = list(accumulate(durations, initial=0))
            phases = [
                dict(name=name, start=a, end=b)
                for name, a, b in zip(records["phases"], times[:-1], times[1:], strict=True)
            ]
            columns = [*answers["decisions"], *answers["confirmations"]]
            reviews.append(
                dict(
                    **role,
                    preparation_seconds=sum(durations[:2]),
                    normalization_seconds=durations[1],
                    review_seconds=sum(durations[2:]),
                    reused_design=False,
                    answers=dict(zip(columns, reply, strict=True)),
                    adopted_candidate_ids=[reply[0]],
                    decisions={k: "adopt" if k == reply[0] else "hold" for k in row["reasons"]},
                    reasons=row["reasons"],
                    material_digest=material,
                    phases=phases,
                    evidence_ref=f"records.yaml/{case_id}/{person}",
                )
            )
        case = q.Comparison.model_validate_json(
            json.dumps(
                dict(
                    family=f"exercise-{case_id}",
                    case_id=case_id,
                    shape=row["shape"],
                    key=answers,
                    candidates=list(row["reasons"]),
                    records=reviews,
                    evidence_ref=f"projects/records.yaml/{case_id}",
                    includes_preparation_and_report=True,
                    authorized_anonymous=True,
                    protocol=dict(
                        material_digest=material,
                        assignments=assignments,
                        priorities=["誤更新防止", "必須項目の充足", "作業時間"],
                        deadline_seconds=records["deadline_seconds"],
                        permission_ref=records["permission"],
                        adoption_questions=["recommendation"],
                    ),
                )
            )
        )
        yield case, model, data


def train(designs, version):
    source = {
        (r["family"], r["target"]): r["source"] for r in table(STUDY / "dictionary.csv") if r["split"] == "calibration"
    }
    labels = {}
    for design in designs:
        inputs, systems, catalog = load_study_inputs(design, STUDY)
        run = policy_run(design, systems, catalog, inputs, "balanced", None)
        for link in run["network"]["links"]:
            for target, field in link["review"]["fields"].items():
                wanted = source[design.family, target]
                for c in field["candidates"]:
                    if c["status"] == "excluded":
                        continue
                    key = (design.family, target, c["group"])
                    correct = c["operation"] == "Copy" and list(c["sources"]) == [wanted]
                    check(
                        labels.setdefault(key, correct) == correct,
                        f"conflicting labels {key}",
                    )
    check({(s, t) for s, t, _ in labels} == source.keys(), "training coverage")
    return Calibration(
        version=version,
        generator=GENERATOR,
        observations=[Observation(family=s, target=t, group=g, correct=hit) for (s, t, g), hit in labels.items()],
    )


def check_inputs():
    expected = read("input-sha256.json")
    paths = [BASE / "inventory.json"]
    for name in ("business", "operations", "assessment", "projects"):
        paths.extend(p for p in (BASE / name).rglob("*") if p.is_file() and not p.name.startswith("."))
    actual = {p.relative_to(BASE).as_posix(): sha(p) for p in paths}
    actual["../../assets/" + COLLECTION.name] = sha(COLLECTION)
    check(actual == expected, "Input list or SHA-256 has changed")
    extra = {p.name: sha(p) for p in (BASE / "controls").iterdir() if p.is_file() and not p.name.startswith(".")}
    check(extra == read("controls-sha256.json"), "Changed controls")
    inv = q.Inventory.model_validate(read("inventory.json"))
    check(
        inv.kind == "synthetic" and inv.groups == {g["校正区分ID"] for g in table(COLLECTION)},
        "scope",
    )
    return inv


def exercise_projects(inventory):
    cases, proofs, originals, seals = [], [], [], []
    details = {}
    for case, model, data in prepare_projects():
        cid = case.case_id
        reg = next(c for c in inventory.cases if c.case_id == cid)
        check(
            (case.rubric_digest(), review_input_hash(data)) == (reg.rubric_digest, reg.input_hash),
            cid,
        )
        result = evaluate(
            model,
            data,
            review_case=ReviewCase(case_id=cid, material_digest=case.protocol.material_digest),
        )
        proof = q.AdoptionEvidence.model_validate(dict(resultChecksum=result["checksum"], **result["reviewEvidence"]))
        seals.append(q.CaseResultSeal(case_id=cid, result_digest=fingerprint(result)))
        runs = {p["name"]: p["runId"] for p in result["plans"]}
        for record in case.records:
            if record.method == "kakudo":
                record.evidence_ref = result["checksum"]
                record.run_plans = runs
        # Each successful request must match the pre-written example, including the exact amount.
        wanted = sorted(
            (api, fingerprint(sample["request"]), str(sample["status"]))
            for api, samples in data["samples"].items()
            if api.startswith("POST ")
            for sample in samples
        )
        details[cid] = {}
        for p in result["plans"]:
            label = p["name"]
            accepted = label in case.key.adoptable_candidate_ids
            expected = wanted if accepted else []
            actual = sorted(
                (
                    call["method"] + " " + call["path"],
                    call["requestHash"],
                    call["status"],
                )
                for call in p["calls"]
                if call["method"] != "GET"
            )
            check(
                (p["adoption"], p["writes"], actual) == ("READY" if accepted else "HOLD", len(expected), expected),
                (cid, label),
            )
            if accepted:
                check(p["writes"] == case.key.decisions["writes"], "write count")
            details[cid][label] = {k: p[k] for k in ("adoption", "writes", "reasons")}
        cases.append(case)
        proofs.append(proof)
        originals.append(result)
    check(
        q.complete_protocols(cases, proofs, inventory=inventory, originals=originals, seals=seals),
        "case protocol",
    )
    return cases, proofs, originals, seals, details


def save(path, data):
    if hasattr(data, "model_dump"):
        data = data.model_dump(mode="json")
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )


def label(capture, key):
    keys = {(k.family, k.target): k for k in key.targets}
    for row in capture.targets:
        answer = keys[row.family, row.target]
        predictions = {}
        for mode, selected in row.selected.items():
            reason = "" if selected else ("候補なし" if not row.ranked else "候補あり・未選択")
            predictions[mode] = q.Prediction(selected=selected, reason=reason)
        yield q.HeldOut(
            family=row.family,
            shape=row.shape,
            target=row.target,
            required=row.required,
            ranked=row.ranked,
            confidence=row.confidence,
            correct=answer.correct,
            forbidden_candidates=answer.forbidden,
            critical_candidates=set(answer.critical_candidates),
            predictions=predictions,
        )


def write_table(file, fields, rows):
    with file.open("w", encoding="utf-8-sig", newline="") as stream:
        w = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore", lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def measure(inventory, demo, out, raw):
    key = q.HeldOutKey.model_validate(read(STUDY / "key.json"))
    check(key.digest() == inventory.held_out_key_digest, "held-out key")
    train_set = [StudyDesign.model_validate(d) for d in read(STUDY / "training.json")]
    designs = [StudyDesign.model_validate(d) for d in read(STUDY / "designs.json")]
    for design in train_set:
        inputs, _, _ = load_study_inputs(design, STUDY)
        next(s for s in inventory.series if s.family == design.family).validate_inputs(inputs)
    calibration = train(train_set, inventory.version)
    check({o.group for o in calibration.observations} <= inventory.groups, "unregistered calibration group")
    shortages = q.calibration_shortages(demo, table(COLLECTION), calibration)
    check(shortages["collection_matches"], "demo groups")
    runs = generate(designs, inventory, base=STUDY, calibration=calibration)
    capture = q.capture_reviews(inventory, runs)
    cases, proofs, originals, seals, details = exercise_projects(inventory)
    data = q.Evaluation(
        version=inventory.version,
        development_families=set(),
        calibration_families={d.family for d in train_set},
        held_out=list(label(capture, key)),
        comparisons=cases,
    )
    audit = q.Audit(
        generator=GENERATOR,
        version=inventory.version,
        rules=REVIEW_RULES,
        source=inventory.kind,
        reviewer=inventory.evaluator,
        observations=calibration.observations,
        manifest=[dict(family=r.family, target=r.target, groups=r.groups) for r in capture.targets],
        case_runs=seals,
        prior_passes={},
    )
    diagnostics = q.evaluate(data)
    checked = q.audited_evaluation(
        data,
        audit,
        inventory,
        capture,
        proofs,
        policy_runs=runs,
        held_out_key=key,
        case_results=originals,
    )
    if raw:
        for name, obj in [
            ("calibration", calibration),
            ("capture", capture),
            ("audit", audit),
            ("evaluation", data),
            ("policy-runs", runs),
            ("checked", checked),
        ]:
            save(raw / f"{name}.json", obj)
        for case, proof, result in zip(cases, proofs, originals, strict=True):
            save(raw / f"evidence-{case.case_id}.json", proof)
            save(raw / f"original-{case.case_id}.json", result)
    groups = shortages["groups"]
    check(
        all(r["targets_missing"] == checked["estimates"][r["group"]]["targets_missing"] for r in groups),
        "shortages inconsistent with audit",
    )
    write_table(
        out / "calibration.csv",
        [
            "group",
            "candidates",
            "competing",
            "families",
            "n",
            "hits",
            "pct",
            "interval",
            "families_missing",
            "targets_missing",
        ],
        groups,
    )
    write_table(
        out / "selections.csv",
        ["family", "target", "correct", "rank1", *q.TARGETS],
        (
            dict(
                family=r.family,
                target=r.target,
                correct=" | ".join(sorted(r.correct)) or "HOLD",
                rank1=r.ranked[0] if r.ranked else "",
                **{k: v.selected or "HOLD" for k, v in r.predictions.items()},
            )
            for r in data.held_out
        ),
    )
    scores = {}
    for row in diagnostics["cases"]:
        scores[row["id"]] = dict(
            quality=row["quality"],
            ratio=row["ratio"],
            **{
                method: {
                    k: row[method][0][k]
                    for k in (
                        "accuracy",
                        "phase_seconds",
                        "total_seconds",
                        "incorrect_adoption_count",
                        "missed_or_incorrect_confirmations",
                    )
                }
                for method in ("manual", "assisted")
            },
        )
    return dict(
        calibration=dict(
            records=len(calibration.observations),
            series=len(train_set),
            groups=len(groups),
            sufficient=sum(r["pct"] is not None for r in groups),
            missing=sum(r["targets_missing"] for r in groups),
            generator=GENERATOR,
            rules=REVIEW_RULES,
        ),
        held_out=dict(
            series=len(designs),
            targets=len(capture.targets),
            calibration=diagnostics["calibration"],
            modes={
                m: {k: v for k, v in values.items() if not k.startswith("by_")}
                for m, values in diagnostics["policies"].items()
            },
        ),
        sdk=details,
        synthetic_reviews=scores,
        synthetic_median_ratio=diagnostics["median_time_ratio"],
        diagnostics=diagnostics["gates"],
        audited=checked["gates"],
        issues=checked["issues"],
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="New directory for compact results")
    parser.add_argument(
        "--details",
        action="store_true",
        help="Include full SDK outputs and evaluator inputs",
    )
    args = parser.parse_args()
    inventory = check_inputs()
    args.out.mkdir(parents=True, exist_ok=False)
    demo = current_demo()
    raw = args.out / "raw" if args.details else None
    if raw:
        raw.mkdir()
    report = dict(
        kind=inventory.kind,
        inventory_digest=inventory.digest(),
        shipments=exercise_shipments(demo),
        mapping=exercise_mapping(raw),
        deliberate_error=check_equal_amount(raw),
        operations=exercise_costs(),
        quality=measure(inventory, demo, args.out, raw),
    )
    save(args.out / "summary.json", report)
    print(
        json.dumps(
            {k: report["quality"][k] for k in ("calibration", "diagnostics", "audited", "issues")},
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
