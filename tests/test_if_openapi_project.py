"""Offline handoff from the same JavaScript project reader as the browser."""

import json
import subprocess
from copy import deepcopy
from pathlib import Path

import pytest

from kakudo.integration.openapi_project import compile_project, evaluate
from kakudo.integration.virtual_project import _join, _validate

DEMO = Path(__file__).parents[1] / "examples/semantic-integration"


@pytest.fixture(scope="module")
def directory(tmp_path_factory):
    directory = tmp_path_factory.mktemp("project")
    subprocess.run(["node", str(DEMO / "onboarding-fixture.cjs"), str(directory)], check=True)
    return directory


@pytest.fixture(scope="module")
def model(directory):
    return compile_project(directory / "integration.json")


@pytest.fixture
def data():
    return json.loads((DEMO / "onboarding-input.json").read_text())


def test_replay_shares_parser_and_rejects_changed_document(directory, data):
    for name in ("integration", "combined"):
        model = compile_project(directory / f"{name}.json")
        assert model == compile_project(directory / f"{name}.yaml")
        a, b = evaluate(model, data)["plans"]
        assert (a["coverage"], a["adoption"], a["writes"]) == ("4 / 5", "HOLD", 0)
        assert (b["coverage"], b["adoption"], b["writes"]) == ("5 / 5", "READY", 4), b["reasons"]
        assert [c["path"] for c in b["calls"]][-6:] == ["/departments"] * 2 + ["/accounts"] * 2 + [
            "/memberships"
        ] * 2
        assert b["optimization"]["required"] >= 5
        for row in model["plans"][1]["rows"]:
            if row["manual"]:
                assert b["optimization"]["bindings"][row["target"]] == row["sources"]
    path = directory / "tampered.json"
    src = json.loads((directory / "integration.json").read_text())
    src["plans"][1]["approval"]["owner"] = "a"
    path.write_text(json.dumps(src))
    with pytest.raises(ValueError, match="検査値"):
        compile_project(path)


@pytest.mark.parametrize(
    "fault",
    [
        "missing",
        "duplicate",
        "null",
        "empty",
        "many",
        "failed",
        "bad_last",
        "permissions",
        "budget",
        "empty_source",
        "escalate",
    ],
)
def test_lookup_is_preflighted_before_registration(model, data, fault):
    model = deepcopy(model)
    assignments = data["samples"]["GET /assignments"][0]["body"]
    dept = data["samples"]["GET /departments"][1]
    if fault == "missing":
        assignments.pop()
    if fault == "duplicate":
        assignments.append(assignments[0])
    if fault == "null":
        assignments[0]["employeeId"] = None
    if fault == "empty":
        dept["body"] = []
    if fault == "many":
        dept["body"] *= 2
    if fault == "failed":
        dept["status"] = 404
    if fault == "bad_last":
        data["samples"]["GET /employees"][0]["body"][-1]["email"] = False
    if fault == "empty_source":
        data["samples"]["GET /employees"][0]["body"] = []
    if fault == "permissions":
        model["plans"][1]["ops"][-1]["security"] = [{"app": ["membership.write"]}]
    if fault == "budget":
        data["max_operations"] = 4
    if fault == "escalate":
        model["plans"][1]["ops"][-1]["role"] = "source"
    b = evaluate(model, data)["plans"][1]
    assert b["adoption"] == "HOLD" and b["reasons"] and b["writes"] == 0, b
    assert not any(c["method"] == "POST" for c in b["calls"])


def test_resume_skips_receipts_and_rejects_business_key_conflicts(model, data, tmp_path):
    def run():
        return evaluate(model, data, db_path=str(tmp_path / "state.sqlite"))["plans"][1]

    member = data["samples"]["POST /memberships"][0]
    member["status"] = 503
    fail = run()
    assert (fail["adoption"], fail["writes"]) == ("HOLD", 2)
    member["status"] = 204
    retry = run()
    assert (retry["writes"], retry["reused"], retry["adoption"]) == (2, 2, "READY")
    repeat = run()
    assert (repeat["writes"], repeat["reused"]) == (0, 4)
    data["samples"]["GET /employees"][0]["body"][0]["email"] = "changed@example.test"
    assert "同じキー" in str(run()["reasons"])


def test_uncertain_commit_needs_verified_receipt(model, data, tmp_path):
    def run():
        return evaluate(model, data, db_path=str(tmp_path / "state.sqlite"))["plans"][1]

    post = data["samples"]["POST /accounts"][0]
    post["ack_lost"] = True
    first = run()
    assert first["writes"] == 1 and first["adoption"] == "HOLD"
    post["ack_lost"] = False
    assert run()["writes"] == 0
    call = first["calls"][-1]
    proof = {**post, "requestHash": "incorrect", "owner": "合成試験", "evidence": "模擬台帳"}
    data["receipts"] = {call["idempotencyKey"]: proof}
    assert run()["adoption"] == "HOLD"
    proof["requestHash"] = call["requestHash"]
    resumed = run()
    assert (resumed["adoption"], resumed["writes"], resumed["reused"]) == ("READY", 3, 1)


def test_join_multiplicity_and_explicit_pairs():
    a, b = '["staff"]', '["assign"]'
    rows = {"staff": [{a: "x"}], "assign": [{b: "x"}, {b: "x"}]}

    def joined(mode, pairs=None):
        return _join(rows, {"keys": [a, b], "mode": mode}, pairs)

    with pytest.raises(ValueError):
        joined("one")
    assert len(joined("many")) == 2
    rows["staff"] *= 2
    with pytest.raises(ValueError):
        joined("both")
    with pytest.raises(ValueError):
        joined("both", [[0, 0]])
    with pytest.raises(ValueError):
        joined("both", [[0, 0], [0, 0], [1, 1]])
    assert len(joined("both", [[0, 1], [1, 0]])) == 2
    rows["assign"].pop()
    assert len(joined("reverse")) == 2


def test_precision_step_and_time():
    field = {
        "path": "$.amount",
        "type": "number",
        "constraints": {"multipleOf": 0.05, "x-precision": 4, "x-scale": 2},
    }
    _validate(field, 99.95)
    for value in (100, 1.01, False):
        with pytest.raises(ValueError):
            _validate(field, value)
    field.update(type="string", constraints={"format": "date-time", "x-timezone": "Asia/Tokyo"})
    _validate(field, "2026-12-13T10:00:00+09:00")
    with pytest.raises(ValueError):
        _validate(field, "2026-12-13T10:00:00Z")


def test_portable_evidence_is_shared_with_rfp_and_poc(model, data):
    from kakudo.rfp.service import _check_summary
    from kakudo.poc.projection import RESULT_FIELDS

    for run in evaluate(model, data)["plans"]:
        evidence = run["evidence"]
        assert evidence["design_id"] == run["designId"] and evidence["run_id"] == run["runId"]
        assert evidence["adoption"] == run["adoption"] and evidence["reasons"] == run["reasons"]
        assert (
            _check_summary("virtual_if", evidence)
            == evidence
            == {k: evidence[k] for k in RESULT_FIELDS["virtual_if"]}
        )
        assert "example.test" not in json.dumps(run, ensure_ascii=False)


def test_audit_cannot_use_counts_or_self_reported_confidence_as_independent_labels():
    from benchmarks.semantic_integration_quality import Audit, Capture, Evaluation, Inventory, TARGETS, audited_evaluation
    from kakudo.integration.contracts import fingerprint
    from kakudo.integration.review import GENERATOR

    families = ["c" + str(i) for i in range(5)]
    evaluation = Evaluation.model_validate(
        {
            "development_families": ["demo"],
            "calibration_families": families,
            "version": "run",
            "comparisons": [],
            "held_out": [
                dict(
                    family="h",
                    shape="four_system",
                    target="name",
                    correct=["a"],
                    required=True,
                    ranked=["a"],
                    confidence={"a": 100},
                    predictions={k: dict(selected="a") for k in TARGETS},
                )
            ],
        }
    )
    assert set(audited_evaluation(evaluation, None)["gates"].values()) == {"unmeasured"}
    evidence = Audit.model_validate(
        dict(
            generator=GENERATOR,
            version="run",
            rules="if-review-v1",
            source="fixture",
            reviewer="test",
            observations=[
                dict(group="g", family=f, target=str(i), correct=True) for f in families for i in range(20)
            ],
            manifest=[dict(family="h", target="name", groups={"a": "g"})],
            prior_passes={},
        )
    )
    inventory = Inventory.model_validate({
        "version": "run", "kind": "independent", "fixed_at": "2026-12-13T00:00:00+09:00",
        "evaluator": "評価担当", "source": "回帰テストの正解表",
        "series": [
            dict(family=f, split=split, specification_digests=[fingerprint(f)], reference=f)
            for split, members in (("development", ["demo"]), ("calibration", families), ("held_out", ["h"]))
            for f in members
        ],
        "groups": ["g"], "targets": [dict(family="h", target="name", shape="four_system", required=True)],
        "cases": [],
    })
    report = audited_evaluation(evaluation, evidence, inventory)
    assert report["gates"]["12"] == "pass" and report["gates"]["18"] == "fail"
    assert audited_evaluation(evaluation, evidence)["gates"]["12"] == "blocked"
    assert report["estimates"]["g"]["interval"][0] < 100
    inventory.groups.add("different")
    report = audited_evaluation(evaluation, evidence, inventory)
    assert report["gates"]["12"] == "fail" and report["estimates"]["different"]["targets_missing"] == 100
    inventory.groups.remove("different")

    capture = Capture.model_validate(dict(
        version="run", generator=GENERATOR, rules=evidence.rules, inventory_digest=inventory.digest(),
        design_ids={"h": {mode: mode for mode in TARGETS}},
        targets=[dict(
            family="h", target="name", shape="four_system", required=True, groups={"a": "g"},
            ranked=["a"], confidence={"a": 100}, confirmation=[], selected={m: "a" for m in TARGETS},
        )],
    ))
    omitted = evaluation.model_copy(deep=True)
    for prediction in omitted.held_out[0].predictions.values():
        prediction.selected = None
    omitted.held_out[0].ranked = []
    omitted.held_out[0].confidence = {}
    missing = evidence.model_copy(deep=True)
    missing.manifest[0].groups = {}
    with pytest.raises(ValueError, match="保存した候補"):
        audited_evaluation(omitted, missing, inventory, capture)
    deleted = evaluation.model_copy(deep=True)
    deleted.held_out = []
    missing.manifest = []
    with pytest.raises(ValueError, match="事前登録した"):
        audited_evaluation(deleted, missing, inventory)

    evidence.observations.pop()
    with pytest.raises(ValueError, match="確信度"):
        audited_evaluation(evaluation, evidence, inventory)
    evaluation.held_out[0].confidence["a"] = None
    assert audited_evaluation(evaluation, evidence, inventory)["gates"]["12"] == "fail"
    evidence.manifest = []
    with pytest.raises(ValueError, match="欠落"):
        audited_evaluation(evaluation, evidence, inventory)


def _case_study(model, data):
    from benchmarks.semantic_integration_quality import AdoptionEvidence, CaseResultSeal, Evaluation, Inventory
    from kakudo.integration.contracts import fingerprint
    from kakudo.integration.openapi_project import ReviewCase, review_input_hash

    phases = ("preparation", "normalization", "candidates", "ledger", "decision", "report")
    cases, evidence = [], []
    originals, seals, registrations = [], [], []
    for i, (shape, kakudo_seconds) in enumerate(
        zip(("unidirectional", "bidirectional", "four_system"), (50, 80, 110), strict=True)
    ):
        material = fingerprint(f"material-{i}")
        context = ReviewCase(case_id=str(i), material_digest=material)
        input_data = {**data, "batch": f"case-{i}"}
        registrations.append({
            "case_id": str(i), "family": f"synthetic-{i}", "shape": shape,
            "input_hash": review_input_hash(input_data),
            "plans": {
                key: {"design_id": plan["designId"], "revision": plan["revision"]}
                for key, plan in zip(("A", "B"), model["plans"], strict=True)
            },
        })
        review = evaluate(model, input_data, review_case=context)
        originals.append(review)
        seals.append(CaseResultSeal(case_id=context.case_id, result_digest=fingerprint(review)))
        proof = {"resultChecksum": review["checksum"], **review["reviewEvidence"]}
        evidence.append(AdoptionEvidence.model_validate(proof))
        assignments = [
            dict(participant=f"p{(i + j) % 2}", method=method, order=i + 1, experience="test")
            for j, method in enumerate(("manual", "kakudo"))
        ]
        decision_answers = {"recommendation": "B"}
        if i == 0:
            decision_answers.update({f"judgment_{j}": "correct" for j in range(19)})
        records = []
        for assignment in assignments:
            kakudo = assignment["method"] == "kakudo"
            elapsed = kakudo_seconds if kakudo else 100
            intervals = [
                dict(name=phase, start=10 * j, end=10 * (j + 1) if j < 5 else elapsed)
                for j, phase in enumerate(phases)
            ]
            answers = {**decision_answers, "lookup": "unique"}
            if i == 0:
                answers["judgment_0"] = "incorrect"
            records.append({
                **assignment, "preparation_seconds": 20, "review_seconds": elapsed - 20,
                "reused_design": False, "answers": answers,
                "adopted_candidate_ids": ["B"], "material_digest": material, "phases": intervals,
                "decisions": {"A": "hold", "B": "adopt"},
                "reasons": {"A": "部署ID不足", "B": "一意な部署照会"},
                "evidence_ref": review["checksum"] if kakudo else f"manual-{i}",
                "run_plans": dict(zip(("A", "B"), (p["runId"] for p in proof["plans"]), strict=True)) if kakudo else {},
            })
        cases.append({
            "family": f"synthetic-{i}", "shape": shape, "case_id": str(i),
            "key": {
                "decisions": decision_answers, "confirmations": {"lookup": "unique"},
                "adoptable_candidate_ids": ["B"],
            },
            "candidates": ["A", "B"], "records": records, "evidence_ref": "fixture",
            "includes_preparation_and_report": True, "authorized_anonymous": True,
            "protocol": dict(material_digest=material, assignments=assignments, priorities=["required"],
                             deadline_seconds=120, permission_ref="synthetic fixture", adoption_questions=["recommendation"]),
        })
    benchmark = Evaluation.model_validate_json(json.dumps({
        "version": "synthetic", "development_families": [], "calibration_families": [],
        "held_out": [], "comparisons": cases,
    }))
    inventory = Inventory.model_validate({
        "version": "synthetic", "kind": "synthetic", "fixed_at": "2026-12-13T00:00:00+09:00",
        "evaluator": "fixture", "source": "frozen test inputs",
        "series": [
            dict(family=row.family, split="cases", reference="fixture", specification_digests=[fingerprint(row.family)])
            for row in benchmark.comparisons
        ],
        "targets": [], "groups": [],
        "cases": [
            {**entry, "rubric_digest": row.rubric_digest()}
            for entry, row in zip(registrations, benchmark.comparisons, strict=True)
        ],
    })
    return benchmark, inventory, evidence, originals, seals


@pytest.mark.parametrize(
    ("manual_changes", "assisted_changes", "accuracy", "quality"),
    [
        ({"judgment_0": "incorrect"}, {"judgment_0": "incorrect"}, (95, 95), True),
        ({"judgment_0": "incorrect"}, {"judgment_0": None}, (95, 95), True),
        (
            {"judgment_0": None, "judgment_1": "incorrect"},
            {"judgment_0": None, "judgment_1": "incorrect"},
            (90, 90), False,
        ),
        ({}, {"judgment_0": "incorrect"}, (100, 95), False),
        ({"judgment_0": "incorrect"}, {"recommendation": "A"}, (95, 95), False),
        ({"judgment_0": "incorrect"}, {"recommendation": None}, (95, 95), False),
        ({"judgment_0": "incorrect"}, {"judgment_0": "incorrect", "lookup": None}, (95, 95), False),
        ({"judgment_0": "incorrect"}, {"judgment_0": "incorrect", "lookup": "ambiguous"}, (95, 95), False),
    ],
    ids=[
        "exactly-95", "unanswered-general-counts-as-incorrect", "below-95", "manual-is-higher",
        "contradictory-adoption-answer", "missing-adoption-answer", "missing-confirmation", "incorrect-confirmation",
    ],
)
def test_case_decision_accuracy_boundary(model, data, manual_changes, assisted_changes, accuracy, quality):
    from benchmarks.semantic_integration_quality import compare_case

    benchmark, *_ = _case_study(model, data)
    case = benchmark.comparisons[0]
    for record, changes in zip(case.records, (manual_changes, assisted_changes), strict=True):
        record.answers.update(case.key.decisions)
        for question, answer in changes.items():
            if answer is None:
                del record.answers[question]
            else:
                record.answers[question] = answer

    report = compare_case(case)
    assert (report["manual"][0]["accuracy"], report["assisted"][0]["accuracy"]) == accuracy
    assert report["quality"] is quality


def test_adoption_answer_must_match_frozen_key_even_with_multiple_acceptable_options(model, data):
    from benchmarks.semantic_integration_quality import compare_case

    benchmark, *_ = _case_study(model, data)
    case = benchmark.comparisons[0]
    case.candidates.add("C")
    case.key.adoptable_candidate_ids = {"B", "C"}
    for record in case.records:
        record.adopted_candidate_ids = {"B", "C"}
        record.decisions = {"A": "hold", "B": "adopt", "C": "adopt"}
        record.reasons["C"] = "合成の採用可能案"
    case.records[1].answers.update(case.key.decisions)
    case.records[1].answers["recommendation"] = "C"

    report = compare_case(case)
    assert report["assisted"][0]["accuracy"] == report["manual"][0]["accuracy"] == 95
    assert not report["quality"]


def test_comparison_uses_sdk_proofs_and_includes_slow_cases(model, data):
    from benchmarks.semantic_integration_quality import complete_protocols
    from benchmarks.semantic_integration_quality import evaluate as evaluate_study

    benchmark, inventory, evidence, originals, seals = _case_study(model, data)

    def verify():
        return complete_protocols(
            benchmark.comparisons, evidence, inventory=inventory, originals=originals, seals=seals,
        )

    assert verify()
    assert not complete_protocols(benchmark.comparisons, evidence)
    results = evaluate_study(benchmark)
    assert results["gates"]["19"] == "pass"
    assert [r["ratio"] for r in results["cases"]] == [0.5, 0.8, 1.1]
    assert results["median_time_ratio"] == 0.8 and results["gates"]["20"] == "pass"
    record = benchmark.comparisons[0].records[1]
    a, b = record.run_plans["A"], record.run_plans["B"]
    record.run_plans = {"A": b, "B": a}
    assert not verify()
    record.run_plans = {"A": a, "B": b}

    other = benchmark.comparisons[1].records[1]
    real_ref, real_plans = other.evidence_ref, other.run_plans
    other.evidence_ref, other.run_plans = record.evidence_ref, record.run_plans
    assert not verify()
    other.evidence_ref, other.run_plans = real_ref, real_plans
    record.decisions = {"A": "adopt", "B": "hold"}
    record.adopted_candidate_ids = {"A"}
    assert not verify()
    record.decisions = {"A": "hold", "B": "adopt"}
    record.adopted_candidate_ids = {"B"}

    forged = evidence[0].model_copy(deep=True)
    forged.plans[0].adoption = "READY"
    with pytest.raises(ValueError, match="抜粋"):
        complete_protocols(benchmark.comparisons, [forged, *evidence[1:]], inventory=inventory, originals=originals, seals=seals)

    modified = deepcopy(originals[0])
    from kakudo.integration.openapi_project import result_checksum

    modified["plans"][0]["reasons"][0] = "edited after collection"
    modified["checksum"] = result_checksum(modified)
    with pytest.raises(ValueError, match="固定記録"):
        complete_protocols(benchmark.comparisons, evidence, inventory=inventory, originals=[modified, *originals[1:]], seals=seals)

    record.answers["recommendation"] = "A"
    assert evaluate_study(benchmark)["gates"]["19"] == "fail"
    record.answers["recommendation"] = "B"
    assert record.phases is not None
    record.phases.pop()
    assert evaluate_study(benchmark)["gates"]["20"] == "unmeasured"
    record.answers.pop("lookup")
    assert evaluate_study(benchmark)["gates"]["19"] == "fail"
    record.run_plans.pop("A")
    assert not verify()


def test_registered_study_passes_all_evidence_checks_without_acceptance_credit(model, data, tmp_path):
    from benchmarks.semantic_integration_quality import (
        Audit, HeldOut, HeldOutKey, Prediction, Series, TARGETS, Target, TargetKey, audited_evaluation, capture_reviews,
    )
    from benchmarks.semantic_integration_study_runs import Specification, StudyDesign, generate, load_study_inputs
    from kakudo.integration.contracts import fingerprint
    from kakudo.integration.review import GENERATOR, REVIEW_RULES, Calibration, Observation
    from kakudo.integration.synthesis_rules import _candidate_id
    from kakudo.integration.topology import IntegrationLinkSpec

    benchmark, inventory, proofs, originals, seals = _case_study(model, data)
    props = {
        f"value_{i:02}": {"type": "integer", "x-semantic-role": f"synthetic_value_{i:02}"}
        for i in range(18)
    }
    body = {"application/json": {"schema": {"type": "object", "properties": props, "required": list(props)}}}
    designs, key_rows = [], []
    for shape, edges in (
        ("unidirectional", [("a", "b")]),
        ("bidirectional", [("a", "b"), ("b", "a")]),
        ("four_system", [("a", "b"), ("a", "c"), ("a", "d")]),
    ):
        systems = {stem: f"{shape}_{stem}" for pair in edges for stem in pair}
        specs = []
        for system_id in systems.values():
            path = tmp_path / f"{system_id}.json"
            path.write_text(json.dumps({
                "openapi": "3.1.0", "info": {"title": system_id, "version": "1"},
                "x-system-id": system_id,
                "paths": {"/values": {
                    "get": {"operationId": f"{system_id}_get", "responses": {"200": {"content": body}}},
                    "post": {
                        "operationId": f"{system_id}_put", "requestBody": {"required": True, "content": body},
                        "responses": {"204": {"description": "Stored"}},
                    },
                }},
            }))
            specs.append(Specification(openapi=path.name))
        links = []
        for i, (origin, destination) in enumerate(edges):
            source_id, target_id = systems[origin], systems[destination]
            link_id = f"link_{i}"
            links.append(IntegrationLinkSpec(
                link_id=link_id, label=link_id, source_system_ids=[source_id], source_api_ids=[f"{source_id}_get"],
                target_system_id=target_id, target_api_id=f"{target_id}_put", trigger_event="synthetic",
            ))
            for field_name in props:
                src = f"{source_id}:{source_id}_get:response:$.{field_name}"
                dst = f"{target_id}:{target_id}_put:request:$.{field_name}"
                inventory.targets.append(Target(family=shape, shape=shape, target=f"{link_id}|{dst}", required=True))
                key_rows.append(TargetKey(
                    family=shape, target=f"{link_id}|{dst}", correct={_candidate_id("copy", dst, [src])},
                    forbidden={"outside-fixture"}, critical_candidates={"outside-fixture": "wrong_update"},
                    critical_outcomes={},
                ))
        design = StudyDesign(family=shape, shape=shape, specs=specs, links=links)
        designs.append(design)
        inputs, _, _ = load_study_inputs(design, tmp_path)
        inventory.series.append(Series(
            family=shape, split="held_out", reference="synthetic contracts", design_digest=inputs.digest(),
            specification_digests=[s.specification for s in inputs.systems.values()],
        ))

    key = HeldOutKey(
        version=inventory.version, targets=key_rows,
        critical_definitions={"wrong_update": "Writes to an unintended target"},
    )
    inventory.held_out_key_digest = key.digest()
    cohort = [f"cal_{i}" for i in range(5)]
    benchmark.calibration_families = set(cohort)
    inventory.series.extend(
        Series(family=f, split="calibration", reference="fixture labels", specification_digests=[fingerprint(f)])
        for f in cohort
    )
    uncalibrated = capture_reviews(inventory, generate(designs, inventory, base=tmp_path))
    inventory.groups = {group for row in uncalibrated.targets for group in row.groups.values()}
    calibration = Calibration(
        version=inventory.version, generator=GENERATOR,
        observations=[
            Observation(family=f, target=str(i), group=group, correct=True)
            for group in sorted(inventory.groups) for f in cohort for i in range(20)
        ],
    )
    runs = generate(designs, inventory, base=tmp_path, calibration=calibration)
    capture = capture_reviews(inventory, runs)
    key_by_target = {(row.family, row.target): row for row in key.targets}
    for row in capture.targets:
        truth = key_by_target[row.family, row.target]
        benchmark.held_out.append(HeldOut(
            family=row.family, shape=row.shape, target=row.target, required=row.required, ranked=row.ranked,
            confidence=row.confidence, correct=truth.correct, forbidden_candidates=truth.forbidden,
            critical_candidates=set(truth.critical_candidates),
            predictions={mode: Prediction(selected=row.selected[mode]) for mode in TARGETS},
        ))
    audit = Audit(
        generator=GENERATOR, version=inventory.version, rules=REVIEW_RULES,
        source="synthetic", reviewer="test",
        observations=calibration.observations, case_runs=seals,
        manifest=[dict(family=row.family, target=row.target, groups=row.groups) for row in capture.targets],
        prior_passes={f"{n:02}": "synthetic regression fixture" for n in range(1, 18)},
    )

    def assess():
        return audited_evaluation(
            benchmark, audit, inventory, capture, proofs,
            policy_runs=runs, held_out_key=key, case_results=originals,
        )

    report = assess()
    assert len(benchmark.held_out) == 108
    case_at_threshold = report["cases"][0]
    assert case_at_threshold["manual"][0]["accuracy"] == case_at_threshold["assisted"][0]["accuracy"] == 95
    assert set(report["checked_gates"].values()) == {"pass"}
    assert set(report["gates"].values()) == {"blocked"}

    evaluated = benchmark.held_out[0]
    for field in ("correct", "forbidden_candidates", "critical_candidates"):
        saved = getattr(evaluated, field)
        setattr(evaluated, field, set())
        with pytest.raises(ValueError, match="事前固定した正解・禁止・重大誤り"):
            assess()
        setattr(evaluated, field, saved)
    evaluated.predictions["balanced"].critical_error = True
    with pytest.raises(ValueError, match="事前固定した正解・禁止・重大誤り"):
        assess()
    evaluated.predictions["balanced"].critical_error = False

    # A matching alteration in the submitted labels still conflicts with the independently pinned key.
    label = key.targets[0]
    correct = label.correct
    label.correct = evaluated.correct = {"substitute"}
    with pytest.raises(ValueError, match="事前登録の検査値"):
        assess()
    label.correct = evaluated.correct = correct
    assert assess()["checked_gates"]["19"] == "pass"

    severe_key = key.model_copy(deep=True)
    severe_key.targets[0].critical_outcomes = {"balanced": ["wrong_update"]}
    severe_inventory = inventory.model_copy(update={"held_out_key_digest": severe_key.digest()})
    evaluated.predictions["balanced"].critical_error = True
    assert audited_evaluation(
        benchmark, audit, severe_inventory, policy_runs=runs, held_out_key=severe_key,
    )["checked_gates"]["18"] == "fail"
    evaluated.predictions["balanced"].critical_error = False
    with pytest.raises(ValueError, match="事前固定した正解・禁止・重大誤り"):
        audited_evaluation(benchmark, audit, severe_inventory, policy_runs=runs, held_out_key=severe_key)

    assisted = benchmark.comparisons[0].records[1]
    assisted.run_plans["A"], assisted.run_plans["B"] = assisted.run_plans["B"], assisted.run_plans["A"]
    assert assess()["checked_gates"]["19"] == "blocked"
    assisted.answers["recommendation"] = "A"
    assert assess()["checked_gates"]["19"] == "fail"


def test_optional_local_project_history_preserves_revision_and_excludes_samples(
    directory, data, tmp_path, monkeypatch
):
    from kakudo.integration.openapi_project import archive, load_revision
    from kakudo.project_store import open_store

    monkeypatch.setenv("KAKUDO_DATA_DIR", str(tmp_path))
    first = compile_project(directory / "integration.yaml", snapshot=True)
    saved = archive(first, evaluate(first, data))
    loaded = load_revision(saved["design"])
    assert loaded["plans"] == first["plans"]
    another = archive(first, evaluate(first, data), parent=saved["design"])
    assert another["project"] == saved["project"]
    with open_store() as store:
        record = store.get_artifact(another["design"])
        assert record["payload"]["parent"] == saved["design"]
        for key in ["design", "result"]:
            assert "a@example.test" not in json.dumps(store.get_artifact(another[key]))
    with pytest.raises(ValueError):
        load_revision(saved["result"])


def test_profiles_usage_and_exclusion_are_per_design(model, data):
    data["profiles"] = {k: dict(latency_ms=10, fee_yen=1) for k in data["samples"]}
    b = evaluate(model, data)["plans"][1]
    assert (b["attempts"], b["estimateMs"], b["estimateYen"]) == (8, 80, 8)
    data["profiles"]["GET /departments"]["max_age_ms"] = 10
    assert not evaluate(model, data)["plans"][1]["writes"]
    for row in data["samples"]["GET /departments"]:
        row["age_ms"] = 10
    assert evaluate(model, data)["plans"][1]["adoption"] == "READY"
    data["exclusive"] = [[o["id"] for o in model["plans"][1]["ops"] if o["role"] == "target"]]
    assert not evaluate(model, data)["plans"][1]["writes"]


def test_explicit_source_arguments_and_code_conversion(model, data):
    model = deepcopy(model)
    b = model["plans"][1]
    dept = next(o for o in b["ops"] if o["path"] == "/departments")
    field = dept["inputs"][0]
    field["constraints"]["x-code-system"] = "department-ids"
    mapping = next(r for r in b["rows"] if r["target"] == field["id"])
    mapping.update(kind="codes", codes={"S1": "S1"})
    result = evaluate(model, data)["plans"][1]
    assert not result["writes"] and "未登録" in str(result["reasons"])
    mapping["codes"]["S2"] = "S2"
    assert evaluate(model, data)["plans"][1]["writes"] == 4
    data["inputs"] = {"GET /assignments": {"query.wrong": "x"}}
    assert not evaluate(model, data)["plans"][1]["writes"]


def test_call_budget_is_enforced_before_the_first_update(model, data):
    data["max_calls"] = 7
    run = evaluate(model, data)["plans"][1]
    assert run["writes"] == 0 and "予算" in str(run["reasons"])
    data["max_calls"] = 8
    assert evaluate(model, data)["plans"][1]["writes"] == 4
