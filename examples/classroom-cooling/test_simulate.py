"""Check the thermal rollout, autograd and the two optimization objectives."""

import json
from pathlib import Path
import unittest

import numpy as np
from scipy.linalg import expm
from scipy.optimize import linprog
import torch

import simulate as sim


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
