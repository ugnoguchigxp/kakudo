from hashlib import sha256
from pathlib import Path

import pytest

from kakudo.mapping.jsonio import load_json
from kakudo.mapping.models import Experiment, SpecPair
from kakudo.mapping.problem import build_problem
from kakudo.mapping.records import sample_result
from kakudo.mapping.solver import solve

SUITE_PATH = Path(__file__).resolve().parents[1] / "benchmarks/synthetic"
SUITE = load_json(SUITE_PATH / "suite.json")
ORIGINAL_DIAGNOSTICS = load_json(SUITE_PATH / "discovery-diagnostics.json")


def test_copied_files_match_the_original_sha256_values():
    manifest = dict(line.split("  ", 1)[::-1] for line in (SUITE_PATH / "SHA256SUMS").read_text().splitlines())
    cases = SUITE["cases"]
    assert len(cases) == 8
    assert manifest.keys() == {"suite.json", SUITE["experiment"], *(case[part] for case in cases for part in ("spec", "expected"))}
    for path, original in manifest.items():
        assert sha256((SUITE_PATH / path).read_bytes()).hexdigest() == original, path


@pytest.mark.parametrize("case", SUITE["cases"], ids=lambda case: case["id"])
def test_migrated_mapping_matches_the_source_answers(case):
    spec = load_json(SUITE_PATH / case["spec"])
    spec.pop("capabilities", None)  # The intact fixture also contains runtime metadata.
    spec = SpecPair.model_validate(spec)
    experiment = Experiment.model_validate_json((SUITE_PATH / SUITE["experiment"]).read_bytes())
    expected = load_json(SUITE_PATH / case["expected"])
    problem = build_problem(spec, experiment, generate_references=True, include_unconfirmed=False)
    solution = solve(problem)

    assert expected["status"] == "feasible" and expected["proof"] == "UNSAT"
    assert solution.status == "optimal"
    assert solution.selection is not None
    assert solution.score == expected["score"]
    assert solution.proof.status == expected["proof"]
    assert solution.proof.query == "strict_improvement"
    assert solution.proof.lower_bound == solution.proof.upper_bound == expected["score"]
    assert solution.proof.gap == 0
    assert [sample_result(spec, solution.mapping, sample["input"]) for sample in expected["samples"]] == [
        sample["expected"] for sample in expected["samples"]
    ]
    assert [item.model_dump(exclude={"ledger_ids"}) for item in problem.diagnostics] == ORIGINAL_DIAGNOSTICS[case["id"]]
    for code, subject in expected["diagnostics"]:
        assert any(item.code == code and item.subject == subject for item in problem.diagnostics)
