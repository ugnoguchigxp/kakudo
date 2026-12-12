"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createScenario } = require("./scenario.js");
const { prepareScenario } = require("../../src/kakudo/js/warehouse/scenario.js");
const { earliestSlot, POLICIES } = require("../../src/kakudo/js/warehouse/policies.js");
const { simulate, snapshotAt } = require("../../src/kakudo/js/warehouse/engine.js");

const s07 = (ready = 15, changes = {}) => ({ ...createScenario("s07", { replenishmentReadyAt: ready }), ...changes });
const fixture = (changes = {}) => ({ ...createScenario("twoShelves", { robotCount: 2 }), ...changes });
const completions = result => result.orders.map(order => order.completedAt);
const stock = (result, time, podId = "S07") => snapshotAt(result, time).shelves.find(shelf => shelf.id === podId);

test("通路上の最短距離を移動秒に変換し、作業台の連続した空き枠に割り当てる", () => {
  const model = s07();
  model.graph.edges = [
    ...model.graph.edges,
    { from: "home-7", to: "replenish", distance: 42 },
  ];
  const route = prepareScenario(model);
  assert.deepEqual(route("home-7", "replenish").path.map(part => part.node), ["home-7", "replenish"]);
  assert.equal(route("home-7", "replenish").duration, 12);
  model.speed = 5;
  assert.equal(prepareScenario(model)("home-7", "replenish").duration, 3);
  assert.equal(earliestSlot([{ start: 2, end: 5 }, { start: 10, end: 14 }], 4, 5), 5);
  assert.equal(earliestSlot([{ start: 2, end: 5 }, { start: 10, end: 14 }], 4, 6), 14);
});

test("S07の個別搬送と固定順が、手計算した完了時刻・呼び出し回数・拘束時間に一致する", () => {
  const separate = simulate(s07(), "separate");
  assert.deepEqual(separate.trips.map(trip => trip.route), ["P", "R", "P"]);
  assert.deepEqual(completions(separate), [17, 85]);
  assert.equal(separate.metrics.shelfCalls, 3);
  assert.equal(separate.metrics.robotBusySeconds, 97);
  for (const [ready, expected, busy, onTime] of [
    [15, [38, 48], 60, 2], [17, [40, 50], 62, 2], [18, [41, 51], 63, 1],
  ]) {
    const result = simulate(s07(ready), "fixed");
    assert.deepEqual(completions(result), expected);
    assert.equal(result.metrics.shelfCalls, 1);
    assert.equal(result.metrics.robotBusySeconds, busy);
    assert.equal(result.metrics.onTimeOrders, onTime);
  }
});

test("S07では17秒と18秒の境で締切を守れる順番に切り替わり、候補の時刻を説明できる", () => {
  for (const ready of [15, 17]) {
    const result = simulate(s07(ready), "adaptive");
    const trip = result.trips[0];
    assert.equal(trip.route, "RP");
    assert.deepEqual(completions(result), [ready + 23, ready + 33]);
    assert.equal(trip.reason.otherSequence.route, "URP");
    assert.equal(trip.reason.otherSequence.otherBusy, 65);
    assert.equal(trip.reason.otherSequence.criterion, "busy-time");
  }
  const delayed = simulate(s07(18), "adaptive");
  const trip = delayed.trips[0];
  assert.equal(trip.route, "URP");
  assert.deepEqual(completions(delayed), [17, 53]);
  assert.equal(delayed.metrics.robotBusySeconds, 65);
  assert.equal(trip.reason.otherSequence.criterion, "on-time");
  assert.deepEqual(trip.reason.otherSequence.deadlineOrder, { id: "O-A", due: 40, chosenAt: 17, otherAt: 41 });
});

test("補充前は予定引当とし、補充完了時に実在庫の引当に移す", () => {
  const result = simulate(s07(), "adaptive");
  assert.deepEqual(stock(result, 24).stock, { A: 2 });
  assert.deepEqual(stock(result, 24).reserved, { A: 2 });
  assert.deepEqual(stock(result, 24).projected, { B: 1 });
  assert.deepEqual(stock(result, 25).stock, { A: 2, B: 1 });
  assert.deepEqual(stock(result, 25).reserved, { A: 2, B: 1 });
  assert.deepEqual(stock(result, 25).projected, {});
  assert.deepEqual(stock(result, 48).stock, {});
  assert.deepEqual(stock(result, 48).reserved, {});
  const work = result.trips[0].visits.flatMap(visit => visit.actions);
  assert.equal(work.find(action => action.kind === "pick" && action.sku === "B").dependsOn, work[0].id);
  assert.deepEqual(work.map(action => action.id), ["S07-001", "S07-002", "S07-003", "S07-004"]);
});

test("満杯の棚は先にピックした後に補充し、補充後の容量を超えない", () => {
  const model = s07(15);
  model.shelves[0].capacity = 2;
  const result = simulate(model, "adaptive");
  assert.equal(result.trips[0].route, "URP");
  assert.deepEqual(stock(result, 16).stock, { A: 2 });
  assert.deepEqual(stock(result, 17).stock, { A: 1 });
  assert.deepEqual(stock(result, 35).stock, { A: 1, B: 1 });
  assert.deepEqual(completions(result), [17, 53]);
});

test("補充先を選ぶとS07だけで注文が揃い、2便72秒が1便40秒になる", () => {
  const model = createScenario("twoShelves");
  const original = simulate(model, "adaptive");
  const improved = simulate(model, "placement");
  assert.deepEqual(completions(original), [72]);
  assert.deepEqual(completions(improved), [40]);
  assert.equal(original.metrics.shelfCalls, 2);
  assert.equal(improved.metrics.shelfCalls, 1);
  assert.equal(improved.trips[0].podId, "S07");
  assert.equal(improved.trips[0].receiptId, "L-B");
});

test("2台の空きロボットから同じ注文や同じ棚の在庫を重ねて引き当てない", () => {
  const model = fixture({ receipts: [], orders: [{ id: "O", arrival: 0, due: 90, items: { A: 1 } }] });
  model.shelves[1].stock = { A: 1 };
  const result = simulate(model, "adaptive");
  assert.equal(result.trips.length, 1);
  assert.equal(result.events.filter(event => event.type === "pick-complete").length, 1);
  assert.equal(result.metrics.completedOrders, 1);

  model.shelves[1].stock = {};
  model.orders.push({ id: "O2", arrival: 0, due: 90, items: { A: 1 } });
  const shortage = simulate(model, "adaptive");
  assert.equal(shortage.trips.length, 1);
  assert.equal(shortage.metrics.remainingOrders, 1);
  assert.deepEqual(shortage.orders.find(order => order.id === "O2").remaining, { A: 1 });
});

test("1ロットを2棚へ分割し、補充台の枠と未補充数量を維持する", () => {
  const model = fixture({
    orders: [], receipts: [{ id: "L", arrival: 0, due: 90, sku: "B", quantity: 3, shelfId: "S07" }],
  });
  model.shelves = model.shelves.map(shelf => ({ ...shelf, stock: {}, capacity: 1 }));
  const result = simulate(model, "placement");
  assert.deepEqual(result.trips.map(trip => trip.start), [0, 0]);
  assert.deepEqual(result.calendars.replenish.map(({ start, end }) => [start, end]), [[12, 22], [22, 32]]);
  assert.deepEqual(result.receipts, [{ id: "L", sku: "B", quantity: 3, remaining: 1, reserved: 0 }]);
  assert.equal(result.metrics.averageReplenishmentSeconds, 27);
});

test("到着前の入荷を使わず、格納と同時刻の注文を反映してから配車する", () => {
  const unavailableUntilTen = s07(0);
  unavailableUntilTen.shelves[0].stock = {};
  unavailableUntilTen.orders = [{ id: "O-B", arrival: 0, due: 120, items: { B: 1 } }];
  unavailableUntilTen.receipts[0].arrival = 10;
  const replenished = simulate(unavailableUntilTen, "adaptive");
  assert.equal(replenished.trips[0].start, 10);
  assert.deepEqual(stock(replenished, 31).stock, {});
  assert.deepEqual(stock(replenished, 32).stock, { B: 1 });

  const simultaneous = s07(0, {
    receipts: [],
    orders: [{ id: "O1", arrival: 0, due: 50, items: { A: 1 } }, { id: "O2", arrival: 29, due: 90, items: { A: 1 } }],
  });
  const result = simulate(simultaneous, "adaptive");
  assert.deepEqual(result.trips.map(trip => trip.start), [0, 29]);
  assert.deepEqual(result.events.filter(event => event.time === 29).map(event => event.type),
    ["returned", "order", "dispatched", "departed"]);
});

test("締切の対象件数、終了と同時の格納、空車中に終了した場合を集計する", () => {
  const ending = simulate(s07(15, { horizon: 60 }), "adaptive");
  assert.equal(ending.metrics.completedOrders, 2);
  assert.equal(ending.metrics.dueOrders, 1);
  assert.equal(ending.metrics.onTimeOrders, 1);
  assert.equal(ending.metrics.onTimeRate, 1);
  assert.equal(ending.metrics.robotBusySeconds, 60);
  assert.equal(ending.events.at(-1).type, "returned");
  assert.equal(stock(ending, 60).tripId, null);

  const short = s07(0, { horizon: 5 });
  short.robots[0].node = "approach";
  short.graph.nodes.push({ id: "approach", x: 1, y: 1 });
  short.graph.edges.push({ from: "approach", to: "home-7", distance: 10 });
  const approach = simulate(short, "adaptive");
  assert.equal(approach.metrics.shelfCalls, 0);
  assert.equal(approach.metrics.robotBusySeconds, 5);
  assert.equal(approach.metrics.onTimeRate, null);
  assert.equal(approach.metrics.averageReplenishmentSeconds, null);
  assert.deepEqual(approach.snapshots.map(snapshot => snapshot.time), [0, 5]);
});

test("在庫がないときも試算終了時刻へ進み、入力エラーを検出する", () => {
  const model = s07(0, { receipts: [], orders: [{ id: "O-B", arrival: 0, due: 100, items: { B: 1 } }] });
  const result = simulate(model, "adaptive");
  assert.equal(result.trips.length, 0);
  assert.equal(result.metrics.completedOrders, 0);
  assert.equal(result.metrics.remainingOrders, 1);
  assert.equal(result.snapshots.at(-1).time, 120);
  assert.throws(() => createScenario("standard", { robotCount: 0 }), /ロボット台数/);
  assert.throws(() => createScenario("standard", { robotCount: 65 }), /ロボット台数/);
  assert.throws(() => createScenario("s07", { replenishmentReadyAt: 121 }), /補充台/);
  assert.throws(() => simulate({ ...model, stations: { pick: "pick", replenish: "missing" } }, "adaptive"), /通路にありません/);
  assert.throws(() => simulate({ ...model, shelves: [{ ...model.shelves[0], capacity: 1 }] }, "adaptive"), /容量/);
  assert.throws(() => createScenario("standard", { avoidCongestion: "yes" }), /通路予約/);
});

test("向かい合う2台のうち、片方は早く着く迂回路を選び、帰路の空きを待つ", () => {
  const scenario = createScenario("traffic");
  const direct = simulate({ ...scenario, avoidCongestion: false }, "adaptive");
  const guarded = simulate(scenario, "adaptive");
  assert.equal(direct.trafficReservations, null);
  assert.deepEqual(
    direct.trips.map(trip => trip.moves[1].path.map(part => part.node)),
    [["west", "east", "pick"], ["east", "west", "replenish"]],
  );
  assert.deepEqual(direct.trips.map(trip => trip.departure), [0, 0]);
  assert.deepEqual(
    guarded.trips[1].moves[1].path.map(part => part.node),
    ["east", "upper-east", "upper-west", "west", "replenish"],
  );
  assert.deepEqual(
    guarded.events.filter(event => event.type.startsWith("aisle-wait")).map(event => [event.type, event.time, event.podId]),
    [["aisle-wait-start", 25, "S08"], ["aisle-wait-end", 26, "S08"]],
  );
  assert.equal(guarded.metrics.detours, 1);
  assert.equal(guarded.metrics.aisleWaitSeconds, 1);
  assert.equal(snapshotAt(guarded, 25).metrics.aisleWaitingRobots, 1);
  assert.equal(snapshotAt(guarded, 26).metrics.aisleWaitingRobots, 0);
});

test("通路待ちの途中で観測期間が終了した場合、経過分だけを集計する", () => {
  const scenario = createScenario("traffic");
  scenario.horizon = 5;
  scenario.graph.edges = scenario.graph.edges.filter(edge => [edge.from, edge.to].every(node => !node.startsWith("upper-")));
  const result = simulate(scenario, "adaptive");
  assert.deepEqual(result.trips[1].moves[1].waits, [{ node: "east", start: 0, end: 10 }]);
  assert.equal(result.metrics.aisleWaitSeconds, 5);
  assert.equal(result.metrics.aisleWaitingRobots, 1);
  assert.equal(result.metrics.shelfCalls, 1);
  assert.equal(result.metrics.robotBusySeconds, 10);
});

function countUnits(rows, sums = {}) {
  for (const items of rows) {
    for (const [sku, quantity] of Object.entries(items)) sums[sku] = (sums[sku] ?? 0) + quantity;
  }
  return sums;
}

test("4方式で全イベントを通じて数量を保存し、占有区間と入力を再現できる", () => {
  for (const key of ["standard", "popular", "urgent", "delayed"]) {
    const model = createScenario(key);
    const original = JSON.stringify(model);
    for (const policy of POLICIES) {
      const result = simulate(model, policy);
      const supply = new Map(model.receipts.map(receipt => [receipt.id, receipt]));
      const ordered = new Map(model.orders.map(order => [order.id, order]));
      const capacities = new Map(model.shelves.map(shelf => [shelf.id, shelf.capacity]));
      const arrived = countUnits(model.shelves.map(shelf => shelf.stock));
      const pending = {};
      const picked = {};
      const orderPicks = new Map();
      let index = 0;

      for (const snapshot of result.snapshots) {
        while (result.events[index]?.time <= snapshot.time) {
          const event = result.events[index];
          index += 1;
          if (event.type === "receipt") {
            const { sku, quantity } = supply.get(event.receiptId);
            countUnits([{ [sku]: quantity }], arrived);
            countUnits([{ [sku]: quantity }], pending);
          } else if (event.type === "replenish-complete") {
            countUnits([{ [event.sku]: -event.quantity }], pending);
            assert.ok(pending[event.sku] >= 0);
          } else if (event.type === "pick-complete") {
            countUnits([{ [event.sku]: event.quantity }], picked);
            if (!orderPicks.has(event.orderId)) orderPicks.set(event.orderId, {});
            const perOrder = countUnits([{ [event.sku]: event.quantity }], orderPicks.get(event.orderId));
            assert.ok(perOrder[event.sku] <= ordered.get(event.orderId).items[event.sku]);
          }
        }
        const held = countUnits(snapshot.shelves.map(shelf => shelf.stock));
        for (const [sku, quantity] of Object.entries(arrived)) {
          assert.equal((held[sku] ?? 0) + (pending[sku] ?? 0) + (picked[sku] ?? 0), quantity, key + "/" + policy.id + "/" + sku);
        }
        const busyTrips = snapshot.robots.filter(robot => robot.tripId).map(robot => robot.tripId);
        assert.equal(new Set(busyTrips).size, busyTrips.length);
        assert.deepEqual(snapshot.shelves.filter(shelf => shelf.tripId).map(shelf => shelf.tripId).sort(), busyTrips.sort());
        for (const shelf of snapshot.shelves) {
          assert.ok(Object.values(shelf.stock).every(quantity => quantity > 0));
          assert.ok(Object.values(shelf.stock).reduce((total, quantity) => total + quantity, 0) <= capacities.get(shelf.id));
          assert.ok(Object.entries(shelf.reserved).every(([sku, quantity]) => quantity > 0 && quantity <= shelf.stock[sku]));
        }
      }
      for (const slots of Object.values(result.calendars)) {
        for (let index = 1; index < slots.length; index += 1) assert.ok(slots[index - 1].end <= slots[index].start);
      }
      for (const [resource, slots] of Object.entries(result.trafficReservations)) {
        for (const [index, slot] of slots.entries()) {
          for (let next = index + 1; next < slots.length && slots[next].start < slot.end; next += 1) {
            assert.equal(slots[next].robotId, slot.robotId, key + "/" + policy.id + "/" + resource);
          }
        }
      }
      const rerun = simulate(model, policy);
      assert.deepEqual(result.metrics, rerun.metrics);
      assert.deepEqual(result.events, rerun.events);
      assert.deepEqual(result.trafficReservations, rerun.trafficReservations);
      assert.equal(JSON.stringify(model), original);
    }
  }
});
