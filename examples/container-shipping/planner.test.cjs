const assert = require("node:assert/strict");
const test = require("node:test");
const { sample } = require("./scenario.js");
const { planShipment, verifyShipment } = require("../../src/kakudo/js/shipping/planner.js");
const { solve } = require("../../src/kakudo/js/shipping/schedule.js");
const { train, onTime } = require("../../src/kakudo/js/shipping/prediction.js");
const { readiness } = require("../../src/kakudo/js/shipping/inland.js");

function smallScenario() {
  return {
    securingKg: 5,
    containers: [{ id: "C1", name: "試験用", length: 800, width: 700, height: 1000, doorWidth: 650, doorHeight: 750, tareKg: 100, payloadKg: 28 }],
    parts: [{ id: "P1", name: "部品A", length: 600, width: 700, height: 400, unitsPerPack: 4, unitKg: 2.5, packageKg: 1.5, rotate: true, stack: 2 }],
    factories: [{ id: "F1", name: "工場A", distanceKm: 50, readyDay: 0, roadDays: 1, truckKg: 23, stock: { P1: 2 } }],
    destinations: [{ id: "R1", name: "仕向地A", port: "到着港", cutoffDay: 1, loadKg: 40, slots: { C1: 1 }, demand: { P1: { minimum: 5, target: 7 } } }],
  };
}

function multimodalScenario() {
  const input = smallScenario();
  input.parts[0].factoryId = "F1";
  input.destinations[0].cutoffDay = 4;
  input.domestic = { typeId: "C1", securingKg: 0, onTimePct: 90 };
  input.warehouse = { capacityM3: 1, handlingDays: 1, yenPerPackDay: 10 };
  input.factories[0].transport = {
    truck: { distanceKm: 100, days: 1, daysOut: [0], slots: 1, payloadKg: 28, yen: 80 },
    rail: { distanceKm: 100, days: 1, daysOut: [0], slots: 1, payloadKg: 28, yen: 40 },
  };
  input.history = { source: "試験実績", records: Array.from({ length: 20 }, () => [
    { mode: "truck", distanceKm: 100, plannedDays: 1, actualDays: 1 },
    { mode: "rail", distanceKm: 100, plannedDays: 1, actualDays: 1 },
  ]).flat() };
  return input;
}

test("readiness uses joint probability bounds without assuming independence", () => {
  const loads = [
    { id: "IN-01", byDestination: [{ destinationId: "R1", packages: 3, probability: .9 }] },
    { id: "IN-02", byDestination: [{ destinationId: "R1", packages: 1, probability: .8 }] },
  ];
  const summary = readiness({ loads, prediction: { source: "試験実績" } }, { id: "R1", cutoffDay: 7 }, 1);
  assert.equal(summary.packages, 4);
  assert.ok(Math.abs(summary.bounds.lower - .7) < 1e-12);
  assert.equal(summary.bounds.upper, .8);
  assert.equal(summary.loads.length, 2);
});

test("one domestic load uses each destination's cutoff and is counted once per destination", () => {
  const input = multimodalScenario();
  input.factories[0].transport.rail = { ...input.factories[0].transport.rail, slots: 0 };
  input.factories[0].transport.truck.payloadKg = 40;
  Object.assign(input.containers[0], { length: 1400, payloadKg: 40 });
  input.parts.push({ ...input.parts[0], id: "P2", name: "部品B" });
  input.factories[0].stock.P2 = 1;
  input.domestic.onTimePct = 0;
  input.history.records = [1, 1, 1, 2, 3].map((actualDays) => ({ mode: "truck", distanceKm: 100, plannedDays: 1, actualDays }));
  const [first] = input.destinations;
  first.cutoffDay = 2;
  first.demand.P1 = { minimum: 4, target: 4 };
  first.demand.P2 = { minimum: 4, target: 4 };
  input.destinations.push({ ...structuredClone(first), id: "R2", cutoffDay: 3,
    demand: { P1: first.demand.P1, P2: { minimum: 0, target: 0 } } });
  const result = JSON.parse(JSON.stringify(planShipment(input)));
  assert.equal(result.domestic.loads.length, 1);
  assert.deepEqual(result.destinations.map(({ readiness }) => [readiness.cutoffDay, readiness.packages, readiness.loads.map(({ id, slackDays, probability }) =>
    [id, slackDays, probability])]), [[2, 2, [["IN-01", 0, .75]]], [3, 1, [["IN-01", 1, 1]]]]);
  assert.ok(verifyShipment(input, result));
  result.destinations[0].readiness.bounds.upper = 1;
  assert.throws(() => verifyShipment(input, result), /荷揃い/);
});

test("readiness export distinguishes insufficient cargo, an empty plan and missing training data", () => {
  const incomplete = smallScenario();
  incomplete.factories[0].stock.P1 = 1;
  const [under] = JSON.parse(JSON.stringify(planShipment(incomplete))).destinations;
  assert.equal(under.minimumShortfall, 1);
  assert.equal(under.readiness.packages, 1);
  assert.equal(under.readiness.status, "no-history");
  assert.equal(under.readiness.bounds, null);
  incomplete.destinations[0].slots.C1 = 0;
  const [empty] = JSON.parse(JSON.stringify(planShipment(incomplete))).destinations;
  assert.equal(empty.readiness.status, "no-loads");
  assert.equal(empty.readiness.packages, 0);
  assert.deepEqual(empty.readiness.loads, []);
  assert.equal(empty.readiness.bounds, null);
});

test("whole packages, rotation, supported stacking and exact weight accounting", () => {
  const input = smallScenario();
  const result = planShipment(input);
  const [route] = result.destinations;
  const [box] = route.containers;
  assert.equal(route.containerLowerBound, 1);
  assert.deepEqual(box.placements.map(({ length, width, z, support, factoryId }) => [length, width, z, support, factoryId]),
    [[700, 600, 0, null, "F1"], [700, 600, 400, 0, "F1"]]);
  assert.equal(box.placements[0].loadAboveGrams, 11500);
  assert.equal(box.cargoGrams, 23000);
  assert.equal(box.limitGrams, 28000);
  assert.equal(box.grossGrams, 128000);
  assert.deepEqual(result.factories[0].trucks, [{ grams: 23000, packages: 2 }]);
  assert.deepEqual(route.demand[0], { partId: "P1", minimum: 5, target: 7, packages: 2, units: 8,
    minimumShortfall: 0, targetShortfall: 0, overTarget: 1, notes: [] });
});

test("door, stack, inland and route payload constraints each affect the result", () => {
  const cases = [
    ["door width and forbidden turn", (input) => { input.parts[0].rotate = false; }, 0],
    ["door height", (input) => { input.containers[0].doorHeight = 399; }, 0],
    ["height limits number of layers", (input) => { input.containers[0].height = 799; }, 1],
    ["declared stacking limit", (input) => { input.parts[0].stack = 1; }, 1],
    ["1 gram below full payload", (input) => { input.destinations[0].loadKg = 27.999; }, 1],
    ["truck cannot carry an individual package", (input) => { input.factories[0].truckKg = 11.499; }, 0],
    ["factory misses cutoff", (input) => { input.factories[0].roadDays = 2; }, 0],
    ["no booking", (input) => { input.destinations[0].slots.C1 = 0; }, 0],
  ];
  for (const [name, change, expected] of cases) {
    const input = smallScenario();
    change(input);
    const route = planShipment(input).destinations[0];
    assert.equal(route.demand[0].packages, expected, name);
    assert.equal(route.minimumShortfall, 5 - expected * 4, name);
  }
});

test("both destinations' minimum requirements take precedence over optional units", () => {
  const input = smallScenario();
  const [route] = input.destinations;
  route.demand.P1 = { minimum: 4, target: 8 };
  input.destinations.push({ ...structuredClone(route), id: "R2", cutoffDay: 2, demand: { P1: { minimum: 4, target: 4 } } });
  const result = planShipment(input);
  assert.deepEqual(result.destinations.map(({ demand }) => demand[0].units), [4, 4]);
  assert.deepEqual(result.destinations.map(({ minimumShortfall }) => minimumShortfall), [0, 0]);
  assert.equal(result.factories[0].unassigned, 0);
  assert.deepEqual(result.factories[0].allocations, { R1: 1, R2: 1 });

  input.factories[0].stock.P1 = 1;
  input.factories.push({ ...structuredClone(input.factories[0]), id: "F2", roadDays: 2 });
  const byCutoff = planShipment(input);
  assert.deepEqual(byCutoff.factories.map(({ allocations }) => allocations), [{ R1: 1 }, { R2: 1 }]);
  assert.ok(verifyShipment(input, byCutoff));
});

test("the planner mixes required parts even when one part could fill the entire container", () => {
  const input = smallScenario();
  input.containers[0].length = 1400;
  input.parts.push({ ...input.parts[0], id: "P2", name: "部品B" });
  input.factories[0].stock.P2 = 1;
  input.destinations[0].demand = { P1: { minimum: 4, target: 8 }, P2: { minimum: 4, target: 4 } };
  const result = planShipment(input);
  assert.deepEqual(result.destinations[0].demand.map(({ units }) => units), [4, 4]);
  assert.equal(result.destinations[0].containers[0].variety, 2);

  const damaged = structuredClone(result);
  const [first, second] = damaged.destinations[0].containers[0].placements;
  Object.assign(second, { x: first.x, y: first.y, z: first.z });
  assert.throws(() => verifyShipment(input, damaged), /梱包同士の重なり/);
});

test("stock cannot be double-booked across destinations", () => {
  const input = smallScenario();
  const [route] = input.destinations;
  route.demand.P1 = { minimum: 4, target: 4 };
  input.destinations.push({ ...structuredClone(route), id: "R2" });
  const feasible = planShipment(input);
  input.factories[0].stock.P1 = 1;
  assert.throws(() => verifyShipment(input, feasible), /供給数/);
  const result = planShipment(input);
  assert.equal(result.destinations.reduce((total, item) => total + item.minimumShortfall, 0), 4);
});

test("standard, late-arrival and limited-booking presets", () => {
  const input = sample();
  const standard = planShipment(input);
  assert.equal(standard.factories.length, 10);
  assert.equal(standard.destinations.length, 4);
  for (const factory of input.factories) {
    assert.equal(input.parts.filter(({ factoryId }) => factoryId === factory.id).length, 2);
    assert.equal(Object.values(factory.stock).filter((count) => count > 0).length, 2);
  }
  for (const route of standard.destinations) {
    assert.equal(route.coveredKinds, 20);
    assert.equal(route.targetShortfall, 0);
    assert.equal(route.containerLowerBound, ["US", "EU"].includes(route.id) ? 2 : 1);
    assert.ok(route.containers.length >= route.containerLowerBound && route.containers.length <= 2);
    assert.ok(route.containers.every(({ variety }) => variety >= 2));
    assert.ok(route.containers.every(({ securingPlan }) => securingPlan.status === "calculated"
      && securingPlan.groups.length && securingPlan.belts.length && securingPlan.blocks.length === 0));
  }
  assert.equal(standard.domestic.loads.filter(({ mode }) => mode === "truck").length, 7);
  assert.equal(standard.domestic.loads.filter(({ mode }) => mode === "rail").length, 13);
  assert.ok(standard.domestic.loads.every(({ securingPlan }) => securingPlan.status === "calculated"));
  assert.equal(standard.domestic.loads.reduce((count, { packages }) => count + packages, 0), 419);
  assert.ok(standard.domestic.warehouse.peak <= standard.domestic.warehouse.capacity);
  assert.equal(standard.domestic.prediction.validation, 160);
  const late = planShipment(sample("late"));
  assert.equal(late.factories.find(({ id }) => id === "F08").packages, 0);
  assert.ok(late.destinations.some(({ demand }) => demand.some(({ minimumShortfall, notes }) => minimumShortfall && notes.some((note) => note.includes("締切後")))));
  const limited = planShipment(sample("limited"));
  assert.deepEqual(limited.destinations[0].containers.map(({ typeId }) => typeId), ["20GP"]);
  assert.ok(limited.destinations[0].minimumShortfall > 0);
  assert.ok(limited.destinations.slice(1).every(({ minimumShortfall }) => minimumShortfall === 0));
  const warehouse = planShipment(sample("warehouse"));
  assert.equal(warehouse.domestic.warehouse.capacity, 45_000_000_000);
  assert.ok(warehouse.domestic.warehouse.peak <= warehouse.domestic.warehouse.capacity);
  assert.ok(warehouse.destinations.some(({ minimumShortfall }) => minimumShortfall > 0));
});

test("grouped restraints reduce hardware across the same shipments while preserving geometry and loading limits", () => {
  const previous = planShipment(sample("individual"));
  const input = sample();
  const grouped = planShipment(input);
  const exportLoads = (plan) => plan.destinations.flatMap(({ containers }) => containers);
  const prior = exportLoads(previous);
  const current = exportLoads(grouped);
  assert.equal(prior.length, 8);
  assert.equal(current.length, prior.length);
  assert.deepEqual(grouped.destinations.map(({ demand }) => demand.map(({ packages }) => packages)),
    previous.destinations.map(({ demand }) => demand.map(({ packages }) => packages)));
  assert.equal(current.reduce((total, { packages }) => total + packages, 0), 419);
  assert.equal(prior[0].securingPlan.blocks.length, 140);
  assert.equal(prior[0].securingPlan.belts.length, 75);
  assert.equal(current[0].packages, prior[0].packages);
  assert.equal(previous.domestic.loads.filter(({ mode }) => mode === "truck").length, 6);
  assert.equal(previous.domestic.loads.filter(({ mode }) => mode === "rail").length, 14);
  assert.equal(current[0].securingPlan.groups.length, 4);
  assert.equal(current[0].securingPlan.belts.length, 8);
  assert.equal(current.reduce((count, { securingPlan }) => count + securingPlan.belts.length, 0), 56);
  for (const box of [...current, ...grouped.domestic.loads]) {
    assert.equal(box.securingPlan.status, "calculated");
    assert.equal(box.securingPlan.blocks.length, 0);
    assert.equal(box.securingPlan.groups.reduce((count, { packages }) => count + packages, 0), box.packages);
    assert.ok(box.securingPlan.groups.every(({ area, kit, cap, top }) => box.placements.filter(({ bay }) => bay === area.bay)
      .every(({ z, height, support }) => z + height <= cap.z && cap.z + cap.height === top && (support !== null || z === kit.height))));
  }
  const altered = structuredClone(grouped);
  altered.destinations[0].containers[0].placements[0].bay = -1;
  assert.throws(() => verifyShipment(input, altered), /荷まとめ区画/);
});

test("calculated securing mass is included in both legs and saved geometry is rechecked", () => {
  const input = sample();
  const result = planShipment(input);
  const [exported] = result.destinations[0].containers;
  const [domestic] = result.domestic.loads;
  for (const [load, otherKg] of [[exported, input.securingKg], [domestic, input.domestic.securingKg]]) {
    assert.ok(load.securingPlan.grams > 0);
    assert.equal(load.securingGrams, otherKg * 1000 + load.securingPlan.grams
      + load.materials.reduce((total, item) => total + item.grams, 0));
  }
  const saved = JSON.parse(JSON.stringify(result));
  assert.ok(verifyShipment(input, saved));
  saved.destinations[0].containers[0].securingPlan.belts[0].anchor.x += 10;
  assert.throws(() => verifyShipment(input, saved), /荷締め設計/);

  const withoutEquipment = sample();
  for (const type of withoutEquipment.containers) delete type.restraint;
  const prior = planShipment(withoutEquipment);
  assert.equal(prior.domestic.loads.length, 19);
  assert.ok(prior.destinations.every((route) => route.containers.length === 2 && route.targetShortfall === 0));
  assert.ok(prior.destinations.flatMap(({ containers }) => containers)
    .every(({ securingPlan }) => securingPlan.status === "unconfigured"));
});

test("additional packaging changes dimensions and weight throughout shipping and warehouse planning", () => {
  const input = smallScenario();
  input.containers[0].payloadKg = 30;
  input.factories[0].truckKg = 25;
  input.parts[0].additionalPackaging = { length: 40, height: 25, kg: 0.5 };
  const result = planShipment(input);
  const [bin] = result.destinations[0].containers;
  assert.deepEqual(bin.placements.map(({ length, width, height, z, grossGrams, packagingGrams }) =>
    [length, width, height, z, grossGrams, packagingGrams]), [[700, 640, 425, 0, 12000, 2000], [700, 640, 425, 425, 12000, 2000]]);
  assert.equal(bin.cargoVolume, 2 * 700 * 640 * 425);
  assert.equal(result.domestic.warehouse.peak, bin.cargoVolume);
  assert.equal(result.domestic.loads[0].cargoGrams, bin.cargoGrams);
  input.parts[0].additionalPackaging.length = 51;
  assert.equal(planShipment(input).destinations[0].demand[0].packages, 0);
});

test("shipping and inland transport both use a mixed stack with two boxes on one support", () => {
  const input = smallScenario();
  Object.assign(input.parts[0], { unitKg: 3.5, mixedStack: true, maxTopKg: 6 });
  input.parts.push({ id: "P2", name: "部品B", length: 700, width: 300, height: 300,
    unitsPerPack: 1, unitKg: 2, packageKg: 1, rotate: false, stack: 1 });
  input.factories[0].stock = { P1: 1, P2: 2 };
  input.destinations[0].demand = { P1: { minimum: 4, target: 4 }, P2: { minimum: 2, target: 2 } };
  const result = planShipment(input);
  assert.equal(result.destinations[0].minimumShortfall, 0);
  assert.equal(result.domestic.loads.length, 1);
  for (const load of [result.destinations[0].containers[0], result.domestic.loads[0]]) {
    const [base, first, second] = load.placements;
    assert.equal(base.partId, "P1");
    assert.equal(base.loadAboveGrams, 6000);
    assert.deepEqual([first, second].map(({ partId, support, z }) => [partId, support, z]), [["P2", 0, 400], ["P2", 0, 400]]);
  }
  input.parts[0].maxTopKg = 5.999;
  assert.equal(planShipment(input).destinations[0].minimumShortfall, 1);
});

test("positioned securing material reserves space and mass on both legs", () => {
  const input = smallScenario();
  const type = input.containers[0];
  type.payloadKg = 29;
  input.factories[0].truckKg = 24;
  type.securingMaterials = [{ name: "当て木", x: 0, y: 0, length: 100, width: 700, height: 50, kg: 1 }];
  const result = planShipment(input);
  const [bin] = result.destinations[0].containers;
  assert.equal(bin.materialVolume, 3_500_000);
  assert.ok(bin.placements.every(({ x }) => x === 100));
  assert.equal(bin.securingGrams, 6000);
  assert.equal(bin.grossGrams, 129000);
  assert.equal(result.domestic.loads[0].securingGrams, 1000);
  const damaged = structuredClone(result);
  damaged.destinations[0].containers[0].placements[0].x = 50;
  assert.throws(() => verifyShipment(input, damaged), /固定材との重なり/);
  type.securingMaterials[0].length = 101;
  assert.equal(planShipment(input).destinations[0].demand[0].packages, 0);
});

test("the warehouse receives domestic containers, holds cargo and releases it on the cut off day", () => {
  const input = multimodalScenario();
  const result = planShipment(input);
  const { loads, warehouse, fareYen, costYen, proven } = result.domestic;
  assert.deepEqual(loads.map(({ mode, departureDay, arrivalDay, readyBy, probability }) => [mode, departureDay, arrivalDay, readyBy, probability]),
    [["rail", 0, 1, 2, 1]]);
  assert.equal(warehouse.packageDays, 8);
  assert.equal(warehouse.peak, 336000000);
  assert.deepEqual(warehouse.days.map(({ day, inbound, outbound, closingPackages }) => [day, inbound, outbound, closingPackages]),
    [[1, 2, 0, 2], [4, 0, 2, 0]]);
  assert.equal(fareYen, 40);
  assert.equal(warehouse.costYen, 80);
  assert.equal(costYen, 120);
  assert.equal(proven, true);

  input.warehouse.capacityM3 = 0.168;
  const restricted = planShipment(input);
  assert.equal(restricted.destinations[0].demand[0].packages, 1);
  assert.equal(restricted.destinations[0].minimumShortfall, 1);
  assert.equal(restricted.domestic.warehouse.peak, 168000000);
  assert.throws(() => verifyShipment(input, result), /倉庫の容量/);
});

test("changing delay histories changes the chosen transport or blocks it before export", () => {
  const input = multimodalScenario();
  assert.equal(planShipment(input).domestic.loads[0].mode, "rail");
  for (const row of input.history.records.filter(({ mode }) => mode === "rail")) row.actualDays = 4;
  const slowerRail = planShipment(input);
  assert.equal(slowerRail.domestic.loads[0].mode, "truck");
  assert.equal(slowerRail.domestic.prediction.training, 32);
  assert.equal(slowerRail.domestic.prediction.validation, 8);
  assert.equal(slowerRail.domestic.prediction.brier, 0);

  input.factories[0].transport.truck.slots = 0;
  const noOption = planShipment(input);
  assert.equal(noOption.domestic.loads.length, 0);
  assert.equal(noOption.destinations[0].minimumShortfall, 5);
  input.destinations[0].cutoffDay = 5;
  assert.equal(planShipment(input).domestic.loads[0].readyBy, 5);
});

test("the most recent validation records do not influence the fitted delay distribution", () => {
  const history = multimodalScenario().history;
  const records = history.records.filter(({ mode }) => mode === "rail");
  for (const record of records.slice(-4)) record.actualDays = 4;
  const model = train(history);
  assert.equal(onTime(model.predict({ mode: "rail", distanceKm: 100, plannedDays: 1 }), 0), 1);
  assert.equal(model.metrics.brier, 0.5);
});

test("branch-and-bound finds a cheaper assignment than taking the first affordable booking", () => {
  const first = { id: "early", slots: 1 };
  const second = { id: "late", slots: 1 };
  const option = (slot, cost, day) => ({ slot, cost, risk: 0, space: [[day, 1]] });
  const batches = [
    { required: 1, packages: [{}], options: [option(first, 1, 0), option(second, 3, 1)] },
    { required: 1, packages: [{}], options: [option(first, 1, 0), option(second, 10, 1)] },
  ];
  const result = solve(batches, 2, 1);
  assert.equal(result.proven, true);
  assert.deepEqual(result.allocations.map(({ option }) => option.cost), [3, 1]);
  assert.equal(solve(batches, 2, 1, 1).proven, false);
});

test("a declared producer is enforced and transport records must match the export consignments", () => {
  const input = multimodalScenario();
  input.factories.push({ ...structuredClone(input.factories[0]), id: "F2" });
  assert.throws(() => planShipment(input), /生産工場だけ/);
  input.factories[1].stock.P1 = 0;
  const result = planShipment(input);
  result.domestic.loads[0].manifest[0].packages = 1;
  assert.throws(() => verifyShipment(input, result), /入出庫数量/);
});

test("invalid quantities and inverted opening dimensions are reported before planning", () => {
  const input = smallScenario();
  input.destinations[0].demand.P1.target = 4;
  assert.throws(() => planShipment(input), /希望数.*5以上の整数/);
  input.destinations[0].demand.P1.target = 7;
  input.containers[0].doorHeight = 1100;
  assert.throws(() => planShipment(input), /開口幅と高さ.*内寸以下/);
});

test("arrival-based demand flows into packing and the warehouse, and only loaded units enter local stock", () => {
  const input = smallScenario();
  const [route] = input.destinations;
  route.local = { departureDay: 1, seaDays: 1, localDays: 1, horizonDay: 4, useForDemand: true, stock: { P1: { onHand: 6, dailyUse: 2 } } };
  const plan = planShipment(input).destinations[0];
  assert.equal(plan.demand[0].minimum, 4);
  assert.equal(plan.demand[0].target, 4);
  assert.equal(plan.demand[0].packages, 1);
  assert.equal(plan.inventory.arrivalDay, 3);
  assert.equal(plan.inventory.rows[0].loaded, 4);
  assert.equal(plan.inventory.rows[0].firstShortDay, null);
  assert.deepEqual(plan.inventory.rows[0].recommendations, []);

  route.slots.C1 = 0;
  const missed = planShipment(input).destinations[0];
  assert.equal(missed.minimumShortfall, 4);
  assert.equal(missed.inventory.rows[0].loaded, 0);
  assert.equal(missed.inventory.rows[0].firstShortDay, 3);
  assert.deepEqual(missed.inventory.rows[0].recommendations, [
    { kind: "throughHorizon", needDay: 3, shipByDay: 1, cutoffByDay: 1, requiredUnits: 4, packs: 1, shippedUnits: 4 },
  ]);
});

test("legacy manual demand is usable without a local inventory model and invalid dates are explicit", () => {
  const input = smallScenario();
  assert.equal(planShipment(input).destinations[0].inventory, null);
  const [route] = input.destinations;
  route.local = { departureDay: 0, seaDays: 1, localDays: 0, horizonDay: 3, stock: { P1: { onHand: 1, dailyUse: 2 } } };
  assert.throws(() => planShipment(input), /出港日.*1以上/);
  route.local.departureDay = 1;
  route.local.stock.P1.dailyUse = -1;
  assert.throws(() => planShipment(input), /1日あたりの使用量.*0以上/);
});
