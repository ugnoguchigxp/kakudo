"""Generate and verify the two classroom replays with OpenFOAM v2406."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import mkdtemp
from time import perf_counter

import numpy as np

DEMO = Path(__file__).resolve().parents[1]
if __name__ == "__main__":
    sys.path.insert(0, str(DEMO))

from fluid import foam, replay
from fluid.scenario import SOURCE, comparison, sample_points, sample_times, velocity_points
from simulate import COP


@dataclass(frozen=True)
class Grid:
    cell_m: float
    max_co: float
    max_step_s: float

    def options(self):
        return {"max_co": self.max_co, "max_step": self.max_step_s}


BASE = Grid(0.25, 6.0, 4.0)
HALF_STEP = Grid(BASE.cell_m, BASE.max_co / 2, BASE.max_step_s / 2)
FINE = Grid(0.20, HALF_STEP.max_co, HALF_STEP.max_step_s)


def execute(case, command, end_s=None):
    suffix = f"-{end_s}" if end_s is not None else ""
    logfile = case / f"{command}{suffix}.log"
    start = perf_counter()
    with logfile.open("w", encoding="utf-8") as log:
        result = subprocess.run([command], cwd=case, stdout=log, stderr=subprocess.STDOUT, check=False)
    if result.returncode:
        raise RuntimeError(f"{case.name}: {command} failed ({result.returncode}). See {logfile}")
    return perf_counter() - start


def calculate(case, mesh=False, end_s=None):
    if mesh:
        execute(case, "blockMesh")
        execute(case, "checkMesh")
        if "Mesh OK." not in (case / "checkMesh.log").read_text(encoding="utf-8"):
            raise RuntimeError(f"{case.name}: checkMesh failed. See {case / 'checkMesh.log'}")
        execute(case, "topoSet")
    label = f"{case.parent.name}/{case.name}" + (f" → {end_s}s" if end_s is not None else "")
    print(f"Calculating {label}…", flush=True)
    seconds = execute(case, foam.SOLVER, end_s)
    print(f"Calculated {label} in {seconds:.1f} s", flush=True)
    return seconds


def read_balance(case):
    paths = sorted((case / "postProcessing/balance").glob("*.dat"), key=lambda path: float(path.stem))
    if not paths:
        raise RuntimeError(f"{case.name}: expected a complete heat balance log")
    sample = np.concatenate([np.loadtxt(path, comments="#", ndmin=2) for path in paths])
    if not len(sample) or sample.shape[1] != 10 or not np.isfinite(sample).all() or not (np.diff(sample[:, 0]) > 0).all():
        raise RuntimeError(f"{case.name}: invalid heat balance")
    return sample


def read_probes(case, name, field, count):
    paths = sorted((case / "postProcessing" / name).glob(f"*/{field}"), key=lambda path: float(path.parent.name))
    if not paths:
        raise RuntimeError(f"{case.name}: expected {field} probes")
    frames = {}
    bounds = 80 if field == "T" else 10
    offset = foam.KELVIN if field == "T" else 0
    brackets = str.maketrans("()", "  ")
    for path in paths:
        with path.open(encoding="utf-8") as samples:
            for line in samples:
                if line.startswith("#") or not line.strip():
                    continue
                row = np.fromstring(line.translate(brackets), sep=" ")
                if row.size != count + 1 or not np.isfinite(row).all():
                    raise RuntimeError(f"{case.name}: invalid {field} probes in {path}")
                when = int(round(row[0]))
                values = row[1:] - offset
                if abs(when - row[0]) > 1e-6 or np.max(abs(values)) > bounds:
                    raise RuntimeError(f"{case.name}: invalid {field} probe sample at {row[0]}")
                if when in frames and not np.allclose(frames[when], values, atol=1e-6, rtol=0):
                    raise RuntimeError(f"{case.name}: {field} discontinuity at restart time {when}")
                frames[when] = values
    return frames


def heat_audit(case, inputs, mode, start_s, end_s, initial_k, balance=None):
    if balance is None:
        balance = read_balance(case)
    seconds, dt, mean_k, supply, exhausted, extracted = balance[:, :6].T
    middle = seconds - dt / 2
    interval = inputs["power_interval_s"]
    indices = (middle / interval).astype(int).clip(0, len(mode["power_kw"]) - 1)
    watts = 1000 * COP * np.asarray(mode["power_kw"])[indices]
    flow = inputs["flow_m3_s"]
    expected_flow = np.where(watts > 0, flow, 0)
    flow_error = max(np.max(abs(supply - exhausted)), np.max(abs(supply - expected_flow))) / flow
    if flow_error > 0.01:
        raise RuntimeError(f"{case.name}: mass flow error {flow_error:.3%}")

    stored_per_kelvin = foam.AIR_HEAT_CAPACITY * np.prod(list(inputs["room_m"].values())) + foam.fast_storage(inputs)
    heat_error = 0.0
    cooling_error = 0.0
    for start in range(start_s, end_s, interval):
        stop = min(start + interval, end_s)
        within = (middle >= start) & (middle < stop)
        if not within.any() or abs(dt[within].sum() - (stop - start)) > 0.01:
            raise RuntimeError(f"{case.name}: missing heat balance steps at {start} s")
        measured_sink = np.dot(extracted[within], dt[within])
        expected_sink = np.dot(watts[within], dt[within])
        if expected_sink:
            cooling_error = max(cooling_error, abs(measured_sink - expected_sink) / expected_sink)
        elif abs(measured_sink) > 1e-4:
            raise RuntimeError(f"{case.name}: extraction while cooling is off")
        contributions = np.r_[-measured_sink, balance[within, 6:].T @ dt[within]]
        delta = stored_per_kelvin * (mean_k[within][-1] - initial_k)
        total_transfer = np.abs(contributions).sum()
        if total_transfer > 0:
            heat_error = max(heat_error, abs(delta - contributions.sum()) / total_transfer)
        initial_k = mean_k[within][-1]
    if cooling_error > 0.05 or heat_error > 0.05:
        raise RuntimeError(f"{case.name}: cooling error {cooling_error:.2%}, heat balance error {heat_error:.2%}")
    print(f"{case.name}: mass {flow_error:.3%}, cooling {cooling_error:.3%}, heat {heat_error:.3%}", flush=True)
    return {"flow_error": flow_error, "cooling_error": cooling_error, "heat_error": heat_error}


def numerical_check(directory, inputs, *, heat_w, until_s, storage):
    inputs = {**inputs, "solar_kw": [0], "occupied_kw": [heat_w / 1000]}
    mode = {**inputs["modes"][0], "power_kw": [0]}
    foam.write_case(directory, inputs, mode, cell_size=0.5, until_s=until_s,
                    max_co=2, max_step=20 if heat_w == 0 else 2, envelope=False, probes=False, storage=storage)
    calculate(directory, mesh=True)
    baseline = inputs["initial_air_c"] + foam.KELVIN
    balance = read_balance(directory)
    capacity = foam.AIR_HEAT_CAPACITY * np.prod(list(inputs["room_m"].values()))
    if storage:
        capacity += foam.fast_storage(inputs)
    expected = baseline + heat_w * until_s / capacity
    error = abs(balance[-1, 2] - expected) if heat_w else np.max(abs(balance[:, 2] - baseline))
    if error > (0.10 if heat_w else 0.05):
        raise RuntimeError(f"{directory.name}: analytical temperature error {error:.5f} °C")
    print(f"{directory.name}: analytical temperature error {error:.6f} °C", flush=True)
    return float(error)


def segments(inputs, start_s, until_s):
    cursor = start_s
    for window in inputs["detail_windows"]:
        start = min(window["start_s"], until_s)
        end = min(window["end_s"], until_s)
        if cursor < start:
            yield start, inputs["sample_period_s"]
            cursor = start
        if cursor < end:
            yield end, 1
            cursor = end
    if cursor < until_s:
        yield until_s, inputs["sample_period_s"]


def simulate_modes(directory, inputs, grid, until_s, mode_ids=("normal", "early"), *, seats_only=False):
    warmup = directory / "warmup"
    split_s = inputs["shared_end_s"]
    cells = foam.write_case(warmup, inputs, inputs["modes"][0], cell_size=grid.cell_m,
                            until_s=split_s, seats_only=seats_only, **grid.options())
    calculate(warmup, mesh=True, end_s=split_s)

    def run_mode(mode):
        branch = directory / mode["id"]
        shutil.copytree(warmup, branch, ignore=shutil.ignore_patterns("*.log", "postProcessing"))
        foam.write_schedule(branch, inputs, mode)
        duration = 0.0
        for end, period in segments(inputs, split_s, until_s):
            foam.write_controls(branch, inputs, until_s=end, restart=True, seats_only=seats_only,
                                sample_interval_s=period, **grid.options())
            duration += calculate(branch, end_s=end)
        return mode["id"], {"cells": cells, "calculation_seconds": duration}

    with ThreadPoolExecutor(max_workers=len(mode_ids)) as pool:
        return dict(pool.map(run_mode, (mode for mode in inputs["modes"] if mode["id"] in mode_ids)))


def collect_modes(directory, inputs, until_s, runs, *, seats_only=False):
    split = inputs["shared_end_s"]
    temperature_count = len(inputs["seats"]) if seats_only else len(sample_points(inputs))
    velocity_count = 3 * (len(inputs["seats"]) if seats_only else len(velocity_points(inputs)))
    initial = inputs["initial_air_c"]
    warmup = directory / "warmup"
    common_balance = read_balance(warmup)
    common_t = read_probes(warmup, "temperature", "T", temperature_count)
    common_u = read_probes(warmup, "velocity", "U", velocity_count)
    common_t.setdefault(0, np.full(temperature_count, initial))
    common_u.setdefault(0, np.zeros(velocity_count))
    expected = sample_times(inputs, 0, until_s)
    results = {}
    for mode in inputs["modes"]:
        key = mode["id"]
        if key not in runs:
            continue
        branch = directory / key
        probes = []
        for name, field, count, common in (
            ("temperature", "T", temperature_count, common_t), ("velocity", "U", velocity_count, common_u),
        ):
            series = read_probes(branch, name, field, count)
            if split in series and not np.allclose(series.pop(split), common[split], rtol=0, atol=1e-6):
                raise RuntimeError(f"{branch}: {field} changed at the common initial field")
            frames = common | series
            if sorted(frames) != expected:
                missing = sorted(set(expected) - frames.keys())[:6]
                extra = sorted(frames.keys() - set(expected))[:6]
                raise RuntimeError(f"{branch}: missing {field} times {missing}, unexpected times {extra}")
            probes.append(frames)
        balance = np.concatenate([common_balance, read_balance(branch)])
        if not (np.diff(balance[:, 0]) > 0).all():
            raise RuntimeError(f"{branch}: overlapping heat balance steps")
        audit = heat_audit(branch, inputs, mode, 0, until_s, initial + foam.KELVIN, balance=balance)
        results[key] = {"probe_c": probes[0], "probe_u": probes[1], **runs[key], **audit}
    return results


def check_seat_sensitivity(name, reference, tested, inputs, seconds, tolerance):
    seats = len(inputs["seats"])
    error = max(np.max(abs(reference[identifier]["probe_c"][when][-seats:] - check["probe_c"][when][-seats:]))
                for identifier, check in tested.items() for when in seconds)
    if error > tolerance:
        raise RuntimeError(f"{name}: seat temperature sensitivity {error:.4f} °C exceeds {tolerance} °C")
    return float(error)


def near_threshold_seats(inputs, reference, refined, half_step, seconds, margin):
    seats = inputs["seats"]
    results = {"reference_c": reference, "refined_c": refined, "half_step_c": half_step}
    samples = []
    for mode in inputs["modes"]:
        key = mode["id"]
        for second in seconds:
            values = {name: result[key]["probe_c"][second][-len(seats):] for name, result in results.items()}
            for index, seat in enumerate(seats):
                temperatures = {name: float(series[index]) for name, series in values.items()}
                if any(abs(c - inputs["threshold_c"]) <= margin for c in temperatures.values()):
                    samples.append({"mode": key, "time_s": second,
                                    "seat_id": seat["id"], **temperatures})
    return samples


def input_digest(*, recorded=False):
    thermal = DEMO / "fluid" / "recorded-thermal-model.py.txt" if recorded else (
        DEMO.parents[1] / "src" / "kakudo" / "cooling" / "thermal.py"
    )
    sources = [SOURCE, thermal, *sorted(SOURCE.parent.glob("*.H")),
               SOURCE.parent / "foam.py", SOURCE.parent / "scenario.py"]
    return sha256(b"\0".join([*(path.read_bytes() for path in sources), repr((BASE, FINE, HALF_STEP)).encode()])).hexdigest()


def run_solver_cases(workspace, inputs):
    class_s = inputs["class_start_s"]
    checkpoints = (class_s, class_s + 900)
    with ThreadPoolExecutor(max_workers=7) as pool:
        jobs = {
            "uniform_error_c": pool.submit(numerical_check, workspace / "uniform", inputs,
                                          heat_w=0, until_s=3600, storage=True),
            "heating_error_c": pool.submit(numerical_check, workspace / "heated", inputs,
                                          heat_w=402, until_s=600, storage=False),
            "heating_with_storage_error_c": pool.submit(numerical_check, workspace / "heated-with-storage", inputs,
                                                       heat_w=402, until_s=600, storage=True),
            "reference": pool.submit(simulate_modes, workspace / "standard", inputs, BASE, inputs["replay_end_s"]),
            "refined": pool.submit(simulate_modes, workspace / "fine-grid", inputs, FINE, checkpoints[-1],
                                   seats_only=True),
            "half_step": pool.submit(simulate_modes, workspace / "half-step", inputs, HALF_STEP, checkpoints[-1],
                                     seats_only=True),
            "repeat": pool.submit(simulate_modes, workspace / "repeated", inputs, BASE, class_s, ("early",),
                                  seats_only=True),
        }
        return {key: job.result() for key, job in jobs.items()}


def export_cases(workspace, output, inputs, runs, original_inputs):
    class_s = inputs["class_start_s"]
    checkpoints = (class_s, class_s + 900)
    if input_digest() != original_inputs:
        raise RuntimeError("Classroom solver inputs changed during generation.")
    reference = collect_modes(workspace / "standard", inputs, inputs["replay_end_s"], runs["reference"])
    refined = collect_modes(workspace / "fine-grid", inputs, checkpoints[-1], runs["refined"], seats_only=True)
    half_step = collect_modes(workspace / "half-step", inputs, checkpoints[-1], runs["half_step"], seats_only=True)
    repeated = collect_modes(workspace / "repeated", inputs, class_s, runs["repeat"], seats_only=True)
    margin = 0.30
    audit = {
        **{name: value for name, value in runs.items() if name.endswith("_error_c")},
        "grid_difference_c": check_seat_sensitivity("grid", half_step, refined, inputs, checkpoints, margin),
        "combined_difference_c": check_seat_sensitivity("grid and time", reference, refined, inputs, checkpoints, margin),
        "time_step_difference_c": check_seat_sensitivity("time step", reference, half_step, inputs, checkpoints, margin),
        "repeat_difference_c": check_seat_sensitivity("repeat", reference, repeated, inputs, (class_s,), 0.05),
    }
    print(json.dumps(audit), flush=True)
    audit["near_threshold_seats"] = near_threshold_seats(inputs, reference, refined, half_step, checkpoints, margin)
    generation = {
        "solver": foam.SOLVER, "version": "OpenCFD v2406", "input_sha256": original_inputs,
        "grid_target_m": BASE.cell_m, "refinement_target_m": FINE.cell_m,
        "max_courant": BASE.max_co, "max_step_s": BASE.max_step_s,
        "refinement_max_courant": FINE.max_co, "refinement_max_step_s": FINE.max_step_s,
        "fast_storage_j_per_k": foam.fast_storage(inputs), "mixing_viscosity_m2_s": foam.MIXING_VISCOSITY,
        "verification": audit,
    }
    if input_digest() != original_inputs:
        raise RuntimeError("Classroom solver inputs changed during generation.")
    replay.save(output, inputs, reference, generation)


def generate(workspace, output):
    original_inputs = input_digest()
    inputs = comparison()
    runs = run_solver_cases(workspace, inputs)
    export_cases(workspace, output, inputs, runs, original_inputs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-dir", type=Path, help="Parent directory for solver cases and logs")
    parser.add_argument("--output", type=Path, default=DEMO / "fluid-presets.js")
    args = parser.parse_args()
    if os.environ.get("WM_PROJECT_VERSION", "").removeprefix("v") != "2406" or not shutil.which(foam.SOLVER):
        parser.error("Load an OpenFOAM OpenCFD v2406 environment before generating the replay.")
    if args.work_dir is not None:
        args.work_dir.mkdir(parents=True, exist_ok=True)
    workspace = Path(mkdtemp(prefix="classroom-", dir=args.work_dir)).resolve()
    print(f"Solver logs and cases: {workspace}", flush=True)
    try:
        generate(workspace, args.output.resolve())
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
