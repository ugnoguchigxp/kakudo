from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Annotated, Literal, Protocol, TypeVar

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator


InputSchema = Literal["kakudo.manufacturing-logistics-input.v1"]
INPUT_SCHEMA: InputSchema = "kakudo.manufacturing-logistics-input.v1"
RESULT_SCHEMA = "kakudo.manufacturing-logistics-result.v1"
JST = timezone(timedelta(hours=9))
Id = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")]
Text = Annotated[str, Field(min_length=1, max_length=512)]
Count = Annotated[int, Field(strict=True, ge=0, le=1_000_000)]
Positive = Annotated[int, Field(strict=True, gt=0, le=1_000_000)]
Amount = Annotated[int, Field(strict=True, ge=0, le=1_000_000_000)]
Seconds = Annotated[int, Field(strict=True, ge=0, le=86400)]
ActivityKind = Literal["inspection", "drive", "load", "receive", "pickup", "return", "wait", "break", "rest", "other"]
PlanPriority = Literal["cost", "deadline"]


def in_jst(value: datetime) -> datetime:
    if value.utcoffset() != JST.utcoffset(None):
        raise ValueError("日時には +09:00 のオフセットが必要です。")
    return value


Timestamp = Annotated[datetime, Field(), AfterValidator(in_jst)]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)


class Window(Model):
    start: Timestamp
    end: Timestamp

    @model_validator(mode="after")
    def ordered(self) -> Window:
        if self.start >= self.end:
            raise ValueError("時間枠の開始は終了より前にしてください。")
        return self

    def includes(self, start: datetime, end: datetime) -> bool:
        return self.start <= start <= end <= self.end


class Evidence(Model):
    kind: Literal["synthetic", "field", "estimate"]
    reference: Text
    valid_from: date | None = None
    valid_through: date | None = None

    @model_validator(mode="after")
    def ordered(self) -> Evidence:
        if self.valid_from and self.valid_through and self.valid_from > self.valid_through:
            raise ValueError("根拠の有効期間を確認してください。")
        return self

    def confirmed(self, day: date) -> bool:
        return (self.kind == "field" and self.valid_from is not None and self.valid_through is not None
                and self.valid_from <= day <= self.valid_through)


class Site(Model):
    id: Id
    name: Text
    hours: tuple[Window, ...] = Field(min_length=1)
    docks: Positive
    crews: Positive
    load_seconds: Seconds = Field(gt=0)
    receive_seconds: Seconds = Field(gt=0)
    transfer_seconds: Seconds
    pickup_seconds: Seconds = Field(gt=0)
    return_seconds: Seconds = Field(gt=0)


class SiteBooking(Window):
    site: Id
    docks: Count = 1
    crews: Count = 1


class Vehicle(Model):
    id: Id
    home: Id
    payload_g: Amount = Field(gt=0)
    availability: tuple[Window, ...] = Field(min_length=1)
    booked: tuple[Window, ...] = ()
    evidence: Evidence | None = None


class Activity(Window):
    kind: ActivityKind


class Driver(Model):
    id: Id
    home: Id
    vehicle_classes: tuple[Id, ...]
    availability: tuple[Window, ...] = Field(min_length=1)
    activities: tuple[Activity, ...] = ()
    history_since: Timestamp | None = None
    evidence: Evidence | None = None


class Route(Model):
    id: Id
    origin: Id
    destination: Id
    outbound_seconds: Seconds = Field(gt=0)
    inbound_seconds: Seconds = Field(gt=0)
    distance_m: Amount = Field(gt=0)
    wait_at_destination: bool = False
    wait_at_origin: bool = False
    evidence: Evidence


class Container(Model):
    id: Id
    name: Text
    empty_g: Amount = Field(gt=0)


class Position(Model):
    id: Id
    container: Id
    limit_g: Amount = Field(gt=0)


class Layout(Model):
    positions: tuple[Position, ...] = Field(max_length=256)
    allow_partial: bool
    securing: Text


class Pattern(Model):
    id: Id
    outbound: Layout
    inbound: Layout
    evidence: Evidence


class Lot(Model):
    id: Id
    part: Text
    origin: Id
    destination: Id
    quantity: Positive
    units_per_box: Positive
    container: Id
    gross_g_per_box: Amount = Field(gt=0)
    ready_at: Timestamp
    due_at: Timestamp

    @property
    def boxes(self) -> int:
        return (self.quantity + self.units_per_box - 1) // self.units_per_box


class Movement(Model):
    id: Id
    at: Timestamp
    boxes: Annotated[int, Field(strict=True, ge=-1_000_000, le=1_000_000)]
    reference: Text


class Stock(Model):
    site: Id
    container: Id
    initial: Count
    required: Count
    movements: tuple[Movement, ...] = ()


class Cost(Model):
    vehicle_yen: Amount
    crew_yen: Amount = 0
    handling_yen: Amount = 0

    @property
    def total(self) -> int:
        return self.vehicle_yen + self.crew_yen + self.handling_yen


class Change(Model):
    id: Id
    title: Text
    approval_by: Text
    cost_yen: Amount


class TripOption(Model):
    id: Id
    service: Id
    route: Id
    pattern: Id
    loading: Window
    destination_slot: Window
    returning: Window
    load_at: Timestamp
    collect_empty: bool
    check_before_seconds: Seconds = 0
    check_after_seconds: Seconds = 0
    cost: Cost
    change: Id | None = None


class EmptyLoad(Model):
    container: Id
    boxes: Positive


class Assignment(Model):
    trip: Id
    vehicle: Id
    driver: Id
    lots: tuple[Id, ...] = Field(min_length=1)
    empties: tuple[EmptyLoad, ...] = ()


class Rule(Model):
    id: Id
    label: Text
    category: Literal["synthetic", "company", "law"]
    implementation: Literal["implemented", "unconfirmed", "unsupported"]
    source: Text
    clause: Text | None = None
    authority: Text | None = None
    checked_on: date | None = None
    in_force_from: date | None = None
    in_force_through: date | None = None
    evidence_required: Text
    test_case: Id | None = None
    driver_ids: tuple[Id, ...] = ()
    metric: Literal["drive", "work", "duty"] | None = None
    period: Literal["rolling_days", "calendar_month", "calendar_year"] = "rolling_days"
    days: Annotated[int, Field(strict=True, ge=1, le=366)] = 1
    maximum_minutes: Count | None = None

    @model_validator(mode="after")
    def check_limit(self) -> Rule:
        if self.implementation == "implemented" and (self.metric is None or self.maximum_minutes is None):
            raise ValueError(f"{self.id}: 実装済みの勤務ルールには計測項目と上限（分）が必要です。")
        if self.in_force_from and self.in_force_through and self.in_force_from > self.in_force_through:
            raise ValueError(f"{self.id}: 施行期間を確認してください。")
        return self

    def applies(self, day: date, driver: Id) -> bool:
        return ((not self.driver_ids or driver in self.driver_ids)
                and (not self.in_force_from or self.in_force_from <= day)
                and (not self.in_force_through or day <= self.in_force_through))


class RuleBook(Model):
    version: Id
    rules: tuple[Rule, ...]
    scope_review: Evidence | None = None


class HasId(Protocol):
    @property
    def id(self) -> str: ...


V = TypeVar("V", bound=HasId)


def indexed(items: tuple[V, ...], label: str) -> dict[str, V]:
    result = {item.id: item for item in items}
    if len(result) != len(items):
        raise ValueError(f"{label}に重複したIDがあります。")
    return result


def require_keys(keys, entries, label: str) -> None:
    missing = sorted(set(keys).difference(entries))
    if missing:
        raise ValueError(f"{label}の参照先がありません（{', '.join(missing)}）。")


def check_distinct(keys, label: str) -> None:
    if len(set(keys)) != len(keys):
        raise ValueError(f"{label}に重複した指定があります。")


class Scenario(Model):
    schema_version: InputSchema = INPUT_SCHEMA
    title: Text
    data_kind: Literal["synthetic", "field"]
    day: date
    as_of: Timestamp
    seed: Count | None = None
    vehicle_class: Id
    sites: tuple[Site, ...] = Field(min_length=2, max_length=30)
    bookings: tuple[SiteBooking, ...] = Field(default=(), max_length=500)
    vehicles: tuple[Vehicle, ...] = Field(max_length=100)
    drivers: tuple[Driver, ...] = Field(max_length=100)
    routes: tuple[Route, ...] = Field(max_length=200)
    containers: tuple[Container, ...] = Field(max_length=50)
    patterns: tuple[Pattern, ...] = Field(max_length=100)
    lots: tuple[Lot, ...] = Field(min_length=1, max_length=500)
    stocks: tuple[Stock, ...] = Field(max_length=1500)
    trips: tuple[TripOption, ...] = Field(max_length=400)
    changes: tuple[Change, ...] = Field(default=(), max_length=100)
    baseline: tuple[Assignment, ...] = Field(default=(), max_length=400)
    rulebook: RuleBook

    @property
    def start(self) -> datetime:
        return datetime.combine(self.day, time.min, JST)

    @property
    def end(self) -> datetime:
        return self.start + timedelta(days=1)

    @model_validator(mode="after")
    def check_references(self) -> Scenario:
        maps = {key: indexed(getattr(self, key), key) for key in (
            "sites", "vehicles", "drivers", "routes", "containers", "patterns", "lots", "trips", "changes"
        )}
        indexed(self.rulebook.rules, "勤務ルール")
        sites, containers = maps["sites"], maps["containers"]
        require_keys((item.home for item in (*self.vehicles, *self.drivers)), sites, "所属拠点")
        require_keys((item.site for item in (*self.bookings, *self.stocks)), sites, "拠点")
        for item in (*self.routes, *self.lots):
            require_keys((item.origin, item.destination), sites, item.id)
            if item.origin == item.destination:
                raise ValueError(f"{item.id}: 出荷元と納入先を別の拠点にしてください。")
        require_keys((item.container for item in (*self.lots, *self.stocks)), containers, "容器")
        check_distinct([(item.site, item.container) for item in self.stocks], "空容器の拠点・種類")
        for pattern in self.patterns:
            for layout in (pattern.outbound, pattern.inbound):
                indexed(layout.positions, pattern.id)
                require_keys((pos.container for pos in layout.positions), containers, pattern.id)
        for trip in self.trips:
            require_keys((trip.route,), maps["routes"], trip.id)
            require_keys((trip.pattern,), maps["patterns"], trip.id)
            if trip.change:
                require_keys((trip.change,), maps["changes"], trip.id)
        for rule in self.rulebook.rules:
            require_keys(rule.driver_ids, maps["drivers"], rule.id)
        for driver in self.drivers:
            ordered = sorted(driver.activities, key=lambda activity: activity.start)
            # Adjacent pairs: the shifted list is one shorter by design.
            if any(previous.end > following.start for previous, following in zip(ordered, ordered[1:], strict=False)):
                raise ValueError(f"{driver.id}: 確定した勤務区間が重複しています。")
        self.check_dates()
        return self

    def check_dates(self) -> None:
        if self.as_of >= self.end:
            raise ValueError("計画時点は運行日の終了より前にしてください。")
        for stock in self.stocks:
            indexed(stock.movements, f"{stock.site}/{stock.container}の容器移動")
            if any(not self.start <= move.at <= self.end for move in stock.movements):
                raise ValueError(f"{stock.site}/{stock.container}: 容器移動を運行日の範囲内にしてください。")
        for booking in self.bookings:
            if not self.start <= booking.start < booking.end <= self.end:
                raise ValueError(f"{booking.site}: 確定した荷役予約を運行日の範囲内にしてください。")
        for trip in self.trips:
            for window in (trip.loading, trip.destination_slot, trip.returning):
                if not self.start <= window.start < window.end <= self.end:
                    raise ValueError(f"{trip.id}: 便の時刻枠を運行日の範囲内にしてください。")
