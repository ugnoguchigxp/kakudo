from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from math import floor
from time import monotonic

from ortools.sat.python import cp_model

from .inputs import Inputs
from .models import Assignment, Driver, EmptyLoad, Lot, PlanPriority
from .rules import MINUTE_US, consumption, duty_bounds, period_start, rule_issues
from .timeline import DAY, Issue, Schedule, asset_issue, evidence_ok, lot_issues, schedule_issues
from .verification import assess


@dataclass(frozen=True)
class Candidate:
    schedule: Schedule
    lots: tuple[Lot, ...]
    vehicles: tuple[str, ...]
    drivers: tuple[str, ...]
    capacity: dict[str, int]

    @property
    def id(self) -> str:
        return self.schedule.option.id


def candidates(data: Inputs, requested: str | None) -> tuple[list[Candidate], list[Issue]]:
    scenario, clock = data.scenario, data.clock
    used_drivers = {driver.id: rule_issues(scenario, driver, driver.activities)[0] for driver in scenario.drivers}
    rows = []
    excluded = []
    for schedule in data.schedules.values():
        option, route = schedule.option, schedule.route
        if requested is not None and option.change not in {None, requested}:
            continue
        route_lots = [lot for lot in scenario.lots if (lot.origin, lot.destination) == (route.origin, route.destination)]
        if not route_lots:
            continue
        problems = schedule_issues(scenario, schedule, data.sites)
        pattern = data.patterns[option.pattern]
        if not evidence_ok(scenario, pattern.evidence):
            problems.append(Issue("LOAD_EVIDENCE", (option.id, pattern.id), "積載パターンの承認根拠が不足しています。", True))
        if problems:
            excluded.extend(problems)
            continue
        lots = []
        for lot in route_lots:
            problems = lot_issues(clock, schedule, lot, data.sites[route.destination])
            fits = sum(pos.container == lot.container and pos.limit_g >= lot.gross_g_per_box for pos in pattern.outbound.positions)
            if fits < lot.boxes:
                problems.append(Issue("PACKING", (option.id, lot.id), "荷姿と重量に合う積付け位置が足りません。"))
            if problems:
                excluded.extend(problems)
            else:
                lots.append(lot)
        if not lots:
            continue
        pools = []
        for assets, label in ((scenario.vehicles, "車両"), (scenario.drivers, "乗務員")):
            eligible = []
            for asset in assets:
                if problem := asset_issue(scenario, clock, schedule, asset):
                    excluded.append(problem)
                elif isinstance(asset, Driver) and used_drivers[asset.id]:
                    excluded.extend(used_drivers[asset.id])
                else:
                    eligible.append(asset.id)
            if not eligible:
                excluded.append(Issue("ASSET_UNAVAILABLE", (option.id,), f"便を担当できる{label}がありません。"))
            pools.append(tuple(eligible))
        if not all(pools):
            continue
        capacity = {}
        for container, count in data.empty_capacity(schedule).items():
            if (route.origin, container) in data.stocks and (route.destination, container) in data.stocks:
                capacity[container] = count
            else:
                excluded.append(Issue("STOCK_EVIDENCE", (option.id, container), "両拠点で空容器在庫を確認できません。", True))
        if option.collect_empty and not capacity:
            excluded.append(Issue("PICKUP", (option.id,), "荷姿と在庫条件を満たす空容器を割り当てられません。"))
            continue
        rows.append(Candidate(schedule, tuple(lots), pools[0], pools[1], capacity))
    return rows, excluded


def unique_issues(items: list[Issue], limit: int = 48) -> list[dict]:
    return [item.record() for item in list(dict.fromkeys(items))[:limit]]


class Encoding:
    def __init__(self, data: Inputs, rows: list[Candidate], requested: str | None):
        self.data = data
        self.rows = rows
        self.model = cp_model.CpModel()
        self.groups: dict[Issue, cp_model.IntVar] = {}
        self.active = {row.id: self.model.new_bool_var(row.id) for row in rows}
        self.load = {(row.id, lot.id): self.model.new_bool_var(f"load:{row.id}:{lot.id}") for row in rows for lot in row.lots}
        self.vehicle = {(row.id, key): self.model.new_bool_var(f"vehicle:{row.id}:{key}") for row in rows for key in row.vehicles}
        self.driver = {(row.id, key): self.model.new_bool_var(f"driver:{row.id}:{key}") for row in rows for key in row.drivers}
        self.empty = {(row.id, key): self.model.new_int_var(0, count, f"empty:{row.id}:{key}")
                      for row in rows for key, count in row.capacity.items()}
        self.change = {key: self.model.new_bool_var(f"change:{key}") for key in data.changes}
        self.trip_constraints(requested)
        self.occupancy()
        self.driver_limits()
        self.inventory()
        self.cost = sum(row.schedule.option.cost.total * self.active[row.id] for row in rows) + sum(
            item.cost_yen * self.change[key] for key, item in data.changes.items())
        baseline = {lot: item.trip for item in data.scenario.baseline for lot in item.lots}
        moves = [1 - self.load.get((trip, lot), 0) for lot, trip in baseline.items() if lot in data.lots]
        self.tie_base = len(moves) + len(data.changes) + 1
        self.cost_objective = self.cost * self.tie_base + sum(self.change.values()) + sum(moves)

    def constrain(self, expression, issue: Issue, *conditions) -> None:
        if issue not in self.groups:
            assumption = self.model.new_bool_var(f"constraint:{len(self.groups)}")
            self.groups[issue] = assumption
            self.model.add_assumption(assumption)
        self.model.add(expression).only_enforce_if(self.groups[issue], *conditions)

    def trip_constraints(self, requested: str | None) -> None:
        model = self.model
        services, uses = defaultdict(list), defaultdict(list)
        for row in self.rows:
            key, active = row.id, self.active[row.id]
            option = row.schedule.option
            services[option.service].append(active)
            if option.change:
                uses[option.change].append(active)
            model.add(sum(self.vehicle[key, item] for item in row.vehicles) == active)
            model.add(sum(self.driver[key, item] for item in row.drivers) == active)
            model.add(sum(self.load[key, lot.id] for lot in row.lots) >= active)
            for lot in row.lots:
                model.add(self.load[key, lot.id] <= active)
            for kind, count in row.capacity.items():
                model.add(self.empty[key, kind] <= count * active)
            if option.collect_empty:
                model.add(sum(self.empty[key, kind] for kind in row.capacity) >= active)
            self.packing(row)
        for key, variables in services.items():
            self.constrain(sum(variables) <= 1, Issue("SERVICE_DUPLICATE", (key,), "同じ定期便で複数の時刻案を選べません。"))
        for key, change in self.change.items():
            if uses[key]:
                model.add_max_equality(change, uses[key])
            else:
                model.add(change == 0)
        if requested:
            self.constrain(self.change[requested] == 1,
                           Issue("CHANGE_UNAVAILABLE", (requested,), "指定された変更案を使って計画を成立させられません。"))
        for key in self.data.lots:
            self.constrain(sum(variable for (_, lot), variable in self.load.items() if lot == key) == 1,
                           Issue("LOT_REQUIRED", (key,), "必須ロットを供給期限内に1便で届ける必要があります。"))

    def packing(self, row: Candidate) -> None:
        option = row.schedule.option
        pattern = self.data.patterns[option.pattern]
        issue = Issue("PACKING", (row.id, pattern.id), "荷姿・積付け位置・車両重量の条件が便の積載を制限しています。")
        active = self.active[row.id]
        for container, weight in sorted({(lot.container, lot.gross_g_per_box) for lot in row.lots}):
            count = sum(pos.container == container and pos.limit_g >= weight for pos in pattern.outbound.positions)
            loads = [lot for lot in row.lots if lot.container == container and lot.gross_g_per_box >= weight]
            self.constrain(sum(lot.boxes * self.load[row.id, lot.id] for lot in loads) <= count * active, issue)
        if not pattern.outbound.allow_partial:
            self.constrain(sum(lot.boxes * self.load[row.id, lot.id] for lot in row.lots) == len(pattern.outbound.positions) * active, issue)
        if not pattern.inbound.allow_partial:
            self.constrain(sum(self.empty[row.id, key] for key in row.capacity) == len(pattern.inbound.positions) * active, issue)
        outbound = sum(lot.boxes * lot.gross_g_per_box * self.load[row.id, lot.id] for lot in row.lots)
        inbound = sum(self.data.containers[key].empty_g * self.empty[row.id, key] for key in row.capacity)
        for key in row.vehicles:
            selected = self.vehicle[row.id, key]
            payload = self.data.vehicles[key].payload_g
            self.constrain(outbound <= payload, issue, selected)
            self.constrain(inbound <= payload, issue, selected)

    def capacity(self, intervals: list, maximum: int, issue: Issue) -> None:
        for at in sorted({start for start, _, _ in intervals}):
            active = [term for start, end, term in intervals if start <= at < end]
            if len(active) == 1 and isinstance(active[0], cp_model.IntVar) and maximum >= 1:
                continue
            self.constrain(sum(active) <= maximum, issue)

    def occupancy(self) -> None:
        clock = self.data.clock
        vehicles, drivers, docks, crews = defaultdict(list), defaultdict(list), defaultdict(list), defaultdict(list)
        for row in self.rows:
            schedule = row.schedule
            interval = (clock.at(schedule.start), clock.at(schedule.end))
            for key in row.vehicles:
                vehicles[key].append((*interval, self.vehicle[row.id, key]))
            for key in row.drivers:
                drivers[key].append((*interval, self.driver[row.id, key]))
            for event in schedule.events:
                if event.uses_dock:
                    occupied = (clock.at(event.start), clock.at(event.end), self.active[row.id])
                    docks[event.site].append(occupied)
                    crews[event.site].append(occupied)
        for booking in self.data.scenario.bookings:
            docks[booking.site].append((booking.start, booking.end, booking.docks))
            crews[booking.site].append((booking.start, booking.end, booking.crews))
        for bookings, label, code in ((vehicles, "車両", "VEHICLE_CAPACITY"), (drivers, "乗務員", "DRIVER_CAPACITY")):
            for key, intervals in bookings.items():
                self.capacity(intervals, 1, Issue(code, (key,), f"{label} {key} を同時に複数の便へ割り当てられません。"))
        for key, site in self.data.sites.items():
            self.capacity(docks[key], site.docks, Issue("DOCK_CAPACITY", (key,), f"{site.name}のバースの同時利用上限は {site.docks}です。"))
            self.capacity(crews[key], site.crews, Issue("CREW_CAPACITY", (key,), f"{site.name}の荷役班の同時利用上限は {site.crews}です。"))

    def driver_limits(self) -> None:
        scenario, clock = self.data.scenario, self.data.clock
        for key, driver in self.data.drivers.items():
            rows = [row for row in self.rows if key in row.drivers]
            rules = [rule for rule in scenario.rulebook.rules if rule.implementation == "implemented" and rule.applies(scenario.day, key)]
            if not rows or not rules:
                continue
            active = self.model.new_bool_var(f"working:{key}")
            self.model.add_max_equality(active, [self.driver[row.id, key] for row in rows])
            activities = {row.id: tuple(event.activity(clock) for event in row.schedule.events) for row in rows}
            span = None
            for rule in rules:
                assert rule.metric is not None and rule.maximum_minutes is not None  # Rule.check_limit guarantees both for implemented rules
                start = period_start(scenario, rule)
                if rule.metric == "duty":
                    if span is None:
                        span = self.duty_span(key, rows)
                    used = consumption(driver.activities, start, scenario.start, "duty") + span
                else:
                    used = consumption(driver.activities, start, scenario.end, rule.metric) + sum(
                        consumption(activities[row.id], scenario.start, scenario.end, rule.metric) * self.driver[row.id, key] for row in rows)
                issue = Issue("DUTY_LIMIT", (key, rule.id), f"{key}の{rule.label}の上限は {rule.maximum_minutes}分です。")
                self.constrain(used <= rule.maximum_minutes * MINUTE_US, issue, active)

    def duty_span(self, driver: str, rows: list[Candidate]):
        scenario = self.data.scenario
        bound = DAY * MINUTE_US
        starts, ends = [], []
        for row in rows:
            selected = self.driver[row.id, driver]
            starts.append(bound + (row.schedule.start * MINUTE_US - bound) * selected)
            ends.append(row.schedule.end * MINUTE_US * selected)
        if fixed := duty_bounds(self.data.drivers[driver].activities, scenario.start, scenario.end):
            starts.append(fixed[0])
            ends.append(fixed[1])
        first = self.model.new_int_var(0, bound, f"day-start:{driver}")
        last = self.model.new_int_var(0, bound, f"day-end:{driver}")
        self.model.add_min_equality(first, starts)
        self.model.add_max_equality(last, ends)
        return last - first

    def inventory(self) -> None:
        movement: dict[tuple[str, str], dict[datetime, list]] = {key: defaultdict(list) for key in self.data.stocks}
        for key, stock in self.data.stocks.items():
            for event in stock.movements:
                movement[key][event.at].append(event.boxes)
        for row in self.rows:
            for container in row.capacity:
                variable = self.empty[row.id, container]
                for site, kind, at, direction in self.data.empty_times(row.schedule, container):
                    movement[site, kind][at].append(direction * variable)
        for key, stock in self.data.stocks.items():
            amount = stock.initial
            site = self.data.sites[stock.site].name
            issue = Issue("EMPTY_BALANCE", key, f"{site}で引取に使える空容器の数量を保つ必要があります。")
            for _, operations in sorted(movement[key].items()):
                amount += sum(operations)
                self.constrain(amount >= 0, issue)
            self.constrain(amount >= stock.required,
                           Issue("EMPTY_REQUIRED", key, f"{site}で期末までに空容器 {stock.required}個が必要です。"))

    def assignments(self, solver: cp_model.CpSolver) -> tuple[Assignment, ...]:
        return tuple(Assignment(trip=row.id,
                                vehicle=next(key for key in row.vehicles if solver.value(self.vehicle[row.id, key])),
                                driver=next(key for key in row.drivers if solver.value(self.driver[row.id, key])),
                                lots=tuple(lot.id for lot in row.lots if solver.value(self.load[row.id, lot.id])),
                                empties=tuple(EmptyLoad(container=key, boxes=amount) for key in row.capacity
                                              if (amount := solver.value(self.empty[row.id, key]))))
                     for row in self.rows if solver.value(self.active[row.id]))


def search(model: cp_model.CpModel, deadline: float) -> tuple[cp_model.CpSolver, cp_model.CpSolverStatus]:
    solver = cp_model.CpSolver()
    solver.parameters.num_search_workers = 1
    solver.parameters.max_time_in_seconds = max(0, deadline - monotonic())
    status = solver.solve(model)
    if status == cp_model.MODEL_INVALID:
        raise ValueError("物流の数理モデルを求解できませんでした。")
    return solver, status


def solve(data: Inputs, requested: str | None, time_limit: float, priority: PlanPriority = "cost") -> dict:
    started = monotonic()
    deadline = started + time_limit
    rows, excluded = candidates(data, requested)
    model = Encoding(data, rows, requested)
    # Each lot is assigned once. Minimizing total supply time maximizes total slack to the fixed due times.
    supply_time = None
    if priority == "deadline":
        supply_time = sum(row.schedule.line_supply * model.load[row.id, lot.id] for row in rows for lot in row.lots)
    model.model.minimize(model.cost_objective if supply_time is None else supply_time)
    if error := model.model.validate():
        raise ValueError(f"物流の数理モデルを検証できませんでした。{error}")
    solver, status = search(model.model, deadline)
    if supply_time is not None and status == cp_model.OPTIMAL:
        model.model.add(supply_time == solver.value(supply_time))
        model.model.add(model.cost_objective <= solver.value(model.cost_objective))
        model.model.minimize(model.cost_objective)
        refined_solver, refined_status = search(model.model, deadline)
        if refined_status in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
            solver, status = refined_solver, refined_status
        elif refined_status == cp_model.INFEASIBLE:
            raise ValueError("供給余裕を固定した費用計算が最初の解と一致しません。")
        else:
            status = cp_model.FEASIBLE
    result = {"status": solver.status_name(status), "requested_change": requested, "candidate_count": len(rows),
              "elapsed_seconds": round(monotonic() - started, 6), "time_limit_seconds": time_limit,
              "cost_yen": None, "lower_bound_yen": None, "assessment": None, "issues": [], "conflict_ids": []}
    if status in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
        checked = assess(data, model.assignments(solver), required_change=requested)
        if checked["verification"] == "FAIL":
            raise ValueError("求解結果と独立検証が一致しません。" + " ".join(item["message"] for item in checked["issues"]))
        cost = int(solver.value(model.cost))
        result.update(assessment=checked, cost_yen=cost)
        if priority == "cost":
            result["lower_bound_yen"] = cost if status == cp_model.OPTIMAL else max(0, floor(solver.best_objective_bound / model.tie_base))
        return result
    if status == cp_model.INFEASIBLE:
        core = set(solver.sufficient_assumptions_for_infeasibility())
        remaining = min(0.25, time_limit - (monotonic() - started))
        if remaining > 0 and len(core) > 1:
            model.model.clear_objective()
            solver.parameters.max_time_in_seconds = remaining
            if solver.solve(model.model) == cp_model.INFEASIBLE:
                core = set(solver.sufficient_assumptions_for_infeasibility())
        result["elapsed_seconds"] = round(monotonic() - started, 6)
        proof = [issue for issue, literal in model.groups.items() if literal.index in core]
        if any(item.uncertain for item in excluded):
            result["status"] = "UNKNOWN"
            result["issues"] = unique_issues([item for item in excluded if item.uncertain] + proof + excluded)
        else:
            result["conflict_ids"] = [{"code": issue.code, "subjects": list(issue.subjects)} for issue in proof]
            result["issues"] = unique_issues(proof + excluded)
        if not result["issues"]:
            result["issues"] = [Issue("NO_PLAN", (), "登録された候補の組合せで計画が成立しません。").record()]
        return result
    result["issues"] = [Issue("SEARCH_LIMIT", (), "探索時間内に実行可能な案または矛盾の証明が得られませんでした。", True).record()]
    return result
