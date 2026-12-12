"""Check the thermal rollout, autograd and the two optimization objectives."""

from base64 import b64decode
import gzip
from hashlib import sha256
import json
from pathlib import Path
import unittest

import numpy as np
from scipy.linalg import expm
from scipy.optimize import linprog
import torch

import simulate  # noqa: F401  (adds Kakudo's src for the dedicated dependency environment)
from kakudo.cooling import thermal as sim
from fluid.generate import input_digest
from fluid.replay import SEAT_SCALE, layout
from fluid.scenario import comparison, sample_points, sample_times, velocity_points


def reference_problem(scenario, *, precool):
    # The LP has explicit state variables and one heat-balance equality per state and step.
    conductance = sim.OUTDOOR_CONDUCTANCE
    coupling = sim.MASS_CONDUCTANCE
    air = sim.AIR_CAPACITY
    mass = sim.MASS_CAPACITY
    generator = np.array([
        [-(conductance + coupling) / air, coupling / air, 1 / air],
        [coupling / mass, -coupling / mass, 0],
        [0, 0, 0],
    ])
    step = expm(generator * sim.STEP_HOURS)
    outdoor, gains = sim.weather_and_gains(scenario)
    load = conductance * outdoor[:-1] + gains

    steps = sim.STEPS
    state_offset = steps + 1
    variables = state_offset + 2 * (steps + 1)
    equations = np.zeros((2 * (steps + 1), variables))
    equations[:2, state_offset:state_offset + 2] = np.eye(2)
    for index in range(steps):
        previous = state_offset + 2 * index
        rows = slice(2 * index + 2, 2 * index + 4)
        equations[rows, previous + 2:previous + 4] = np.eye(2)
        equations[rows, previous:previous + 2] = -step[:2, :2]
        equations[rows, index] = sim.COP * step[:2, 2]
    right = np.r_[sim.INITIAL_C, sim.INITIAL_C, (load[:, None] * step[:2, 2]).ravel()]

    bounds = [(0, limit) for limit in sim.power_caps(scenario, precool=precool)] + [(0, sim.RATED_KW)]
    for index in range(steps + 1):
        temperature = (sim.COMFORT_LOW, sim.COMFORT_HIGH) if scenario.class_start <= index <= scenario.class_end else (None, None)
        bounds.extend([temperature, (None, None)])
    peak_rows = np.zeros((sim.AFTERNOON_END - sim.AFTERNOON_START, variables))
    for row, index in enumerate(range(sim.AFTERNOON_START, sim.AFTERNOON_END)):
        peak_rows[row, index] = 1
        peak_rows[row, steps] = -1
    return bounds, dict(A_ub=peak_rows, b_ub=np.zeros(len(peak_rows)), A_eq=equations, b_eq=right, method="highs")


class ClassroomCoolingTest(unittest.TestCase):
    def test_fluid_controller_moves_only_the_allowed_start(self):
        inputs = comparison()
        usual, early = inputs["modes"]
        self.assertEqual(inputs["replay_end_s"], 24 * 3600)
        self.assertEqual(inputs["shared_end_s"], 8 * 3600 + 29 * 60)
        self.assertEqual(inputs["class_start_s"], 9 * 3600)
        self.assertEqual(inputs["class_end_s"], 17 * 3600)
        self.assertEqual(inputs["occupied_kw"][33:37], [0, 0, 0, 2.3])
        self.assertEqual(inputs["occupied_kw"][67:69], [2.3, 0])
        np.testing.assert_allclose(usual["power_kw"][34:37], [0, 0, 2.82480], atol=5e-6, rtol=0)
        np.testing.assert_allclose(early["power_kw"][34:37], [1.61105, 1.30479, 2.17022], atol=5e-6, rtol=0)
        self.assertAlmostEqual(usual["energy_kwh"], 23.01437, places=5)
        self.assertAlmostEqual(early["energy_kwh"], 23.20675, places=5)
        self.assertAlmostEqual(usual["afternoon_peak_kw"], 3.13673, places=5)
        self.assertAlmostEqual(early["afternoon_peak_kw"], 3.09874, places=5)
        self.assertEqual(usual["wall_c"][0], early["wall_c"][0])
        self.assertEqual([window["event_s"] for window in inputs["detail_windows"]], [30600, 32400, 61200])
        points = sample_points(inputs)
        self.assertEqual(len(points), (40 * 35) + (35 * 15) + 30)
        np.testing.assert_allclose(points[0], [0.1, 1.10, 0.1])
        np.testing.assert_allclose(points[39], [7.9, 1.10, 0.1])
        np.testing.assert_allclose(points[40 * 35], [4.0, 0.1, 0.1])
        np.testing.assert_allclose(points[-1], [7.0, 1.10, 5.6])
        self.assertEqual(velocity_points(inputs)[-30:], points[-30:])
        x, y, z = inputs["velocity_grid_m"]
        self.assertEqual(velocity_points(inputs)[len(x) * len(y)], (x[0], y[0], z[1]))

    def test_fluid_replay_matches_inputs_and_verified_coverage(self):
        folder = Path(__file__).parent
        script = (folder / "fluid-presets.js").read_text(encoding="utf-8")
        replay = json.loads(script.split(" = ", 1)[1].strip().removesuffix(";"))
        inputs = comparison()
        self.assertEqual(replay["generation"]["input_sha256"], input_digest(recorded=True))
        for field in ("seats", "slices", "velocity_grid_m", "detail_windows"):
            self.assertEqual(replay[field], inputs[field])
        keys = [time for chunk in replay["chunks"] for time in chunk["times_s"]]
        self.assertEqual(keys, sample_times(inputs, 0, 86400))
        self.assertEqual(len(keys), 1795)
        self.assertEqual(replay["encoding"], "xor16+gzip")
        record_bytes = layout(inputs)
        self.assertEqual(replay["record_bytes"], record_bytes)
        self.assertEqual(replay["velocity_units_per_mps"], 1000)
        self.assertEqual(replay["seat_units_per_c"], SEAT_SCALE)
        for mode, expected in zip(replay["modes"], inputs["modes"], strict=True):
            self.assertEqual(mode["id"], expected["id"])
            self.assertAlmostEqual(mode["energy_kwh"], expected["energy_kwh"], places=7)
            self.assertAlmostEqual(mode["afternoon_peak_kw"], expected["afternoon_peak_kw"], places=7)
            # Recomputed on another platform, the last few binary digits can differ.
            self.assertEqual(len(mode["power_kw"]), len(expected["power_kw"]))
            for recorded, computed in zip(mode["power_kw"], expected["power_kw"], strict=True):
                self.assertAlmostEqual(recorded, computed, places=7)
            self.assertLessEqual(mode["verification"]["flow_error"], 0.01)
            self.assertLessEqual(mode["verification"]["cooling_error"], 0.05)
            self.assertLessEqual(mode["verification"]["heat_error"], 0.05)

        retained = {}
        cumulative = np.zeros((2, 30), dtype=int)
        checkpoints = (0, 30601, 30660, 32400, 33300, 54000, 61260, 86400)
        for chunk in replay["chunks"]:
            filename = chunk["file"]
            asset = (folder / filename).read_text(encoding="utf-8")
            self.assertLess(len(asset), 2 * 1024 ** 2)
            self.assertEqual(len(asset), chunk["bytes"])
            prefix = f'window.classroomCoolingFluidChunk("{filename}","'
            self.assertTrue(asset.startswith(prefix) and asset.endswith('");\n'))
            compressed = b64decode(asset[len(prefix):-4], validate=True)
            self.assertEqual(sha256(compressed).hexdigest()[:12], filename.removesuffix(".js").rsplit("-", 1)[1])
            raw = bytearray(gzip.decompress(compressed))
            records = np.frombuffer(raw, "<u2").reshape(-1, record_bytes // 2)
            previous = [np.zeros(record_bytes // 2, "<u2"), np.zeros(record_bytes // 2, "<u2")]
            offset = 0
            for time in chunk["times_s"]:
                count = 1 if time <= replay["shared_end_s"] else 2
                for i in range(count):
                    record = records[offset // record_bytes + i]
                    record ^= previous[i]
                    previous[i] = record
                if count == 1:
                    previous[1] = previous[0]
                if time in checkpoints:
                    retained[time] = tuple(raw[offset + record_bytes * i:offset + record_bytes * (i + 1)] for i in range(count))
                if inputs["class_start_s"] <= time < inputs["class_end_s"] and time % 60 == 0:
                    for i in range(2):
                        seats = np.frombuffer(raw, "<i4", count=30, offset=offset + i * record_bytes)
                        cumulative[i] += seats > inputs["threshold_c"] * SEAT_SCALE
                offset += count * record_bytes
            self.assertEqual(len(raw), offset)

        self.assertEqual(len(retained[0]), 1)
        np.testing.assert_array_equal(np.frombuffer(retained[0][0], "<i4", count=30), 24 * SEAT_SCALE)
        velocity_offset = 6 * 30 + 2 * (40 * 35 + 35 * 15)
        vector_count = 3 * (len(velocity_points(inputs)) - 30)

        def velocity(record):
            return np.frombuffer(record, "<i2", count=vector_count, offset=velocity_offset).reshape(-1, 3) / 1000

        self.assertFalse(velocity(retained[0][0]).any())
        self.assertLess(np.max(abs(velocity(retained[30601][0]))), 0.1)
        self.assertGreater(velocity(retained[30601][1])[:, 2].max(), 0.5)
        self.assertGreater(velocity(retained[54000][0])[:, 2].max(), 0.5)
        self.assertGreater(velocity(retained[54000][1])[:, 2].max(), 0.5)
        self.assertLess(np.max(abs(velocity(retained[61260][1]))), 0.5)
        self.assertEqual(len(retained[86400]), 2)
        for index, mode in enumerate(replay["modes"]):
            np.testing.assert_array_equal(mode["hot_minutes_by_seat"], cumulative[index])
            at_start = np.frombuffer(retained[32400][index], "<i4", count=30)
            self.assertEqual(mode["hot_seats_at_start"], int(np.sum(at_start > inputs["threshold_c"] * SEAT_SCALE)))

        thresholds = {
            "uniform_error_c": 0.05, "heating_error_c": 0.10,
            "heating_with_storage_error_c": 0.10, "grid_difference_c": 0.30,
            "time_step_difference_c": 0.30, "repeat_difference_c": 0.05,
        }
        for check, tolerance in thresholds.items():
            self.assertLessEqual(replay["generation"]["verification"][check], tolerance)
        mode_index = {mode["id"]: index for index, mode in enumerate(replay["modes"])}
        seat_index = {seat["id"]: index for index, seat in enumerate(replay["seats"])}
        for sample in replay["generation"]["verification"]["near_threshold_seats"]:
            self.assertIn(sample["time_s"], (32400, 33300))
            record = retained[sample["time_s"]][mode_index[sample["mode"]]]
            temperatures = np.frombuffer(record, "<i4", count=30) / SEAT_SCALE
            self.assertAlmostEqual(sample["reference_c"], temperatures[seat_index[sample["seat_id"]]], places=6)

    def test_thermal_equilibrium_and_cooling(self):
        load = torch.full((sim.STEPS,), sim.OUTDOOR_CONDUCTANCE * sim.INITIAL_C, dtype=torch.float64)
        power = torch.zeros_like(load)
        room = sim.rollout(load, power)
        np.testing.assert_allclose(room.numpy(), sim.INITIAL_C, atol=1e-10)
        power[32] = 1
        cooled = sim.rollout(load, power)
        np.testing.assert_allclose(cooled[:33].numpy(), room[:33].numpy(), atol=1e-10)
        self.assertLess(cooled[33, 0].item(), room[33, 0].item())
        self.assertLess(cooled[56, 1].item(), room[56, 1].item())

    def test_afternoon_temperature_gradient_agrees_with_finite_differences(self):
        outside, gains = sim.weather_and_gains(sim.Scenario())
        load = sim.thermal_load(outside, gains)
        perturbation = torch.zeros_like(load)
        perturbation[32] = 1e-4
        future = 56
        plus = sim.rollout(load, 1 + perturbation)[future, 0].item()
        minus = sim.rollout(load, 1 - perturbation)[future, 0].item()
        slope = sim.temperature_response()[future, 32]
        self.assertLess(slope, 0)
        self.assertAlmostEqual(slope, (plus - minus) / (2e-4), places=8)
        self.assertEqual(sim.temperature_response()[32, 32], 0)

    def test_peak_and_energy_agree_with_linear_reference(self):
        scenario = sim.Scenario(34, 36, 60, 2.0)
        outside, gains = sim.weather_and_gains(scenario)
        load = sim.thermal_load(outside, gains)
        for precool in (True, False):
            with self.subTest(precool=precool):
                bounds, problem = reference_problem(scenario, precool=precool)
                peak_cost = np.zeros(len(bounds))
                peak_cost[sim.STEPS] = 1
                reference_peak = linprog(peak_cost, bounds=bounds, **problem)
                self.assertTrue(reference_peak.success, reference_peak.message)
                bounds[sim.STEPS] = (0, reference_peak.fun + sim.PEAK_TOLERANCE)
                energy_cost = np.zeros(len(bounds))
                energy_cost[:sim.STEPS] = sim.STEP_HOURS
                reference_energy = linprog(energy_cost, bounds=bounds, **problem)
                self.assertTrue(reference_energy.success, reference_energy.message)

                power, feasible = sim.optimize_power(scenario, load, precool=precool)
                self.assertTrue(feasible)
                self.assertAlmostEqual(power[sim.AFTERNOON_START:sim.AFTERNOON_END].max(), reference_peak.fun, places=5)
                self.assertAlmostEqual(power.sum() * sim.STEP_HOURS, reference_energy.fun, places=5)
                np.testing.assert_array_less(power - 1e-10, sim.power_caps(scenario, precool=precool))

    def test_infeasible_cap_and_no_available_cooling(self):
        scenario = sim.Scenario(34, 36, 68, 0.7)
        bounds, problem = reference_problem(scenario, precool=True)
        reference = linprog(np.zeros(len(bounds)), bounds=bounds, **problem)
        self.assertEqual(reference.status, 2, reference.message)
        run = sim.run_simulation(scenario)
        self.assertFalse(run["optimized"]["feasible"])
        self.assertGreater(run["optimized"]["metrics"]["outside_minutes"], 0)
        self.assertLessEqual(run["optimized"]["metrics"]["afternoon_peak_kw"], 0.7)

        all_off = sim.Scenario(34, sim.AFTERNOON_START, sim.AFTERNOON_END, 0)
        outdoor, gains = sim.weather_and_gains(all_off)
        power, feasible = sim.optimize_power(all_off, sim.thermal_load(outdoor, gains), precool=False)
        self.assertFalse(feasible)
        np.testing.assert_array_equal(power, np.zeros(sim.STEPS))

    def test_all_browser_presets_respect_caps_and_report_energy(self):
        script = Path(__file__).with_name("presets.js").read_text(encoding="utf-8")
        catalog = json.loads(script.split(" = ", 1)[1].strip().removesuffix(";"))
        self.assertEqual(len(catalog), 48)
        self.assertEqual(len({tuple(result["scenario"].values()) for result in catalog}), len(catalog))
        for result in catalog:
            scenario = sim.Scenario(**result["scenario"])
            for mode in ("normal", "optimized"):
                with self.subTest(scenario=scenario, mode=mode):
                    values = result[mode]
                    power = np.array(values["power_kw"])
                    self.assertEqual(len(values["room_c"]), sim.STEPS + 1)
                    self.assertGreaterEqual(power.min(), 0)
                    np.testing.assert_array_less(power - 1e-10, sim.power_caps(scenario, precool=mode == "optimized"))
                    self.assertAlmostEqual(power.sum() * sim.STEP_HOURS, values["metrics"]["energy_kwh"], delta=0.00015)
                    if mode == "optimized":
                        self.assertEqual(values["feasible"], values["metrics"]["outside_minutes"] == 0)


if __name__ == "__main__":
    unittest.main()
