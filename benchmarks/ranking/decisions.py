"""Capture and evaluate Decisions suggestions on the fixed synthetic pairs."""

from __future__ import annotations

import http.client
import json
import os
import time
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field as Limit, TypeAdapter

from evaluation import FixedPool, Suite, Truth, pool_digest, recorded_date, suite_digest
from kakudo.ledger import Ledger, Question
from kakudo.mapping.models import Contract, Field
from kakudo.mapping.problem import digest

MODEL = "gpt-6-luna"
API_KEY_NAMES = ("OPEN_AI_API_KEY", "OPENAI_API_KEY")
MAX_REQUEST_BYTES = 64 * 1024
Probability = Annotated[float, Limit(ge=0, le=1, allow_inf_nan=False)]
Elapsed = Annotated[float, Limit(ge=0, allow_inf_nan=False)]
OPTIONS = (
    ("equivalent", "項目が同じ意味を持ち、そのまま対応付けられる"),
    ("different", "対象・条件・単位・時点などに明確な違いがある"),
    ("insufficient", "説明だけでは同じ意味と確認できない"),
)


class ChoiceProbability(Contract):
    value: Truth
    probability: Probability


class ChoiceAnswer(Contract):
    name: str
    type: Literal["choice"]
    choice: Truth
    confidence: Probability
    probabilities: list[ChoiceProbability]


class Refusal(Contract):
    name: str
    type: Literal["refusal"]


Answer = Annotated[ChoiceAnswer | Refusal, Limit(discriminator="type")]


class DecisionsSnapshot(Contract):
    schema_version: Literal[1] = 1
    suite_digest: str
    fixed_pool_digest: str
    recorded_on: date
    model: Literal[MODEL] = MODEL
    revision: Annotated[str, Limit(min_length=1)]
    api_seconds: Elapsed
    input_tokens: Annotated[int, Limit(ge=0)]
    answers: list[Answer]


class ReviewTimes(Contract):
    decisions_digest: str
    without_seconds: Elapsed
    with_seconds: Elapsed


@dataclass(frozen=True)
class Pair:
    name: str
    case_id: str
    target: Field
    source: Field
    truth: Truth


def fixed_pairs(pools: list[FixedPool]) -> list[Pair]:
    pairs = []
    for pool in pools:
        truth = {item.id: item.truth for item in pool.case.sources}
        for source in pool.candidates:
            pairs.append(Pair(f"pair-{len(pairs) + 1:03d}", pool.case.id, pool.target, source, truth[source.id]))
    return pairs


def api_key(env_file: Path) -> str:
    for name in API_KEY_NAMES:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    if env_file.is_file():
        try:
            from dotenv import dotenv_values
        except ImportError as error:
            raise ValueError("install the decisions-eval extra to read the .env file") from error
        settings = dotenv_values(env_file, interpolate=False, verbose=False)
        for name in API_KEY_NAMES:
            value = (settings.get(name) or "").strip()
            if value:
                return value
    raise ValueError("set OPEN_AI_API_KEY or OPENAI_API_KEY in the environment or .env file")


def _metadata(field: Field) -> dict:
    return {"name": field.id, "description": field.description, "type": field.kind, "unit": field.unit}


def request_body(pairs: list[Pair]) -> bytes:
    payload = {
        "model": MODEL,
        "input": "合成のインターフェース項目対を、各質問にある記述だけで照合してください。",
        "questions": [{
            "type": "choice", "name": pair.name,
            "choices": [{"value": option, "description": description} for option, description in OPTIONS],
            "instructions": [
                {"type": "input_text", "text": (
                    "二つの項目が、対象、時点、範囲、形式、単位まで同じで、仮定を加えずに転記できるか判定してください。"
                    "名前の一致だけでは同等としません。明確な差は different、判断に必要な記述の欠落は insufficient です。"
                )},
                {"type": "input_json", "data": {"source": _metadata(pair.source), "target": _metadata(pair.target)}},
            ],
        } for pair in pairs],
    }
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if not 1 <= len(pairs) <= 400 or len(body) > MAX_REQUEST_BYTES:
        raise ValueError("the synthetic evaluation does not fit the authorized single request")
    return body


def capture_decisions(suite: Suite, pools: list[FixedPool], env_file: Path) -> DecisionsSnapshot:
    body = request_body(fixed_pairs(pools))
    connection = http.client.HTTPSConnection("api.openai.com", timeout=90)
    started = time.monotonic()
    try:
        connection.request("POST", "/v1/decisions", body=body, headers={
            "Authorization": f"Bearer {api_key(env_file)}", "Content-Type": "application/json",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"Decisions API returned HTTP {response.status}")
        value = json.loads(response.read())
    finally:
        connection.close()
    if not isinstance(value, dict) or not isinstance(value.get("usage"), dict):
        raise ValueError("Decisions API returned an invalid response")
    answers = TypeAdapter(list[Answer]).validate_python(value.get("answers"))
    snapshot = DecisionsSnapshot(
        suite_digest=suite_digest(suite), fixed_pool_digest=pool_digest(pools), recorded_on=recorded_date(),
        revision=value.get("model"), api_seconds=time.monotonic() - started,
        input_tokens=value["usage"].get("input_tokens"), answers=answers,
    )
    _matched_answers(suite, pools, snapshot)
    return snapshot


def _matched_answers(suite: Suite, pools: list[FixedPool], snapshot: DecisionsSnapshot) -> list[tuple[Pair, Answer]]:
    if snapshot.suite_digest != suite_digest(suite) or snapshot.fixed_pool_digest != pool_digest(pools):
        raise ValueError("Decisions answers do not match the frozen suite and constraints")
    pairs = fixed_pairs(pools)
    if [answer.name for answer in snapshot.answers] != [pair.name for pair in pairs]:
        raise ValueError("Decisions response does not match the fixed pair order")
    return list(zip(pairs, snapshot.answers, strict=True))


def review_sheet(suite: Suite, pools: list[FixedPool], snapshot: DecisionsSnapshot, *, assisted: bool) -> dict:
    questions = []
    for pair, answer in _matched_answers(suite, pools, snapshot):
        row = {"id": pair.name, "target": _metadata(pair.target), "source": _metadata(pair.source)}
        if assisted:
            row["suggestion"] = answer.choice if isinstance(answer, ChoiceAnswer) else "refusal"
        questions.append(row)
    return {"condition": "assisted" if assisted else "unaided",
            "decisions_digest": digest(snapshot.model_dump(mode="json")),
            "options": dict(OPTIONS), "pairs": questions}


def evaluate_decisions(suite: Suite, pools: list[FixedPool], snapshot: DecisionsSnapshot,
                       times: ReviewTimes | None = None) -> dict:
    matched = _matched_answers(suite, pools, snapshot)
    response_digest = digest(snapshot.model_dump(mode="json"))
    if times is not None and times.decisions_digest != response_digest:
        raise ValueError("human review times are for another Decisions snapshot")

    rows, entries = [], []
    for index, (pair, answer) in enumerate(matched, 1):
        suggestion = "refusal" if isinstance(answer, Refusal) else answer.choice
        rows.append({"case": pair.case_id, "source": pair.source.id, "target": pair.target.id,
                     "truth": pair.truth, "suggestion": suggestion})
        if isinstance(answer, ChoiceAnswer):
            entries.append(Question(
                id=f"Q-{index:03d}", kind="question", author="Kakudo 段階 5 の合成評価", recorded_on=snapshot.recorded_on,
                statement=f"{pair.case_id} の {pair.source.id} と {pair.target.id} に対するモデルの提案は {suggestion}。",
                contact="項目仕様の管理者", question=f"{pair.source.id} と {pair.target.id} は同じ意味の項目か。",
                fallback="人が確認するまで未確認のままとする。", generated_by=f"OpenAI Decisions {snapshot.revision}",
            ))
    errors = [row for row in rows if row["suggestion"] == "equivalent" and row["truth"] != "equivalent"]
    missed = [row for row in rows if row["suggestion"] == "different" and row["truth"] == "equivalent"]
    pending = sum(row["suggestion"] in {"insufficient", "refusal"} for row in rows)
    quality = not errors and pending < len(rows)
    return {
        "model": snapshot.model, "revision": snapshot.revision, "recorded_on": snapshot.recorded_on.isoformat(),
        "fixed_pairs": len(rows), "decisions_digest": response_digest,
        "without_decisions": {"missed_candidates": 0, "review_rate": 1.0,
                              "human_review_seconds": times.without_seconds if times else None},
        "with_decisions": {
            "mistaken_confirmations_if_used": errors, "missed_candidates_if_used": missed,
            "review_rate_if_used": pending / len(rows), "review_rate_before_human_approval": 1.0,
            "human_review_seconds": times.with_seconds if times else None,
        },
        "passes_quality_threshold": quality, "eligible_for_integration": quality and times is not None,
        "pairs": rows, "proposed_ledger": Ledger(entries=tuple(entries)).model_dump(mode="json", exclude_none=True),
    }
