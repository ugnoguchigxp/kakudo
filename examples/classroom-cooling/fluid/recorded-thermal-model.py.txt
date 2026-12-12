"""Simulate a classroom and schedule cooling with PyTorch derivatives."""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from functools import cache
from itertools import product
import json
from pathlib import Path

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, minimize
import torch


STEP_MINUTES = 15
STEP_HOURS = STEP_MINUTES / 60
STEPS = 96
AFTERNOON_START = 52  # 13:00
AFTERNOON_END = 64  # 16:00
PRECOOL_STEPS = 8
COMFORT_LOW = 24.0
COMFORT_HIGH = 27.0
RATED_KW = 4.0
COP = 3.0
INITIAL_C = 24.0
AIR_CAPACITY = 0.35  # kWh / °C, including fast-responding interior surfaces
MASS_CAPACITY = 5.0  # kWh / °C
OUTDOOR_CONDUCTANCE = 1.0 / 2.6  # kW / °C
MASS_CONDUCTANCE = 1.0 / 0.75  # kW / °C
THERMOSTAT_TARGET = 25.5
TEMP_TOLERANCE = 1e-5
PEAK_TOLERANCE = 1e-7
PRESET_WEATHER = (31, 34, 37)
PRESET_STARTS = (36, 40)
PRESET_ENDS = (60, 68)
PRESET_LIMITS = (None, 2.0, 1.4, 0.7)


@dataclass(frozen=True)
class Scenario:
    outdoor_max_c: float = 34.0
    class_start: int = 36
    class_end: int = 68
    afternoon_limit_kw: float | None = None

    def __post_init__(self):
        if not -20 <= self.outdoor_max_c <= 60:
            raise ValueError("外気の最高気温は −20〜60 ℃で指定してください。")
        if not 0 <= self.class_start < self.class_end <= STEPS:
            raise ValueError("授業の終了時刻は開始時刻より後にしてください。")
        if self.afternoon_limit_kw is not None and not 0 <= self.afternoon_limit_kw <= RATED_KW:
            raise ValueError(f"午後の電力上限は 0〜{RATED_KW:g} kW で指定してください。")

    @property
    def occupied(self):
        return slice(self.class_start, self.class_end + 1)


def heat_inputs(scenario: Scenario):
    hours = np.arange(STEPS + 1) * STEP_HOURS
    outdoor = scenario.outdoor_max_c - 5.75 * (1 - np.cos(2 * np.pi * (hours - 15) / 24))
    sunlight = 3.0 * np.maximum(0, np.sin(np.pi * (hours[:-1] - 6) / 12))
    occupied = np.zeros_like(sunlight)
    occupied[scenario.class_start : scenario.class_end] = 2.3
    return outdoor, sunlight, occupied


def weather_and_gains(scenario: Scenario):
    outdoor, sunlight, occupied = heat_inputs(scenario)
    return outdoor, sunlight + occupied


def power_caps(scenario: Scenario, *, precool: bool, lead_steps: int = PRECOOL_STEPS):
    caps = np.zeros(STEPS)
    start = max(0, scenario.class_start - lead_steps) if precool else scenario.class_start
    caps[start : scenario.class_end] = RATED_KW
    if scenario.afternoon_limit_kw is not None:
        afternoon = slice(AFTERNOON_START, AFTERNOON_END)
        caps[afternoon] = np.minimum(caps[afternoon], scenario.afternoon_limit_kw)
    return caps


@cache
def thermal_step():
    """Exact step for a frozen heat input, using an augmented heat balance."""
    generator = torch.tensor(
        [
            [-(OUTDOOR_CONDUCTANCE + MASS_CONDUCTANCE) / AIR_CAPACITY,
             MASS_CONDUCTANCE / AIR_CAPACITY, 1 / AIR_CAPACITY],
            [MASS_CONDUCTANCE / MASS_CAPACITY, -MASS_CONDUCTANCE / MASS_CAPACITY, 0],
            [0, 0, 0],
        ],
        dtype=torch.float64,
    )
    step = torch.matrix_exp(generator * STEP_HOURS)
    return step[:2, :2], step[:2, 2]


def thermal_load(outdoor, gains):
    return torch.as_tensor(OUTDOOR_CONDUCTANCE * outdoor[:-1] + gains, dtype=torch.float64)


def rollout(load, power):
    transition, heat = thermal_step()
    state = torch.full((2,), INITIAL_C, dtype=torch.float64)
    history = [state]
    for net_heat in load - COP * power:
        state = transition @ state + heat * net_heat
        history.append(state)
    return torch.stack(history)


@cache
def temperature_response():
    """Rows are room-temperature times and columns are electrical power intervals."""
    zeros = torch.zeros(STEPS, dtype=torch.float64)
    return torch.autograd.functional.jacobian(
        lambda power: rollout(zeros, power)[:, 0], zeros, vectorize=True
    ).numpy()


def normal_power(scenario: Scenario, load, *, lead_steps: int = 0):
    transition, heat = thermal_step()
    state = torch.full((2,), INITIAL_C, dtype=torch.float64)
    power = np.zeros(STEPS)
    caps = power_caps(scenario, precool=bool(lead_steps), lead_steps=lead_steps)
    cooling_response = COP * heat
    for index, (heat_input, cap) in enumerate(zip(load, caps, strict=True)):
        uncooled = transition @ state + heat * heat_input
        needed = (uncooled[0].item() - THERMOSTAT_TARGET) / cooling_response[0].item()
        power[index] = min(cap, max(0, needed))
        state = uncooled - cooling_response * power[index]
    return power


def minimize_linear(cost, initial, upper, constraints):
    result = minimize(
        lambda values: float(cost @ values),
        initial,
        jac=lambda _values: cost,
        bounds=Bounds(0, upper),
        constraints=constraints,
        method="SLSQP",
        options={"ftol": 1e-10, "maxiter": 400},
    )
    if not result.success:
        raise RuntimeError(f"冷房スケジュールの計算が収束しませんでした（{result.message}）。")
    return np.clip(result.x, 0, upper)


def optimize_power(scenario: Scenario, load, *, precool: bool):
    caps = power_caps(scenario, precool=precool)
    active = np.flatnonzero(caps)
    free = rollout(load, torch.zeros_like(load))[scenario.occupied, 0].numpy()
    response = temperature_response()[scenario.occupied][:, active]
    lower = COMFORT_LOW - free
    upper = COMFORT_HIGH - free
    if not len(active):
        return caps, bool(max(lower.max(), -upper.min()) <= TEMP_TOLERANCE)

    def expand(values):
        power = np.zeros(STEPS)
        power[active] = values
        return power

    # Phase 1 gives an always-feasible problem and measures the smallest band violation.
    relief = np.column_stack((np.vstack((response, -response)), np.ones(2 * len(free))))
    peak_cost = np.r_[np.zeros(len(active)), 1.0]
    relief_result = minimize_linear(
        peak_cost,
        np.r_[np.zeros(len(active)), max(0, lower.max(), -upper.min())],
        np.r_[caps[active], np.inf],
        [LinearConstraint(relief, np.r_[lower, -upper], np.inf)],
    )
    if relief_result[-1] > TEMP_TOLERANCE:
        return expand(relief_result[:-1]), False
    lower = lower - relief_result[-1]
    upper = upper + relief_result[-1]

    # Phase 2 minimizes z subject to each afternoon power being at most z.
    afternoon = (active >= AFTERNOON_START) & (active < AFTERNOON_END)
    peak_rows = np.column_stack((np.eye(len(active))[afternoon], -np.ones(afternoon.sum())))
    comfort_with_peak = np.column_stack((response, np.zeros(len(free))))
    constraints = [LinearConstraint(comfort_with_peak, lower, upper)]
    if len(peak_rows):
        constraints.append(LinearConstraint(peak_rows, -np.inf, 0))
    peak_result = minimize_linear(
        peak_cost,
        np.r_[relief_result[:-1], relief_result[:-1][afternoon].max(initial=0)],
        np.r_[caps[active], RATED_KW],
        constraints,
    )

    # Phase 3 saves energy within the afternoon peak found in phase 2.
    energy_caps = caps[active].copy()
    energy_caps[afternoon] = np.minimum(energy_caps[afternoon], peak_result[-1] + PEAK_TOLERANCE)
    values = minimize_linear(
        np.full(len(active), STEP_HOURS), peak_result[:-1], energy_caps,
        [LinearConstraint(response, lower, upper)],
    )
    power = expand(values)
    room = rollout(load, torch.from_numpy(power))[scenario.occupied, 0].numpy()
    if room.min() < COMFORT_LOW - TEMP_TOLERANCE or room.max() > COMFORT_HIGH + TEMP_TOLERANCE:
        raise RuntimeError("出力を再計算した結果、授業中の室温が設定範囲を外れました。")
    return power, True


def measure(power, room, scenario: Scenario):
    occupied = room[scenario.occupied]
    out_of_band = (occupied < COMFORT_LOW - TEMP_TOLERANCE) | (occupied > COMFORT_HIGH + TEMP_TOLERANCE)
    afternoon = power[AFTERNOON_START:AFTERNOON_END]
    before_class = power[:scenario.class_start]
    precool_steps = np.flatnonzero(before_class > 1e-5)
    day_peak = power.max()
    peak_steps = np.flatnonzero(power >= day_peak - PEAK_TOLERANCE)
    return {
        "class_min_c": round(float(occupied.min()), 5),
        "class_max_c": round(float(occupied.max()), 5),
        "outside_minutes": int(np.count_nonzero(out_of_band[:-1] | out_of_band[1:])) * STEP_MINUTES,
        "afternoon_peak_kw": round(float(afternoon.max()), 5),
        "day_peak_kw": round(float(day_peak), 5),
        "day_peak_step": int(peak_steps[0]) if day_peak > 1e-5 else None,
        "energy_kwh": round(float(power.sum() * STEP_HOURS), 5),
        "precool_start": int(precool_steps[0]) if len(precool_steps) else None,
        "precool_kwh": round(float(before_class.sum() * STEP_HOURS), 5),
    }


def run_simulation(scenario: Scenario):
    outdoor, gains = weather_and_gains(scenario)
    load = thermal_load(outdoor, gains)

    def series(power):
        room = rollout(load, torch.from_numpy(power))[:, 0].numpy()
        return {"room_c": room.round(5).tolist(), "power_kw": power.round(5).tolist(),
                "metrics": measure(power, room, scenario)}

    optimized, feasible = optimize_power(scenario, load, precool=True)
    without_precool, reference_feasible = optimize_power(scenario, load, precool=False)
    normal = series(normal_power(scenario, load))
    optimized_series = series(optimized)
    return {
        "version": 1,
        "scenario": asdict(scenario),
        "model": {"step_minutes": STEP_MINUTES, "comfort_low_c": COMFORT_LOW, "comfort_high_c": COMFORT_HIGH,
                  "afternoon_start": AFTERNOON_START, "afternoon_end": AFTERNOON_END, "rated_kw": RATED_KW,
                  "precool_steps": PRECOOL_STEPS},
        "outdoor_c": outdoor.round(5).tolist(),
        "normal": normal,
        "optimized": {**optimized_series, "feasible": feasible},
        "without_precool": {
            "feasible": reference_feasible,
            "afternoon_peak_kw": round(float(without_precool[AFTERNOON_START:AFTERNOON_END].max()), 5),
        },
    }


def write_presets(path: Path):
    conditions = product(PRESET_WEATHER, PRESET_STARTS, PRESET_ENDS, PRESET_LIMITS)
    lines = [json.dumps(run_simulation(Scenario(*values)), separators=(",", ":"), allow_nan=False)
             for values in conditions]
    path.write_text(
        "// Generated by simulate.py presets.\nwindow.classroomCoolingPresets = [\n"
        + ",\n".join(lines) + "\n];\n", encoding="utf-8"
    )


def time_step(value: str):
    try:
        hours, minutes = map(int, value.split(":"))
    except ValueError as error:
        raise argparse.ArgumentTypeError("時刻は HH:MM で指定してください。") from error
    if not (0 <= hours <= 24 and minutes in (0, 15, 30, 45) and (hours < 24 or minutes == 0)):
        raise argparse.ArgumentTypeError("時刻は 00:00〜24:00 の15分刻みで指定してください。")
    return (hours * 60 + minutes) // STEP_MINUTES


def main():
    parser = argparse.ArgumentParser(description="教室の冷房と授業中の室温を試算します。")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="指定条件の比較をJSONで出力する")
    run.add_argument("--outdoor-max", type=float, default=34.0, metavar="°C")
    run.add_argument("--class-start", type=time_step, default="09:00", metavar="HH:MM")
    run.add_argument("--class-end", type=time_step, default="17:00", metavar="HH:MM")
    run.add_argument("--afternoon-limit", type=float, metavar="kW")
    run.add_argument("--output", type=Path)
    presets = commands.add_parser("presets", help="ブラウザ表示用の組み合わせを再計算する")
    presets.add_argument("--output", type=Path, default=Path(__file__).with_name("presets.js"))
    args = parser.parse_args()
    try:
        if args.command == "presets":
            write_presets(args.output)
            return
        scenario = Scenario(args.outdoor_max, args.class_start, args.class_end, args.afternoon_limit)
        result = json.dumps(run_simulation(scenario), ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        if args.output:
            args.output.write_text(result, encoding="utf-8")
        else:
            print(result, end="")
    except ValueError as error:
        parser.error(str(error))
    except (OSError, RuntimeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
