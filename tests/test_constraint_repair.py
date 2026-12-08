import json
import subprocess
import sys
import time
from pathlib import Path

import pytest
import yaml

from kakudo.constraint_repair import SolverDisagreement, check_ledger, diagnose, load_problem, render_markdown
from kakudo.constraint_repair.models import ConstraintProblem
from kakudo.constraint_repair.mus import Undecided, minimize
from kakudo.constraint_repair.z3check import Z3Check

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/constraint-repair"
LEDGER = EXAMPLE / "ledger.yaml"


def problem(requirements, variables=None):
    return ConstraintProblem.model_validate({
        "version": 1, "cost_unit": "円",
        "variables": variables or [{"id": name, "unit": "件", "min": 0, "max": 100} for name in ("x", "y", "z")],
        "requirements": requirements,
    })


def bound(id_, variable, operator, value, cls="hard", **extra):
    return {"id": id_, "statement": f"{id_} の条件", "class": cls,
            "bound": {"variable": variable, "operator": operator, "value": value}, **extra}


def total_at_most(id_, names, limit):
    return {"id": id_, "statement": f"{id_} の容量", "class": "hard",
            "relation": {"left": [{"coef": 1, "vars": [name]} for name in names], "operator": "<=",
                         "right": [{"coef": limit}]}}


def changes(plan):
    return [(item["requirement_id"], item["action"], item["to"], item["cost"]) for item in plan["changes"]]


def run_cli(*args):
    return subprocess.run([sys.executable, "-m", "kakudo", "constraint-repair", "check", *map(str, args)],
                          capture_output=True, text=True)


@pytest.mark.parametrize("name", ["budget", "two-teams", "if-throughput"])
def test_examples_match_the_expected_markdown_and_json(name):
    extra = ["--ledger", LEDGER] if name == "if-throughput" else []
    markdown = run_cli(EXAMPLE / f"{name}.yaml", *extra)
    data = run_cli(EXAMPLE / f"{name}.yaml", *extra, "--format", "json")
    assert (markdown.returncode, markdown.stderr) == (0, "")
    assert (data.returncode, data.stderr) == (0, "")
    assert markdown.stdout == (EXAMPLE / "expected" / f"{name}.md").read_text(encoding="utf-8")
    assert data.stdout == (EXAMPLE / "expected" / f"{name}.json").read_text(encoding="utf-8")


def test_consistent_requirements_are_confirmed_by_z3():
    report = diagnose(problem([bound("R1", "x", "<=", 10), bound("R2", "x", ">=", 5, "soft", remove_cost=1)]))
    assert (report["status"], report["proof"], report["conflicts"], report["repair"]) == ("consistent", "SAT", [], None)
    assert "すべての要件を同時に満たす値があります" in render_markdown(report)


def test_single_conflict_names_the_changeable_and_the_fixed_requirement():
    report = diagnose(load_problem(EXAMPLE / "budget.yaml"))
    assert report["status"] == "conflict"
    assert report["conflicts"] == [{"requirement_ids": ["R03"], "hard_ids": ["R04"], "proof": "UNSAT"}]
    assert changes(report["repair"]) == [("R03", "relax", 150000, 50000)]
    assert report["repair"]["status"] == "optimal"
    assert [row["id"] for row in report["requirements"]] == ["R03", "R04"]


def test_overlapping_conflicts_prefer_the_cheapest_repair_over_the_fewest_changes():
    two_teams = load_problem(EXAMPLE / "two-teams.yaml")
    report = diagnose(two_teams)
    assert [(item["requirement_ids"], item["hard_ids"]) for item in report["conflicts"]] == [
        (["A", "B"], ["CAP-1"]), (["A", "C"], ["CAP-2"]),
    ]
    assert report["conflicts_complete"] is True
    assert changes(report["repair"]) == [("B", "relax", 3, 300000), ("C", "relax", 3, 400000)]
    assert [changes(plan) for plan in report["alternatives"]] == [[("A", "relax", 5, 1000000)]]
    assert [(row["requirement_id"], row["to"]) for row in report["single_changes"]] == [("A", 5), ("B", None), ("C", None)]

    fixed_a = diagnose(two_teams, hard=["A"])
    assert changes(fixed_a["repair"]) == changes(report["repair"])
    assert fixed_a["alternatives"] == []
    fixed_b = diagnose(two_teams, hard=["B"])
    assert changes(fixed_b["repair"]) == [("A", "relax", 5, 1000000)]
    assert "今回の試算では `B` を変更禁止として扱います。" in render_markdown(fixed_b)


def test_conflict_among_unchangeable_requirements_asks_for_escalation_without_a_repair():
    report = diagnose(load_problem(EXAMPLE / "two-teams.yaml"), hard=["A", "B"])
    assert report["status"] == "escalation_required"
    assert report["conflicts"] == [{"requirement_ids": [], "hard_ids": ["A", "B", "CAP-1"], "proof": "UNSAT"}]
    assert (report["repair"], report["alternatives"], report["single_changes"]) == (None, [], [])
    assert "修正案は作りません" in render_markdown(report)


def test_three_requirements_that_only_conflict_together_form_one_minimal_set():
    report = diagnose(problem([
        bound("X", "x", ">=", 4, "relaxable", relax={"limit": 0, "fixed_cost": 30}),
        bound("Y", "y", ">=", 4, "relaxable", relax={"limit": 0, "fixed_cost": 20}),
        bound("Z", "z", ">=", 4, "relaxable", relax={"limit": 0, "fixed_cost": 10}),
        total_at_most("CAP", ["x", "y", "z"], 10),
    ]))
    assert report["conflicts"] == [{"requirement_ids": ["X", "Y", "Z"], "hard_ids": ["CAP"], "proof": "UNSAT"}]
    assert changes(report["repair"]) == [("Z", "relax", 2, 10)]
    assert [(row["requirement_id"], row["to"]) for row in report["single_changes"]] == [("X", 2), ("Y", 2), ("Z", 2)]


def test_if_throughput_reports_required_single_values_and_asks_to_confirm_the_assumption():
    report = diagnose(load_problem(EXAMPLE / "if-throughput.yaml"))
    assert [(row["requirement_id"], row["to"], row["minimal_proof"]) for row in report["single_changes"]] == [
        ("IF-001", 5000, "UNSAT"), ("IF-002", 10, "UNSAT"), ("IF-003", 20, "UNSAT"),
    ]
    assert changes(report["repair"]) == [("IF-003", "relax", 20, 100000)]
    assert report["repair"]["status"] == "optimal"
    assert [changes(plan) for plan in report["alternatives"]] == [
        [("IF-002", "relax", 10, 150000)], [("IF-001", "relax", 5000, 300000)],
    ]
    assert report["confirmations"] == [{"requirement_id": "IF-003", "ledger_id": "H-001", "statement": "API呼出は毎分10回まで"}]


def test_removal_is_chosen_when_cheaper_and_insufficient_limits_leave_no_repair():
    removable = diagnose(problem([
        bound("LOW", "x", "<=", 10, "relaxable", relax={"limit": 20, "cost_per_unit": 100}, remove_cost=500),
        bound("HIGH", "x", ">=", 50),
    ]))
    assert changes(removable["repair"]) == [("LOW", "remove", None, 500)]
    assert [(row["to"], row["cost"]) for row in removable["single_changes"]] == [(None, None)]
    assert "単独では解消しない" in render_markdown(removable)

    stuck = diagnose(problem([
        bound("LOW", "x", "<=", 10, "relaxable", relax={"limit": 20, "cost_per_unit": 100}),
        bound("HIGH", "x", ">=", 50),
    ]))
    assert stuck["status"] == "conflict"
    assert stuck["repair"] == {"status": "none", "proof": None}
    assert "許可された変更の範囲では解消できません" in render_markdown(stuck)


def test_independent_conflicts_are_repaired_together_and_alternatives_swap_one_group():
    report = diagnose(problem([
        bound("LOWX", "x", "<=", 10, "relaxable", relax={"limit": 100, "cost_per_unit": 1}),
        bound("HIGHX", "x", ">=", 20),
        bound("LOWY", "y", "<=", 10, "relaxable", relax={"limit": 100, "cost_per_unit": 3}),
        bound("HIGHY", "y", ">=", 20, "soft", remove_cost=50),
    ]))
    assert [(item["requirement_ids"], item["hard_ids"]) for item in report["conflicts"]] == [
        (["LOWX"], ["HIGHX"]), (["LOWY", "HIGHY"], []),
    ]
    assert changes(report["repair"]) == [("LOWX", "relax", 20, 10), ("LOWY", "relax", 20, 30)]
    assert report["repair"]["status"] == "optimal"
    # Alternatives change a different set of requirements; relaxing then removing the same one does not count.
    assert [changes(plan) for plan in report["alternatives"]] == [[("LOWX", "relax", 20, 10), ("HIGHY", "remove", None, 50)]]
    # Each single change is judged within the requirements that share its variables.
    assert [(row["requirement_id"], row["to"]) for row in report["single_changes"]] == [("LOWX", 20), ("LOWY", 20)]


def test_equal_cost_repairs_keep_earlier_requirements_and_relax_rather_than_remove():
    report = diagnose(problem([
        bound("FIRST", "x", "<=", 10, "relaxable", relax={"limit": 60, "fixed_cost": 100}, remove_cost=100),
        bound("SECOND", "y", "<=", 10, "relaxable", relax={"limit": 60, "fixed_cost": 100}, remove_cost=100),
        {"id": "LINK", "statement": "合計", "class": "hard",
         "relation": {"left": [{"coef": 1, "vars": ["x"]}, {"coef": 1, "vars": ["y"]}], "operator": ">=",
                      "right": [{"coef": 30}]}},
    ]))
    assert changes(report["repair"]) == [("SECOND", "relax", 20, 100)]


def test_time_limit_never_reports_consistency():
    for case in (problem([bound("R1", "x", "<=", 10)]), load_problem(EXAMPLE / "if-throughput.yaml")):
        report = diagnose(case, time_limit_ms=0)
        assert (report["status"], report["limits"]["stopped"]) == ("unknown", "time_limit")
        assert "矛盾がないとは判断していません" in render_markdown(report)


def test_conflict_limit_is_reported_and_the_repair_still_works():
    report = diagnose(load_problem(EXAMPLE / "two-teams.yaml"), max_conflicts=1)
    assert len(report["conflicts"]) == 1
    assert (report["conflicts_complete"], report["limits"]["stopped"]) == (False, "max_conflicts")
    assert changes(report["repair"]) == [("B", "relax", 3, 300000), ("C", "relax", 3, 400000)]
    assert "ほかにも矛盾集合が残っている可能性があります" in render_markdown(report)


def test_disagreement_between_cp_sat_and_z3_is_an_error(monkeypatch):
    monkeypatch.setattr(Z3Check, "subset", lambda self, ids, deadline: "SAT")
    with pytest.raises(SolverDisagreement, match="Z3 answered SAT"):
        diagnose(load_problem(EXAMPLE / "budget.yaml"))


def test_unproven_z3_result_is_not_reported_as_a_conflict(monkeypatch):
    monkeypatch.setattr(Z3Check, "subset", lambda self, ids, deadline: "UNKNOWN")
    report = diagnose(load_problem(EXAMPLE / "budget.yaml"))
    assert (report["status"], report["proof"]) == ("unknown", "UNKNOWN")
    assert report["conflicts"][0]["proof"] == "UNKNOWN"
    assert "探索結果のみ・未証明" in render_markdown(report)


def test_minimize_uses_cores_and_keeps_the_original_order():
    conflict = {"b", "d"}
    calls = []

    def core(subset):
        calls.append(list(subset))
        return list(subset) if conflict <= set(subset) else None

    assert minimize(["a", "b", "c", "d", "e"], core) == ["b", "d"]

    def narrowing(subset):
        return [item for item in subset if item in conflict] if conflict <= set(subset) else None

    assert minimize(["a", "b", "c", "d", "e"], narrowing) == ["b", "d"]

    def undecided(subset):
        raise Undecided("time_limit")

    with pytest.raises(Undecided):
        minimize(["a"], undecided)


@pytest.mark.parametrize(("requirements", "message"), [
    ([bound("R1", "x", "<=", 1), bound("R1", "y", "<=", 1)], "duplicate requirement ID: R1"),
    ([bound("R1", "w", "<=", 1)], "R1: unknown variable w"),
    ([bound("R1", "x", "<=", 101)], "R1: value 101 is outside x"),
    ([bound("R1", "x", "<=", 10, "relaxable", relax={"limit": 5})], "relax.limit must be greater"),
    ([bound("R1", "x", ">=", 10, "relaxable", relax={"limit": 20})], "relax.limit must be less"),
    ([bound("R1", "x", "<=", 10, "relaxable", relax={"limit": 200})], "relax.limit 200 is outside x"),
    ([bound("R1", "x", "==", 10, "relaxable", relax={"limit": 20})], "relax applies only to a <= or >= bound"),
    ([bound("R1", "x", "<=", 10, remove_cost=5)], "a hard requirement has no relax or remove_cost"),
    ([bound("R1", "x", "<=", 10, "soft")], "a soft requirement needs remove_cost"),
    ([bound("R1", "x", "<=", 10, "unconfirmed", remove_cost=5)], "an unconfirmed requirement needs ledger_id"),
    ([bound("R1", "x", "<=", 10, "unconfirmed", ledger_id="H-001")], "needs relax or remove_cost"),
    ([{"id": "R1", "statement": "s", "class": "hard"}], "give exactly one of bound or relation"),
])
def test_invalid_requirements_are_rejected_with_their_id(requirements, message):
    with pytest.raises(ValueError, match=message):
        problem(requirements)


def test_products_that_can_exceed_the_solver_range_are_rejected():
    with pytest.raises(ValueError, match="R1: the expression can exceed 2\\^53"):
        problem([{"id": "R1", "statement": "s", "class": "hard",
                  "relation": {"left": [{"coef": 1, "vars": ["x", "y", "z"]}], "operator": "<=", "right": [{"coef": 1}]}}],
                [{"id": name, "unit": "件", "min": 0, "max": 2**21} for name in ("x", "y", "z")])


def test_values_and_total_costs_beyond_the_solver_range_are_rejected():
    with pytest.raises(ValueError, match="less than or equal to 1000000000000000"):
        problem([bound("R1", "x", "<=", 1)], [{"id": "x", "unit": "件", "min": 0, "max": 2**62}])
    with pytest.raises(ValueError, match="total cost of all permitted changes can exceed 2"):
        problem([bound("R1", "x", "<=", 0, "relaxable", relax={"limit": 10**9, "cost_per_unit": 10**9})],
                [{"id": "x", "unit": "件", "min": 0, "max": 10**9}])


def test_z3_helpers_never_alias_an_input_variable_named_like_them():
    collide = problem([
        bound("R1", "x", "<=", 10, "relaxable", relax={"limit": 50, "cost_per_unit": 1}),
        bound("R2", "x", ">=", 30),
        bound("R3", "slack_R1", "==", 0),
    ], [{"id": name, "unit": "件", "min": 0, "max": 100} for name in ("x", "slack_R1")])
    check = Z3Check(collide)
    deadline = time.monotonic() + 10
    assert check.check(check.cheaper_repair(21), deadline) == "SAT"
    assert check.check(check.cheaper_repair(20), deadline) == "UNSAT"
    report = diagnose(collide)
    assert (report["repair"]["status"], report["repair"]["cost"]) == ("optimal", 20)


def test_escalation_stays_decided_when_the_time_limit_stops_the_explanation(monkeypatch):
    import importlib

    module = importlib.import_module("kakudo.constraint_repair.diagnose")

    def stop(self, core):
        raise Undecided("time_limit")

    monkeypatch.setattr(module._Diagnosis, "hard_conflict", stop)
    report = diagnose(load_problem(EXAMPLE / "two-teams.yaml"), hard=["A", "B"])
    assert (report["status"], report["proof"], report["conflicts"]) == ("escalation_required", "UNSAT", [])
    assert report["limits"]["stopped"] == "time_limit"
    assert "特定できませんでした" in render_markdown(report)


def test_single_change_without_proven_minimum_is_marked_unproven(monkeypatch):
    import importlib
    from dataclasses import replace

    module = importlib.import_module("kakudo.constraint_repair.diagnose")
    original = module.cheapest_repair

    def unproven(*args, **kwargs):
        plan = original(*args, **kwargs)
        return replace(plan, optimal=False) if plan is not None and kwargs.get("only") else plan

    monkeypatch.setattr(module, "cheapest_repair", unproven)
    report = diagnose(load_problem(EXAMPLE / "budget.yaml"))
    assert [(row["to"], row["minimal_proof"]) for row in report["single_changes"]] == [(150000, "UNKNOWN")]
    assert "`R03` の必要値が最小であることは未証明です" in render_markdown(report)


def test_hard_override_must_name_an_existing_requirement():
    with pytest.raises(ValueError, match="unknown requirement: NOPE"):
        diagnose(load_problem(EXAMPLE / "budget.yaml"), hard=["NOPE"])


def test_ledger_references_are_checked(tmp_path):
    example = load_problem(EXAMPLE / "if-throughput.yaml")
    check_ledger(example, LEDGER)
    data = yaml.safe_load(LEDGER.read_text(encoding="utf-8"))
    data["entries"] = [entry for entry in data["entries"] if entry["id"] != "Q-001"]
    data["entries"][0]["status"] = "withdrawn"
    ledger = tmp_path / "ledger.yaml"
    ledger.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    with pytest.raises(ValueError, match="IF-003: an unconfirmed requirement must point at an active hypothesis"):
        check_ledger(example, ledger)
    data["entries"] = [entry for entry in data["entries"] if entry["id"] != "H-001"]
    ledger.write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")
    with pytest.raises(ValueError, match="IF-003: ledger entry H-001 does not exist"):
        check_ledger(example, ledger)


def test_cli_reports_input_errors_on_stderr(tmp_path):
    path = tmp_path / "broken.yaml"
    path.write_text("version: 1\ncost_unit: 円\nvariables: []\nrequirements: []\n", encoding="utf-8")
    result = run_cli(path)
    assert result.returncode == 1
    assert result.stdout == ""
    assert str(path) in result.stderr and "variables" in result.stderr


def test_cli_hard_option_and_json_are_deterministic():
    first = run_cli(EXAMPLE / "two-teams.yaml", "--hard", "B", "--format", "json")
    second = run_cli(EXAMPLE / "two-teams.yaml", "--hard", "B", "--format", "json")
    assert first.returncode == 0 and first.stdout == second.stdout
    report = json.loads(first.stdout)
    assert report["hard_overrides"] == ["B"]
    assert changes(report["repair"]) == [("A", "relax", 5, 1000000)]
