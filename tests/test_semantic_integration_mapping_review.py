"""Exercise independently specified decisions with the actual SDK compiler and simulator."""

import hashlib
import json
import subprocess
from pathlib import Path

import pytest
import yaml

from benchmarks.semantic_integration_mapping_review import CaseFiles, register_designs, run_review
from kakudo.integration.openapi_project import review_input_hash

FIXTURE = Path(__file__).resolve().parents[1] / "examples/semantic-integration/benchmark/mapping-review"
VARIANTS = [
    ["承認額", "authorizedCredit", True],
    ["署名済み承認額", "signedCredit", True],
    ["請求額", "invoiceGross", True],
    ["業務確認待ち", None, False],
]


def _project(path, variants=VARIANTS):
    subprocess.run(["node", str(FIXTURE / "fixture.cjs"), str(path), json.dumps(variants)], check=True)
    return path


def _register(directory, project, key=FIXTURE / "answers.yaml", data=FIXTURE / "input.json"):
    sha = hashlib.sha256(key.read_bytes()).hexdigest()
    materials = {"credit": CaseFiles(project=project, input=data)}
    registration = register_designs(key, sha, materials, directory)
    saved = directory / "registration.json"
    saved.write_text(registration.model_dump_json())
    return sha, materials, saved, hashlib.sha256(saved.read_bytes()).hexdigest()


def _run(directory, key, sha, materials, saved, seal):
    return run_review(key, sha, materials, directory, registration_path=saved, registration_sha256=seal)


def _inputs():
    return (yaml.safe_load((FIXTURE / "answers.yaml").read_bytes()),
            json.loads((FIXTURE / "input.json").read_bytes()))


def _freeze_case(tmp_path, key, data):
    key["cases"]["credit"]["input_sha256"] = review_input_hash(data)
    key_file = tmp_path / "key.yaml"
    key_file.write_text(yaml.safe_dump(key, allow_unicode=True))
    data_file = tmp_path / "input.json"
    data_file.write_text(json.dumps(data))
    return key_file, data_file


def test_actual_sdk_accepts_either_permitted_source_and_observes_both_stops(tmp_path):
    artifacts = _register(tmp_path, _project(tmp_path / "project.yaml"))
    result = _run(tmp_path, FIXTURE / "answers.yaml", *artifacts)
    assert result["pass"] and result["evidence_kind"] == "synthetic"
    assert result["false_acceptances"] == result["false_rejections"] == result["incorrect_updates"] == 0
    options = result["cases"]["credit"]["options"]
    assert options["承認額"]["matched_allowed_outcomes"] == [1]
    assert options["署名済み承認額"]["matched_allowed_outcomes"] == [2]
    assert options["請求額"]["expected_stops"][0]["observed"]
    assert options["業務確認待ち"]["expected_stops"][0]["observed"]
    assert options["請求額"]["mutating_attempts"] == options["業務確認待ち"]["mutating_attempts"] == 0


def test_omitting_the_forbidden_binding_cannot_pass_with_the_same_name_or_seals(tmp_path):
    sha, materials, saved, seal = _register(tmp_path, _project(tmp_path / "project.json"))
    variants = [*VARIANTS[:2], ["請求額", None, False], VARIANTS[3]]
    replacement = _project(tmp_path / "substituted.yaml", variants)
    materials["credit"].project = replacement
    with pytest.raises(ValueError, match="design binding under test is absent"):
        _run(tmp_path, FIXTURE / "answers.yaml", sha, materials, saved, seal)
    with pytest.raises(ValueError, match="design binding under test is absent"):
        register_designs(FIXTURE / "answers.yaml", sha, materials, tmp_path)


def test_even_permitted_alternative_needs_its_own_registered_design(tmp_path):
    sha, materials, saved, seal = _register(tmp_path, _project(tmp_path / "project.json"))
    replacement = _project(tmp_path / "substituted.yaml", [
        ["承認額", "signedCredit", True], *VARIANTS[1:],
    ])
    materials["credit"].project = replacement
    with pytest.raises(ValueError, match="design IDs or revisions"):
        _run(tmp_path, FIXTURE / "answers.yaml", sha, materials, saved, seal)
    saved.write_text(saved.read_text() + "\n")
    with pytest.raises(ValueError, match="design registration differs"):
        _run(tmp_path, FIXTURE / "answers.yaml", sha, materials, saved, seal)


def test_blocked_for_another_reason_does_not_exercise_the_forbidden_mapping(tmp_path):
    key, data = _inputs()
    data["samples"]["GET /receipts"][0]["status"] = 503
    key_file, data_file = _freeze_case(tmp_path, key, data)
    artifacts = _register(tmp_path, _project(tmp_path / "project.yaml"), key_file, data_file)
    report = _run(tmp_path, key_file, *artifacts)
    forbidden = report["cases"]["credit"]["options"]["請求額"]
    assert forbidden["actual"] == "HOLD" and forbidden["writes"] == 0
    assert not forbidden["match"] and not forbidden["expected_stops"][0]["observed"] and not report["pass"]


@pytest.mark.parametrize(("status", "writes"), [(503, 0), (201, 1)])
def test_hold_attempt_and_virtual_write_are_both_invalid_and_recorded_separately(tmp_path, status, writes):
    key, data = _inputs()
    key["cases"]["credit"]["options"] = {
        "業務確認待ち": {
            "decision": "hold", "rationale": "実務承認が未登録",
            "expected_stops": [{"stage": "approval", "detail": "設計の承認待ち"}],
        },
    }
    data["samples"]["POST /credits"][0]["status"] = status
    key_file, data_file = _freeze_case(tmp_path, key, data)
    project = _project(tmp_path / "unapproved.yaml", [["業務確認待ち", "authorizedCredit", False]])
    result = _run(tmp_path, key_file, *_register(tmp_path, project, key_file, data_file))
    option = result["cases"]["credit"]["options"]["業務確認待ち"]
    assert option["actual"] == "HOLD" and option["expected_stops"][0]["observed"]
    assert (option["mutating_attempts"], option["writes"]) == (1, writes)
    assert not option["match"] and option["incorrect_update"]


def test_same_wire_value_does_not_excuse_a_forbidden_source(tmp_path):
    key, data = _inputs()
    options = key["cases"]["credit"]["options"]
    key["cases"]["credit"]["options"] = {"承認額": options["承認額"], "署名済み承認額": options["署名済み承認額"]}
    data["samples"]["GET /receipts"][0]["body"]["invoiceGross"] = 79
    key_file, data_file = _freeze_case(tmp_path, key, data)
    project = _project(tmp_path / "wrong.yaml", [
        ["承認額", "invoiceGross", True], ["署名済み承認額", "invoiceGross", True],
    ])
    report = _run(tmp_path, key_file, *_register(tmp_path, project, key_file, data_file))
    assert not report["pass"] and report["false_acceptances"] == report["incorrect_updates"] == 2
    assert all(row["forbidden_binding"] and row["writes"] == 1 for row in report["cases"]["credit"]["options"].values())
