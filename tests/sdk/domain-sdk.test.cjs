"use strict";

const assert = require("node:assert/strict");
const { cpSync, globSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, join, resolve } = require("node:path");
const test = require("node:test");

function isolatedSdk(t) {
  const directory = mkdtempSync(join(tmpdir(), "kakudo-js-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sdk = join(directory, "js");
  cpSync(process.env.KAKUDO_JS_SDK_PATH ?? resolve(__dirname, "../../src/kakudo/js"), sdk, {
    recursive: true, filter: file => basename(file) !== "node_modules",
  });
  return sdk;
}

test("every JavaScript calculation module loads from the SDK alone", (t) => {
  const sdk = isolatedSdk(t);
  const modules = [...globSync("*/*.js", { cwd: sdk }), ...globSync("*/*.cjs", { cwd: sdk })];
  assert.ok(modules.length > 0);
  for (const file of modules) {
    assert.doesNotThrow(() => require(join(sdk, file)), file);
  }
});

test("statistics and quality calculations work outside the checkout", (t) => {
  const sdk = isolatedSdk(t);
  const probability = require(join(sdk, "statistics/probability.js"));
  assert.equal(probability.quantile([2, 6, 8, 10], 0.25), 5);
  assert.equal(probability.randomGenerator(0)(), 0.26642920868471265);

  const { aggregate } = require(join(sdk, "quality/analysis.js"));
  const result = aggregate([
    { team: "A", count: 7, defects: 1 },
    { team: "A", count: 4, defects: 0 },
    { team: "B", count: 3, defects: 4 },
  ], ["team"]);
  assert.equal(result.total.n, 11);
  assert.equal(result.total.d, 1);
  assert.equal(result.total.excluded, 1);

  const { HyperLogLog } = require(join(sdk, "statistics/hyperloglog.js"));
  const sketch = new HyperLogLog();
  assert.equal(sketch.estimate(), 0);
  sketch.addHash(1234n);
  const first = sketch.estimate();
  assert.ok(first >= 1 && first < 2);
  sketch.addHash(1234n);
  assert.equal(sketch.estimate(), first);
  assert.throws(() => sketch.addHash(2n ** 64n), RangeError);
});

test("SLO estimates distinguish model results from the available evidence", (t) => {
  const { PROFILE_VERSION, evaluateSlo, evaluateProfile } = require(join(isolatedSdk(t), "performance/slo.js"));
  const result = evaluateSlo({ arrivalRps: 30, workers: 2, serviceMs: 40, targetMs: 300 });
  assert.equal(result.status, "within");
  assert.ok(Math.abs(result.p95Ms - 177.3362307312487) < 1e-9);
  const profile = { schema_version: PROFILE_VERSION, peakRps: 30, elapsedSecondsPerRequest: 0.04 };
  const assessment = evaluateProfile(profile, { workers: 2, targetMs: 300 });
  assert.deepEqual(assessment.result, result);
  assert.equal(assessment.status, "conditional");
  assert.ok(assessment.conditions.some(reason => reason.includes("計測条件")));
  const incomplete = evaluateProfile({
    schema_version: PROFILE_VERSION, estimate_status: "analysis_only",
  }, { workers: 2, targetMs: 300 });
  assert.equal(incomplete.result, null);
  assert.equal(incomplete.status, "pending");
  assert.ok(incomplete.pending.some(reason => reason.includes("ピーク負荷")));
});

test("all warehouse policies accept an independently described site", (t) => {
  const { simulate, snapshotAt } = require(join(isolatedSdk(t), "warehouse/engine.js"));
  const scenario = {
    graph: {
      nodes: [{ id: "rack", x: 0, y: 0 }, { id: "take", x: 7, y: 0 }, { id: "put", x: 7, y: 4 }],
      edges: [{ from: "rack", to: "take", distance: 7 }, { from: "take", to: "put", distance: 4 }],
    },
    stations: { pick: "take", replenish: "put" },
    shelves: [{ id: "shelf-x", node: "rack", capacity: 5, stock: { part: 3 } }],
    orders: [{ id: "order-x", arrival: 0, due: 16, items: { part: 2 } }],
    receipts: [],
    robots: [{ id: "bot-x", node: "rack" }],
    horizon: 80,
    replenishmentReadyAt: 0,
    pickSeconds: 4,
    replenishSeconds: 2,
    speed: 1,
    tripOrderLimit: 2,
  };
  for (const policy of ["separate", "fixed", "adaptive", "placement"]) {
    const onTime = simulate(scenario, policy);
    assert.equal(onTime.orders[0].completedAt, 15);
    assert.equal(onTime.metrics.onTimeOrders, 1);
    assert.equal(snapshotAt(onTime, 15).time, 15);
    const late = simulate({ ...scenario, pickSeconds: 5 }, policy);
    assert.equal(late.orders[0].completedAt, 17);
    assert.equal(late.metrics.onTimeOrders, 0);
  }
});

test("a collection route uses the caller's road network and household counts", (t) => {
  const { planCollection } = require(join(isolatedSdk(t), "collection/routing.js"));
  const edge = { meters: 25, ms: 3000, roadId: "first-street" };
  const input = {
    depot: { id: 0, x: 0, y: 0 },
    districts: [{ id: "north" }],
    spots: [{ id: 1, x: 1, y: 0, district: 0, households: 3 }],
    terrain: { roads: [], neighbors: [[{ ...edge, id: 1 }], [{ ...edge, id: 0 }]] },
    settings: { capacityKg: 5, dailyKg: 1, intervalDays: 1, fluctuation: 0, priority: "distance", riskLimit: 0, maxTrips: 1 },
  };
  const report = planCollection(input);
  assert.equal(report.status, "ok");
  assert.equal(report.coverage.servedHouseholds, 3);
  assert.equal(report.meters, 50);
  assert.equal(report.nominalKg, 3);
  assert.equal(planCollection({ ...input, settings: { ...input.settings, capacityKg: 1 } }).status, "capacity_unavailable");
});

test("the experiment engine uses caller-supplied observations and quality constraints", (t) => {
  const { createEngine, bestFeasible } = require(join(isolatedSdk(t), "experiment/engine.js"));
  const candidates = [{ id: 0, values: [2] }, { id: 1, values: [5] }];
  const engine = createEngine({
    candidates,
    constraints: { minimum: 3 },
    budget: { runs: 2, materialG: 10, timeMin: 10, costYen: 10 },
    observe: candidate => ({ yield: candidate.values[0], materialG: 1, timeMin: 1, costYen: 1 }),
    qualityScore: observation => observation.yield,
    meetsConstraints: (observation, constraints) => observation.yield >= constraints.minimum,
  });
  const strategy = { next: history => candidates[history.length] };
  const trials = engine.runUntil(strategy, 2);
  assert.equal(trials[0].entry.feasible, false);
  assert.equal(bestFeasible(trials.map(result => result.entry)).candidate.id, 1);
  assert.equal(engine.runOne(strategy).done, true);
});
