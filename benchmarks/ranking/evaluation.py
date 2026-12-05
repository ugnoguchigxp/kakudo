"""Replay stage-five evaluations over a hand-written synthetic suite."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field as Limit, model_validator

from kakudo.mapping.jsonio import load_json
from kakudo.mapping.models import Contract, Evidence, Experiment, Field, Kind, Name, SpecPair, Unit, unique
from kakudo.mapping.problem import build_problem, digest
from kakudo.mapping.ranking import (
    EMBEDDING_MODEL, EMBEDDING_REVISION, RERANKER_MODEL, RERANKER_REVISION, SHORTLIST_K, TOP_K, Ruri, descending,
)

SUITE_PATH = Path(__file__).with_name("suite.json")
Truth = Literal["equivalent", "different", "insufficient"]
FiniteScore = Annotated[float, Limit(allow_inf_nan=False)]
Affinity = Annotated[int, Limit(ge=-10000, le=10000)]


class Item(Contract):
    id: Name
    description: Annotated[str, Limit(min_length=1)]
    aliases: list[str] = Limit(default_factory=list)


class Source(Item):
    truth: Truth


class Case(Contract):
    id: Name
    kind: Kind
    unit: Unit | None = None
    target: Item
    sources: Annotated[list[Source], Limit(min_length=SHORTLIST_K)]

    def spec(self) -> SpecPair:
        def field(item: Item) -> Field:
            return Field(id=item.id, description=item.description, aliases=item.aliases, kind=self.kind, unit=self.unit)

        return SpecPair(id=self.id, evidence=Evidence(document="synthetic ranking suite", location=self.id),
                        source=[field(item) for item in self.sources], target=[field(self.target)])


class Suite(Contract):
    schema_version: Literal[1]
    cases: list[Case]

    @model_validator(mode="after")
    def validate_cases(self) -> Suite:
        unique([case.id for case in self.cases], "case IDs")
        for case in self.cases:
            unique([item.id for item in case.sources], f"{case.id} source IDs")
        if not any(item.truth == "equivalent" for case in self.cases for item in case.sources):
            raise ValueError("suite has no equivalent pairs to measure recall")
        return self


class LocalSnapshot(Contract):
    schema_version: Literal[1] = 1
    suite_digest: str
    recorded_on: date
    embedding_model: Literal[EMBEDDING_MODEL] = EMBEDDING_MODEL
    embedding_revision: Literal[EMBEDDING_REVISION] = EMBEDDING_REVISION
    reranker_model: Literal[RERANKER_MODEL] = RERANKER_MODEL
    reranker_revision: Literal[RERANKER_REVISION] = RERANKER_REVISION
    top_k: Literal[TOP_K] = TOP_K
    shortlist_k: Literal[SHORTLIST_K] = SHORTLIST_K
    encoding: Literal["field-text-v1"] = "field-text-v1"
    libraries: dict[str, str]
    embedding: dict[str, dict[str, Affinity]]
    reranker: dict[str, dict[str, FiniteScore]]


@dataclass(frozen=True)
class FixedPool:
    case: Case
    target: Field
    candidates: list[Field]
    problem_id: str
    lexical: list[str]


def load_suite(path: Path = SUITE_PATH) -> Suite:
    return Suite.model_validate(load_json(path))


def recorded_date() -> date:
    return datetime.now(timezone.utc).date()


def suite_digest(suite: Suite) -> str:
    return digest(suite.model_dump(mode="json"))


def fixed_pool(case: Case) -> FixedPool:
    spec = case.spec()
    compatible = build_problem(spec, Experiment(reference_pool="compatible"), generate_references=True)
    sources = {field.id: field for field in spec.source}
    candidates = sorted(item.inputs[0] for item in compatible.candidates)
    if any(item.truth == "equivalent" and item.id not in candidates for item in case.sources):
        raise ValueError(f"{case.id}: an equivalent pair failed the fixed constraints")
    lexical = build_problem(spec, Experiment(candidate_limit_per_output=TOP_K), generate_references=True)
    if len(candidates) < SHORTLIST_K or len(lexical.candidates) != TOP_K:
        raise ValueError(f"{case.id}: insufficient candidates for an equal-depth comparison")
    return FixedPool(case, spec.target[0], [sources[id_] for id_ in candidates], compatible.id,
                     [item.inputs[0] for item in lexical.candidates])


def pool_digest(pools: list[FixedPool]) -> str:
    return digest({pool.case.id: pool.problem_id for pool in pools})


def capture_local(suite: Suite, pools: list[FixedPool]) -> LocalSnapshot:
    ruri = Ruri()
    groups = [(pool.target, pool.candidates) for pool in pools]
    affinities, reranked = ruri.score(groups)
    ids = [pool.case.id for pool in pools]
    return LocalSnapshot(suite_digest=suite_digest(suite), recorded_on=recorded_date(), libraries=ruri.libraries,
                         embedding=dict(zip(ids, affinities, strict=True)),
                         reranker=dict(zip(ids, reranked, strict=True)))


def evaluate_local(suite: Suite, pools: list[FixedPool], snapshot: LocalSnapshot) -> dict:
    ids = {pool.case.id for pool in pools}
    if snapshot.suite_digest != suite_digest(suite) or snapshot.embedding.keys() != ids or snapshot.reranker.keys() != ids:
        raise ValueError("ranking scores are for a different evaluation suite")
    methods = ("lexical", "embedding", "reranked")
    counts = dict.fromkeys(methods, 0)
    total = 0
    cases = {}
    for pool in pools:
        id_ = pool.case.id
        scores = snapshot.embedding[id_]
        reranked = snapshot.reranker[id_]
        if scores.keys() != {field.id for field in pool.candidates} or reranked.keys() != set(descending(scores, SHORTLIST_K)):
            raise ValueError(f"{id_}: saved models do not cover the fixed candidates and shortlist")
        correct = {item.id for item in pool.case.sources if item.truth == "equivalent"}
        ranking = {"lexical": pool.lexical, "embedding": descending(scores, TOP_K), "reranked": descending(reranked, TOP_K)}
        hits = {method: len(correct.intersection(ranking[method])) for method in methods}
        total += len(correct)
        for method in methods:
            counts[method] += hits[method]
        cases[id_] = {"equivalent": sorted(correct), "top_k": ranking, "retained": hits}

    return {"top_k": TOP_K, "shortlist_k": SHORTLIST_K, "cases": cases, "equivalent_pairs": total,
            "fixed_pairs": sum(len(pool.candidates) for pool in pools), "suite_digest": snapshot.suite_digest,
            "methods": {method: {"retained": counts[method], "recall": counts[method] / total,
                                 "meets_lexical_baseline": counts[method] >= counts["lexical"]} for method in methods}}
