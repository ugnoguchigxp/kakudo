import json
import os
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
EXAMPLE = ROOT / "examples/development-planning"
START = "2026-12-14T09:00:00+09:00"
AFTER_STUDY = "2026-12-14T13:00:00+09:00"
AFTER_REVIEW = "2026-12-17T15:00:00+09:00"


def cli(action, as_of, output_format="json", case=EXAMPLE / "shipping.json", observations=None, env=None, check=True):
    command = [sys.executable, "-m", "kakudo", "development-planning", action, str(case),
               "--as-of", as_of, "--format", output_format]
    if observations:
        command.extend(("--observations", str(observations)))
    return subprocess.run(command, cwd=ROOT, capture_output=True, text=True, env=env, check=check)


def test_cli_output_agrees_across_forecast_replay_and_verification():
    initial = json.loads(cli("forecast", START).stdout)
    assert initial["recommendation"] == ["probe-first"]
    assert initial["plans"][0]["expected_cost_yen"] == "90000"
    assert initial["plans"][0]["within_limits_probability"] == "1"
    text = cli("forecast", START, "markdown").stdout
    assert "90,000 円" in text and "12:00+09:00" in text and "100.0%" in text

    progress = EXAMPLE / "shipping-progress.json"
    later = json.loads(cli("forecast", AFTER_STUDY, observations=progress).stdout)
    assert {action["task"] for action in later["actions"]} == {"implement"}
    assert later["spent_yen"] == "20000"
    replay = json.loads(cli("forecast", START, observations=progress).stdout)
    assert "observed-probe" not in replay["observation_ids"]
    assert replay["plans"][0]["expected_cost_yen"] == "90000"

    accepted = EXAMPLE / "shipping-accepted.json"
    proof = json.loads(cli("verify", AFTER_REVIEW, observations=accepted).stdout)
    assert proof["status"] == "accepted"
    assert proof["recorded_cost_yen"] == "120000"
    assert proof["quality"]["layers"]["external"]["total"] == 20
    text = cli("verify", AFTER_REVIEW, "markdown", observations=accepted).stdout
    assert "受入成立" in text and "16/20 (80.0%)" in text and "observed-external-replay" in text


def test_cli_uses_serial_estimate_from_existing_test_optimization_format(tmp_path):
    data = json.loads((EXAMPLE / "shipping.json").read_bytes())
    task = next(row for row in data["tasks"] if row["id"] == "app-test")
    task.pop("minutes")
    task["test_plan_file"] = "test-plan.json"
    case = tmp_path / "case.json"
    case.write_text(json.dumps(data))
    (tmp_path / "test-plan.json").write_text(json.dumps({
        "schema_version": "kakudo.pytest-plan.v1",
        "selection": {
            "ordered_tests": ["test_fixture", "test_replay"], "mandatory_tests": ["test_replay"],
            "prerequisites": ["test_fixture"], "required_uncovered": [], "serial_seconds": 10800,
        },
        "execution": {"commands": [{"command": "this-is-documentation-only"}]},
    }))
    result = json.loads(cli("forecast", START, case=case).stdout)
    assert result["test_plan_sources"]["app-test"]["estimated_minutes"] == 180
    assert result["recommendation"] == ["implement-first"]
    assert result["plans"][0]["expected_cost_yen"] == "101000"
    assert "必須テスト 1 件" in cli("forecast", START, "markdown", case=case).stdout


def test_observation_fingerprint_is_stable_across_python_hash_seeds():
    log = EXAMPLE / "shipping-accepted.json"
    result = [json.loads(cli("verify", AFTER_REVIEW, observations=log, env={**os.environ, "PYTHONHASHSEED": seed}).stdout)
              for seed in ("1", "2")]
    assert result[0] == result[1]


def test_malformed_test_plan_schema_reports_an_input_error(tmp_path):
    data = json.loads((EXAMPLE / "shipping.json").read_bytes())
    data["tasks"][0]["test_plan_file"] = "test-plan.json"
    (tmp_path / "test-plan.json").write_text('{"schema_version":[]}', encoding="utf-8")
    case = tmp_path / "case.json"
    case.write_text(json.dumps(data), encoding="utf-8")
    result = cli("forecast", START, case=case, check=False)
    assert result.returncode == 1
    assert "expected a Kakudo test execution plan" in result.stderr and "Traceback" not in result.stderr
