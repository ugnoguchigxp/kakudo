"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const ledger = require("./ledger-data.js");
const fundamental = require("../../src/kakudo/js/crowd/fundamental.js");
const network = require("./network.js");
const ctm = require("./ctm.js");
const optimizer = require("./optimizer.js");

function buildSimpleCorridorGraph({ lengthM = 500, widthM = 4, cellLength = 50, population = 1000, headwayMin = 0.5, vehicleCapacity = 5000, holdCapacity = 5000, gateRate = 100 }) {
  const numCells = Math.max(2, Math.round(lengthM / cellLength));
  const dx = lengthM / numCells;
  const zone = { id: "Z1", name: "Z1", x: 0, y: 0, areaM2: 10000, population, outLinks: [], inLinks: [], kind: "zone" };
  const hub = {
    id: "S1",
    name: "S1",
    x: lengthM,
    y: 0,
    mode: "rail",
    headwayMin,
    headwaySec: headwayMin * 60,
    vehicleCapacity,
    holdCapacity,
    gateRate,
    serviceRatePerSec: vehicleCapacity / (headwayMin * 60),
    outLinks: [],
    inLinks: [],
    kind: "hub",
  };
  const link = {
    id: "L1",
    name: "L1",
    from: "Z1",
    to: "S1",
    lengthM,
    widthM,
    closed: false,
    index: 0,
    numCells,
    dx,
    cellAreaM2: widthM * dx,
    x1: 0,
    y1: 0,
    x2: lengthM,
    y2: 0,
    freeTravelSec: lengthM / 1.34,
  };
  zone.outLinks.push(link);
  hub.inLinks.push(link);
  const nodes = new Map([["Z1", zone], ["S1", hub]]);
  return {
    width: 600,
    height: 200,
    cellLength,
    zones: [zone],
    intersections: [],
    hubs: [hub],
    exclusions: [],
    nodes,
    nodeList: [zone, hub],
    links: [link],
    linkById: new Map([["L1", link]]),
    distToHub: { S1: { Z1: link.freeTravelSec, S1: 0 } },
    nextLinksToHub: { S1: { Z1: [{ linkId: "L1", linkIndex: 0, to: "S1", costSec: link.freeTravelSec }], S1: [] } },
    zoneHubDemand: { Z1: { S1: 1 } },
    totalPeople: population,
    fundamentalParams: fundamental.normalizeParams({ v0: 1.34, rhoMax: 5.4, gamma: 1.913, alphaDrop: 0.25, crossFriction: 0.35 }),
  };
}

test("Weidmann fundamental diagram matches theoretical shape and critical peak", () => {
  const params = fundamental.normalizeParams({ v0: 1.34, rhoMax: 5.4, gamma: 1.913 });
  assert.equal(fundamental.weidmannSpeed(0, params), 1.34);
  assert.equal(fundamental.weidmannSpeed(5.4, params), 0);
  const crit = fundamental.criticalPoint(params);
  assert.ok(crit.rhoC > 1.7 && crit.rhoC < 1.8);
  assert.ok(crit.qMax > 1.2 && crit.qMax < 1.25);

  // Flow drops beyond critical density, and receiving capacity monotonically reaches 0 at rhoMax
  assert.ok(fundamental.weidmannFlow(3.5, params) < crit.qMax);
  assert.ok(fundamental.receivingFlux(4.0, params) < fundamental.receivingFlux(2.5, params));
  assert.equal(fundamental.receivingFlux(5.4, params), 0);
});

test("Mass conservation, capacity bounds, and non-negativity hold across all 6 policies", () => {
  const settings = network.createDefaultSettings();
  const comparison = optimizer.comparePolicies(settings, "balanced");
  for (const policy of comparison.policies) {
    const m = policy.metrics;
    assert.ok(m.conservationMaxError < 1e-4, `${policy.policyId} conservation error ${m.conservationMaxError}`);
    assert.ok(m.maxDensity <= settings.rhoMax + 1e-6, `${policy.policyId} exceeded rhoMax: ${m.maxDensity}`);
    assert.ok(m.completionMin > 0 && m.meanMin > 0 && m.p95Min > 0);
    assert.ok(m.completedCount >= 0 && m.remainingCount >= 0);
    assert.ok(Math.abs(m.completedCount + m.remainingCount - m.totalPeople) < 1e-4);

    for (const frame of policy.frames) {
      for (let h = 0; h < policy.graph.hubs.length; h += 1) {
        const occ = frame.hubOccupancy[h];
        assert.ok(occ >= -1e-9, "negative hub occupancy");
        assert.ok(occ <= policy.graph.hubs[h].holdCapacity + 1e-6, "hub exceeded holdCapacity");
      }
      for (let l = 0; l < policy.graph.links.length; l += 1) {
        for (let c = 0; c < frame.cellDensity[l].length; c += 1) {
          const rho = frame.cellDensity[l][c];
          const flow = frame.cellFlow[l][c];
          assert.ok(rho >= -1e-9 && rho <= settings.rhoMax + 1e-6);
          assert.ok(flow >= -1e-9);
        }
      }
    }
  }
});

test("Closed roads receive strictly zero occupancy and zero flow", () => {
  const settings = network.createDefaultSettings();
  settings.closedRoads.BR_C = true;
  settings.closedRoads.L_I6_I8 = true;
  const comparison = optimizer.comparePolicies(settings, "balanced");
  for (const policy of comparison.policies) {
    assert.ok(policy.metrics.conservationMaxError < 1e-4);
    const brcIdx = policy.graph.linkById.get("BR_C").index;
    const i6Idx = policy.graph.linkById.get("L_I6_I8").index;
    for (const frame of policy.frames) {
      for (const idx of [brcIdx, i6Idx]) {
        for (const rho of frame.cellDensity[idx]) assert.equal(rho, 0);
        for (const f of frame.cellFlow[idx]) assert.equal(f, 0);
      }
    }
  }
});

test("Identical conditions and RNG seed produce bitwise-identical results", () => {
  const settings = network.createDefaultSettings();
  const a = optimizer.comparePolicies(settings, "balanced");
  const b = optimizer.comparePolicies(network.cloneSettings(settings), "balanced");
  assert.equal(a.bestPolicyId, b.bestPolicyId);
  for (let i = 0; i < a.policies.length; i += 1) {
    assert.deepEqual(a.policies[i].metrics, b.policies[i].metrics);
    assert.deepEqual(a.policies[i].timeSeries.completed, b.policies[i].timeSeries.completed);
  }
});

test("Simple corridor matches theoretical free-flow and capacity-constrained transit times", () => {
  const baseSettings = network.createDefaultSettings();
  baseSettings.departureMeanMin = 1;
  baseSettings.departureSpreadMin = 1;

  // Case 1: Light crowd, free-flow transit over 500 m at 1.34 m/s (~6.2 min travel)
  const lightPop = 40;
  const lightGraph = buildSimpleCorridorGraph({ lengthM: 500, widthM: 8, population: lightPop, headwayMin: 0.25, vehicleCapacity: 1000 });
  const lightSched = [new Float64Array(960)];
  lightSched[0][0] = lightPop; // instant release at t = 0
  const lightRes = ctm.simulate(baseSettings, { id: "corridor-light" }, {
    dt: 15,
    horizonMin: 60,
    customGraph: lightGraph,
    naturalSchedule: lightSched,
    recordFrames: false,
  });
  const theoreticalFreeMin = 500 / 1.34 / 60; // ~6.22 min
  assert.ok(lightRes.metrics.meanMin >= theoreticalFreeMin - 0.5 && lightRes.metrics.meanMin <= theoreticalFreeMin + 3.0,
    `meanMin=${lightRes.metrics.meanMin} vs theoretical=${theoreticalFreeMin}`);
  assert.ok(lightRes.metrics.conservationMaxError < 1e-6);

  // Case 2: Capacity-constrained bottleneck (width=2m => qmax*w*60 = 147 ped/min), 1,500 people
  const heavyPop = 1500;
  const bottleSettings = { ...baseSettings, alphaDrop: 0 };
  const bottleGraph = buildSimpleCorridorGraph({ lengthM: 500, widthM: 2, population: heavyPop, headwayMin: 0.25, vehicleCapacity: 1000 });
  bottleGraph.fundamentalParams = fundamental.normalizeParams({ v0: 1.34, rhoMax: 5.4, gamma: 1.913, alphaDrop: 0, crossFriction: 0 });
  const bottleSched = [new Float64Array(960)];
  bottleSched[0][0] = heavyPop;
  const bottleRes = ctm.simulate(bottleSettings, { id: "corridor-bottle" }, {
    dt: 15,
    horizonMin: 60,
    customGraph: bottleGraph,
    naturalSchedule: bottleSched,
    recordFrames: false,
  });
  const crit = fundamental.criticalPoint(bottleGraph.fundamentalParams);
  const qMaxPerMin = 2 * crit.qMax * 60;
  const dischargeMin = heavyPop / qMaxPerMin; // ~10.2 min
  const congestedWalkMin = 500 / crit.vC / 60; // ~11.9 min at v(rho_c) = 0.70 m/s
  const theoreticalMean = dischargeMin * 0.5 + theoreticalFreeMin; // ~11.3 min
  const theoreticalTotal = dischargeMin + congestedWalkMin; // ~22.1 min
  assert.ok(bottleRes.metrics.meanMin >= theoreticalMean * 0.9 && bottleRes.metrics.meanMin <= theoreticalMean * 1.3,
    `meanMin=${bottleRes.metrics.meanMin} vs theoretical=${theoreticalMean}`);
  assert.ok(bottleRes.metrics.completionMin >= theoreticalTotal * 0.85 && bottleRes.metrics.completionMin <= theoreticalTotal * 1.2,
    `completionMin=${bottleRes.metrics.completionMin} vs congested theory=${theoreticalTotal}`);
  assert.ok(bottleRes.metrics.conservationMaxError < 1e-5);
});

test("Unreachable destinations and horizon-exceeding queues are flagged cleanly", () => {
  // Block all bridges and south bus access
  const unreachableSettings = network.createDefaultSettings();
  unreachableSettings.closedRoads.BR_W = true;
  unreachableSettings.closedRoads.BR_C = true;
  unreachableSettings.closedRoads.BR_E = true;
  unreachableSettings.closedRoads.L_I4_B1 = true;

  const cmpUnreach = optimizer.comparePolicies(unreachableSettings, "balanced");
  const freeUnreach = cmpUnreach.byId.free.metrics;
  assert.equal(freeUnreach.completionStatus, "partial_unreachable");
  assert.ok(freeUnreach.unreachableCount > 40000);
  assert.ok(freeUnreach.conservationMaxError < 1e-4);

  // Extreme bottleneck exceeding short horizon
  const slowSettings = network.createDefaultSettings();
  for (const h of Object.values(slowSettings.hubs)) {
    h.headwayMin = 20;
    h.vehicleCapacity = 400;
  }
  slowSettings.hubs.B1.busHourlyCapacity = 1200;
  const slowRes = ctm.simulate(slowSettings, { id: "free" }, { dt: 15, horizonMin: 60, recordFrames: false });
  assert.equal(slowRes.metrics.completionStatus, "incomplete");
  assert.ok(slowRes.metrics.remainingCount > 10000);
  assert.ok(Math.abs(slowRes.metrics.completedCount + slowRes.metrics.remainingCount - slowRes.metrics.totalPeople) < 1e-4);
});

test("Results remain stable across dt and cell-size refinements", () => {
  const settings = network.createDefaultSettings();
  const base = ctm.simulate(settings, { id: "free" }, { dt: 15, cellLength: 50, horizonMin: 240, recordFrames: false });
  const fineDt = ctm.simulate(settings, { id: "free" }, { dt: 7.5, cellLength: 50, horizonMin: 240, recordFrames: false });
  const fineDx = ctm.simulate(settings, { id: "free" }, { dt: 15, cellLength: 25, horizonMin: 240, recordFrames: false });

  assert.ok(fineDt.metrics.conservationMaxError < 1e-4);
  assert.ok(fineDx.metrics.conservationMaxError < 1e-4);

  const relDiffDt = Math.abs(fineDt.metrics.meanMin - base.metrics.meanMin) / base.metrics.meanMin;
  const relDiffDx = Math.abs(fineDx.metrics.meanMin - base.metrics.meanMin) / base.metrics.meanMin;
  assert.ok(relDiffDt < 0.05, `dt refinement drift ${relDiffDt}`);
  assert.ok(relDiffDx < 0.05, `dx refinement drift ${relDiffDx}`);
});

test("User parameter changes propagate to CTM outcomes and policies share fair initial conditions", () => {
  const settings = network.createDefaultSettings();
  const cmp = optimizer.comparePolicies(settings, "balanced");
  const totals = new Set(cmp.policies.map((p) => p.metrics.totalPeople));
  assert.equal(totals.size, 1);

  // Increasing spectator count significantly increases egress completion time
  const crowded = network.createDefaultSettings();
  for (const z of Object.keys(crowded.zonePopulations)) {
    crowded.zonePopulations[z] = Math.round(crowded.zonePopulations[z] * 1.4);
  }
  crowded.totalPeople = Object.values(crowded.zonePopulations).reduce((a, b) => a + b, 0);
  const cmpCrowded = optimizer.comparePolicies(crowded, "balanced");
  assert.ok(cmpCrowded.byId.free.metrics.completionMin > cmp.byId.free.metrics.completionMin + 15);

  // Ledger estimate values match default settings
  assert.equal(settings.totalPeople, ledger.estimates["E-001"].typical);
  assert.equal(settings.v0, ledger.estimates["E-002"].typical);
});
