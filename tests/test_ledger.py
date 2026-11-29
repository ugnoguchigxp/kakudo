from decimal import Decimal

import pytest
from pydantic import ValidationError
from yaml.constructor import ConstructorError

from kakudo.ledger import Ledger, load_ledger


def entry(id_: str, kind: str, **details) -> dict:
    return {
        "id": id_,
        "kind": kind,
        "author": "設計担当",
        "recorded_on": "2026-11-29",
        "statement": "合成データの台帳項目",
        **details,
    }


def estimate(id_: str, **details) -> dict:
    values = {"basis": "聞き取り", "low": 2, "typical": 3, "high": 4, "unit": "分/件", **details}
    return entry(id_, "estimate", **values)


def fact(id_: str, **details) -> dict:
    return entry(id_, "fact", evidence=[{"document": "計時記録", "location": "第1回"}], **details)


def ledger(*entries: dict) -> Ledger:
    return Ledger.model_validate({"entries": entries})


@pytest.mark.parametrize("field", ["depends_on", "replaces", "supports"])
def test_reference_requires_an_existing_entry(field):
    with pytest.raises(ValidationError, match="D-001: unknown entry ID F-999"):
        ledger(entry("D-001", "decision", **{field: ["F-999"]}))


def test_entry_ids_are_unique_and_match_the_kind():
    with pytest.raises(ValidationError, match="duplicate entry ID: D-001"):
        ledger(entry("D-001", "decision"), entry("D-001", "decision"))

    with pytest.raises(ValidationError, match="F-001: decision IDs must start with D-"):
        ledger(entry("F-001", "decision"))


def test_dependency_cycles_are_rejected():
    with pytest.raises(ValidationError, match=r"dependency cycle: .*D-001.*D-002|dependency cycle: .*D-002.*D-001"):
        ledger(
            entry("D-001", "decision", depends_on=["D-002"]),
            entry("D-002", "decision", depends_on=["D-001"]),
        )


def test_replacement_cycles_are_rejected():
    with pytest.raises(ValidationError, match="replacement cycle"):
        ledger(
            entry("D-001", "decision", status="replaced", replaces=["D-002"]),
            entry("D-002", "decision", status="replaced", replaces=["D-001"]),
        )


@pytest.mark.parametrize("status, with_successor", [("active", True), ("withdrawn", True), ("replaced", False)])
def test_replacement_link_and_status_must_agree(status, with_successor):
    entries = [estimate("E-001", status=status)]
    if with_successor:
        entries.append(fact("F-001", replaces=["E-001"]))
    with pytest.raises(ValidationError, match="E-001: replaced status and incoming replaces reference must agree"):
        ledger(*entries)


def test_an_entry_cannot_have_two_successors():
    with pytest.raises(ValidationError, match="E-001: multiple replacements"):
        ledger(
            estimate("E-001", status="replaced"),
            fact("F-001", replaces=["E-001"]),
            fact("F-002", replaces=["E-001"]),
        )


def test_only_another_decision_can_replace_a_decision():
    with pytest.raises(ValidationError, match="only a decision can replace decision D-001"):
        ledger(entry("D-001", "decision", status="replaced"), fact("F-001", replaces=["D-001"]))


@pytest.mark.parametrize("values", [{"low": 4, "high": 6}, {"typical": 5}])
def test_estimate_range_must_contain_the_typical_value(values):
    with pytest.raises(ValidationError, match="expected low <= typical <= high"):
        ledger(estimate("E-001", **values))


def test_estimate_keeps_decimal_values():
    result = ledger(estimate("E-001", typical="2.1234567890123456789"))
    assert result.entries[0].typical == Decimal("2.1234567890123456789")


def test_active_hypotheses_include_unknown_other():
    hypothesis = entry("H-001", "hypothesis")
    unknown_other = entry("H-002", "hypothesis", unknown_other=True)

    with pytest.raises(ValidationError, match="unknown_other: true"):
        ledger(hypothesis, {**unknown_other, "status": "withdrawn"})

    assert len(ledger(hypothesis, unknown_other).entries) == 2


def test_model_suggestion_stays_a_question_until_replaced_by_recorded_evidence():
    question = entry(
        "Q-001", "question", contact="出荷責任者", question="マスタ住所を使ってよいか。",
        fallback="試作に限る。", generated_by="合成モデル v1",
    )
    assert ledger(question).entries[0].generated_by == "合成モデル v1"

    with pytest.raises(ValidationError, match="fallback"):
        ledger({key: value for key, value in question.items() if key != "fallback"})

    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        ledger(fact("F-001", generated_by="合成モデル v1"))

    confirmed = ledger({**question, "status": "replaced"}, fact("F-001", replaces=["Q-001"]))
    assert confirmed.entries[0].status == "replaced"


def test_loader_reports_duplicate_yaml_keys(tmp_path):
    path = tmp_path / "ledger.yaml"
    path.write_text("entries: []\nentries: []\n", encoding="utf-8")

    with pytest.raises(ConstructorError, match="duplicate YAML key: entries"):
        load_ledger(path)


def test_constraint_references_are_checked():
    candidate = entry("M-001", "candidate", input_fields=["in.address"], output_fields=["out.address"])
    rule = {"type": "dependency", "candidate_id": "M-001", "required_candidate_id": "M-002"}

    with pytest.raises(ValidationError, match="C-001: unknown entry ID M-002"):
        ledger(candidate, entry("C-001", "constraint", rule=rule))

    with pytest.raises(ValidationError, match="constraint requires distinct candidate IDs"):
        ledger(candidate, entry("C-001", "constraint", rule={**rule, "required_candidate_id": "M-001"}))

    with pytest.raises(ValidationError, match="required_candidate_id"):
        ledger(candidate, entry("C-001", "constraint", rule={**rule, "required_candidate_id": "C-001"}))


@pytest.mark.parametrize("capacity", [-1, True, "2"])
def test_input_capacity_requires_a_nonnegative_integer(capacity):
    with pytest.raises(ValidationError, match="input_capacity.capacity"):
        ledger(entry("C-001", "constraint", rule={"type": "input_capacity", "input_field": "x", "capacity": capacity}))


def test_reassessment_has_a_shortest_path_per_replaced_estimate():
    entries = [
        estimate("E-001", status="replaced"),
        estimate("E-002", status="replaced"),
        fact("F-001", replaces=["E-001", "E-002"]),
        entry("O-001", "objective", depends_on=["E-001", "E-002"]),
        entry("O-002", "objective", depends_on=["E-001", "E-002"]),
        entry("D-001", "decision", depends_on=["O-002", "O-001", "E-001"]),
        entry("D-002", "decision", supports=["E-001"]),
    ]
    reviews = ledger(*entries).reassessments()

    assert [item.decision_id for item in reviews] == ["D-001"]
    assert [reason.estimate_id for reason in reviews[0].reasons] == ["E-001", "E-002"]
    assert [reason.dependency_path for reason in reviews[0].reasons] == [
        ("D-001", "E-001"),
        ("D-001", "O-001", "E-002"),
    ]
    assert ledger(*reversed(entries)).reassessments() == reviews
