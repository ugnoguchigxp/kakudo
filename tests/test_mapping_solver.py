import pytest

from kakudo.mapping import solver
from kakudo.mapping.models import Evidence, Experiment, Expression, Field, RecordGroup, SpecPair, Template
from kakudo.mapping.problem import build_problem, validate_selection
from kakudo.mapping.verification import check_selection, verify

BASIS = Evidence(document="合成仕様", location="/", ledger_id="F-001")


def mapping_problem(experiment=None, *, templates=True):
    choices = [
        Template(id="best", outputs={"primary": Expression(op="ref", field="a")}, evidence=BASIS),
        Template(id="low", outputs={"primary": Expression(op="ref", field="b")}, evidence=BASIS, loss=10),
        Template(id="extra", outputs={"secondary": Expression(op="ref", field="a")}, evidence=BASIS),
    ]
    spec = SpecPair(
        id="mapping", evidence=BASIS,
        source=[Field(id="a", kind="string"), Field(id="b", kind="string")],
        target=[Field(id="primary", kind="string"), Field(id="secondary", kind="string", required=False)],
        templates=choices if templates else [],
    )
    return build_problem(spec, Experiment() if experiment is None else experiment)


def test_z3_finds_a_strict_improvement_over_a_feasible_low_scoring_solution():
    problem = mapping_problem()
    proof = verify(problem, ["template:low"])
    assert proof.status == "SAT"
    assert proof.query == "strict_improvement"
    assert proof.score == 90
    assert proof.witness_score > proof.score
    assert validate_selection(problem, proof.witness)[0] == proof.witness_score
    assert proof.lower_bound == proof.witness_score
    assert proof.upper_bound >= proof.lower_bound


def test_verifier_rejects_tampered_scores_even_for_unselected_candidates():
    problem = mapping_problem()
    next(candidate for candidate in problem.candidates if candidate.id == "template:best").score = -100

    with pytest.raises(ValueError, match="template:best: saved candidate metadata"):
        verify(problem, ["template:low"])


@pytest.mark.parametrize("experiment, selection, error", [
    (Experiment(), [], "missing required output"),
    (Experiment(), ["template:best", "template:low"], "multiple producers"),
    (Experiment(capacities={"a": 1}), ["template:best", "template:extra"], "capacity exceeded"),
    (Experiment(requires={"template:low": ["template:extra"]}), ["template:low"], "missing dependencies"),
    (Experiment(excludes=[("template:low", "template:extra")]),
     ["template:low", "template:extra"], "mutually exclusive"),
])
def test_z3_independently_rejects_constraint_violations(experiment, selection, error):
    problem = mapping_problem(experiment)
    assert check_selection(problem, selection) == "UNSAT"
    with pytest.raises(ValueError, match=error):
        verify(problem, selection)


def test_search_and_verification_enforce_constraints_together():
    problem = mapping_problem(Experiment(
        capacities={"a": 1},
        requires={"template:low": ["template:extra"]},
        excludes=[("template:best", "template:extra")],
    ))
    result = solver.solve(problem)
    assert result.selection == ["template:extra", "template:low"]
    assert result.status == "optimal"
    assert result.score == 190
    assert result.proof.status == "UNSAT"
    assert check_selection(problem, result.selection) == "SAT"


def test_no_solution_and_timeout_have_distinct_statuses():
    infeasible = solver.solve(mapping_problem(templates=False))
    assert (infeasible.status, infeasible.search_status, infeasible.selection) == ("infeasible", "infeasible", None)
    assert (infeasible.proof.query, infeasible.proof.status) == ("feasibility", "UNSAT")

    timed_out = solver.solve(mapping_problem(Experiment(search_ms=0, verify_ms=0)))
    assert (timed_out.status, timed_out.search_status, timed_out.selection) == ("unknown", "unknown", None)
    assert (timed_out.proof.status, timed_out.proof.reason) == ("UNKNOWN", "time_limit")

    unverified = solver.solve(mapping_problem(Experiment(verify_ms=0)))
    assert unverified.search_status == "optimal"
    assert unverified.status == "feasible"
    assert unverified.score == 200
    assert unverified.proof.status == "UNKNOWN"


def test_optimum_can_be_verified_with_many_tied_candidates():
    target = [Field(id=f"output_{i}", kind="string") for i in range(25)]
    source = [Field(id=f"input_{i}_{choice}", kind="string") for i in range(25) for choice in range(3)]
    templates = [
        Template(id=f"map_{i}_{choice}", evidence=BASIS,
                 outputs={field.id: Expression(op="ref", field=source[i * 3 + choice].id)})
        for i, field in enumerate(target) for choice in range(3)
    ]
    spec = SpecPair(id="tied_candidates", evidence=BASIS, source=source, target=target, templates=templates)

    result = solver.solve(build_problem(spec, Experiment()))
    assert result.status == "optimal" and result.proof.status == "UNSAT"
    assert result.proof.lower_bound == result.proof.upper_bound == 2500


def test_feasible_search_can_return_a_solution_with_an_improvement_witness(monkeypatch):
    monkeypatch.setattr(solver, "search", lambda _: solver.SearchResult("feasible", ["template:low"]))
    result = solver.solve(mapping_problem())
    assert result.status == "feasible"
    assert result.selection == ["template:low"]
    assert result.score == 90
    assert result.proof.status == "SAT"


def test_optimal_claim_contradicted_by_z3_is_reported(monkeypatch):
    monkeypatch.setattr(solver, "search", lambda _: solver.SearchResult("optimal", ["template:low"]))
    with pytest.raises(solver.SolverInconsistency, match="strict_improvement") as raised:
        solver.solve(mapping_problem())
    assert raised.value.search_status == "optimal"
    assert raised.value.proof.witness_score > 90


def test_search_timeout_retains_the_z3_witness_in_the_proof():
    problem = mapping_problem(Experiment(search_ms=0))
    result = solver.solve(problem)
    assert (result.status, result.search_status, result.selection) == ("unknown", "unknown", None)
    assert result.mapping == {} and result.score is None
    assert (result.proof.query, result.proof.status) == ("feasibility", "SAT")
    assert result.proof.selection is None
    assert validate_selection(problem, result.proof.witness)[0] == result.proof.witness_score


def test_z3_can_prove_infeasibility_after_search_times_out():
    result = solver.solve(mapping_problem(Experiment(search_ms=0), templates=False))
    assert (result.status, result.search_status, result.selection) == ("infeasible", "unknown", None)
    assert (result.proof.query, result.proof.status) == ("feasibility", "UNSAT")


def test_infeasible_claim_contradicted_by_z3_is_reported(monkeypatch):
    monkeypatch.setattr(solver, "search", lambda _: solver.SearchResult("infeasible"))
    with pytest.raises(solver.SolverInconsistency, match="feasibility") as raised:
        solver.solve(mapping_problem())
    assert raised.value.search_status == "infeasible"
    assert raised.value.proof.selection is None
    assert raised.value.proof.witness


def test_unconfirmed_candidate_keeps_ledger_ids_and_makes_the_solution_partial():
    question = Evidence(document="合成用語集", location="/destination", certainty="unknown", ledger_id="Q-001")
    spec = SpecPair(
        id="shipment", evidence=BASIS,
        source=[Field(id="registered_address", kind="string"), Field(id="party_id", kind="integer")],
        target=[Field(id="destination", kind="string", evidence=question)],
        templates=[
            Template(id="master", ledger_id="M-001", evidence=BASIS,
                     outputs={"destination": Expression(op="ref", field="registered_address")}),
            Template(id="invalid", ledger_id="M-002", evidence=BASIS,
                     outputs={"destination": Expression(op="ref", field="party_id")}),
        ],
    )
    problem = build_problem(spec, Experiment())
    candidate, = problem.candidates
    assert candidate.id == "template:master"
    assert candidate.ledger_id == "M-001"
    assert candidate.ledger_ids == ("F-001", "M-001", "Q-001")
    assert candidate.unconfirmed_evidence == (question,)
    assert [(item.code, item.subject, item.ledger_ids) for item in problem.diagnostics] == [
        ("candidate_rejected", "template:invalid", ("F-001", "M-002", "Q-001")),
        ("meaning_unconfirmed", "template:master", ("F-001", "M-001", "Q-001")),
    ]
    result = solver.solve(problem)
    assert result.status == "optimal"
    assert result.partial is True
    assert result.unconfirmed_evidence == (question,)


def test_unconfirmed_repeat_source_is_cited_when_output_depends_on_its_cardinality():
    question = Evidence(document="合成出荷仕様", location="/count", certainty="unknown", ledger_id="Q-001")
    spec = SpecPair(
        id="shipment", evidence=BASIS,
        source=[Field(id="count", kind="integer", minimum=0, maximum=2, evidence=question), Field(id="code", kind="string")],
        target=[Field(id="rows.code", group="rows", kind="string")],
        groups=[RecordGroup(id="rows", direction="target", repeat_from="count", maximum=2)],
        templates=[Template(id="copy", outputs={"rows.code": Expression(op="ref", field="code")}, evidence=BASIS)],
    )
    problem = build_problem(spec, Experiment())
    assert problem.candidates[0].unconfirmed_evidence == (question,)
    assert solver.solve(problem).partial is True

    with pytest.raises(ValueError, match="rows: repeat rule or repeat source is unconfirmed"):
        build_problem(spec, Experiment(), include_unconfirmed=False)
    assumed = build_problem(spec, Experiment(assume_fields=["source:count"]), include_unconfirmed=False)
    assert solver.solve(assumed).unconfirmed_evidence == (question,)


@pytest.mark.parametrize("include_unconfirmed, assumed, accepts_total", [
    (False, [], False),
    (False, ["source:lines.quantity"], True),
    (True, [], True),
])
def test_nested_candidate_scopes_respect_input_evidence(include_unconfirmed, assumed, accepts_total):
    question = Evidence(document="合成仕様", location="/lines/quantity", certainty="unknown", ledger_id="Q-001")
    spec = SpecPair(
        id="nested_records", evidence=BASIS,
        groups=[RecordGroup(id="orders"), RecordGroup(id="lines", parent="orders", maximum=2),
                RecordGroup(id="other", parent="orders")],
        source=[Field(id="offset", kind="integer"), Field(id="orders.amount", group="orders", kind="integer"),
                Field(id="lines.quantity", group="lines", kind="integer", evidence=question),
                Field(id="other.amount", group="other", kind="integer")],
        target=[Field(id="root", kind="integer"), Field(id="lines.value", group="lines", kind="integer"),
                Field(id="orders.total", group="orders", kind="integer", required=False)],
        templates=[
            Template(id="ancestors", evidence=BASIS, outputs={"lines.value": Expression(op="add", args=[
                Expression(op="ref", field="offset"), Expression(op="ref", field="orders.amount"),
            ])}),
            Template(id="copy", evidence=BASIS, outputs={"root": Expression(op="ref", field="offset")}),
            Template(id="child_at_root", evidence=BASIS,
                     outputs={"root": Expression(op="ref", field="orders.amount")}),
            Template(id="sibling", evidence=BASIS,
                     outputs={"lines.value": Expression(op="ref", field="other.amount")}),
            Template(id="total", evidence=BASIS, outputs={"orders.total": Expression(
                op="sum", group="lines", kind="integer", args=[Expression(op="ref", field="lines.quantity")],
            )}),
        ],
    )

    problem = build_problem(spec, Experiment(assume_fields=assumed), include_unconfirmed=include_unconfirmed)
    expected = ["template:ancestors", "template:copy"]
    rejected = {
        "template:child_at_root": "root: unknown_or_inaccessible_field: orders.amount",
        "template:sibling": "lines.value: unknown_or_inaccessible_field: other.amount",
    }
    if accepts_total:
        expected.append("template:total")
    else:
        rejected["template:total"] = "orders.total: unknown_or_inaccessible_field: lines.quantity"
    assert {item.subject: item.detail for item in problem.diagnostics if item.code == "candidate_rejected"} == rejected

    result = solver.solve(problem)
    assert result.selection == expected
    assert result.proof.status == "UNSAT"
    assert result.unconfirmed_evidence == ((question,) if accepts_total else ())
