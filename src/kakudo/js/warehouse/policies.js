// Generated from src/kakudo/ts/warehouse/policies.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
    "kakudo:warehouse/scenario": () => local ? require("./scenario.js") : globalThis.Kakudo.warehouse.scenario,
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

// src/kakudo/ts/warehouse/policies.ts
var exports_policies = {};
__export(exports_policies, {
  POLICIES: () => POLICIES,
  chooseTrip: () => chooseTrip,
  earliestSlot: () => earliestSlot
});
module.exports = __toCommonJS(exports_policies);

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

// src/kakudo/ts/warehouse/policies.ts
var import_scenario = require("kakudo:warehouse/scenario");
var POLICIES = [
  { id: "separate", label: "個別搬送", shortLabel: "個別搬送" },
  { id: "fixed", label: "固定順の直送", shortLabel: "固定順の直送" },
  { id: "adaptive", label: "締切と混雑に応じた直送", shortLabel: "締切・混雑で直送" },
  { id: "placement", label: "補充先も選ぶ直送", shortLabel: "補充先も選ぶ" }
];
var ROUTES = {
  P: ["pick"],
  R: ["replenish"],
  RP: ["replenish", "pick"],
  PR: ["pick", "replenish"],
  URP: ["urgent", "replenish", "pick"]
};
function orderPriority(a, b) {
  return a.due - b.due || a.arrival - b.arrival || import_scenario.compareId(a.id, b.id);
}
function decisionContext(state) {
  const orders = [...state.orders.values()].filter((order) => order.completedAt === null).sort(orderPriority);
  const available = [];
  const dueNeeds = new Map;
  for (const order of orders) {
    const items = [];
    const needs = new Map(order.remaining);
    for (const [sku, quantity] of [...order.remaining].sort(([a], [b]) => import_scenario.compareId(a, b))) {
      const unreserved = quantity - (order.reserved.get(sku) ?? 0);
      if (unreserved > 0)
        items.push({ sku, quantity: unreserved });
    }
    for (const work of order.pending.values()) {
      if (work.end <= order.due)
        needs.set(work.sku, (needs.get(work.sku) ?? NaN) - work.quantity);
    }
    for (const [sku, quantity] of needs) {
      if (quantity === 0)
        needs.delete(sku);
    }
    if (items.length)
      available.push({ orderId: order.id, items });
    dueNeeds.set(order.id, needs);
  }
  const receipts = [...state.receipts.values()].filter((receipt) => receipt.remaining > receipt.reserved);
  const open = (slots) => slots.filter((slot) => slot.end > state.now);
  const calendars = { pick: open(state.calendars.pick), replenish: open(state.calendars.replenish) };
  return { state, orders, available, dueNeeds, receipts, calendars, planMove: state.traffic?.planner(state.now) };
}
function workForRoute(context, shelf, route, receipt) {
  const inventory = new Map(shelf.stock);
  const takenByOrder = new Map;
  const visits = [];
  let occupied = [...inventory.values()].reduce((total, quantity) => total + quantity, 0);
  let incoming = 0;
  for (const step of ROUTES[route]) {
    if (step === "replenish") {
      if (!receipt)
        throw new TypeError("補充する入荷ロットを指定してください。");
      const quantity = Math.min(shelf.capacity - occupied, receipt.remaining - receipt.reserved);
      if (!quantity)
        return null;
      occupied += quantity;
      incoming = quantity;
      visits.push({
        station: "replenish",
        actions: [{ kind: "replenish", receiptId: receipt.id, sku: receipt.sku, quantity }]
      });
      continue;
    }
    const actions = [];
    for (const { orderId, items } of context.available) {
      const previous = takenByOrder.get(orderId);
      if (!previous && takenByOrder.size >= context.state.scenario.tripOrderLimit)
        continue;
      const taken = previous ?? new Map;
      for (const item of items) {
        const physical = inventory.get(item.sku) ?? 0;
        const fromReceipt = item.sku === receipt?.sku ? incoming : 0;
        const alreadyTaken = taken.get(item.sku) ?? 0;
        const quantity = Math.min(item.quantity - alreadyTaken, physical + fromReceipt);
        if (!quantity)
          continue;
        const projectedQuantity = Math.max(0, quantity - physical);
        inventory.set(item.sku, physical - (quantity - projectedQuantity));
        incoming -= projectedQuantity;
        occupied -= quantity;
        taken.set(item.sku, alreadyTaken + quantity);
        takenByOrder.set(orderId, taken);
        actions.push({ kind: "pick", orderId, sku: item.sku, quantity, projectedQuantity });
      }
      if (step === "urgent" && actions.length)
        break;
    }
    if (!actions.length)
      return null;
    visits.push({ station: "pick", actions });
  }
  return { route, receiptId: receipt?.id ?? null, visits };
}
function workForShelf(context, shelf, policyId) {
  const individual = [workForRoute(context, shelf, "P")];
  const linked = [];
  for (const receipt of context.receipts) {
    if (policyId !== "placement" && receipt.shelfId !== shelf.id)
      continue;
    individual.push(workForRoute(context, shelf, "R", receipt));
    if (policyId !== "separate")
      linked.push(workForRoute(context, shelf, "RP", receipt));
    if (policyId === "adaptive" || policyId === "placement") {
      linked.push(workForRoute(context, shelf, "PR", receipt), workForRoute(context, shelf, "URP", receipt));
    }
  }
  const validLinked = linked.filter((work) => work !== null);
  if (policyId === "fixed" && validLinked.length)
    return validLinked;
  return [...individual.filter((work) => work !== null), ...validLinked];
}
function earliestSlot(slots, arrival, duration) {
  let time = arrival;
  for (const slot of slots) {
    if (time + duration <= slot.start)
      break;
    time = Math.max(time, slot.end);
  }
  return time;
}
function scheduleTrip(context, work, shelf, robot) {
  const { state, calendars } = context;
  const { scenario, now, route } = state;
  const moves = [];
  const visits = [];
  let time = now;
  let from = robot.node;
  function travel(to, loaded) {
    const shortest = route(from, to);
    if (!shortest)
      throw new RangeError(from + "から" + to + "へ移動できません。");
    const move = context.planMove ? context.planMove(from, to, time, robot.id) : { ...shortest, departure: time, end: time + shortest.duration, waits: [] };
    moves.push({ ...move, start: time, from, to, loaded, detour: move.distance > shortest.distance + 1e-9 });
    time = move.end;
    from = to;
  }
  travel(shelf.node, false);
  for (const visit of work.visits) {
    const { station } = visit;
    const secondsPerItem = station === "pick" ? scenario.pickSeconds : scenario.replenishSeconds;
    travel(scenario.stations[station], true);
    const arrive = time;
    const duration = visit.actions.reduce((total, action) => total + action.quantity * secondsPerItem, 0);
    const start = earliestSlot(calendars[station], arrive, duration);
    time = start;
    const actions = visit.actions.map((action) => {
      const start = time;
      time += action.quantity * secondsPerItem;
      return { ...action, start, end: time };
    });
    visits.push({ station, arrive, start, end: time, actions });
  }
  travel(shelf.node, true);
  return {
    route: work.route,
    receiptId: work.receiptId,
    podId: shelf.id,
    robotId: robot.id,
    start: now,
    departure: itemAt(moves, 1).departure,
    end: time,
    moves,
    visits
  };
}
function evaluate(context, trip) {
  const progress = new Map;
  const timelyItems = new Map;
  const timelyOrders = new Set;
  let timelyReplenishment = 0;
  for (const visit of trip.visits) {
    for (const action of visit.actions) {
      if (action.kind === "replenish") {
        if (action.end <= required(context.state.receipts, action.receiptId).due) {
          timelyReplenishment += action.quantity;
        }
        continue;
      }
      const { orderId, sku, quantity } = action;
      progress.set(orderId, (progress.get(orderId) ?? 0) + quantity);
      if (action.end > required(context.state.orders, orderId).due)
        continue;
      const items = timelyItems.get(orderId) ?? new Map;
      timelyItems.set(orderId, items);
      items.set(sku, (items.get(sku) ?? 0) + quantity);
    }
  }
  for (const [orderId, items] of timelyItems) {
    const needs = required(context.dueNeeds, orderId);
    if (needs.size && Array.from(needs).every(([sku, quantity]) => (items.get(sku) ?? 0) >= quantity)) {
      timelyOrders.add(orderId);
    }
  }
  return { progress, timelyOrders, timelyReplenishment };
}
function progressDifference(orders, a, b) {
  for (const { id } of orders) {
    const difference = (b.score.progress.get(id) ?? 0) - (a.score.progress.get(id) ?? 0);
    if (difference)
      return difference;
  }
  return 0;
}
function rankedTrips(context, policyId) {
  const { state, orders } = context;
  const idle = [...state.robots.values()].filter((robot) => robot.tripId === null);
  const choices = [];
  for (const shelf of state.shelves.values()) {
    if (shelf.tripId !== null)
      continue;
    for (const work of workForShelf(context, shelf, policyId)) {
      for (const robot of idle) {
        const trip = scheduleTrip(context, work, shelf, robot);
        choices.push({ trip, score: evaluate(context, trip) });
      }
    }
  }
  choices.sort((a, b) => b.score.timelyOrders.size - a.score.timelyOrders.size || b.score.timelyReplenishment - a.score.timelyReplenishment || progressDifference(orders, a, b) || a.trip.end - b.trip.end || import_scenario.compareId(a.trip.podId, b.trip.podId) || import_scenario.compareId(a.trip.robotId, b.trip.robotId) || import_scenario.compareId(a.trip.route, b.trip.route) || import_scenario.compareId(a.trip.receiptId ?? "", b.trip.receiptId ?? ""));
  return choices;
}
function completionWith(trip, order) {
  const work = [...order.pending.values()];
  for (const visit of trip.visits) {
    for (const action of visit.actions) {
      if (action.kind === "pick" && action.orderId === order.id)
        work.push(action);
    }
  }
  work.sort((a, b) => a.end - b.end);
  const needs = new Map(order.remaining);
  for (const action of work) {
    const remainder = (needs.get(action.sku) ?? NaN) - action.quantity;
    if (remainder > 0)
      needs.set(action.sku, remainder);
    else
      needs.delete(action.sku);
    if (!needs.size)
      return action.end;
  }
  return null;
}
function describeComparison(context, chosen, other) {
  if (!other)
    return null;
  let criterion = "tie";
  let deadlineOrder = null;
  if (chosen.score.timelyOrders.size !== other.score.timelyOrders.size) {
    criterion = "on-time";
    const order = context.orders.find((candidate) => chosen.score.timelyOrders.has(candidate.id) && !other.score.timelyOrders.has(candidate.id));
    if (order) {
      deadlineOrder = {
        id: order.id,
        due: order.due,
        chosenAt: completionWith(chosen.trip, order),
        otherAt: completionWith(other.trip, order)
      };
    }
  } else if (chosen.score.timelyReplenishment !== other.score.timelyReplenishment) {
    criterion = "replenishment";
  } else if (progressDifference(context.orders, chosen, other)) {
    criterion = "progress";
  } else if (chosen.trip.end !== other.trip.end) {
    criterion = "busy-time";
  }
  return {
    criterion,
    deadlineOrder,
    route: other.trip.route,
    podId: other.trip.podId,
    robotId: other.trip.robotId,
    receiptId: other.trip.receiptId,
    otherOnTime: other.score.timelyOrders.size,
    chosenOnTime: chosen.score.timelyOrders.size,
    otherReplenishment: other.score.timelyReplenishment,
    chosenReplenishment: chosen.score.timelyReplenishment,
    otherBusy: other.trip.end - other.trip.start,
    chosenBusy: chosen.trip.end - chosen.trip.start,
    otherWait: stationWait(other.trip),
    chosenWait: stationWait(chosen.trip),
    otherAisleWait: aisleWait(other.trip),
    chosenAisleWait: aisleWait(chosen.trip)
  };
}
function stationWait(trip) {
  return trip.visits.reduce((total, visit) => total + visit.start - visit.arrive, 0);
}
function aisleWait(trip) {
  return trip.moves.reduce((total, move) => total + move.waits.reduce((sum, wait) => sum + wait.end - wait.start, 0), 0);
}
function chooseTrip(state, policyId) {
  if ([...state.robots.values()].every((robot) => robot.tripId !== null))
    return null;
  const context = decisionContext(state);
  if (!context.available.length && !context.receipts.length)
    return null;
  const [first, ...others] = rankedTrips(context, policyId);
  if (!first)
    return null;
  const { podId, route } = first.trip;
  const differentSequence = others.find(({ trip }) => trip.podId === podId && trip.route !== route);
  return {
    ...first.trip,
    reason: {
      runnerUp: describeComparison(context, first, others[0]),
      otherSequence: describeComparison(context, first, differentSequence)
    }
  };
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).policies = own.exports;
})();
