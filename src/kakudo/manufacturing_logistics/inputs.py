from __future__ import annotations

from collections import Counter
from datetime import datetime

from .models import Assignment, Layout, Scenario, indexed
from .timeline import Clock, Schedule, build_schedule


class Inputs:
    def __init__(self, scenario: Scenario):
        self.scenario = scenario
        self.clock = Clock(scenario.start)
        self.sites = indexed(scenario.sites, "拠点")
        self.lots = indexed(scenario.lots, "ロット")
        self.vehicles = indexed(scenario.vehicles, "車両")
        self.drivers = indexed(scenario.drivers, "乗務員")
        self.patterns = indexed(scenario.patterns, "積載パターン")
        self.containers = indexed(scenario.containers, "容器")
        self.changes = indexed(scenario.changes, "変更候補")
        self.stocks = {(stock.site, stock.container): stock for stock in scenario.stocks}
        routes = indexed(scenario.routes, "経路")
        self.schedules: dict[str, Schedule] = {}
        for trip in scenario.trips:
            route = routes[trip.route]
            self.schedules[trip.id] = build_schedule(self.clock, trip, route, self.sites[route.origin], self.sites[route.destination])

    def empty_capacity(self, schedule: Schedule) -> Counter[str]:
        capacity: Counter[str] = Counter()
        if schedule.pickup_at is None:
            return capacity
        for position in self.patterns[schedule.option.pattern].inbound.positions:
            if self.containers[position.container].empty_g <= position.limit_g:
                capacity[position.container] += 1
        return capacity

    def empty_times(self, schedule: Schedule, container: str) -> tuple[tuple[str, str, datetime, int], ...]:
        if schedule.pickup_at is None or schedule.returned is None:
            return ()
        return ((schedule.route.destination, container, self.clock.at(schedule.pickup_at), -1),
                (schedule.route.origin, container, self.clock.at(schedule.returned), 1))


def put_boxes(layout: Layout, loads: list[tuple[str | None, str, int, int]]) -> list[dict] | None:
    count = sum(boxes for _, _, _, boxes in loads)
    if count > len(layout.positions) or (not layout.allow_partial and count != len(layout.positions)):
        return None
    positions = sorted(layout.positions, key=lambda position: (position.limit_g, position.id))
    placements = []
    for lot, container, grams, boxes in sorted(loads, key=lambda item: (-item[2], item[0] or "", item[1])):
        for _ in range(boxes):
            index = next((index for index, position in enumerate(positions)
                          if position.container == container and position.limit_g >= grams), None)
            if index is None:
                return None
            position = positions.pop(index)
            placements.append({"position": position.id, "container": container, "lot": lot, "grams": grams})
    return placements


def assignment_payload(assignments: tuple[Assignment, ...]) -> list[dict]:
    return [item.model_dump(mode="json") for item in assignments]
