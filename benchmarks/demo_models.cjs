"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const waste = require("../examples/waste-collection/routing.js");
const shipment = require("../examples/container-shipping/planner.js");
const shipmentScenario = require("../examples/container-shipping/scenario.js");
const mountainScenario = require("../examples/mountain-search/scenarios.js");
const mountainPlanner = require("../examples/mountain-search/planner.js");
const mountainSimulation = require("../examples/mountain-search/simulation.js");
const detective = require("../examples/answer-detective/engine.js");
const catalog = require("../examples/answer-detective/catalog.js");
const disasterScenario = require("../examples/disaster-response/scenarios.js");
const disaster = require("../examples/disaster-response/simulation.js");
const crowdNetwork = require("../examples/crowd-flow/network.js");
const crowdOptimizer = require("../examples/crowd-flow/optimizer.js");
const polymerBatch = require("../examples/polymer-yield/batch-optimizer.js");
const polymerSeq = require("../examples/polymer-yield/sequence-optimizer.js");
const polymerPlanner = require("../examples/polymer-yield/planner.js");
const polymerScenarios = require("../examples/polymer-yield/scenarios.js");
const factoryData = require("../examples/factory-staffing/data.js");
const factoryModel = require("../examples/factory-staffing/model.js");
const factoryOptimizer = require("../examples/factory-staffing/optimizer.js");
const fermi = require("../examples/fermi-estimation/engine.js");
const { createResearcher } = require("../examples/fermi-estimation/research.cjs");
const household = require("./fermi-households.json");

function wasteCases() {
  const [low, high] = waste.LIMITS.dailyKg;
  return Object.fromEntries(Object.entries({ lower: { dailyKg: low }, standard: {}, higher: { dailyKg: high },
    constrained: { maxTrips: 2 } }).map(([id, overrides]) => {
    const result = waste.plan(overrides);
    if (id === "standard") assert.equal(result.trips.length, 3);
    if (id === "constrained") assert.equal(result.status, "capacity_unavailable");
    return [id, { conditions: result.settings, status: result.status, nominalKg: result.nominalKg,
      minimumTrips: result.minimumTrips, trips: result.trips?.length ?? null,
      risk: result.failures === undefined ? null : result.failures / waste.TRIALS }];
  }));
}

function shipmentCases() {
  const plan = shipment.planShipment(shipmentScenario.sample("standard"));
  shipment.verifyShipment(shipmentScenario.sample("standard"), plan);
  return {
    conditions: "standard", constraintsVerified: true, domesticAssignmentComplete: plan.domestic.proven,
    searchedAssignments: plan.domestic.visited, delayedArrivalModel: plan.domestic.prediction,
    destinations: plan.destinations.map(({ id, containers, minimumShortfall, containerLowerBound }) => ({
      id, containers: containers.length, minimumShortfall, containerLowerBound,
    })),
  };
}

function coolingCases() {
  const script = readFileSync(join(__dirname, "../examples/classroom-cooling/presets.js"), "utf8");
  const catalog = JSON.parse(script.slice(script.indexOf(" = ") + 3).trim().replace(/;$/, ""));
  const chosen = [catalog.find((entry) => entry.optimized.feasible && entry.without_precool.feasible),
    catalog.find((entry) => !entry.optimized.feasible)];
  return chosen.map(({ scenario, normal, optimized, without_precool }) => ({
    scenario, normal: normal.metrics, optimized: { feasible: optimized.feasible, ...optimized.metrics },
    withoutPrecool: without_precool,
  }));
}

async function mountainCases() {
  const preset = mountainScenario.presets.find(({ id }) => id === "cue");
  const { mountain } = mountainScenario;
  const { settings } = preset;
  const result = mountainPlanner.compare(mountain, settings, preset);
  const point = mountain.lastKnown;
  const compared = await mountainSimulation.compareDogs(mountain, settings, result, preset, point);
  assert.equal(compared.dog.times.length, mountain.estimateTrials);
  return {
    preset: preset.id, settings, position: point, comparisonTime: mountain.comparisonTime,
    seeds: Array.from({ length: mountain.estimateTrials }, (_, index) => Math.imul(index + 1, 2654435761)),
    strategies: compared,
  };
}

function detectiveCases() {
  const { attributes, candidates } = catalog.animals;
  const target = candidates.find(({ id }) => id === "giraffe");
  const actions = [];
  let state = detective.evaluate(attributes, candidates, actions);
  while (state.question) {
    const questionId = state.question.id;
    assert.ok(!actions.some((action) => action.questionId === questionId));
    const fact = target.facts[questionId];
    actions.push({ type: "answer", questionId, answer: fact === true ? "yes" : fact === false ? "no" : "unknown" });
    state = detective.evaluate(attributes, candidates, actions);
  }
  assert.equal(state.guess?.candidate.id, target.id);
  const contradicted = detective.evaluate(attributes, candidates, [...actions,
    { type: "guess", candidateId: target.id, answer: "no" }]);
  assert.ok(!contradicted.ranked.some(({ candidate }) => candidate.id === target.id));
  assert.deepEqual(detective.evaluate(attributes, candidates, actions), state);

  const outside = [];
  let next = detective.evaluate(attributes, candidates, outside);
  while (next.question) {
    const questionId = next.question.id;
    assert.ok(!outside.some((action) => action.questionId === questionId));
    outside.push({ type: "answer", questionId, answer: "unknown" });
    next = detective.evaluate(attributes, candidates, outside);
  }
  assert.equal(next.confirmed, null);
  return { theme: "animals", target: target.id, answered: actions, guess: state.guess.candidate.id,
    matches: state.guess.matches, undoRestoresGuess: true, outsideCatalog: { questions: outside.length, confirmed: false } };
}

async function fermiCases() {
  const { prior_household_size: prior, population, held_out: reference } = household;
  const estimation = {
    scope: household.question, unit: "世帯", checks: [],
    methods: [{
      name: "一般世帯人員を世帯の人数で割る", description: "過去の1世帯当たり人員を使って推定する。",
      assumptions: [
        { id: "population", label: "一般世帯人員", unit: "人", kind: "assumed", low: 110e6, base: 120e6, high: 135e6,
          note: "公表値の調査前の仮定", lookup: { metric: "一般世帯人員", geography: "日本全国", period: "2020年" } },
        { id: "size", label: "1世帯当たり人員", unit: "人/世帯", kind: "assumed", low: prior.low, base: prior.value,
          high: prior.high, note: prior.note, lookup: null },
      ],
      steps: [{ id: "households", label: "一般世帯数", unit: "世帯", op: "divide", inputs: ["population", "size"] }],
    }],
  };
  const results = [];
  for (const geography of [population.geography, "東京都", null]) {
    const run = async () => ({ finalResponse: JSON.stringify(geography ? {
      rejection_reason: null, observation: { ...population, geography },
    } : { rejection_reason: "調査対象の統計を取得できませんでした。", observation: null }), queries: ["合成した検索履歴"] });
    const [finding] = await createResearcher(run)(estimation);
    assert.equal(Boolean(finding.observation), geography === population.geography);
    const calculated = finding.observation ? fermi.withObservedValue(estimation, finding.inputs, finding.observation.value) : estimation;
    const [{ value, distribution }] = fermi.evaluate(calculated).methods;
    results.push({ geography, usedObservedValue: Boolean(finding.observation), note: finding.note, center: value,
      absoluteError: Math.abs(value - reference.value), relativeError: Math.abs(value / reference.value - 1),
      p10: distribution.p10, p90: distribution.p90, intervalContainsReference: distribution.p10 <= reference.value && reference.value <= distribution.p90 });
  }
  return { question: household.question, inputSources: [population.source_url, prior.source_url], reference, results };
}

async function disasterCases() {
  const cases = [];
  for (const [name, settings] of [["standard", disasterScenario.defaults],
    ["noPostoperativeBeds", { ...disasterScenario.defaults, recoveryBeds: 0 }]]) {
    const result = await disaster.simulate(settings, disasterScenario.seed);
    const summary = disaster.summarize(result, settings);
    for (const plan of summary.plans) {
      assert.equal(plan.survivorUnits, summary.baselineUnits + Object.values(plan.outcomes).reduce((total, part) => total + part.units, 0));
      if (!settings.recoveryBeds) assert.equal(plan.started.surgery, 0);
    }
    assert.ok(summary.plans[0].proof.upperUnits >= summary.plans[0].survivorUnits);
    cases.push({ name, ...summary });
  }
  return cases;
}

async function crowdFlowCases() {
  const settings = crowdNetwork.createDefaultSettings();
  const cmp = crowdOptimizer.comparePolicies(settings, "balanced", { recordFrames: false });
  for (const p of cmp.policies) {
    assert.ok(p.metrics.conservationMaxError < 1e-4);
    assert.ok(p.metrics.maxDensity <= settings.rhoMax + 1e-6);
  }
  return {
    totalPeople: settings.totalPeople,
    bestPolicyId: cmp.bestPolicyId,
    policies: cmp.policies.map((p) => ({
      id: p.policyId,
      completionMin: p.metrics.completionMin,
      meanMin: p.metrics.meanMin,
      maxDensity: p.metrics.maxDensity,
    })),
  };
}

async function polymerYieldCases() {
  const simpleParams = { modelMode: "simple", partWeightG: 30, supportPerPartG: 5, purgePerBatchG: 60, requiredGoodQty: 20, maxPlateCapacity: 20 };
  const batchCurveExact = {
    b1: polymerBatch.deterministicBatchResin(simpleParams, 1).totalResinG,
    b5: polymerBatch.deterministicBatchResin(simpleParams, 5).totalResinG,
    b10: polymerBatch.deterministicBatchResin(simpleParams, 10).totalResinG,
    b20: polymerBatch.deterministicBatchResin(simpleParams, 20).totalResinG,
  };
  assert.deepEqual(batchCurveExact, { b1: 1900, b5: 940, b10: 820, b20: 760 });
  const sc = polymerScenarios.buildScenario("color-sequence");
  const matrices = polymerSeq.createDefaultChangeoverMatrices(sc.matrixOverrides);
  const bf = polymerSeq.solveBruteForce(sc.jobs, matrices, { initialState: sc.initialResinState, endState: sc.endResinState });
  const hk = polymerSeq.solveHeldKarp(sc.jobs, matrices, { initialState: sc.initialResinState, endState: sc.endResinState });
  assert.ok(Math.abs(bf.totalPurgeG - hk.totalPurgeG) < 1e-6);
  const comp = polymerPlanner.runMultiObjectiveComparison(polymerScenarios.buildScenario("batch-multicolor"), "balanced");
  assert.ok(comp.selected.balance.massConserved);
  return {
    batchCurveExact,
    heldKarpMatchesBruteForce: true,
    conservationErrorG: comp.selected.balance.conservationErrorG,
    virginSavingG: comp.baseline.metrics.virginConsumedG - comp.selected.metrics.virginConsumedG,
  };
}

function factoryStaffingCases() {
  const cases = [];
  for (const presetId of ["standard", "peak_surge"]) {
    const ds = factoryData.generateDataset(presetId);
    const modelResult = factoryModel.evaluateModels(ds.rows, { validationDays: 30 });
    const params = factoryOptimizer.defaultParams({ lineCount: 3, maxOvertimeHours: ds.preset.defaultMaxOvertime });
    const scheduleObj = factoryOptimizer.optimizeSchedule(modelResult, params);
    const backtest = factoryOptimizer.backtestPolicies(modelResult, scheduleObj, params);

    const naive = modelResult.modelMetrics.find((m) => m.id === "seasonal_naive");
    const uncensored = modelResult.modelMetrics.find((m) => m.id === "uncensored_completed");
    const demand = modelResult.modelMetrics.find((m) => m.id === "demand_risk");
    const legacy = backtest.policies.find((p) => p.id === "legacy_baseline");
    const optimal = backtest.policies.find((p) => p.id === "optimal_with_reserve");

    assert.ok(demand.wape < naive.wape);
    assert.ok(Math.abs(demand.peakBias) < Math.abs(uncensored.peakBias));
    assert.ok(optimal.totalCost < legacy.totalCost);
    assert.ok(backtest.poolingSummary.reserveSavedPerDay > 0);

    cases.push({
      presetId,
      demandWape: +demand.wape.toFixed(4),
      uncensoredPeakBias: +uncensored.peakBias.toFixed(2),
      demandPeakBias: +demand.peakBias.toFixed(2),
      optimalCost: Math.round(optimal.totalCost),
      legacyCost: Math.round(legacy.totalCost),
      reserveSavedPerDay: backtest.poolingSummary.reserveSavedPerDay,
    });
  }
  return cases;
}

async function main() {
  const output = {
    wasteCollection: wasteCases(), containerShipping: shipmentCases(), classroomCooling: coolingCases(),
    mountainSearch: await mountainCases(), fermiEstimation: await fermiCases(),
    answerDetective: detectiveCases(), disasterResponse: await disasterCases(),
    crowdFlow: await crowdFlowCases(), polymerYield: await polymerYieldCases(),
    factoryStaffing: factoryStaffingCases(),
  };
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
