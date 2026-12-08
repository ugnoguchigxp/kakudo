"""Input contracts and the normalized quantities used by reconciliation."""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator


Side = Literal["erp", "mes"]
Sides = ("erp", "mes")
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
PositiveFactor = Annotated[Decimal, Field(gt=0, max_digits=16, decimal_places=9)]
Column = Literal["record_id", "site", "order_id", "item", "quantity", "unit", "occurred_at",
                 "posted_at", "event_id", "reversal_of", "reversible"]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class Extract(Contract):
    coverage_start: AwareDatetime
    coverage_through: AwareDatetime
    columns: dict[Column, Text] = Field(default_factory=dict)
    site_codes: dict[Text, Text] = Field(default_factory=dict)
    order_codes: dict[Text, Text] = Field(default_factory=dict)
    item_codes: dict[Text, Text] = Field(default_factory=dict)

    @field_validator("coverage_start", "coverage_through", mode="before")
    @classmethod
    def read_time(cls, value):
        return parse_time(value)

    @model_validator(mode="after")
    def check_coverage(self):
        if self.coverage_start > self.coverage_through:
            raise ValueError("収録開始は収録済み時刻以前を指定してください。")
        return self


class QuantityRule(Contract):
    base: Text
    scale: int = Field(default=0, ge=0, le=6)
    rounding: Literal["exact", "half_even"] = "exact"
    tolerance: Annotated[Decimal, Field(ge=0, max_digits=16, decimal_places=6)] = Decimal(0)
    factors: dict[Text, PositiveFactor] = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_quantities(self):
        if self.factors.get(self.base, Decimal(1)) != 1:
            raise ValueError("基準単位の換算係数は1を指定してください。")
        ticks = self.tolerance.scaleb(self.scale)
        if ticks != ticks.to_integral_value():
            raise ValueError("数量の許容差は基準単位の小数桁内で指定してください。")
        return self

    @property
    def tolerance_ticks(self) -> int:
        return int(self.tolerance.scaleb(self.scale))

    def display(self, ticks: int | None) -> str | None:
        return None if ticks is None else format(Decimal(ticks).scaleb(-self.scale), "f")


class Search(Contract):
    window_minutes: int = Field(default=30, ge=0, le=1440)
    max_group_size: int = Field(default=4, ge=2, le=12)
    max_candidates: int = Field(default=1200, ge=1, le=20000)
    max_checks: int = Field(default=30000, ge=1, le=1000000)
    timeout_seconds: float = Field(default=5, gt=0, le=120)


class RepairPolicy(Contract):
    idempotent_replay: bool = False
    reverse_impact: int = Field(default=1, ge=0)
    reverse_minutes: int = Field(default=10, ge=0)
    replay_impact: int = Field(default=1, ge=0)
    replay_minutes: int = Field(default=5, ge=0)


class Profile(Contract):
    schema_version: Literal[1] = 1
    name: Text
    version: Text
    site: Text
    period_start: AwareDatetime
    period_end: AwareDatetime
    as_of: AwareDatetime
    erp: Extract
    mes: Extract
    default_unit: QuantityRule
    units: dict[Text, QuantityRule] = Field(default_factory=dict)
    delay_minutes: int = Field(default=15, ge=0, le=10080)
    search: Search = Field(default_factory=Search)
    repair: RepairPolicy = Field(default_factory=RepairPolicy)

    @field_validator("period_start", "period_end", "as_of", mode="before")
    @classmethod
    def read_time(cls, value):
        return parse_time(value)

    @model_validator(mode="after")
    def check_period(self):
        if not self.period_start < self.period_end <= self.as_of:
            raise ValueError("開始 < 終了 ≤ 照合基準時刻となるように指定してください。")
        return self

    def unit(self, item: str) -> QuantityRule:
        return self.units.get(item, self.default_unit)

    def complete(self, side: Side) -> bool:
        extract = getattr(self, side)
        return extract.coverage_start <= self.period_start and extract.coverage_through >= self.as_of


def parse_time(value: str | datetime) -> datetime:
    if isinstance(value, str):
        value = datetime.fromisoformat(value.strip())
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("時刻はUTCオフセット付きのISO 8601形式で指定してください。")
    return value


@dataclass(frozen=True, order=True)
class Key:
    site: str
    order_id: str
    item: str


@dataclass(frozen=True)
class Issue:
    source: str
    file: str
    line: int
    code: str
    message: str
    key: Key | None = None


@dataclass(frozen=True)
class Row:
    side: Side
    file: str
    line: int
    record_id: str
    key: Key
    quantity: str
    unit: str
    occurred_at: datetime
    posted_at: datetime
    event_id: str = ""
    reversal_of: str = ""
    reversible: bool = False
    ticks: int | None = None
    rounded: bool = False

    @property
    def ref(self) -> str:
        return f"{self.side}:{self.line}"


@dataclass(frozen=True)
class Posting:
    row: Row
    ticks: int
    reversals: tuple[Row, ...] = ()

    @property
    def ref(self) -> str:
        return self.row.ref


@dataclass(frozen=True)
class Trace:
    file: str
    line: int
    kind: Literal["sent", "posted", "rejected"]
    event_id: str
    mes_record_id: str
    erp_record_id: str
    at: datetime
    retryable: bool
    allocated_quantity: str = ""
    allocation_unit: str = ""
    allocated_ticks: int | None = None
    allocation_rounded: bool = False


@dataclass(frozen=True)
class InputFile:
    name: str
    text: str
    kind: Literal["file", "api"] = "file"

    @classmethod
    def read(cls, path: Path) -> "InputFile":
        return cls(path.name, path.read_bytes().decode("utf-8"))
