// Generated from src/kakudo/ts/warehouse/engine.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
    "kakudo:warehouse/policies": () => local ? require("./policies.js") : globalThis.Kakudo.warehouse.policies,
    "kakudo:warehouse/scenario": () => local ? require("./scenario.js") : globalThis.Kakudo.warehouse.scenario,
    "kakudo:warehouse/traffic": () => local ? require("./traffic.js") : globalThis.Kakudo.warehouse.traffic,
  };
  ((module, exports, require) => {
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true
    });
};

// src/kakudo/ts/warehouse/engine.ts
var exports_engine = {};
__export(exports_engine, {
  simulate: () => simulate,
  snapshotAt: () => snapshotAt
});
module.exports = __toCommonJS(exports_engine);

// src/kakudo/ts/warehouse/_lookup.ts
function required(map, key) {
  const value = map.get(key);
  if (value === undefined)
    throw new RangeError(String(key) + "が見つかりません。");
  return value;
}
function itemAt(list, index) {
  const value = list[index];
  if (value === undefined)
    throw new RangeError("一覧の" + index + "番目がありません。");
  return value;
}

// src/kakudo/ts/warehouse/engine.ts
var import_policies = require("kakudo:warehouse/policies");
var import_scenario = require("kakudo:warehouse/scenario");
var import_traffic = require("kakudo:warehouse/traffic");
var PRIORITY = {
  "pick-complete": 0,
  "replenish-complete": 0,
  returned: 0,
  order: 1,
  receipt: 1,
  departed: 2,
  moving: 2,
  "aisle-wait-start": 2,
  "aisle-wait-end": 2,
  arrived: 3,
  "work-start": 4
};
function addQuantity(quantities, sku, change) {
  const quantity = (quantities.get(sku) ?? 0) + change;
  if (quantity === 0)
    quantities.delete(sku);
  else
    quantities.set(sku, quantity);
}
function byTime(a, b) {
  return a.time - b.time || PRIORITY[a.type] - PRIORITY[b.type] || import_scenario.compareId(a.key, b.key) || import_scenario.compareId(a.type, b.type);
}
function initialState(scenario) {
  const { route, links } = import_scenario.prepareRouting(scenario);
  const traffic = scenario.avoidCongestion ? import_traffic.createTraffic(links, scenario.speed) : null;
  const byId = (a, b) => import_scenario.compareId(a.id, b.id);
  const shelves = new Map([...scenario.shelves].sort(byId).map((shelf) => [
    shelf.id,
    {
      id: shelf.id,
      node: shelf.node,
      capacity: shelf.capacity,
      stock: new Map(Object.entries(shelf.stock).filter(([, quantity]) => quantity > 0)),
      reserved: new Map,
      projected: new Map,
      tripId: null,
      phase: "stored",
      station: null,
      workNumber: 0
    }
  ]));
  const robots = new Map([...scenario.robots].sort(byId).map((robot) => [robot.id, { ...robot, tripId: null }]));
  const calendars = {
    pick: [],
    replenish: scenario.replenishmentReadyAt ? [{ start: 0, end: scenario.replenishmentReadyAt, tripId: null }] : []
  };
  const queue = [
    ...scenario.orders.map((order) => ({ type: "order", time: order.arrival, key: order.id, order })),
    ...scenario.receipts.map((receipt) => ({
      type: "receipt",
      time: receipt.arrival,
      key: receipt.id,
      receipt
    }))
  ];
  return {
    scenario,
    route,
    traffic,
    now: 0,
    shelves,
    robots,
    calendars,
    queue: queue.sort(byTime),
    orders: new Map,
    receipts: new Map,
    byTrip: new Map,
    trips: [],
    events: [],
    snapshots: [],
    shelfCalls: 0
  };
}
function reserveWork(state, shelf, chosen) {
  let replenishmentId = null;
  return chosen.visits.map((visit) => ({
    ...visit,
    actions: visit.actions.map((planned) => {
      shelf.workNumber += 1;
      const id = shelf.id + "-" + String(shelf.workNumber).padStart(3, "0");
      if (planned.kind === "replenish") {
        replenishmentId = id;
        required(state.receipts, planned.receiptId).reserved += planned.quantity;
        return { ...planned, id };
      }
      const action = planned.projectedQuantity ? { ...planned, id, dependsOn: replenishmentId } : { ...planned, id };
      const order = required(state.orders, action.orderId);
      addQuantity(order.reserved, action.sku, action.quantity);
      order.pending.set(action.id, action);
      addQuantity(shelf.reserved, action.sku, action.quantity - action.projectedQuantity);
      if (action.projectedQuantity)
        addQuantity(shelf.projected, action.sku, action.projectedQuantity);
      return action;
    })
  }));
}
function reserveTrip(state, chosen) {
  const shelf = required(state.shelves, chosen.podId);
  const visits = reserveWork(state, shelf, chosen);
  const trip = { ...chosen, visits, id: "T" + String(state.trips.length + 1).padStart(3, "0") };
  const events = [];
  function schedule(time, suffix, detail) {
    events.push({ ...detail, time, tripId: trip.id, key: shelf.id + ":" + suffix });
  }
  schedule(trip.departure, "depart", { type: "departed" });
  for (const [index, move] of trip.moves.entries()) {
    for (const [step, wait] of move.waits.entries()) {
      const key = index + ":" + step + ":aisle-wait";
      schedule(wait.start, key + ":start", { type: "aisle-wait-start", node: wait.node });
      schedule(wait.end, key + ":end", { type: "aisle-wait-end", node: wait.node });
    }
  }
  for (const [index, visit] of trip.visits.entries()) {
    const { station } = visit;
    state.calendars[station].push({ start: visit.start, end: visit.end, tripId: trip.id, podId: trip.podId });
    schedule(visit.arrive, index + ":arrive", { type: "arrived", station });
    schedule(visit.start, index + ":start", { type: "work-start", station });
    for (const work of visit.actions) {
      if (work.kind === "pick")
        schedule(work.end, work.id, { type: "pick-complete", work });
      else
        schedule(work.end, work.id, { type: "replenish-complete", work });
    }
    schedule(visit.end, index + ":move", { type: "moving" });
  }
  schedule(trip.end, "return", { type: "returned" });
  state.calendars.pick.sort((a, b) => a.start - b.start);
  state.calendars.replenish.sort((a, b) => a.start - b.start);
  state.queue.push(...events);
  state.queue.sort(byTime);
  shelf.tripId = trip.id;
  required(state.robots, trip.robotId).tripId = trip.id;
  state.trips.push(trip);
  state.byTrip.set(trip.id, trip);
  state.traffic?.reserve(trip);
  state.events.push({
    type: "dispatched",
    time: state.now,
    tripId: trip.id,
    podId: shelf.id,
    robotId: trip.robotId
  });
}
function pickComplete(state, shelf, work) {
  const order = required(state.orders, work.orderId);
  addQuantity(shelf.stock, work.sku, -work.quantity);
  addQuantity(shelf.reserved, work.sku, -work.quantity);
  addQuantity(order.remaining, work.sku, -work.quantity);
  addQuantity(order.reserved, work.sku, -work.quantity);
  order.pending.delete(work.id);
  if (!order.remaining.size)
    order.completedAt = state.now;
}
function replenishComplete(state, trip, shelf, work) {
  const receipt = required(state.receipts, work.receiptId);
  receipt.remaining -= work.quantity;
  receipt.reserved -= work.quantity;
  receipt.waitSeconds += (state.now - receipt.arrival) * work.quantity;
  addQuantity(shelf.stock, work.sku, work.quantity);
  let forLaterPicks = 0;
  for (const visit of trip.visits) {
    for (const action of visit.actions) {
      if (action.kind === "pick" && action.dependsOn === work.id)
        forLaterPicks += action.projectedQuantity;
    }
  }
  addQuantity(shelf.projected, work.sku, -forLaterPicks);
  addQuantity(shelf.reserved, work.sku, forLaterPicks);
}
function applyTripEvent(state, event) {
  const trip = required(state.byTrip, event.tripId);
  const shelf = required(state.shelves, trip.podId);
  switch (event.type) {
    case "departed":
      state.shelfCalls += 1;
      shelf.phase = "moving";
      break;
    case "moving":
      shelf.phase = "moving";
      shelf.station = null;
      break;
    case "arrived":
      shelf.phase = "waiting";
      shelf.station = event.station;
      break;
    case "work-start":
      shelf.phase = "working";
      break;
    case "pick-complete":
      pickComplete(state, shelf, event.work);
      break;
    case "replenish-complete":
      replenishComplete(state, trip, shelf, event.work);
      break;
    case "returned": {
      shelf.phase = "stored";
      shelf.station = null;
      shelf.tripId = null;
      const robot = required(state.robots, trip.robotId);
      robot.node = shelf.node;
      robot.tripId = null;
      break;
    }
  }
  state.events.push({
    type: event.type,
    time: event.time,
    podId: trip.podId,
    tripId: trip.id,
    robotId: trip.robotId,
    ..."station" in event ? { station: event.station } : {},
    ..."node" in event ? { node: event.node } : {},
    ..."work" in event ? workDetail(event.work) : {}
  });
}
function workDetail(work) {
  return {
    workId: work.id,
    orderId: work.kind === "pick" ? work.orderId : undefined,
    receiptId: work.kind === "replenish" ? work.receiptId : undefined,
    sku: work.sku,
    quantity: work.quantity
  };
}
function applyEvent(state, event) {
  if (event.type === "order") {
    const { type, time, order } = event;
    state.orders.set(order.id, {
      ...order,
      remaining: new Map(Object.entries(order.items)),
      reserved: new Map,
      pending: new Map,
      completedAt: null
    });
    state.events.push({ type, time, orderId: order.id });
  } else if (event.type === "receipt") {
    const { type, time, receipt } = event;
    state.receipts.set(receipt.id, { ...receipt, remaining: receipt.quantity, reserved: 0, waitSeconds: 0 });
    state.events.push({ type, time, receiptId: receipt.id });
  } else {
    applyTripEvent(state, event);
  }
}
function trafficMetrics(trips, time) {
  let aisleWaitSeconds = 0;
  let aisleWaitingRobots = 0;
  let detours = 0;
  let robotBusySeconds = 0;
  for (const trip of trips) {
    robotBusySeconds += Math.min(time, trip.end) - trip.start;
    for (const move of trip.moves) {
      if (move.detour && move.departure <= time)
        detours += 1;
      for (const wait of move.waits) {
        if (wait.start > time)
          continue;
        aisleWaitSeconds += Math.min(time, wait.end) - wait.start;
        if (time < wait.end)
          aisleWaitingRobots += 1;
      }
    }
  }
  return { aisleWaitSeconds, aisleWaitingRobots, detours, robotBusySeconds };
}
function collectMetrics(state) {
  const time = state.now;
  let completedOrders = 0;
  let dueOrders = 0;
  let onTimeOrders = 0;
  for (const order of state.orders.values()) {
    if (order.completedAt !== null)
      completedOrders += 1;
    if (order.due <= time) {
      dueOrders += 1;
      if (order.completedAt !== null && order.completedAt <= order.due)
        onTimeOrders += 1;
    }
  }
  let replenishedUnits = 0;
  let unreplenishedUnits = 0;
  let waitSeconds = 0;
  for (const receipt of state.receipts.values()) {
    replenishedUnits += receipt.quantity - receipt.remaining;
    unreplenishedUnits += receipt.remaining;
    waitSeconds += receipt.waitSeconds;
  }
  return {
    completedOrders,
    remainingOrders: state.orders.size - completedOrders,
    dueOrders,
    onTimeOrders,
    onTimeRate: dueOrders ? onTimeOrders / dueOrders : null,
    replenishedUnits,
    unreplenishedUnits,
    averageReplenishmentSeconds: replenishedUnits ? waitSeconds / replenishedUnits : null,
    shelfCalls: state.shelfCalls,
    ...trafficMetrics(state.trips, time)
  };
}
function recordSnapshot(state) {
  const { now, shelves, robots } = state;
  state.snapshots.push({
    time: now,
    shelves: Array.from(shelves.values(), (shelf) => ({
      id: shelf.id,
      node: shelf.node,
      phase: shelf.phase,
      station: shelf.station,
      tripId: shelf.tripId,
      stock: Object.fromEntries(shelf.stock),
      reserved: Object.fromEntries(shelf.reserved),
      projected: Object.fromEntries(shelf.projected)
    })),
    robots: Array.from(robots.values(), (robot) => ({ ...robot })),
    metrics: collectMetrics(state)
  });
}
function processCurrentEvents(state) {
  for (let event = state.queue[0];event?.time === state.now; event = state.queue[0]) {
    state.queue.shift();
    applyEvent(state, event);
  }
}
function simulate(scenario, policy) {
  const requested = typeof policy === "string" ? policy : policy?.id;
  const policyId = import_policies.POLICIES.find((entry) => entry.id === requested)?.id;
  if (!policyId)
    throw new RangeError("比較する搬送方式が無効です。");
  const state = initialState(scenario);
  while (true) {
    processCurrentEvents(state);
    if (state.now < scenario.horizon) {
      let trip = import_policies.chooseTrip(state, policyId);
      while (trip) {
        reserveTrip(state, trip);
        trip = import_policies.chooseTrip(state, policyId);
      }
      processCurrentEvents(state);
    }
    recordSnapshot(state);
    if (state.now === scenario.horizon)
      break;
    state.now = Math.min(state.queue[0]?.time ?? scenario.horizon, scenario.horizon);
  }
  const { snapshots } = state;
  return {
    horizon: scenario.horizon,
    policyId,
    events: state.events,
    snapshots: [itemAt(snapshots, 0), ...snapshots.slice(1)],
    trips: state.trips,
    calendars: state.calendars,
    trafficReservations: state.traffic ? Object.fromEntries(state.traffic.reservations) : null,
    orders: Array.from(state.orders.values(), (order) => ({
      id: order.id,
      arrival: order.arrival,
      due: order.due,
      completedAt: order.completedAt,
      remaining: Object.fromEntries(order.remaining),
      reserved: Object.fromEntries(order.reserved)
    })),
    receipts: Array.from(state.receipts.values(), (receipt) => ({
      id: receipt.id,
      sku: receipt.sku,
      quantity: receipt.quantity,
      remaining: receipt.remaining,
      reserved: receipt.reserved
    })),
    metrics: itemAt(snapshots, snapshots.length - 1).metrics
  };
}
function snapshotAt(result, time) {
  const { snapshots } = result;
  let found = snapshots[0];
  let before = 0;
  let after = snapshots.length;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    const candidate = itemAt(snapshots, middle);
    if (candidate.time <= time) {
      before = middle;
      found = candidate;
    } else
      after = middle;
  }
  return found;
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).engine = own.exports;
})();
