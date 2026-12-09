"""Verify the synthetic order-shipping case and score recorded review sessions."""

import argparse
from datetime import date
import json
from pathlib import Path
from shutil import copy2
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from typing import Annotated, Literal

from pydantic import Field, TypeAdapter

from kakudo.ledger import load_ledger
from kakudo.mapping.jsonio import load_json
from kakudo.mapping.models import Contract

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/order-shipping"
MATERIALS = ("confirmed-addresses.schema.json", "shipment.schema.json", "ledger.yaml")
EXPECTED = {
    "standard_candidate": "M-004", "confirmation_id": "Q-001", "contact": "出荷業務責任者",
    "threshold_estimate": "E-007", "threshold_hours": 7, "after_measurement_candidate": "M-005",
    "reassess_decision": "D-004",
}


class Review(Contract):
    participant: Annotated[str, Field(min_length=1)]
    method: Literal["manual", "kakudo"]
    order: Annotated[int, Field(ge=1)]
    preparation_seconds: Annotated[float, Field(ge=0, allow_inf_nan=False)]
    normalization_seconds: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None
    review_seconds: Annotated[float, Field(ge=0, allow_inf_nan=False)]
    reused_design: bool
    answers: dict[str, str | int]
    adopted_candidate_ids: set[str] | None = None


def cli(*arguments):
    return json.loads(subprocess.check_output([sys.executable, "-m", "kakudo", *map(str, arguments)], text=True))


def compare_design(path: Path) -> dict:
    return cli("design", path, "--compare", "--format", "json")


def lead(report: dict) -> str:
    comparison = report["comparison"]
    top, = (row for row in comparison["rankings"]["typical"] if row["adoption_rank"] == 1)
    plan = next(plan for plan in comparison["plans"] if plan["id"] == top["plan_id"])
    mapping, = (item for item in plan["mapping"] if item["field"] == "shipment.destination")
    return mapping["candidate_id"]


def verify_example() -> dict:
    start = perf_counter()
    initial = compare_design(EXAMPLE / "comparison.json")
    design_seconds = perf_counter() - start
    question, = initial["confirmations"]
    estimate = next(item for item in initial["comparison"]["next_measurements"] if item["estimate_id"] == "E-007")
    crossing, = (item for item in estimate["crossings"] if item["affects_adoption_rank"])
    with TemporaryDirectory(prefix="kakudo-review-") as location:
        directory = Path(location)
        for name in (*MATERIALS, "comparison.json"):
            copy2(EXAMPLE / name, directory / name)
        ledger_path = directory / "ledger.yaml"
        ledger = load_ledger(ledger_path).model_dump(mode="json")
        old = next(entry for entry in ledger["entries"] if entry["id"] == "E-007")
        old["status"] = "replaced"
        ledger["entries"].append({
            "id": "F-010", "kind": "fact", "author": "合成評価", "recorded_on": date.today().isoformat(),
            "statement": "注文担当側の実装工数を8時間と実測した合成例。",
            "evidence": [{"document": "合成評価", "location": "実測例"}],
            "measurement": {"value": "8", "unit": "時間"}, "replaces": ["E-007"],
        })
        ledger_path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")
        revised = compare_design(directory / "comparison.json")
        reassessment = cli("ledger", "reassess", ledger_path, "--format", "json")
    affected, = (item for item in reassessment["reassessments"] if any(
        reason.get("estimate_id") == "E-007" for reason in item["reasons"]
    ))
    observed = {
        "standard_candidate": lead(initial), "confirmation_id": question["id"], "contact": question["contact"],
        "threshold_estimate": estimate["estimate_id"], "threshold_hours": int(crossing["value"]),
        "after_measurement_candidate": lead(revised), "reassess_decision": affected["decision_id"],
    }
    if observed != EXPECTED:
        raise ValueError(f"synthetic review differs from the expected decisions: {observed}")
    return {"reference_answers": observed, "report_generation_seconds": round(design_seconds, 4)}


class AnswerKey(Contract):
    decisions: Annotated[dict[str, str | int], Field(min_length=1)]
    confirmations: Annotated[dict[str, str | int], Field(min_length=1)]
    adoptable_candidate_ids: set[str] | None = None


def score(reviews: list[Review], key: AnswerKey) -> list[dict]:
    if not key.decisions.keys().isdisjoint(key.confirmations):
        raise ValueError("each question must have only one scoring category")
    pairs = {(record.participant, record.method) for record in reviews}
    if len(pairs) != len(reviews):
        raise ValueError("each participant may submit one result per method")
    for participant in {record.participant for record in reviews}:
        trial = [record for record in reviews if record.participant == participant]
        if len({record.order for record in trial}) != len(trial):
            raise ValueError(f"{participant}: runs must record distinct positions in the review order")
        if any(run.normalization_seconds is not None and run.normalization_seconds > run.preparation_seconds for run in trial):
            raise ValueError(f"{participant}: normalization is included in preparation time")
    scored = []
    adoptable = key.adoptable_candidate_ids
    for review in reviews:
        adopted = review.adopted_candidate_ids
        if (adopted is None) != (adoptable is None):
            raise ValueError("adopted_candidate_ids and adoptable_candidate_ids must be provided together")
        result = {
            **review.model_dump(exclude={"answers", "adopted_candidate_ids"}),
            "total_seconds": review.preparation_seconds + review.review_seconds,
            "decision_errors": sum(review.answers.get(name) != value for name, value in key.decisions.items()),
            "missed_or_incorrect_confirmations": [
                name for name, value in key.confirmations.items() if review.answers.get(name) != value
            ],
        }
        if adopted is not None and adoptable is not None:
            result["incorrect_adoption_count"] = len(adopted - adoptable)
        scored.append(result)
    return scored


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--brief", action="store_true", help="Print review materials and answer fields without the expected answers")
    parser.add_argument("--records", type=Path, help="Score submitted human review records")
    parser.add_argument("--answer-key", type=Path, help="Use a supplied local answer key for an authorized pilot")
    args = parser.parse_args()
    if args.answer_key:
        if not args.records or args.brief:
            parser.error("--answer-key requires --records")
        key = AnswerKey.model_validate_json(args.answer_key.read_bytes())
        records = TypeAdapter(list[Review]).validate_json(args.records.read_bytes())
        result = {"case": "local-pilot", "human_review": {"status": "recorded" if records else "unmeasured", "runs": score(records, key)}}
    elif args.brief:
        result = {"materials": [str(EXAMPLE / name) for name in MATERIALS],
                  "design_example": str(EXAMPLE / "comparison.json"),
                  "answer_fields": list(EXPECTED), "measurement_hours": 8}
    else:
        result = verify_example()
        records = TypeAdapter(list[Review]).validate_json(args.records.read_bytes()) if args.records else []
        decisions = ("standard_candidate", "after_measurement_candidate", "reassess_decision")
        key = AnswerKey(decisions={name: EXPECTED[name] for name in decisions},
                        confirmations={name: value for name, value in EXPECTED.items() if name not in decisions})
        result["human_review"] = {"status": "recorded" if records else "unmeasured", "runs": score(records, key)}
        result["pilot_materials"] = ["利用許可のある入出力仕様", "設計とレビューの担当者", "採用・確認事項の正解表"]
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
