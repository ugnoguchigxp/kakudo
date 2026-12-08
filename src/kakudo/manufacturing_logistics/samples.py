from __future__ import annotations

from datetime import date, datetime, timedelta
from random import Random

from .models import Scenario


DAY = date(2026, 12, 8)
CASE_NAMES = {"nationwide": "本州・四国・九州の工場間輸送", "cost-comparison": "広域・荷待ち削減（費用比較）",
              "delayed": "荷揃い遅れ", "standard": "通常便",
              "empty-short": "空箱不足", "due-short": "供給期限が早い"}
CREW_YEN_PER_MINUTE = 35


def stamp(hour: str) -> str:
    return f"{DAY.isoformat()}T{hour}:00+09:00"


def window(start: str, end: str) -> dict:
    return {"start": stamp(start), "end": stamp(end)}


def site(key: str, capacity: int = 1) -> dict:
    return {"id": key, "name": f"工場{key}", "hours": [window("06:00", "20:00")], "docks": capacity,
            "crews": capacity, "load_seconds": 1800, "receive_seconds": 1800, "transfer_seconds": 900,
            "pickup_seconds": 900, "return_seconds": 900}


def position_layout(count: int, limit: int) -> dict:
    return {"positions": [{"id": f"P{index + 1:02}", "container": "BOX", "limit_g": limit} for index in range(count)],
            "allow_partial": True, "securing": "合成パターン。指定位置ごとに固定具を使用。"}


def trip(key: str, service: str, route: str, load: str, receiver_start: str, receiver_end: str,
         change: str | None = None) -> dict:
    return {"id": key, "service": service, "route": route, "pattern": "BOX-LAYOUT",
            "loading": window("06:00", "18:00"), "destination_slot": window(receiver_start, receiver_end),
            "returning": window("06:00", "20:00"), "load_at": stamp(load), "collect_empty": True,
            "check_before_seconds": 600, "check_after_seconds": 600,
            "cost": {"vehicle_yen": 7800, "crew_yen": 3000, "handling_yen": 1200}, "change": change}


def base(seed: int) -> dict:
    basis = {"kind": "synthetic", "reference": "E-001 合成の所要時間・資源・積付けパターン"}
    work = {"category": "synthetic", "implementation": "implemented", "source": "E-002 試算用の勤務条件",
            "evidence_required": "当日の運転・荷役・点検・荷待ち区間", "test_case": "duty-limit"}
    return {"day": DAY.isoformat(), "as_of": stamp("06:00"), "data_kind": "synthetic", "seed": seed,
            "vehicle_class": "TRUCK", "sites": [site("A"), site("B")],
            "vehicles": [{"id": "V01", "home": "A", "payload_g": 2_000_000, "availability": [window("06:00", "20:00")]}],
            "drivers": [{"id": "D01", "home": "A", "vehicle_classes": ["TRUCK"], "availability": [window("06:00", "20:00")]}],
            "routes": [{"id": "A-B", "origin": "A", "destination": "B", "outbound_seconds": 3600,
                        "inbound_seconds": 3600, "distance_m": 80000, "wait_at_destination": True, "evidence": basis}],
            "containers": [{"id": "BOX", "name": "通い箱", "empty_g": 1000}],
            "patterns": [{"id": "BOX-LAYOUT", "outbound": position_layout(16, 15000),
                          "inbound": position_layout(8, 1500), "evidence": basis}],
            "rulebook": {"version": "simulation-v1", "rules": [
                work | {"id": "SIM-DUTY", "label": "合成の日次拘束時間", "metric": "duty", "maximum_minutes": 540},
                work | {"id": "SIM-DRIVE", "label": "合成の日次運転時間", "metric": "drive", "maximum_minutes": 360},
                {"id": "JP-DRIVER-SCOPE", "label": "改善基準告示の適用範囲", "category": "law", "implementation": "unconfirmed",
                 "source": "https://hatarakikatasusume.mhlw.go.jp/truck02.html", "authority": "厚生労働省",
                 "checked_on": DAY.isoformat(), "evidence_required": "運転業務への主従事の実態、就業規則、勤務実績"},
            ]}}


def sample(case: str, seed: int = 1508) -> Scenario:
    raw = base(seed)
    if case == "nationwide":
        return Scenario.model_validate(nationwide(raw))
    if case == "cost-comparison":
        return Scenario.model_validate(cost_comparison(nationwide(raw)))
    if case == "benchmark":
        return Scenario.model_validate(benchmark(raw, seed))
    if case not in CASE_NAMES:
        raise ValueError(f"合成シナリオ {case} がありません。")
    raw.update(title=CASE_NAMES[case],
               lots=[{"id": "LOT1", "part": "組立部品", "origin": "A", "destination": "B", "quantity": 80,
                      "units_per_box": 10, "container": "BOX", "gross_g_per_box": 10000,
                      "ready_at": stamp("08:30" if case == "standard" else "09:00"),
                      "due_at": stamp("11:14" if case == "due-short" else "11:15")}],
               stocks=[{"site": "A", "container": "BOX", "initial": 0, "required": 8},
                       {"site": "B", "container": "BOX", "initial": 7 if case == "empty-short" else 8, "required": 0}],
               trips=[trip("REGULAR", "DAILY", "A-B", "08:30", "10:00", "10:45"),
                      trip("LATER", "DAILY", "A-B", "09:00", "10:30", "11:15", "MOVE-DOCK")],
               changes=[{"id": "MOVE-DOCK", "title": "工場Bの作業枠を30分後ろへ", "approval_by": "工場Bの受入担当",
                         "cost_yen": 2000}],
               baseline=[{"trip": "REGULAR", "vehicle": "V01", "driver": "D01", "lots": ["LOT1"],
                          "empties": [{"container": "BOX", "boxes": 8}]}])
    return Scenario.model_validate(raw)


NATIONWIDE_SITES = {
    "AOMORI": "青森", "MORIOKA": "盛岡", "SENDAI": "仙台", "KORIYAMA": "郡山", "UTSUNOMIYA": "宇都宮", "KAWAGOE": "川越",
    "KOFU": "甲府", "NIIGATA": "新潟", "JOETSU": "上越",
    "NAGANO": "長野", "KOMAKI": "小牧", "SUITA": "吹田", "OKAYAMA": "岡山", "TAKAMATSU": "高松", "HIROSHIMA": "広島",
    "SHIMONOSEKI": "下関", "FUKUOKA": "福岡", "KUMAMOTO": "熊本", "KAGOSHIMA": "鹿児島",
}

# The first lane is editable in the demo. Each row specifies the road, loading time, one-way minutes and km.
NATIONWIDE_LANES = (
    ("KAWAGOE-KOFU", "07:20", 110, 114),
    ("AOMORI-MORIOKA", "07:00", 155, 188),
    ("MORIOKA-SENDAI", "07:30", 160, 177),
    ("SENDAI-KORIYAMA", "09:00", 115, 136),
    ("KORIYAMA-UTSUNOMIYA", "08:00", 105, 116),
    ("UTSUNOMIYA-KAWAGOE", "08:15", 100, 114),
    ("KORIYAMA-NIIGATA", "09:10", 150, 159),
    ("NIIGATA-JOETSU", "08:30", 105, 118),
    ("JOETSU-NAGANO", "07:45", 75, 82),
    ("NAGANO-KOFU", "08:30", 135, 147),
    ("KOFU-KOMAKI", "10:00", 180, 244),
    ("KOMAKI-SUITA", "08:00", 155, 174),
    ("SUITA-OKAYAMA", "08:30", 150, 173),
    ("OKAYAMA-TAKAMATSU", "07:15", 75, 73),
    ("OKAYAMA-HIROSHIMA", "09:00", 130, 154),
    ("HIROSHIMA-SHIMONOSEKI", "08:05", 165, 193),
    ("SHIMONOSEKI-FUKUOKA", "08:30", 85, 85),
    ("FUKUOKA-KUMAMOTO", "08:10", 90, 110),
    ("KUMAMOTO-KAGOSHIMA", "08:00", 150, 177),
)


def shift_time(hour: str, minutes: int) -> str:
    return (datetime.fromisoformat(stamp(hour)) + timedelta(minutes=minutes)).strftime("%H:%M")


def nationwide(raw: dict) -> dict:
    vehicle, driver, road = raw["vehicles"][0], raw["drivers"][0], raw["routes"][0]
    raw.update(title=CASE_NAMES["nationwide"], sites=[site(key) | {"name": name} for key, name in NATIONWIDE_SITES.items()],
               vehicles=[], drivers=[], routes=[], trips=[], lots=[], baseline=[],
               changes=[{"id": "KOFU-LATER", "title": "川越便の甲府受入を10:30へ変更", "approval_by": "甲府の受入担当", "cost_yen": 3000}])
    # Each return rack has eight fixed positions. Distinct lanes share site stock, docks and crews.
    boxes = len(raw["patterns"][0]["inbound"]["positions"])
    raw["patterns"][0]["inbound"]["allow_partial"] = False
    stocks = {key: {"site": key, "container": "BOX", "initial": 0, "required": 0} for key in NATIONWIDE_SITES}
    parts = ("金属加工部品", "組立部品", "樹脂成形部品", "電子部品")
    for index, (route_id, load, drive, distance) in enumerate(NATIONWIDE_LANES, start=1):
        origin, destination = route_id.split("-")
        vehicle_id, driver_id, run = f"V{index:02}", f"D{index:02}", f"RUN{index:02}"
        raw["vehicles"].append(vehicle | {"id": vehicle_id, "home": origin})
        raw["drivers"].append(driver | {"id": driver_id, "home": origin})
        raw["routes"].append(road | {"id": route_id, "origin": origin, "destination": destination,
                                     "outbound_seconds": drive * 60, "inbound_seconds": drive * 60, "distance_m": distance * 1000,
                                     "evidence": {"kind": "synthetic", "reference": "E-005 広域デモの所要時間・道路形状"}})
        receive = shift_time(load, 30 + drive)
        cost = {"vehicle_yen": 5000 + 100 * distance, "crew_yen": 2000 + 2 * drive * CREW_YEN_PER_MINUTE, "handling_yen": 1200}
        raw["trips"].append(trip(run, run, route_id, load, receive, shift_time(receive, 45)) | {"cost": cost})
        if index == 1:
            raw["trips"].append(trip("RUN01-LATER", run, route_id, "08:10", "10:30", "11:15", "KOFU-LATER") | {"cost": cost})
        due = "11:15" if index == 1 else shift_time(receive, 45)
        lot_ids = []
        for offset, part in enumerate((parts[index % len(parts)], parts[(index + 1) % len(parts)]), start=1):
            lot_id = f"{run}-L{offset}"
            lot_ids.append(lot_id)
            raw["lots"].append({"id": lot_id, "part": part, "origin": origin, "destination": destination,
                                "quantity": 25 + (index + offset) % 4 * 10, "units_per_box": 10, "container": "BOX",
                                "gross_g_per_box": 10000, "ready_at": stamp(load), "due_at": stamp(due)})
        stocks[origin]["required"] += boxes
        stocks[destination]["initial"] += boxes
        raw["baseline"].append({"trip": run, "vehicle": vehicle_id, "driver": driver_id, "lots": lot_ids,
                                "empties": [{"container": "BOX", "boxes": boxes}]})
    raw["stocks"] = list(stocks.values())
    return raw


def cost_comparison(raw: dict) -> dict:
    early = next(item for item in raw["trips"] if item["id"] == "RUN01")
    later = next(item for item in raw["trips"] if item["id"] == "RUN01-LATER")
    # Both trips use the 10:30 receiving slot. The early trip can wait off the dock.
    early["destination_slot"] = later["destination_slot"]
    waiting = datetime.fromisoformat(later["load_at"]) - datetime.fromisoformat(early["load_at"])
    waiting_minutes = waiting // timedelta(minutes=1)
    early["cost"] = early["cost"] | {"crew_yen": early["cost"]["crew_yen"] + CREW_YEN_PER_MINUTE * waiting_minutes}
    later["change"] = "KAWAGOE-LATER"
    raw["trips"].append(trip("RUN01-EARLY", later["service"], later["route"], "06:55", "09:15", "10:00", "KAWAGOE-EARLY")
                        | {"cost": later["cost"]})
    for lot in raw["lots"]:
        if (lot["origin"], lot["destination"]) == ("KAWAGOE", "KOFU"):
            lot["ready_at"] = stamp("06:55")
    raw.update(title=CASE_NAMES["cost-comparison"],
               changes=[{"id": "KAWAGOE-LATER", "title": "川越便の荷積み開始を08:10へ変更",
                         "approval_by": "川越の出荷担当", "cost_yen": 500},
                        {"id": "KAWAGOE-EARLY", "title": "甲府の受入を09:15に前倒し",
                         "approval_by": "川越の出荷担当と甲府の受入担当", "cost_yen": 4000}])
    return raw


def benchmark(raw: dict, seed: int) -> dict:
    rng = Random(seed)
    raw.update(title="3拠点・5台・20ロット", sites=[site("A", 2), site("B", 2), site("C", 2)])
    vehicle, driver, route = raw["vehicles"][0], raw["drivers"][0], raw["routes"][0]
    raw["vehicles"] = [vehicle | {"id": f"V{index + 1:02}"} for index in range(5)]
    raw["drivers"] = [driver | {"id": f"D{index + 1:02}"} for index in range(5)]
    raw["routes"].append(route | {"id": "A-C", "destination": "C"})
    raw["stocks"] = [{"site": key, "container": "BOX", "initial": 0 if key == "A" else 16,
                      "required": 8 if key == "A" else 0} for key in ("A", "B", "C")]
    raw["lots"], raw["trips"], raw["baseline"], raw["changes"] = [], [], [], []
    for index, (hour, destination) in enumerate(((7, "B"), (7, "C"), (11, "B"), (11, "C"), (15, "B")), start=1):
        key = f"RUN{index}"
        kept = trip(key, key, f"A-{destination}", f"{hour:02}:00", f"{hour + 1:02}:30", f"{hour + 2:02}:15")
        shift = f"SLOT{index}"
        raw["trips"].extend([kept, trip(f"ALT{index}", key, f"A-{destination}", f"{hour:02}:15",
                                        f"{hour + 1:02}:45", f"{hour + 2:02}:30", shift)])
        raw["changes"].append({"id": shift, "title": f"工場{destination}の受入を15分後ろへ", "approval_by": "受入担当", "cost_yen": 1000})
        names = []
        for item in range(4):
            lot_id = f"L{index}{item + 1}"
            names.append(lot_id)
            raw["lots"].append({"id": lot_id, "part": "組立部品", "origin": "A", "destination": destination,
                                "quantity": rng.randint(10, 29), "units_per_box": 10, "container": "BOX", "gross_g_per_box": 10000,
                                "ready_at": stamp(f"{hour:02}:00"), "due_at": stamp(f"{hour + 2:02}:30")})
        raw["baseline"].append({"trip": key, "vehicle": f"V{index:02}", "driver": f"D{index:02}", "lots": names,
                                "empties": [{"container": "BOX", "boxes": 2}]})
    return raw
