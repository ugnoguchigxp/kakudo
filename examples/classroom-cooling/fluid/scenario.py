"""Shared inputs for the controller, CFD geometry, and the replay."""

from itertools import product
import json
from pathlib import Path

from simulate import (
    AFTERNOON_END, AFTERNOON_START, COMFORT_HIGH, INITIAL_C, STEPS, STEP_HOURS,
    STEP_MINUTES, Scenario, heat_inputs, normal_power, rollout, thermal_load,
)


SOURCE = Path(__file__).with_name("scenario.json")
SCHEMA = "classroom-cooling-fluid.v2"


def comparison():
    settings = json.loads(SOURCE.read_text(encoding="utf-8"))
    scenario = Scenario(**settings["scenario"])
    early_steps = settings["early_minutes"] // STEP_MINUTES
    interval_s = STEP_MINUTES * 60
    class_start = scenario.class_start * interval_s
    class_end = scenario.class_end * interval_s
    radius = settings["detail_radius_s"]
    transitions = ((scenario.class_start - early_steps) * interval_s, class_start, class_end)
    details = [{"event_s": when, "start_s": when - radius, "end_s": when + radius} for when in transitions]
    outdoor, solar, occupied = heat_inputs(scenario)
    load = thermal_load(outdoor, solar + occupied)
    modes = []
    for identifier, lead in (("normal", 0), ("early", early_steps)):
        power = normal_power(scenario, load, lead_steps=lead)
        history = rollout(load, power)
        modes.append({
            "id": identifier,
            "allowed_at_s": (scenario.class_start - lead) * interval_s,
            "power_kw": power.tolist(),
            "wall_c": history[:-1, 1].tolist(),
            "energy_kwh": float(power.sum() * STEP_HOURS),
            "afternoon_peak_kw": float(power[AFTERNOON_START:AFTERNOON_END].max()),
        })
    seats = [
        {"id": f"{row + 1}-{column + 1}", "row": row + 1, "column": column + 1,
         "position_m": [x, settings["seat_height_m"], z]}
        for (row, z), (column, x) in product(enumerate(settings["seat_z_m"]), enumerate(settings["seat_x_m"]))
    ]
    spacing = settings["sample_spacing_m"]
    room = settings["room_m"]
    slices = {
        "horizontal": {
            "shape": [round(room["width"] / spacing), round(room["depth"] / spacing)],
            "origin_m": [spacing / 2, settings["seat_height_m"], spacing / 2],
            "u_axis": 0, "v_axis": 2, "spacing_m": spacing,
        },
        "vertical": {
            "shape": [round(room["depth"] / spacing), round(room["height"] / spacing)],
            "origin_m": [sum(settings["supply_m"]["x"]) / 2, spacing / 2, spacing / 2],
            "u_axis": 2, "v_axis": 1, "spacing_m": spacing,
        },
    }
    # Include the jet and intake heights and sample close to the front wall.
    velocity_grid = [
        [0.035, *[0.25 + 0.5 * i for i in range(16)], room["width"] - 0.035],
        [0.035, 0.4, 0.75, 1.1, 1.55, 1.92, 2.10, 2.40, 2.57, 2.70, room["height"] - 0.035],
        [0.035, 0.18, 0.42, *[0.75 + 0.5 * i for i in range(13)], room["depth"] - 0.035],
    ]
    return {
        **settings,
        "schema": SCHEMA,
        "replay_end_s": STEPS * interval_s,
        "shared_end_s": details[0]["start_s"],
        "class_start_s": class_start,
        "class_end_s": class_end,
        "afternoon_start_s": AFTERNOON_START * interval_s,
        "afternoon_end_s": AFTERNOON_END * interval_s,
        "power_interval_s": interval_s,
        "threshold_c": COMFORT_HIGH,
        "initial_air_c": INITIAL_C,
        "outdoor_c": outdoor[:-1].tolist(),
        "solar_kw": solar.tolist(),
        "occupied_kw": occupied.tolist(),
        "modes": modes,
        "seats": seats,
        "slices": slices,
        "velocity_grid_m": velocity_grid,
        "detail_windows": details,
    }


def slice_points(section):
    columns, rows = section["shape"]
    for row, column in product(range(rows), range(columns)):
        point = section["origin_m"].copy()
        point[section["u_axis"]] += column * section["spacing_m"]
        point[section["v_axis"]] += row * section["spacing_m"]
        yield point


def sample_points(inputs):
    points = [point for section in inputs["slices"].values() for point in slice_points(section)]
    points.extend(seat["position_m"] for seat in inputs["seats"])
    return points


def velocity_points(inputs):
    x, y, z = inputs["velocity_grid_m"]
    return [(a, b, c) for c, b, a in product(z, y, x)] + [seat["position_m"] for seat in inputs["seats"]]


def sample_times(inputs, start, stop):
    times = set(range(start, stop + 1, inputs["sample_period_s"]))
    for window in inputs["detail_windows"]:
        times.update(range(max(start, window["start_s"]), min(stop, window["end_s"]) + 1))
    return sorted(times)
