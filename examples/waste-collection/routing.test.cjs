const assert = require("node:assert/strict");
const test = require("node:test");
const { DEPOT, UNLOAD_TIME_MS, TRIALS, plan } = require("./routing.js");

function checkPlan(result) {
  const { settings, terrain, spots, coverage } = result;
  const reachable = new Set(result.depotClosed ? [] : [DEPOT.id]);
  for (const id of reachable) {
    for (const edge of terrain.neighbors[id]) reachable.add(edge.id);
  }
  const target = spots.filter((spot) => spot.households > 0);
  assert.equal(coverage.targetSpots, target.length);
  assert.equal(coverage.targetHouseholds, target.reduce((sum, spot) => sum + spot.households, 0));
  assert.equal(coverage.targetHouseholds, terrain.roads.reduce((sum, road) => sum + road.households, 0));

  const trips = result.trips ?? [];
  const collected = new Map();
  let meters = 0;
  let time = 0;
  for (const trip of trips) {
    let current = DEPOT.id;
    let tripMeters = 0;
    let driveTime = 0;
    const driveNodes = [current];
    for (const step of trip.steps) {
      assert.equal(step.from, current, "Travel must resume at the previous endpoint");
      const edge = terrain.neighbors[step.from].find(({ id, roadId }) => id === step.to && roadId === step.roadId);
      assert.ok(edge, `The route uses closed road ${step.roadId}`);
      tripMeters += edge.meters;
      driveTime += edge.ms;
      driveNodes.push(step.to);
      current = step.to;
    }
    assert.equal(current, DEPOT.id, "Every trip returns to the unloading facility");
    assert.equal(trip.meters, tripMeters);
    let households = 0;
    let lastStop = 0;
    for (const stop of trip.stops) {
      const assigned = spots[stop.index];
      assert.equal(stop.id, assigned.id);
      assert.equal(assigned.unavailable, null);
      lastStop = driveNodes.indexOf(stop.id, lastStop);
      assert.ok(lastStop >= 0, "Scheduled spots appear in the actual traversal order");
      collected.set(stop.index, (collected.get(stop.index) ?? 0) + stop.households);
      households += stop.households;
    }
    assert.equal(trip.households, households);
    const expectedGrams = Math.round(settings.dailyKg * settings.intervalDays * 1000) * households;
    assert.equal(trip.nominalKg, expectedGrams / 1000);
    assert.ok(expectedGrams <= settings.capacityKg * 1000, "The planned standard load must fit the truck");
    assert.equal(trip.durationMs, driveTime + UNLOAD_TIME_MS + 35_000 * trip.stops.length + 4_000 * households);
    meters += tripMeters;
    time += trip.durationMs;
  }
  if (trips.length) {
    assert.ok(trips.length <= settings.maxTrips);
    for (const spot of target) {
      assert.equal(collected.get(spot.index) ?? 0, reachable.has(spot.id) ? spot.households : 0);
    }
    assert.equal(result.failures, result.peakLoads.filter((grams) => grams > settings.capacityKg * 1000).length);
    assert.equal(result.riskSatisfied, result.failures * 100 <= settings.riskLimit * TRIALS);
    assert.equal(result.meters, meters);
    assert.equal(result.durationMs, time);
  }
  assert.equal(coverage.servedSpots, target.filter((spot) => collected.get(spot.index) === spot.households).length);
  assert.equal(coverage.servedHouseholds, [...collected.values()].reduce((sum, count) => sum + count, 0));
}

test("a 1,000 kg truck collects the whole town in three depot round trips", () => {
  const result = plan();
  assert.equal(result.status, "ok");
  assert.deepEqual(result.coverage, {
    targetSpots: 35, targetHouseholds: 821, excludedHouseholds: 2, servedSpots: 35, servedHouseholds: 821,
  });
  assert.equal(result.minimumTrips, 3);
  assert.equal(result.trips.length, 3);
  assert.equal(result.meters, 6416);
  assert.deepEqual(result.trips.map((trip) => trip.nominalKg), [729, 691.2, 796.5]);
  checkPlan(result);
});

test("capacity and trip limits change what can be scheduled", () => {
  const larger = plan({ capacityKg: 2700 });
  assert.equal(larger.status, "ok");
  assert.equal(larger.trips.length, 1);
  checkPlan(larger);

  const limited = plan({ maxTrips: 2 });
  assert.equal(limited.status, "capacity_unavailable");
  assert.equal(limited.minimumTrips, 3);
  assert.equal(limited.coverage.servedSpots, 0);
  assert.equal(limited.trips, undefined);
  checkPlan(limited);
});

test("the planner adds a return when the risk of a later unload is too high", () => {
  const settings = { dailyKg: 1.2, fluctuation: 45 };
  const largerLoad = plan(settings);
  assert.equal(largerLoad.status, "ok");
  assert.equal(largerLoad.minimumTrips, 3);
  assert.equal(largerLoad.trips.length, 4);
  assert.deepEqual(plan(settings).peakLoads, largerLoad.peakLoads);
  checkPlan(largerLoad);

  const limited = plan({ ...settings, maxTrips: 3 });
  assert.equal(limited.status, "risk_exceeded");
  assert.equal(limited.trips.length, 3);
  assert.ok(limited.failures > largerLoad.failures);
  checkPlan(limited);
});

test("a day with several overflowed planned loads counts once", () => {
  const result = plan({ capacityKg: 1200, maxTrips: 2, riskLimit: 45, fluctuation: 45 });
  assert.equal(result.status, "ok");
  assert.equal(result.trips.length, 2);
  const counts = result.trips.map((trip) => trip.failures);
  assert.ok(counts.every((count) => count > 0));
  assert.ok(result.failures >= Math.max(...counts));
  assert.ok(result.failures < counts.reduce((sum, count) => sum + count, 0));
  checkPlan(result);
});

test("a load exactly equal to capacity fits, while reducing capacity blocks the single trip", () => {
  const settings = { householdPercent: 25, dailyKg: 1.25, intervalDays: 5, capacityKg: 1550, fluctuation: 0, riskLimit: 0, maxTrips: 1 };
  const equal = plan(settings);
  assert.equal(equal.status, "ok");
  assert.equal(equal.trips[0].nominalKg, 1550);
  assert.equal(equal.failures, 0);
  checkPlan(equal);

  const smaller = plan({ ...settings, capacityKg: 1500 });
  assert.equal(smaller.status, "capacity_unavailable");
  assert.equal(smaller.minimumTrips, 2);
  assert.equal(smaller.trips, undefined);
  checkPlan(smaller);
});

test("a spot whose own load exceeds capacity is collected over several trips", () => {
  const result = plan({
    householdPercent: 180, dailyKg: 2, intervalDays: 7, capacityKg: 500, maxTrips: 8, fluctuation: 0,
    hillHeight: 120, maxGrade: 4, hillX: 490, hillY: 428, pondX: 65, pondY: 210, pondRadius: 190,
  });
  assert.equal(result.status, "partial");
  const spot = result.spots.find((candidate) => candidate.code === "22");
  const visits = result.trips.flatMap((trip) => trip.stops.filter((stop) => stop.id === spot.id));
  assert.ok(spot.households * 14 > 500);
  assert.ok(visits.length > 1);
  assert.equal(visits.reduce((sum, visit) => sum + visit.households, 0), spot.households);
  checkPlan(result);
});

test("a tight capacity plan can split a spot across two trips to use the remaining space", () => {
  const result = plan({ intervalDays: 7, capacityKg: 650, maxTrips: 8, fluctuation: 0 });
  assert.equal(result.status, "ok");
  assert.equal(result.minimumTrips, 8);
  assert.equal(result.trips.length, 8);
  const stops = result.trips.flatMap((trip) => trip.stops);
  assert.ok(stops.length > new Set(stops.map((stop) => stop.id)).size);
  checkPlan(result);
});

test("splitting at a trip boundary can also protect a zero-risk plan", () => {
  const result = plan({ intervalDays: 7, capacityKg: 850, maxTrips: 8, fluctuation: 30, riskLimit: 0 });
  assert.equal(result.status, "ok");
  assert.equal(result.trips.length, 8);
  assert.equal(result.failures, 0);
  checkPlan(result);
});

test("the minimum trip count allows only whole household loads", () => {
  const result = plan({ dailyKg: 1.85, intervalDays: 5, capacityKg: 950, maxTrips: 8, fluctuation: 0 });
  assert.equal(result.status, "capacity_unavailable");
  assert.equal(result.minimumTrips, 9);
  assert.equal(result.trips, undefined);
  checkPlan(result);
});

test("terrain distinguishes excluded residences from spots cut off by the roads", () => {
  const higher = plan({ hillHeight: 60 });
  assert.equal(higher.status, "partial");
  assert.equal(higher.coverage.targetHouseholds, 821);
  assert.equal(higher.coverage.servedHouseholds, 778);
  assert.equal(higher.coverage.servedSpots, 32);
  assert.ok(higher.spots.some((spot) => spot.households > 0 && spot.unavailable === "access"));
  checkPlan(higher);

  const largerPond = plan({ pondRadius: 152 });
  assert.equal(largerPond.status, "partial");
  assert.equal(largerPond.coverage.excludedHouseholds, 96);
  assert.equal(largerPond.coverage.targetHouseholds, 727);
  assert.ok(largerPond.spots.some((spot) => spot.households > 0 && spot.unavailable === "pond"));
  checkPlan(largerPond);

  const smallPond = plan({ pondX: 90, pondY: 46, pondRadius: 10 });
  const crossing = smallPond.terrain.roads.find(({ from, to }) => from.id === 0 && to.id === 1);
  assert.equal(crossing.closed, "pond");
  assert.ok(!smallPond.terrain.neighbors[0].some(({ id }) => id === 1));
  checkPlan(smallPond);
});

test("a blocked or isolated unloading facility prevents dispatch", () => {
  const blocked = plan({ pondX: DEPOT.x, pondY: DEPOT.y });
  assert.equal(blocked.status, "depot_closed");
  assert.equal(blocked.trips, undefined);
  assert.ok(blocked.coverage.targetSpots > 0);
  checkPlan(blocked);

  const isolated = plan({
    hillX: DEPOT.x, hillY: DEPOT.y, hillHeight: 120, reserveRadius: 0, pondRadius: 0, maxGrade: 4,
  });
  assert.equal(isolated.status, "unreachable");
  assert.equal(isolated.trips, undefined);
  assert.ok(isolated.coverage.targetSpots > 0);
  checkPlan(isolated);
});

test("the selected trip objective changes the route while retaining coverage", () => {
  const fastest = plan();
  const shortest = plan({ priority: "distance" });
  assert.equal(shortest.status, "ok");
  assert.ok(shortest.meters <= fastest.meters);
  assert.ok(fastest.durationMs <= shortest.durationMs);
  assert.deepEqual(shortest.coverage, fastest.coverage);
  checkPlan(shortest);
});
