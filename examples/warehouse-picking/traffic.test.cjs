"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createTraffic } = require("../../src/kakudo/js/warehouse/traffic.js");

function network(edges) {
  const links = new Map();
  for (const [from, to, distance] of edges) {
    for (const node of [from, to]) {
      if (!links.has(node)) links.set(node, []);
    }
    links.get(from).push({ to, distance });
    links.get(to).push({ to: from, distance });
  }
  return createTraffic(links, 1);
}

test("一車線では対向車が到着し、交差点が空いてから出発する", () => {
  const traffic = network([["A", "B", 5]]);
  const plan = traffic.planner(0);
  const outward = plan("A", "B", 0, "R1");
  assert.equal(traffic.reservations.size, 0);
  assert.equal(plan("B", "A", 0, "R2").end, 5);
  traffic.reserve({ id: "T1", robotId: "R1", moves: [outward] });

  const returnPlan = traffic.planner(0);
  const returning = returnPlan("B", "A", 0, "R2");
  assert.deepEqual(returning.waits, [{ node: "B", start: 0, end: 7 }]);
  assert.deepEqual(returning.legs, [{ from: "B", to: "A", start: 7, end: 12, distance: 5 }]);
  assert.equal(returnPlan("B", "A", 5, "R1").departure, 5);
  traffic.reserve({ id: "T2", robotId: "R2", moves: [returning] });
  assert.deepEqual(
    traffic.reservations.get('aisle:["A","B"]').map(({ start, end }) => [start, end]),
    [[0, 5], [7, 12]],
  );
});

test("異なる通路から同じ交差点に着く場合も時間をずらす", () => {
  const traffic = network([["A", "J", 5], ["B", "J", 5], ["J", "C", 3]]);
  const first = traffic.planner(0)("A", "J", 0, "R1");
  traffic.reserve({ id: "T1", robotId: "R1", moves: [first] });

  const second = traffic.planner(0)("B", "C", 0, "R2");
  assert.deepEqual(second.waits, [{ node: "B", start: 0, end: 2 }]);
  assert.deepEqual(second.legs, [
    { from: "B", to: "J", start: 2, end: 7, distance: 5 },
    { from: "J", to: "C", start: 7, end: 10, distance: 3 },
  ]);
});

test("近道が埋まる前後で、到着の早い経路を選び直す", () => {
  const traffic = network([["A", "B", 4], ["B", "D", 4], ["A", "C", 5], ["C", "D", 5]]);
  const free = traffic.planner(0);
  assert.equal(free("A", "D", 0, "R2").end, 8);
  const blocking = free("D", "B", 4, "R1");
  traffic.reserve({ id: "T1", robotId: "R1", moves: [blocking] });

  const scheduled = traffic.planner(0);
  const detour = scheduled("A", "D", 0, "R2");
  assert.deepEqual(detour.path, [{ node: "A", offset: 0 }, { node: "C", offset: 5 }, { node: "D", offset: 10 }]);
  assert.equal(detour.end, 10);
  assert.deepEqual(detour.waits, []);
  const later = traffic.planner(10)("A", "D", 10, "R2");
  assert.deepEqual(later.path.map(part => part.node), ["A", "B", "D"]);
  assert.equal(later.end, 18);
});
