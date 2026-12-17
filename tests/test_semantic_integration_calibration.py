"""Exercise collection, independent reference matching and the actual release decision."""

import csv
import hashlib
import io
import json
from pathlib import Path

import pytest
from pydantic import TypeAdapter

from benchmarks import semantic_integration_calibration as cal
from benchmarks import semantic_integration_quality as quality
from kakudo.integration.candidates import MappingCandidate
from kakudo.integration.dsl import DslNode
from kakudo.integration.review import (
    Approval,
    SelectionPolicy,
    assess_candidates,
    calibration_group,
)

BASE = Path(__file__).parents[1] / "spec/semantic-integration-validation"
SAMPLE = BASE / "2026-12-13-source-policy/calibration"
OLD = BASE / "2026-12-13-fictional-materials"


def read_inputs(directory, inventory):
    designs = TypeAdapter(list[cal.StudyDesign]).validate_json((directory / "training.json").read_bytes())
    return cal.prepare(designs, inventory, directory)


@pytest.fixture(scope="module")
def inputs():
    inventory = cal.Inventory.model_validate_json((SAMPLE / "inventory.json").read_bytes())
    prepared, targets = read_inputs(SAMPLE, inventory)
    return inventory, prepared, targets


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def test_worksheet_is_blind_and_only_uses_registered_designs(inputs, monkeypatch):
    inventory, _, _ = inputs
    monkeypatch.setattr(cal, "policy_run", lambda *_: pytest.fail("worksheet ranked candidates"))
    _, targets = read_inputs(SAMPLE, inventory)
    output = io.StringIO()
    cal.worksheet(targets, output)
    rows = list(csv.DictReader(io.StringIO(output.getvalue())))
    assert len(rows) == 335 and all(not row["source"] for row in rows)
    assert all(list(row) == cal.COLUMNS for row in rows)
    with pytest.raises(ValueError, match="系列と入力"):
        cal.prepare([], inventory, SAMPLE)
    stale = inventory.model_copy(deep=True)
    stale.series[0].design_digest = "0" * 64
    with pytest.raises(ValueError, match="事前登録"):
        read_inputs(SAMPLE, stale)


def test_historical_dictionary_does_not_train_on_held_out_rows():
    inventory = cal.Inventory.model_validate_json((OLD / "inventory.json").read_bytes())
    _, targets = read_inputs(OLD / "assessment", inventory)
    raw = (OLD / "assessment/dictionary.csv").read_bytes()
    assert b"held_out," in raw
    labels = cal.read_labels(raw, sha(raw), inventory, targets)
    assert len(labels) == len(targets) == 230
    assert {key[0] for key in labels} == {s.family for s in inventory.series if s.split == "calibration"}


def test_csv_identifiers_are_reversible_and_not_executable(inputs):
    inventory, _, targets = inputs
    field, sources = next(iter(targets.values()))
    key = (inventory.series[0].family, "=1+2", "'quoted")
    chosen = {key: (field.model_copy(update={"ja_definition": " @note"}), sources)}
    output = io.StringIO()
    cal.worksheet(chosen, output)
    row = next(csv.DictReader(io.StringIO(output.getvalue())))
    assert row["link"] == "'=1+2" and row["target"] == "''quoted" and row["meaning"] == "' @note"
    raw = output.getvalue().replace(",,", ",HOLD,").encode()
    assert cal.read_labels(raw, sha(raw), inventory, chosen) == {key: set()}


@pytest.mark.parametrize("error", ["hash", "split", "missing", "duplicate", "blank", "extra", "unknown"])
def test_bad_label_sheet_rejected(inputs, error):
    inventory, _, targets = inputs
    original = (SAMPLE / "answers.csv").read_bytes()
    rows = list(csv.reader(io.StringIO(original.decode("utf-8-sig"))))
    if error == "split":
        rows[1][0] = "held_out"
    elif error == "missing":
        rows.pop()
    elif error == "duplicate":
        rows.append(rows[1])
    elif error == "blank":
        rows[1][4] = ""
    elif error == "extra":
        rows[1].append("new column")
    elif error == "unknown":
        rows[1][3] += ".unknown"
    output = io.StringIO()
    csv.writer(output).writerows(rows)
    raw = output.getvalue().encode()
    with pytest.raises(ValueError):
        cal.read_labels(raw, "0" * 64 if error == "hash" else sha(raw), inventory, targets)


def test_permission_requires_the_complete_expression():
    available = {"net": "get", "final": "get"}
    term = dict(
        sources=["net"],
        apis=["get"],
        formula=dict(
            op="Cast",
            target_type="string",
            args=[dict(op="Copy", field_id="net")],
        ),
    )
    before = cal.parse_answer(json.dumps([term]), available)
    term["formula"]["rounding"] = "half_up"
    other = dict(sources=["final"], apis=["get"], formula=dict(op="Copy", field_id="final"))
    dual = cal.parse_answer(json.dumps([term, other]), available)
    assert len(dual) == 2 and not before & dual
    assert cal.parse_answer("final", available) < dual
    assert not cal.parse_answer("HOLD", available)
    for wrong in (dict(sources=["final"]), dict(apis=[]), dict(apis=["get", "fake"])):
        with pytest.raises(ValueError, match="変換式"):
            cal.parse_answer(json.dumps([{**term, **wrong}]), available)


def test_collection_does_not_hide_new_groups_from_acceptance(inputs):
    inventory, prepared, targets = inputs
    seals = json.loads((SAMPLE / "sha256.json").read_bytes())
    assert all(sha((SAMPLE / name).read_bytes()) == digest for name, digest in seals.items())
    seal = seals["answers.csv"]
    labels = cal.read_labels((SAMPLE / "answers.csv").read_bytes(), seal, inventory, targets)
    data, trace = cal.collect(prepared, labels, inventory)
    report = cal.coverage(inventory, data, trace, seal)
    assert (report["targets"], report["active_candidates"], report["correct"]) == (
        335,
        439,
        330,
    )
    assert report["missing_correct"] == report["no_candidates"] == 0
    assert report == json.loads((SAMPLE.parent / "coverage.json").read_bytes())
    assert report["expected_holds"] == 5
    assert report["candidates_requiring_confirmation"] == 6
    assert [row["confirmation"] for row in trace if row["expected_hold"]] == [1] * 5
    # An additional wrong alternative truncates a closure notice into a nine-character ticket count.
    extra = [r for r in trace if not r["expected_hold"] and r["confirmation"]]
    assert len(extra) == 1 and extra[0]["hits"] == 1 and extra[0]["target"].endswith(".counter")
    assert extra[0]["questions"][0]["formula"]["max_length"] == 9
    assert report["registered_groups"] == 78 and report["total_groups"] == 84
    assert (report["sufficient"], report["registered_missing"], report["missing"]) == (
        2,
        7453,
        7978,
    )
    collection = [{"校正区分ID": group, "有効候補数（延べ）": "0"} for group in inventory.groups]
    counts = quality.calibration_shortages({"scenarios": {}}, collection, data)
    assert counts["unregistered_groups"] == report["unregistered_groups"]
    evaluation = quality.Evaluation(
        version=data.version,
        development_families=set(),
        calibration_families={s.family for s in inventory.series},
        held_out=[],
        comparisons=[],
    )
    audit = quality.Audit(
        version=data.version,
        generator=data.generator,
        rules=data.rules,
        reviewer="演習",
        source="synthetic",
        observations=data.observations,
        manifest=[],
        prior_passes={},
    )
    result = quality.audited_evaluation(evaluation, audit, inventory)
    assert len(result["estimates"]) == 84 and result["gates"]["12"] == "fail"
    assert any(i.get("groups") == report["unregistered_groups"] for i in result["issues"])


@pytest.mark.parametrize("nested", [False, True])
def test_truncation_cannot_be_automatically_accepted_even_at_100_percent(inputs, nested):
    _, _, targets = inputs
    field = next(f for (_, _, key), (f, _) in targets.items() if key.endswith(".closure_note"))
    cast = DslNode(
        op="Cast",
        target_type="string",
        max_length=64,
        rounding="half_even",
        args=[DslNode(op="Copy", field_id="src")],
    )
    node = DslNode(op="Cast", target_type="string", args=[cast]) if nested else cast
    candidate = MappingCandidate(
        candidate_id="trim",
        target_field_id=field.field_id,
        source_field_ids=["src"],
        pattern="type_conversion",
        dsl=node,
        semantic_score=10000,
    )
    group = calibration_group(candidate, 1, None)
    observations = [
        cal.Observation(family=f"f{i % 5}", target=f"t{i}", group=group, correct=True) for i in range(100)
    ]
    calibration = cal.Calibration(version="test", generator=cal.GENERATOR, observations=observations)

    def assess(**kwargs):
        eligible, review = assess_candidates(
            [field],
            [candidate],
            SelectionPolicy(),
            basis="sample",
            family="held",
            generator=cal.GENERATOR,
            calibration=calibration,
            **kwargs,
        )
        return eligible, review[field.field_id]["candidates"][0]

    eligible, row = assess()
    assert not eligible and row["status"] == "review" and row["confidence"]["pct"] == 100
    assert row["confirmation"] and "64文字" in row["question"]
    assert assess(preview=True)[0][0].requires_confirmation
    approval = Approval(
        target=field.field_id,
        candidate_id="trim",
        revision=row["revision"],
        reviewer="担当役",
        evidence="要約欄についてだけ省略を承認",
        answer="可",
        timestamp="2026-12-13",
    )
    assert assess(approvals=[approval])[1]["status"] == "confirmed"
    cast.rounding = "exact"
    exact, new_row = assess()
    assert exact and new_row["status"] == "automatic" and new_row["revision"] != row["revision"]
