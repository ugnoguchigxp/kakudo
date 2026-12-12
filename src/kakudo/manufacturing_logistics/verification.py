from __future__ import annotations

import hashlib
import json
from collections import Counter, defaultdict

from pydantic import TypeAdapter

from .inputs import Inputs, assignment_payload, put_boxes
from .models import Activity, Assignment, RESULT_SCHEMA, Scenario
from .rules import legal_result, rule_issues
from .timeline import Issue, Schedule, asset_issue, evidence_ok, lot_issues, schedule_issues, sweep


ASSIGNMENTS = TypeAdapter(tuple[Assignment, ...])


def input_hash(scenario: Scenario) -> str:
    encoded = json.dumps(scenario.model_dump(mode="json"), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def inventory(data: Inputs, movements: dict, issues: list[Issue]) -> list[dict]:
    summaries = []
    for key, stock in data.stocks.items():
        recorded = [(move.at, move.boxes, move.id) for move in stock.movements]
        by_time = defaultdict(list)
        for at, delta, reference in (*recorded, *movements.get(key, ())):
            by_time[at].append((delta, reference))
        amount = stock.initial
        history = []
        shortage = None
        for at, changes in sorted(by_time.items()):
            amount += sum(delta for delta, _ in changes)
            history.append({"at": at.isoformat(), "balance": amount,
                            "movements": [{"boxes": delta, "reference": reference} for delta, reference in sorted(changes, reverse=True)]})
            if amount < 0 and shortage is None:
                shortage = at
        name = data.sites[stock.site].name
        if shortage:
            issues.append(Issue("EMPTY_BALANCE", key, f"{name}の使用可能な空容器が {shortage:%H:%M} に不足します。"))
        if amount < stock.required:
            issues.append(Issue("EMPTY_REQUIRED", key, f"{name}の期末空容器は {amount}個で、必要な {stock.required}個に届きません。"))
        summaries.append({"site": stock.site, "site_name": name, "container": stock.container,
                          "container_name": data.containers[stock.container].name, "initial": stock.initial,
                          "ending": amount, "required": stock.required, "history": history})
    return summaries


def trip_loads(data: Inputs, assignment: Assignment, schedule: Schedule, issues: list[Issue]) -> dict:
    pattern = data.patterns[schedule.option.pattern]
    outbound: list[tuple[str | None, str, int, int]] = [(lot.id, lot.container, lot.gross_g_per_box, lot.boxes)
                for key in assignment.lots if (lot := data.lots.get(key)) is not None]
    inbound: list[tuple[str | None, str, int, int]] = [(None, item.container, container.empty_g, item.boxes) for item in assignment.empties
               if (container := data.containers.get(item.container)) is not None]
    if len(inbound) != len(assignment.empties):
        issues.append(Issue("EMPTY_ID", (assignment.trip,), "未登録の空容器が割り当てられています。"))
    if not evidence_ok(data.scenario, pattern.evidence):
        issues.append(Issue("LOAD_EVIDENCE", (assignment.trip, pattern.id), "積載パターンの承認根拠が不足しています。", True))
    if schedule.option.collect_empty != bool(assignment.empties):
        issues.append(Issue("PICKUP", (assignment.trip,), "便の空容器荷役枠と回収の割当が一致しません。"))
    if len({item.container for item in assignment.empties}) != len(assignment.empties):
        issues.append(Issue("EMPTY_DUPLICATE", (assignment.trip,), "同一の空容器種類が重複して指定されています。"))
    vehicle = data.vehicles.get(assignment.vehicle)
    results = {}
    for leg, layout, loads in (("outbound", pattern.outbound, outbound), ("inbound", pattern.inbound, inbound)):
        positions = put_boxes(layout, loads)
        grams = sum(weight * quantity for _, _, weight, quantity in loads)
        if positions is None or (vehicle is not None and grams > vehicle.payload_g):
            issues.append(Issue("PACKING", (assignment.trip, leg), "登録した積付け位置・荷姿・車両重量条件で積載できません。"))
        results[leg] = {"positions": positions, "grams": grams, "securing": layout.securing}
    return results


def assess(data: Inputs, assignments: tuple[Assignment, ...], *, baseline: bool = False,
           required_change: str | None = None) -> dict:
    """Reconstruct an exported assignment without using the solver's variables or totals."""
    scenario, clock = data.scenario, data.clock
    issues: list[Issue] = []
    legal: list[tuple[str, Issue]] = []
    lots: Counter[str] = Counter()
    services: Counter[str] = Counter()
    vehicle_use: dict[str, list] = defaultdict(list)
    driver_use: dict[str, list] = defaultdict(list)
    driver_activities: dict[str, list[Activity]] = defaultdict(list)
    dock_use: dict[str, list] = defaultdict(list)
    crew_use: dict[str, list] = defaultdict(list)
    moves: dict[tuple[str, str], list] = defaultdict(list)
    changes = set()
    trips = []
    for booking in scenario.bookings:
        dock_use[booking.site].append((booking.start, booking.end, booking.docks))
        crew_use[booking.site].append((booking.start, booking.end, booking.crews))
    for assignment in assignments:
        if (schedule := data.schedules.get(assignment.trip)) is None:
            issues.append(Issue("TRIP_ID", (assignment.trip,), "未登録の便が割り当てられています。"))
            continue
        route, option = schedule.route, schedule.option
        services[option.service] += 1
        issues.extend(schedule_issues(scenario, schedule, data.sites))
        interval = (clock.at(schedule.start), clock.at(schedule.end), 1)
        for key, pool, occupancy in ((assignment.vehicle, data.vehicles, vehicle_use), (assignment.driver, data.drivers, driver_use)):
            if (asset := pool.get(key)) is None:
                issues.append(Issue("ASSET_ID", (assignment.trip, key), "未登録の車両または乗務員が指定されています。"))
                continue
            occupancy[key].append(interval)
            if problem := asset_issue(scenario, clock, schedule, asset):
                issues.append(problem)
        driver_activities[assignment.driver].extend(event.activity(clock) for event in schedule.events)
        for event in schedule.events:
            if event.uses_dock:
                occupied = (clock.at(event.start), clock.at(event.end), 1)
                dock_use[event.site].append(occupied)
                crew_use[event.site].append(occupied)
        for key in assignment.lots:
            lots[key] += 1
            if (lot := data.lots.get(key)) is None:
                issues.append(Issue("LOT_ID", (assignment.trip, key), "未登録の輸送指示が割り当てられています。"))
            else:
                issues.extend(lot_issues(clock, schedule, lot, data.sites[route.destination]))
        for empty in assignment.empties:
            for site, container, at, direction in data.empty_times(schedule, empty.container):
                if (site, container) not in data.stocks:
                    issues.append(Issue("STOCK_EVIDENCE", (assignment.trip, site, container), "空容器在庫が登録されていません。", True))
                else:
                    moves[site, container].append((at, empty.boxes * direction, assignment.trip))
        if option.change:
            changes.add(option.change)
        loads = trip_loads(data, assignment, schedule, issues)
        trips.append(trip_record(data, schedule, assignment, loads))
    for key, count in services.items():
        if count > 1:
            issues.append(Issue("SERVICE_DUPLICATE", (key,), "同じ定期便の時刻案が重複しています。"))
    for key in data.lots:
        if lots[key] != 1:
            issues.append(Issue("LOT_COUNT", (key,), f"必須ロットの割当数は {lots[key]}件です。1便に割り当ててください。"))
    for usage, label in ((vehicle_use, "車両"), (driver_use, "乗務員")):
        for key, intervals in usage.items():
            if at := sweep(intervals, 1):
                issues.append(Issue("ASSET_DUPLICATE", (key,), f"{label}の割当が {at:%H:%M} に重複します。"))
    for key, site in data.sites.items():
        for intervals, capacity, label in ((dock_use[key], site.docks, "バース"), (crew_use[key], site.crews, "荷役班")):
            if at := sweep(intervals, capacity):
                issues.append(Issue("SITE_CAPACITY", (key,), f"{site.name}の{label}の利用上限を {at:%H:%M} に超えます。"))
    for key, added in driver_activities.items():
        if key in data.drivers:
            driver = data.drivers[key]
            operational, compliance = rule_issues(scenario, driver, (*driver.activities, *added))
            issues.extend(operational)
            legal.extend(compliance)
    if (baseline and changes) or (required_change and changes != {required_change}):
        issues.append(Issue("CHANGE", tuple(sorted(changes)), "試算条件に含まれない変更候補が使われています。"))
    stocks = inventory(data, moves, issues)
    status = "PASS" if not issues else ("UNKNOWN" if all(item.uncertain for item in issues) else "FAIL")
    verified_plan = report(data, trips, stocks, changes) if status == "PASS" else None
    return {"assignments": assignment_payload(assignments), "verification": status,
            "issues": [item.record() for item in issues],
            "law": legal_result(scenario, legal, set(driver_use), status == "PASS"), "plan": verified_plan}


def trip_record(data: Inputs, schedule: Schedule, assignment: Assignment, loads: dict) -> dict:
    def stamp(minute: int | None) -> str | None:
        return data.clock.at(minute).isoformat() if minute is not None else None

    return {"id": assignment.trip, "service": schedule.option.service, "route": schedule.route.id,
            "origin": schedule.route.origin, "destination": schedule.route.destination,
            "origin_name": data.sites[schedule.route.origin].name, "destination_name": data.sites[schedule.route.destination].name,
            "vehicle": assignment.vehicle, "driver": assignment.driver, "lots": list(assignment.lots),
            "delivered": [{"lot": key, "part": item.part, "quantity": item.quantity, "boxes": item.boxes} for key in assignment.lots
                          if (item := data.lots.get(key)) is not None],
            "empties": [item.model_dump(mode="json") for item in assignment.empties],
            "departure": stamp(schedule.departure), "arrival": stamp(schedule.arrival),
            "received": stamp(schedule.received), "line_supply": stamp(schedule.line_supply),
            "pickup_at": stamp(schedule.pickup_at), "return_departure": stamp(schedule.return_departure),
            "return_arrival": stamp(schedule.return_arrival), "empty_received": stamp(schedule.returned),
            "destination_slot": schedule.option.destination_slot.model_dump(mode="json"),
            "events": [item.record(data.clock) for item in schedule.events],
            "wait_minutes": sum(item.end - item.start for item in schedule.events if item.kind == "wait"),
            "work_minutes": sum(item.end - item.start for item in schedule.events),
            "distance_m": schedule.route.distance_m, "cost": schedule.option.cost.model_dump(mode="json"), "loads": loads}


def report(data: Inputs, trips: list[dict], stocks: list[dict], changes: set[str]) -> dict:
    costs = {key: sum(trip["cost"][key] for trip in trips) for key in ("vehicle_yen", "crew_yen", "handling_yen")}
    costs["changes_yen"] = sum(data.changes[key].cost_yen for key in changes)
    costs["total_yen"] = sum(costs.values())
    return {"trips": sorted(trips, key=lambda trip: (trip["departure"], trip["id"])), "stocks": stocks, "costs": costs,
            "changes": [data.changes[key].model_dump(mode="json") for key in sorted(changes)],
            "totals": {"lots": sum(len(item["lots"]) for item in trips), "trips": len(trips),
                       "empties": sum(empty["boxes"] for item in trips for empty in item["empties"]),
                       "wait_minutes": sum(item["wait_minutes"] for item in trips)}}


def compare_plans(current: dict | None, proposal: dict | None) -> dict[str, int] | None:
    if current is None or proposal is None:
        return None
    return {"cost_difference_yen": proposal["costs"]["total_yen"] - current["costs"]["total_yen"],
            "wait_difference_minutes": proposal["totals"]["wait_minutes"] - current["totals"]["wait_minutes"]}


def verify_result(scenario: Scenario, result: dict) -> dict:
    if not isinstance(result, dict) or result.get("schema_version") != RESULT_SCHEMA or result.get("input_sha256") != input_hash(scenario):
        return {"status": "FAIL", "reason": "入力の版またはハッシュが計画の記録と一致しません。"}
    if result.get("data_kind") != scenario.data_kind or result.get("rulebook_version") != scenario.rulebook.version:
        return {"status": "FAIL", "reason": "データ区分またはルールの版が入力と一致しません。"}
    if result.get("priority", "cost") not in ("cost", "deadline"):
        return {"status": "FAIL", "reason": "保存された試算方針を確認してください。"}
    data = Inputs(scenario)
    baseline = assess(data, scenario.baseline, baseline=True)
    if result.get("baseline") != baseline:
        return {"status": "FAIL", "reason": "現行便の検証結果が入力と一致しません。"}
    plans = 0
    proposed_plan = None
    if not isinstance(result.get("proposal"), dict) or not isinstance(result.get("alternatives"), list):
        return {"status": "FAIL", "reason": "試算結果の形式を確認してください。"}
    proposals = [result["proposal"], *result["alternatives"]]
    for index, proposal in enumerate(proposals):
        if not isinstance(proposal, dict):
            return {"status": "FAIL", "reason": "試算結果の形式を確認してください。"}
        requested = proposal.get("requested_change")
        if (index == 0 and requested != result.get("requested_change")) or (
                requested is not None and (not isinstance(requested, str) or requested not in data.changes)):
            return {"status": "FAIL", "reason": "試算に使った変更候補を確認してください。"}
        declared = proposal.get("assessment")
        if proposal.get("status") in ("OPTIMAL", "FEASIBLE"):
            if not isinstance(declared, dict):
                return {"status": "FAIL", "reason": "成立した案の割当と検証結果がありません。"}
            replayed = assess(data, ASSIGNMENTS.validate_python(declared.get("assignments")), required_change=requested)
            if replayed != declared or replayed["verification"] not in {"PASS", "UNKNOWN"}:
                return {"status": "FAIL", "reason": "便・在庫・費用・判定の記録が独立検証結果と一致しません。",
                        "issues": replayed["issues"]}
            if replayed["plan"] and proposal.get("cost_yen") != replayed["plan"]["costs"]["total_yen"]:
                return {"status": "FAIL", "reason": "求解結果の費用が便から再構成した値と一致しません。"}
            if index == 0:
                proposed_plan = replayed["plan"]
            plans += replayed["verification"] == "PASS"
        elif declared is not None or proposal.get("status") not in ("INFEASIBLE", "UNKNOWN"):
            return {"status": "FAIL", "reason": "求解状態と割当の記録が一致しません。"}
    if result.get("comparison") != compare_plans(baseline["plan"], proposed_plan):
        return {"status": "FAIL", "reason": "保存された費用差または荷待ち時間の差を再構成できません。"}
    return {"status": "PASS", "verified_plans": plans, "rulebook_version": scenario.rulebook.version}
