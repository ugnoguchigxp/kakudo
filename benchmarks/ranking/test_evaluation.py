import json
from pathlib import Path

import pytest

from decisions import DecisionsSnapshot, ReviewTimes, api_key, capture_decisions, evaluate_decisions, fixed_pairs, request_body, review_sheet
from evaluation import LocalSnapshot, evaluate_local, fixed_pool, load_suite
from kakudo.ledger import Ledger
from kakudo.mapping import ranking
from kakudo.mapping.models import Evidence, Field, SpecPair

ROOT = Path(__file__).parent


@pytest.fixture(scope="module")
def prepared():
    suite = load_suite()
    return suite, [fixed_pool(case) for case in suite.cases]


@pytest.fixture(scope="module")
def luna():
    return DecisionsSnapshot.model_validate_json((ROOT / "luna-snapshot.json").read_bytes())


def test_saved_ruri_scores_match_frozen_data_and_the_same_k(prepared):
    suite, pools = prepared
    snapshot = LocalSnapshot.model_validate_json((ROOT / "ruri-snapshot.json").read_bytes())
    result = evaluate_local(suite, pools, snapshot)
    assert len(pools) == 12 and len(fixed_pairs(pools)) == 60
    assert result["equivalent_pairs"] == 10 and result["top_k"] == 2
    assert {name: row["retained"] for name, row in result["methods"].items()} == {
        "lexical": 2, "embedding": 8, "reranked": 9,
    }
    assert all(len(ids) == 2 for row in result["cases"].values() for ids in row["top_k"].values())
    with pytest.raises(ValueError, match="different evaluation suite"):
        evaluate_local(suite, pools, snapshot.model_copy(update={"suite_digest": "wrong"}))


def test_cloud_payload_contains_only_approved_field_metadata(prepared):
    _, pools = prepared
    pairs = fixed_pairs(pools)
    payload = json.loads(request_body(pairs))
    assert payload["model"] == "gpt-6-luna"
    assert len(payload["questions"]) == len(pairs)
    for pair, question in zip(pairs, payload["questions"], strict=True):
        assert question["name"] == pair.name
        assert set(question) == {"type", "name", "choices", "instructions"}
        metadata = question["instructions"][1]["data"]
        for role, field in (("source", pair.source), ("target", pair.target)):
            assert metadata[role] == {"name": field.id, "description": field.description, "type": field.kind, "unit": field.unit}


def test_environment_alias_and_dotenv_precedence(tmp_path, monkeypatch):
    path = tmp_path / ".env"
    path.write_text('OPEN_AI_API_KEY="file-key"\n', encoding="utf-8")
    monkeypatch.setenv("OPENAI_API_KEY", "standard-key")
    monkeypatch.setenv("OPEN_AI_API_KEY", "alias-key")
    assert api_key(path) == "alias-key"
    monkeypatch.delenv("OPEN_AI_API_KEY")
    assert api_key(path) == "standard-key"
    monkeypatch.delenv("OPENAI_API_KEY")
    assert api_key(path) == "file-key"


def test_dotenv_connects_to_decisions_without_a_live_request(prepared, luna, tmp_path, monkeypatch):
    suite, pools = prepared
    for name in ("OPEN_AI_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    env_file = tmp_path / ".env"
    env_file.write_text('OPEN_AI_API_KEY="file-key"\n', encoding="utf-8")
    seen = []

    class MockAPI:
        status = 200

        def __init__(self, host, timeout):
            assert host == "api.openai.com" and timeout > 0

        def request(self, method, endpoint, body, headers):
            seen.append((method, endpoint))
            assert headers["Authorization"] == "Bearer file-key"
            assert json.loads(body)["model"] == "gpt-6-luna"

        def getresponse(self):
            return self

        def read(self):
            return json.dumps({"model": luna.revision, "answers": [answer.model_dump(mode="json") for answer in luna.answers],
                               "usage": {"input_tokens": luna.input_tokens}}).encode()

        def close(self):
            pass

    monkeypatch.setattr("decisions.http.client.HTTPSConnection", MockAPI)
    result = capture_decisions(suite, pools, env_file)
    assert seen == [("POST", "/v1/decisions")]
    assert result.answers == luna.answers


def test_live_snapshot_replays_and_proposals_stay_unconfirmed(prepared, luna):
    suite, pools = prepared
    result = evaluate_decisions(suite, pools, luna)
    assert result["fixed_pairs"] == 60 and result["without_decisions"]["review_rate"] == 1
    assert result["with_decisions"]["mistaken_confirmations_if_used"] == []
    assert result["with_decisions"]["missed_candidates_if_used"] == []
    assert result["with_decisions"]["review_rate_if_used"] == .15
    assert result["with_decisions"]["review_rate_before_human_approval"] == 1
    assert result["passes_quality_threshold"] and not result["eligible_for_integration"]
    entries = Ledger.model_validate_json(json.dumps(result["proposed_ledger"])).entries
    assert len(entries) == 60
    assert all(entry.kind == "question" and entry.generated_by == "OpenAI Decisions gpt-6-luna" for entry in entries)


def test_any_false_confirmed_pair_blocks_integration_even_with_timing(prepared, luna):
    suite, pools = prepared
    pairs = fixed_pairs(pools)
    actual = evaluate_decisions(suite, pools, luna)
    timings = ReviewTimes(decisions_digest=actual["decisions_digest"], without_seconds=100, with_seconds=50)
    assert evaluate_decisions(suite, pools, luna, timings)["eligible_for_integration"]
    index = next(index for index, pair in enumerate(pairs) if pair.truth == "different")
    error = luna.answers[:]
    error[index] = error[index].model_copy(update={"choice": "equivalent"})
    corrupted = luna.model_copy(update={"answers": error})
    with pytest.raises(ValueError, match="another Decisions snapshot"):
        evaluate_decisions(suite, pools, corrupted, timings)
    result = evaluate_decisions(suite, pools, corrupted)
    timings = timings.model_copy(update={"decisions_digest": result["decisions_digest"]})
    assert not evaluate_decisions(suite, pools, corrupted, timings)["eligible_for_integration"]
    assert len(result["with_decisions"]["mistaken_confirmations_if_used"]) == 1


def test_suggestions_filter_incompatible_references_and_require_review(monkeypatch):
    class MockRuri:
        libraries = {}

        def score(self, groups):
            assert [(target.id, [source.id for source in candidates]) for target, candidates in groups] == [
                ("destination", ["address"]),
            ]
            return [{"address": 1234}], [{"address": .6}]

    monkeypatch.setattr(ranking, "Ruri", MockRuri)
    spec = SpecPair(id="test", evidence=Evidence(document="synthetic", location="/"),
                    source=[Field(id="address", kind="string"), Field(id="quantity", kind="integer")],
                    target=[Field(id="destination", kind="string")])
    result = ranking.suggest_references(spec)
    assert result["suggestions"] == [
        {"target": "destination", "source": "address", "status": "needs_review",
         "embedding_score": 1234, "reranker_score": .6},
    ]



def test_holdout_replays_independently_of_original_suite(prepared):
    suite = load_suite(ROOT / "holdout.json")
    pools = [fixed_pool(case) for case in suite.cases]
    snapshot = LocalSnapshot.model_validate_json((ROOT / "holdout-ruri-snapshot.json").read_bytes())
    result = evaluate_local(suite, pools, snapshot)
    assert {case.id for case in suite.cases}.isdisjoint(case.id for case in prepared[0].cases)
    assert (result["fixed_pairs"], result["equivalent_pairs"]) == (30, 5)
    assert {name: row["retained"] for name, row in result["methods"].items()} == {
        "lexical": 1, "embedding": 2, "reranked": 5,
    }
    with pytest.raises(ValueError, match="different evaluation suite"):
        evaluate_local(*prepared, snapshot)


def test_review_sheets_use_the_same_pairs_and_blind_reference_answers(prepared, luna):
    unaided = review_sheet(*prepared, luna, assisted=False)
    assisted = review_sheet(*prepared, luna, assisted=True)
    assert unaided["decisions_digest"] == assisted["decisions_digest"]
    assert len(unaided["pairs"]) == len(assisted["pairs"]) == 60
    for baseline, suggestion in zip(unaided["pairs"], assisted["pairs"], strict=True):
        assert set(baseline) == {"id", "target", "source"}
        assert suggestion.pop("suggestion") in {"equivalent", "different", "insufficient", "refusal"}
        assert suggestion == baseline
