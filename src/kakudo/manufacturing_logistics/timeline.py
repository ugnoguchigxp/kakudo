from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from math import ceil, floor

from .models import Activity, ActivityKind, Driver, Evidence, Lot, Route, Scenario, Site, TripOption, Vehicle, Window


DAY = 24 * 60
MINUTE = timedelta(minutes=1)


@dataclass(frozen=True)
class Issue:
    code: str
    subjects: tuple[str, ...]
    message: str
    uncertain: bool = False

    def record(self) -> dict:
        return asdict(self) | {"subjects": list(self.subjects)}


@dataclass(frozen=True)
class Clock:
    origin: datetime

    def up(self, value: datetime) -> int:
        return ceil((value - self.origin) / MINUTE)

    def down(self, value: datetime) -> int:
        return floor((value - self.origin) / MINUTE)

    def at(self, minute: int) -> datetime:
        return self.origin + minute * MINUTE

    def fits(self, window: Window, start: int, end: int) -> bool:
        return self.up(window.start) <= start <= end <= self.down(window.end)

    def label(self, minute: int) -> str:
        return self.at(minute).strftime("%H:%M")


@dataclass(frozen=True)
class Event:
    kind: ActivityKind
    site: str
    start: int
    end: int
    destination: str | None = None

    @property
    def uses_dock(self) -> bool:
        return self.kind in {"load", "receive", "pickup", "return"}

    def activity(self, clock: Clock) -> Activity:
        return Activity(kind=self.kind, start=clock.at(self.start), end=clock.at(self.end))

    def record(self, clock: Clock) -> dict:
        return {"kind": self.kind, "site": self.site, "destination": self.destination,
                "start": clock.at(self.start).isoformat(), "end": clock.at(self.end).isoformat()}


@dataclass(frozen=True)
class Schedule:
    option: TripOption
    route: Route
    events: tuple[Event, ...]
    load_at: int
    departure: int
    arrival: int
    received: int
    line_supply: int
    pickup_at: int | None
    return_departure: int
    return_arrival: int
    returned: int | None

    @property
    def start(self) -> int:
        return self.events[0].start

    @property
    def end(self) -> int:
        return self.events[-1].end


def minutes(seconds: int) -> int:
    return (seconds + 59) // 60


def build_schedule(clock: Clock, option: TripOption, route: Route, origin: Site, destination: Site) -> Schedule:
    load_at = clock.up(option.load_at)
    departure = load_at + minutes(origin.load_seconds)
    arrival = departure + minutes(route.outbound_seconds)
    receive_at = max(arrival, clock.up(option.destination_slot.start))
    received = receive_at + minutes(destination.receive_seconds)
    return_departure = received + (minutes(destination.pickup_seconds) if option.collect_empty else 0)
    return_arrival = return_departure + minutes(route.inbound_seconds)
    return_at = max(return_arrival, clock.up(option.returning.start)) if option.collect_empty else return_arrival
    returned = return_at + minutes(origin.return_seconds) if option.collect_empty else None
    finish = returned if returned is not None else return_at
    events = (
        Event("inspection", origin.id, load_at - minutes(option.check_before_seconds), load_at),
        Event("load", origin.id, load_at, departure),
        Event("drive", origin.id, departure, arrival, destination.id),
        Event("wait", destination.id, arrival, receive_at),
        Event("receive", destination.id, receive_at, received),
        Event("pickup", destination.id, received, return_departure),
        Event("drive", destination.id, return_departure, return_arrival, origin.id),
        Event("wait", origin.id, return_arrival, return_at),
        Event("return", origin.id, return_at, finish),
        Event("inspection", origin.id, finish, finish + minutes(option.check_after_seconds)),
    )
    return Schedule(option, route, tuple(event for event in events if event.start < event.end), load_at, departure,
                    arrival, received, received + minutes(destination.transfer_seconds),
                    received if option.collect_empty else None, return_departure, return_arrival, returned)


def evidence_ok(scenario: Scenario, evidence: Evidence | None) -> bool:
    return scenario.data_kind == "synthetic" or (evidence is not None and evidence.confirmed(scenario.day))


def schedule_issues(scenario: Scenario, schedule: Schedule, sites: dict[str, Site]) -> list[Issue]:
    clock = Clock(scenario.start)
    option = schedule.option
    trip = (option.id,)
    issues = []
    if not 0 <= schedule.start < schedule.end <= DAY or schedule.start < clock.up(scenario.as_of):
        issues.append(Issue("TRIP_TIME", trip, "点検から帰着後の作業までを計画時点以降の運行日に収めてください。"))
    if not evidence_ok(scenario, schedule.route.evidence):
        issues.append(Issue("ROUTE_EVIDENCE", (*trip, schedule.route.id), "経路の通行確認に使える有効な根拠がありません。", True))
    frames = {"load": option.loading, "receive": option.destination_slot, "pickup": option.destination_slot,
              "return": option.returning}
    permitted_wait = {schedule.route.destination: schedule.route.wait_at_destination,
                      schedule.route.origin: schedule.route.wait_at_origin}
    for event in schedule.events:
        if event.kind == "wait" and not permitted_wait[event.site]:
            issues.append(Issue("WAIT_LOCATION", (*trip, event.site), f"{sites[event.site].name}で荷役開始を待てる場所が登録されていません。"))
        if not event.uses_dock:
            continue
        if not clock.fits(frames[event.kind], event.start, event.end):
            issues.append(Issue("DOCK_WINDOW", (*trip, event.site),
                                f"{sites[event.site].name}の荷役 {clock.label(event.start)}〜{clock.label(event.end)} が作業枠に収まりません。"))
        if not any(clock.fits(window, event.start, event.end) for window in sites[event.site].hours):
            issues.append(Issue("SITE_HOURS", (*trip, event.site), f"{sites[event.site].name}の稼働時間に荷役が収まりません。"))
    if not option.collect_empty and not clock.fits(option.returning, schedule.return_arrival, schedule.return_arrival):
        issues.append(Issue("RETURN_WINDOW", trip, "帰着が登録された時間枠に収まりません。"))
    return issues


def lot_issues(clock: Clock, schedule: Schedule, lot: Lot, site: Site) -> list[Issue]:
    subjects = (schedule.option.id, lot.id)
    if (lot.origin, lot.destination) != (schedule.route.origin, schedule.route.destination):
        return [Issue("LOT_ROUTE", subjects, "輸送指示と便の出荷元・納入先が異なります。")]
    issues = []
    if schedule.load_at < clock.up(lot.ready_at):
        issues.append(Issue("READY", subjects,
                            f"荷積み開始 {clock.label(schedule.load_at)} ／ 荷揃い {clock.label(clock.up(lot.ready_at))}"))
        earliest = clock.up(lot.ready_at) + schedule.arrival - schedule.load_at
        service = minutes(site.receive_seconds) + (minutes(site.pickup_seconds) if schedule.option.collect_empty else 0)
        if max(earliest, clock.up(schedule.option.destination_slot.start)) + service > clock.down(schedule.option.destination_slot.end):
            issues.append(Issue("READY_DOCK", (*subjects, site.id),
                                f"最早到着 {clock.label(earliest)} ／ 荷役 {service}分。{site.name}の作業枠に収まりません。"))
    if schedule.line_supply > clock.down(lot.due_at):
        issues.append(Issue("DUE", subjects,
                            f"ライン供給 {clock.label(schedule.line_supply)} ／ 供給期限 {clock.label(clock.down(lot.due_at))}"))
    return issues


def asset_issue(scenario: Scenario, clock: Clock, schedule: Schedule, asset: Vehicle | Driver) -> Issue | None:
    driver = isinstance(asset, Driver)
    label = "乗務員" if driver else "車両"
    subjects = (schedule.option.id, asset.id)
    if asset.home != schedule.route.origin:
        return Issue("ASSET_HOME", subjects, f"{label}の所属拠点から出発する便を指定してください。")
    if driver and scenario.vehicle_class not in asset.vehicle_classes:
        return Issue("QUALIFICATION", subjects, "車種に対応する乗務資格が登録されていません。")
    if not evidence_ok(scenario, asset.evidence):
        return Issue("ASSET_EVIDENCE", subjects, f"{label}を割り当てるための有効な根拠がありません。", True)
    start, end = clock.at(schedule.start), clock.at(schedule.end)
    if not any(window.includes(start, end) for window in asset.availability):
        return Issue("AVAILABILITY", subjects, f"{label}の利用枠に便全体が収まりません。")
    booked = asset.activities if driver else asset.booked
    if any(start < window.end and window.start < end for window in booked):
        return Issue("ASSET_BOOKING", subjects, f"{label}の確定業務と重なります。")
    return None


def sweep(intervals: list[tuple[datetime, datetime, int]], capacity: int) -> datetime | None:
    changes: dict[datetime, int] = {}
    for start, end, demand in intervals:
        changes[start] = changes.get(start, 0) + demand
        changes[end] = changes.get(end, 0) - demand
    used = 0
    for at, delta in sorted(changes.items()):
        used += delta
        if used > capacity:
            return at
    return None
