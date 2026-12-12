"""Apply a reviewed measurement to a saved assumption ledger."""

from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field

from .ledger import (
    EntryId,
    Estimate,
    Evidence,
    Fact,
    Ledger,
    LedgerModel,
    Measurement,
    Number,
    RecordedDate,
    Text,
    replacement_index,
)
from .mapping.jsonio import load_json


class ExpectedEstimate(LedgerModel):
    low: Number
    typical: Number
    high: Number
    unit: Text
    statement: Text
    basis: Text


class MeasurementDraft(LedgerModel):
    schema_version: Literal["kakudo.ledger-measurement.v1"]
    estimate_id: EntryId
    expected: ExpectedEstimate
    measurement: Measurement
    recorded_on: RecordedDate
    author: Text
    evidence: Annotated[tuple[Evidence, ...], Field(min_length=1)]


def apply_measurement(ledger: Ledger, path: Path) -> Ledger:
    try:
        draft = MeasurementDraft.model_validate(load_json(path, parse_float=Decimal))
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error
    return record_measurement(ledger, draft)


def record_measurement(ledger: Ledger, draft: MeasurementDraft) -> Ledger:
    """Apply a verified measurement without modifying the original ledger."""
    target = next((entry for entry in ledger.entries if entry.id == draft.estimate_id), None)
    if not isinstance(target, Estimate):
        raise ValueError(f"{draft.estimate_id} の見積が台帳にありません。")
    current = ExpectedEstimate.model_validate(target.model_dump(include=set(ExpectedEstimate.model_fields)))
    if current != draft.expected:
        raise ValueError(f"{target.id} の見積が比較時から変わっています。比較レポートを更新してください。")
    if draft.measurement.unit != current.unit or draft.measurement.value < 0:
        raise ValueError(f"{target.id} と同じ単位の0以上の実測値を指定してください。")

    successor = replacement_index(ledger.entries).get(target.id)
    if target.status == "replaced" and isinstance(successor, Fact):
        if (successor.status, successor.measurement, successor.evidence, successor.author, successor.recorded_on) == (
            "active", draft.measurement, draft.evidence, draft.author, draft.recorded_on,
        ):
            return ledger
    if target.status != "active":
        raise ValueError(f"{target.id} はすでに置換されたか、取り下げられています。")

    next_number = 1 + max((int(entry.id[2:]) for entry in ledger.entries if isinstance(entry, Fact)), default=0)
    fact = Fact(
        id=f"F-{next_number:03d}",
        kind="fact",
        author=draft.author,
        recorded_on=draft.recorded_on,
        statement=f"{target.id} の実測値を {draft.measurement.value}{draft.measurement.unit} として記録した。",
        replaces=(target.id,),
        measurement=draft.measurement,
        evidence=draft.evidence,
    )
    entries = [entry.model_copy(update={"status": "replaced"}) if entry is target else entry for entry in ledger.entries]
    return Ledger.model_validate({"entries": [*entries, fact]})
