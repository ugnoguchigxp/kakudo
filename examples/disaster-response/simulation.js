((root) => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const scenarios = node ? require("./scenarios.js") : root.disasterScenarios;
  const solver = node ? require("./joint-solver.js") : root.disasterJointSolver;
  const { createSimulation } = node ? require("../../src/kakudo/js/disaster/simulation.js") : root.Kakudo.disaster.simulation;
  const model = createSimulation(scenarios, solver);
  const { comparePatients, outcomePhases, scale } = model;
  const { validateSettings, generatePatients, seed, dispositions, intakeTypes, arrivals, horizon } = scenarios;

  async function simulate(settings, seedValue = seed) {
    const values = validateSettings(settings);
    const result = await comparePatients(generatePatients(seedValue, values.criticalShare), values);
    const groups = dispositions.map((group) => ({
      ...group, count: result.patients.filter(({ arrivalDisposition }) => arrivalDisposition === group.id).length,
    }));
    const mix = Object.fromEntries(Object.keys(intakeTypes).map((type) => [type, result.patients.filter((patient) => patient.type === type).length]));
    return { ...result, groups, mix, arrivals, total: result.patients.length, seed: seedValue };
  }

  function summarize(result, settings) {
    return {
      schemaVersion: 1,
      model: "合成症例を用いた災害救急訓練",
      assumptions: "disaster-response/ledger.yaml",
      seed: result.seed,
      horizonMinutes: horizon,
      expectedSurvivorScale: scale,
      conditions: validateSettings(settings),
      patientCount: result.total,
      baselineUnits: result.baselineUnits,
      plans: result.plans.map(({ id, name, survivorUnits, outcomes, bloodUsed, started, proof }) => ({
        id, name, survivorUnits, outcomes, bloodUsed, started, proof,
      })),
    };
  }

  const api = { simulate, comparePatients, summarize, scale, outcomePhases };
  if (node) module.exports = api;
  else root.disasterSimulation = api;
})(globalThis);
