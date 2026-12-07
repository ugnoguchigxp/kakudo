from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints, model_validator


def parse_timestamp(value: object) -> datetime:
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError as error:
            raise ValueError("expected an ISO 8601 timestamp with a UTC offset") from error
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("expected an ISO 8601 timestamp with a UTC offset")
    try:
        return value.astimezone(timezone.utc)
    except OverflowError as error:
        raise ValueError("timestamp is outside the supported UTC range") from error


Timestamp = Annotated[datetime, BeforeValidator(parse_timestamp)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Key = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]*$")]


class ConfigModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)


class Period(ConfigModel):
    start: Timestamp
    end: Timestamp

    @model_validator(mode="after")
    def validate_range(self) -> Self:
        if self.start >= self.end:
            raise ValueError("period.start must be before period.end")
        return self

    def includes(self, time: datetime) -> bool:
        return self.start <= time <= self.end

    def covers(self, start: datetime, end: datetime) -> bool:
        return self.start <= start <= end <= self.end


class OrderSource(ConfigModel):
    file: Text
    order_id: Text
    received_at: Text
    promised_ship_at: Text
    amount_jpy: Text
    shipment_mode: Text


class EventColumns(ConfigModel):
    order_id: Text
    event_id: Text
    activity: Text
    occurred_at: Text
    instance_id: Text | None = None
    sequence: Text | None = None


class EventSource(ConfigModel):
    file: Text
    label: Text
    columns: EventColumns
    activities: Annotated[dict[Text, Key], Field(min_length=1)]
    coverage: Period | None = None


class Activity(ConfigModel):
    label: Text
    milestone: Annotated[bool, Field(strict=True)] = False


class Stage(ConfigModel):
    label: Text
    start: Key
    end: Key
    completion: Key | None = None

    @model_validator(mode="after")
    def validate_boundaries(self) -> Self:
        if self.start == self.end:
            raise ValueError("stage start and end must be different activities")
        if self.completion in {self.start, self.end}:
            raise ValueError("fallback completion must be a separate activity")
        return self


class ApprovalRule(ConfigModel):
    version: Text
    effective_from: Timestamp
    min_amount_jpy: Annotated[int, Field(strict=True, ge=0, le=9_007_199_254_740_991)]


class AnalysisConfig(ConfigModel):
    schema_version: Literal["kakudo.process-mining-input.v1"]
    name: Text
    timezone: Text = "Asia/Tokyo"
    period: Period
    orders: OrderSource
    sources: Annotated[dict[Key, EventSource], Field(min_length=1)]
    activities: Annotated[dict[Key, Activity], Field(min_length=1)]
    stages: Annotated[dict[Key, Stage], Field(min_length=1)]
    approval_rule: ApprovalRule

    @model_validator(mode="after")
    def validate_contract(self) -> Self:
        try:
            ZoneInfo(self.timezone)
        except (ValueError, ZoneInfoNotFoundError) as error:
            raise ValueError(f"unknown timezone: {self.timezone}") from error
        if "orders" in self.sources:
            raise ValueError("orders is reserved for the order source")
        owners = self.activity_sources()
        if unknown := owners.keys() - self.activities.keys():
            raise ValueError(f"activities without definitions: {', '.join(sorted(unknown))}")
        roles = {"order_received", "shipped", "approval_granted"}
        if missing := roles - owners.keys():
            raise ValueError(f"required activities without a source: {', '.join(sorted(missing))}")
        for activity in ("order_received", "shipped"):
            if not self.activities[activity].milestone:
                raise ValueError(f"{activity} must be a milestone")
        for key, stage in self.stages.items():
            boundaries = {stage.start, stage.end}
            if stage.completion is not None:
                boundaries.add(stage.completion)
            if missing := boundaries - owners.keys():
                raise ValueError(f"stage {key} has unmapped activities: {', '.join(sorted(missing))}")
        return self

    def activity_sources(self) -> dict[str, str]:
        owners: dict[str, str] = {}
        for key, source in self.sources.items():
            for activity in set(source.activities.values()):
                if activity in owners:
                    raise ValueError(f"{activity} is mapped in more than one source")
                owners[activity] = key
        return owners


@dataclass(frozen=True)
class Order:
    id: str
    received_at: datetime
    promised_ship_at: datetime | None
    amount_jpy: int | None
    shipment_mode: Literal["single", "split", "unknown"]


@dataclass(frozen=True)
class Event:
    id: str
    order_id: str
    activity: str
    occurred_at: datetime
    instance_id: str | None
    sequence: int | None


@dataclass(frozen=True)
class SourceRow:
    source: str
    line: int

    def as_dict(self) -> dict:
        return {"source": self.source, "line": self.line}


@dataclass(frozen=True)
class ObservedEvent:
    event: Event
    row: SourceRow
    original_activity: str
    original_time: str

    @property
    def key(self) -> str:
        return f"{self.row.source}:{self.event.id}"

    def as_dict(self) -> dict:
        return {
            "key": self.key,
            "id": self.event.id,
            "activity": self.event.activity,
            "occurred_at": self.event.occurred_at.isoformat(),
            "instance_id": self.event.instance_id,
            "sequence": self.event.sequence,
            "row": self.row.as_dict(),
            "original_activity": self.original_activity,
            "original_time": self.original_time,
        }


@dataclass(frozen=True)
class Issue:
    code: str
    row: SourceRow
    order_id: str | None = None

    def as_dict(self) -> dict:
        return {"code": self.code, "row": self.row.as_dict(), "order_id": self.order_id}
