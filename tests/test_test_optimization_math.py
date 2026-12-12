from itertools import combinations, product
from math import comb

import pytest

from kakudo.test_optimization.covering import CoveringSpec, generate, verify_rows
from kakudo.test_optimization.reports import covering_pytest
from kakudo.test_optimization.runtime import estimate
from kakudo.test_optimization.selection import Candidate, Selection
from kakudo.test_optimization.synthetic import demo


def test_known_four_row_array():
    spec = CoveringSpec.from_dict({"parameters": {name: [0, 1] for name in "ABC"}})
    cases = [dict(zip("ABC", values, strict=True)) for values in ("000", "011", "101", "110")]
    rows = [{key: int(value) for key, value in row.items()} for row in cases]
    check = verify_rows(spec, rows)
    assert check["status"] == "complete"
    assert check["fraction"] == 1
    assert check["required"] == 12
    reduced = verify_rows(spec, rows[:-1])
    assert reduced["fraction"] == 0.75
    assert reduced["uncovered_count"] == 3


@pytest.mark.parametrize("strength", [2, 3, 4])
def test_large_binary_cover(strength):
    names = tuple(f"p{i}" for i in range(20))
    spec = CoveringSpec.from_dict({"parameters": dict.fromkeys(names, [0, 1]), "strength": strength})
    result = generate(spec)
    assert result["full_combinations"] == "1048576"
    assert result["verification"]["status"] == "complete"
    cases = result["cases"]
    assert len(cases) <= (8 if strength == 2 else 200)
    if strength == 2:
        # Independent eight-row construction. Two distinct four-sets containing
        # zero intersect, differ in both directions and omit at least one row.
        columns = list(combinations(range(1, 8), 3))[5:25]
        reference = [{name: int(row == 0 or row in col) for name, col in zip(names, columns, strict=True)} for row in range(8)]
        assert verify_rows(spec, reference)["covered"] == 760
    required = set(product([0, 1], repeat=strength))
    for cols in combinations(names, strength):
        assert {tuple(row[col] for col in cols) for row in cases} == required
    assert result["verification"]["required"] == comb(20, strength) * 2**strength


def test_constraints_use_extendability_and_agree_with_exhaustive_reference():
    params = {"db": ["sqlite", "pg"], "role": ["operator", "admin", "review"], "cache": [True, False], "replicas": [0, 1]}
    forbidden = [{"db": "sqlite", "replicas": 1}, {"db": "pg", "cache": True}, {"role": "admin", "cache": True}]
    model = {"parameters": params, "forbidden": forbidden, "groups": [{"parameters": ["db", "cache", "replicas"], "strength": 3}]}
    result = generate(CoveringSpec.from_dict(model))
    valid = [dict(zip(params, values, strict=True)) for values in product(*params.values())
             if not any(dict(zip(params, values, strict=True)).items() >= rule.items() for rule in forbidden)]
    assert int(result["valid_combinations"]["count"]) == len(valid)
    cases = result["cases"]
    assert all(case in valid for case in cases)
    for scope in (*combinations(params, 2), ("db", "cache", "replicas")):
        assert {tuple(test[p] for p in scope) for test in cases} == {tuple(test[p] for p in scope) for test in valid}
    assert ("sqlite", "admin") in {(row["db"], row["role"]) for row in valid}
    assert ("admin", True) not in {(row["role"], row["cache"]) for row in valid}
    assert (True, 1) not in {(row["cache"], row["replicas"]) for row in valid}
    assert result["verification"]["by_strength"][3]["required"] < 8
    assert result["verification"]["fraction"] == 1


def test_mixed_levels_six_way_limits_and_impossible_constraints():
    names = "abcdefghi"
    model = {"parameters": {name: [0, 1] for name in names},
             "groups": [{"parameters": list(names[:6]), "preset": "critical", "strength": 6}]}
    spec = CoveringSpec.from_dict(model)
    result = generate(spec)
    assert result["verification"]["by_strength"][6]["covered"] == 64
    assert len({tuple(row[p] for p in names[:6]) for row in result["cases"]}) == 64
    with pytest.raises(ValueError, match="6-way"):
        CoveringSpec.from_dict({**model, "groups": [{"parameters": list(names), "strength": 6}]})
    impossible = CoveringSpec.from_dict({**model, "forbidden": [{"a": 0}, {"a": 1}]})
    outcome = generate(impossible)
    assert outcome["cases"] == []
    assert outcome["valid_combinations"]["count"] == "0"
    assert outcome["verification"]["conflict_rules"] == [1, 2]
    assert outcome["verification"]["fraction"] is None


def test_uncovered_on_row_limit_and_unknown_on_time_limit():
    model = CoveringSpec.from_dict({"parameters": {"a": [False, 0], "b": ["one", "two"]}})
    result = generate(model, max_rows=1)
    assert result["verification"]["status"] == "uncovered"
    assert result["verification"]["uncovered_count"] == 3
    timed = verify_rows(model, result["cases"], seconds=0)
    assert timed["status"] == "time_limit"
    assert timed["fraction"] is None
    invalid = verify_rows(model, [{"a": 1, "b": "one"}])
    assert invalid["invalid_rows"] == [1]
    assert invalid["fraction"] is None


def test_pytest_export_supports_regular_and_non_identifier_names():
    for names in (("db", "tls"), ("cache mode", "class")):
        report = generate(CoveringSpec.from_dict({"parameters": dict(zip(names, (["none", "pg"], [True, False]), strict=True))}))
        script = covering_pytest(report)
        variables = {}
        exec(compile(script, "<generated-test-input>", "exec"), variables)
        expected = names if names[0] == "db" else ("case",)
        assert variables["PARAMETER_NAMES"] == expected
        assert all(case.id.startswith("case-") for case in variables["CASES"])


def test_weighted_cover_matches_hand_calculation():
    selection = demo()["selection"]
    assert set(selection["ordered_tests"]) == {"Test 3", "Test 4"}
    assert selection["all_serial_seconds"] == 185
    assert selection["serial_seconds"] == 20
    assert selection["duration_reduction"] == pytest.approx(0.8918918919)
    assert selection["greedy"] == selection["exact"]


def test_budget_maximizes_unique_weight_and_keeps_required_dependents():
    tests = [
        Candidate("setup", 1, frozenset()),
        Candidate("required", 2, frozenset({"R"}), True, ("setup",)),
        Candidate("left", 4, frozenset({"A", "B"}), priority=7),
        Candidate("duplicated", 1, frozenset({"R"})),
        Candidate("right", 4, frozenset({"C"})),
        Candidate("invariant", 2, frozenset({"I"})),
    ]
    pool = Selection(tests, {"A": 4, "B": 5, "C": 10}, required=["I"])
    result = pool.optimize(9)
    assert result["serial_seconds"] == 9
    assert result["covered_weight"] == 12
    assert result["ordered_tests"].index("setup") < result["ordered_tests"].index("required")
    assert set(result["ordered_tests"]) == {"setup", "required", "right", "invariant"}
    assert not result["required_uncovered"]
    assert not result["over_budget"]

    too_short = pool.optimize(1)
    assert too_short["over_budget"]
    assert set(too_short["ordered_tests"]) == {"setup", "required", "invariant"}
    assert too_short["uncovered_checks"] == ["A", "B", "C"]


def test_exact_improves_greedy_and_invalid_dependencies_are_rejected():
    tests = [Candidate("trap", 5, frozenset("AB")), Candidate("first", 6, frozenset("ACD")),
             Candidate("second", 6, frozenset("BEF")), Candidate("tiny", 1, frozenset("G"))]
    problem = Selection(tests)
    assert problem.optimize(12)["covered_weight"] == 6
    with pytest.raises(ValueError, match="cycle"):
        Selection([Candidate("a", 1, frozenset(), requires=("b",)), Candidate("b", 1, frozenset(), requires=("a",))])


def test_prediction_is_reproducible_and_preserves_held_out_loss():
    args = (["a", "b"], ["a"], {"a": [2, 3, 5]}, 4)
    first = estimate(*args, analysis_seconds=2, budget=3, seed=103)
    assert first == estimate(*args, analysis_seconds=2, budget=3, seed=103)
    assert first["serial"]["p90"] == 5
    assert first["including_analysis"]["p90"] == 7
    assert 0.5 < first["within_budget"] < 0.8
    assert demo("assertions")["selection"]["selected_count"] == 2
    loss = demo("missed")
    assert loss["selection"]["selected_count"] == 1
    assert loss["held_out_defect"] == {"detected_by_full": ["test_price_for_multiple_items"], "detected_by_selected": []}
