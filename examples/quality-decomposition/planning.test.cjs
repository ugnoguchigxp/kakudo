"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const data = require("./data.js");
const planning = require("./planning.js");
const { optimize } = require("./optimizer.js");

const close = (actual, expected, tolerance = 1e-10) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

function fixture(overrides = {}) {
  const factories = [{ id: "A", limit: 85, investment: 9 }, { id: "B", limit: 33, investment: 12 }];
  const products = [{ id: "X", precision: false }, { id: "Y", precision: true }];
  const routes = [
    ["A", "X", 60, .01, 5], ["A", "Y", 20, .02, 7],
    ["B", "X", 10, .06, 3], ["B", "Y", 10, .08, 3],
  ].map(([factory, product, base, rate, cost]) => ({ id: planning.key(factory, product), factory, product, base, rate, cost }));
  const assumptions = { ...data.defaults, transferLimit: 20, target: 2.9, projectEffect: 20, transferCost: 3,
    budget: 12, ...overrides };
  return { factories, products, routes, assumptions, demand: new Map([["X", 70], ["Y", 30]]), total: 100, precision: 30 };
}

function loadFixture(mode = "utilization") {
  const factories = [{ id: "A", capacity: 100, cost: 5, projectFactor: 1 }, { id: "B", capacity: 100, cost: 3, projectFactor: 1 }];
  const products = [{ id: "X", precision: false, launch: 0, difficulty: 1 }, { id: "Y", precision: true, launch: 0, difficulty: 1 }];
  const rows = [
    ["A", "X", 70, .04], ["A", "Y", 25, .06],
    ["B", "X", 30, .04], ["B", "Y", 40, .06],
  ].map(([factory, product, count, expectedRate]) => ({ factory, product, count, expectedRate, month: 0 }));
  return planning.monthPlan({ factories, products, rows }, 0, {
    ...data.defaults, target: 4.68, transferLimit: 100, projectEffect: 20, projectCost: 10, budget: 10, transferCost: 3,
  }, mode);
}

test("utilization adjusts all products by factory and preserves disconnected feasible transfer intervals", () => {
  const plan = loadFixture();
  const baseline = planning.evaluate(plan);
  close(baseline.expected, 7.9);
  assert.equal(baseline.factoryRisk.get("A").multiplier, 1);
  const quantities = (moved) => new Map([["A:X", 70 - moved], ["B:X", 30 + moved]]);
  const outcome = planning.evaluate(plan, quantities(16));
  assert.equal(outcome.factoryRisk.get("A").load, 79);
  assert.equal(outcome.factoryRisk.get("B").load, 86);
  close(outcome.factoryRisk.get("A").multiplier, .8);
  close(outcome.factoryRisk.get("B").multiplier, 1.1);
  close(outcome.factoryRisk.get("A").expected, 2.928);
  close(outcome.factoryRisk.get("B").expected, 4.664);
  const boundary = planning.transferBoundary(plan, "A", "B", "X", 0, baseline.rate);
  assert.deepEqual(boundary.operational, [0, 30]);
  assert.deepEqual(boundary.goal, [[1, 9], [16, 24]]);
  for (let moved = 0; moved <= 70; moved++) {
    assert.equal(boundary.goal.some(([low, high]) => low <= moved && moved <= high),
      planning.evaluate(plan, quantities(moved)).feasible, `${moved} units`);
  }
  const fixed = loadFixture("fixed");
  close(planning.evaluate(fixed, quantities(16)).expected, 7.9);
  assert.equal(planning.evaluate(fixed, quantities(16)).factoryRisk.get("A").multiplier, 1);
  const changed = planning.shiftDemand(plan, 20);
  assert.equal(changed.factories[0].baselineLoad, 95);
  assert.equal(changed.factories[1].baselineLoad, 70);
  const [minimum, maximum] = planning.demandChangeLimits(plan);
  const demand = planning.demandBoundary(plan, "B", 20);
  for (let change = minimum; change <= maximum; change++) {
    const adjusted = planning.shiftDemand(plan, change);
    const metrics = planning.evaluate(adjusted, new Map(), new Map([["B", .2]]));
    const [share, rate] = demand.points[change - minimum];
    close(share, adjusted.precision / adjusted.total);
    close(rate, metrics.rate);
    assert.equal(demand.ranges.some(([low, high]) => low <= share && share <= high), metrics.feasible);
  }
});

test("the tiered integer model matches an exhaustive search with conservative ppm rates", async () => {
  const plan = loadFixture();
  const best = { cost: Infinity, quality: Infinity, transfer: Infinity, gain: -Infinity };
  const encoded = (quantities, projects) => {
    const { factoryRisk } = planning.evaluate(plan, quantities);
    let defects = 0, gain = 0;
    for (const route of plan.routes) {
      const normal = Math.min(1, route.rate * factoryRisk.get(route.factory).multiplier);
      const ppm = Math.ceil(normal * (1 - (projects.get(route.factory) ?? 0)) * 1e6);
      const count = quantities.get(route.id);
      defects += count * ppm;
      gain += count * (Math.ceil(normal * 1e6) - ppm);
    }
    return { defects, gain };
  };
  const cap = 46800 * plan.total;
  for (let x = 0; x <= 100; x++) {
    for (let y = 0; y <= 65; y++) {
      const quantities = new Map([["A:X", x], ["A:Y", y], ["B:X", 100 - x], ["B:Y", 65 - y]]);
      for (const projects of [new Map(), new Map([["A", .2]]), new Map([["B", .2]])]) {
        const metrics = planning.evaluate(plan, quantities, projects);
        if (!metrics.feasible) continue;
        const { defects, gain } = encoded(quantities, projects);
        if (defects > cap) continue;
        best.cost = Math.min(best.cost, metrics.cost);
        best.quality = Math.min(best.quality, defects);
        best.transfer = Math.min(best.transfer, metrics.moved);
        best.gain = Math.max(best.gain, gain);
      }
    }
  }
  const result = await optimize(plan);
  assert.equal(result.status, "solved");
  const plans = new Map(result.plans.map((item) => [item.id, item]));
  for (const solution of result.plans) {
    assert.equal(solution.status, "optimal");
    assert.deepEqual(solution.metrics, planning.evaluate(plan, solution.quantities, solution.projects));
    assert.equal(solution.encodedDefects, encoded(solution.quantities, solution.projects).defects);
  }
  assert.equal(plans.get("cost").metrics.cost, best.cost);
  assert.equal(plans.get("quality").encodedDefects, best.quality);
  assert.equal(plans.get("transfer").metrics.moved, best.transfer);
  const { quantities, projects } = plans.get("gain");
  assert.equal(encoded(quantities, projects).gain, best.gain);
});

test("demand shift preserves total and each product's sum across factories", () => {
  const original = planning.monthPlan(data.generate(), 23, data.defaults);
  const modified = planning.shiftDemand(original, 12);
  assert.equal(original.total, modified.total);
  assert.equal(modified.precision, Math.round(original.precision + original.total * .12));
  assert.equal(Array.from(modified.demand.values()).reduce((a, b) => a + b), original.total);
  for (const [product, n] of modified.demand) {
    assert.equal(modified.routes.filter((r) => r.product === product).reduce((sum, r) => sum + r.base, 0), n);
  }
  assert.ok(original.factories.every((plant) => !modified.routes.some((r) =>
    r.factory === plant.id && plant.unavailable.includes(r.product))));
});

test("integer transfer boundary, limits, and required reduction match the scenario calculation", () => {
  const plan = fixture();
  const options = { source: "A", destination: "B", product: "X", transfer: 20, improvement: 0 };
  const base = planning.evaluate(plan);
  close(base.rate, .024);
  const boundary = planning.transferBoundary(plan, "A", "B", "X", 0, base.rate);
  assert.deepEqual(boundary.operational, [0, 12]);
  assert.deepEqual(boundary.nonWorse, [[0, 0]]);
  assert.deepEqual(boundary.goal, [[0, 10]]);
  const shifted = planning.action(plan, options);
  assert.equal(shifted.moved, 12);
  close(shifted.rate, .03);
  assert.equal(shifted.qualityMet, false);
  assert.equal(shifted.operational, true);
  const needed = planning.requiredQuality(plan, options);
  assert.equal(needed.possible, true);
  close(needed.reduction, .1 / 2.12);
  close(planning.action(plan, { ...options, improvement: needed.reduction * 100 }).rate, .029);
  assert.equal(planning.action(plan, { ...options, transfer: 25 }).feasible, false);
  const impossible = planning.requiredQuality(fixture({ target: .001 }), options);
  assert.equal(impossible.possible, false);
  assert.equal(impossible.maxRate, null);
});

test("the demand boundary incorporates capacity, quality and investment", () => {
  const plan = fixture();
  const boundary = planning.demandBoundary(plan, "B", 0);
  close(boundary.rates[0], .01714285714285714);
  close(boundary.rates[1], .04);
  close(boundary.interval[0], (6 / 7 - .85) / (6 / 7 - 2 / 3));
  close(boundary.interval[1], (.029 - boundary.rates[0]) / (boundary.rates[1] - boundary.rates[0]));
  assert.equal(planning.demandBoundary(fixture({ budget: 11 }), "B", 15).interval, null);
  const tight = { ...plan, factories: [{ id: "A", limit: 80, investment: 9 }, { id: "B", limit: 21, investment: 12 }] };
  const limits = planning.demandBoundary(tight, "B", 0).interval;
  close(limits[0], .3);
  close(limits[1], (.21 - 1 / 7) / (1 / 3 - 1 / 7));
});

test("integer optimization matches enumeration and rechecks all six constraints", async () => {
  const plan = fixture();
  const candidates = [];
  for (let x = 0; x <= 70; x += 1) {
    for (let y = 0; y <= 30; y += 1) {
      for (const project of [new Map(), new Map([["A", .2]]), new Map([["B", .2]]), new Map([["A", .2], ["B", .2]])]) {
        const quantities = new Map([["A:X", x], ["A:Y", y], ["B:X", 70 - x], ["B:Y", 30 - y]]);
        const metrics = planning.evaluate(plan, quantities, project);
        if (metrics.feasible) candidates.push(metrics);
      }
    }
  }
  assert.ok(candidates.length > 5);
  const result = await optimize(plan);
  assert.equal(result.status, "solved");
  const byId = new Map(result.plans.map((item) => [item.id, item]));
  for (const [id, field, desired] of [["cost", "cost", Math.min], ["quality", "expected", Math.min],
    ["transfer", "moved", Math.min], ["gain", "avoided", Math.max]]) {
    const solution = byId.get(id);
    assert.equal(solution.status, "optimal");
    close(solution.metrics[field], desired(...candidates.map((row) => row[field])));
  }
  for (const candidate of result.plans) {
    assert.deepEqual(planning.evaluate(plan, candidate.quantities, candidate.projects), candidate.metrics);
    assert.deepEqual(candidate.metrics.production, plan.demand);
    assert.ok(candidate.metrics.investment <= plan.assumptions.budget);
    assert.ok(candidate.metrics.rate <= plan.assumptions.target / 100);
    for (const route of plan.routes) {
      assert.ok(candidate.quantities.get(route.id) >= route.base - planning.outboundLimit(plan, route));
    }
    for (const plant of plan.factories) assert.ok(candidate.metrics.factoryLoads.get(plant.id) <= plant.limit);
  }
  assert.deepEqual(await optimize(plan), result);
  assert.equal((await optimize(fixture({ target: 0 }))).status, "infeasible");
});

test("an optimized network plan never assigns production to an unavailable factory-product route", async () => {
  const assumptions = { ...data.defaults, transferLimit: 0, projectEffect: 15, target: 12 };
  const plan = planning.monthPlan(data.generate(), 23, assumptions);
  const result = await optimize(plan);
  assert.equal(result.status, "solved");
  assert.ok(result.plans.length >= 4);
  for (const solution of result.plans) {
    assert.equal(solution.metrics.feasible, true);
    assert.deepEqual(solution.metrics.production, plan.demand);
    assert.equal(solution.metrics.moved, 0);
    assert.ok(plan.factories.every((plant) =>
      plant.unavailable.every((product) => !solution.quantities.has(planning.key(plant.id, product)))));
  }
});
