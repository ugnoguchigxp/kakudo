(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const { compareId, prepareRouting } = local ? require("./scenario.js") : globalThis.Kakudo.warehouse.scenario;
  const { createTraffic } = local ? require("./traffic.js") : globalThis.Kakudo.warehouse.traffic;
  const { POLICIES, chooseTrip } = local ? require("./policies.js") : globalThis.Kakudo.warehouse.policies;
  const PRIORITY = {
    "pick-complete": 0, "replenish-complete": 0, returned: 0,
    order: 1, receipt: 1,
    departed: 2, moving: 2, "aisle-wait-start": 2, "aisle-wait-end": 2, arrived: 3, "work-start": 4,
  };

  function addQuantity(quantities, sku, change) {
    const quantity = (quantities.get(sku) ?? 0) + change;
    if (quantity === 0) quantities.delete(sku);
    else quantities.set(sku, quantity);
  }

  function byTime(a, b) {
    return a.time - b.time
      || PRIORITY[a.type] - PRIORITY[b.type]
      || compareId(a.key, b.key)
      || compareId(a.type, b.type);
  }

  function initialState(scenario) {
    const { route, links } = prepareRouting(scenario);
    const traffic = scenario.avoidCongestion ? createTraffic(links, scenario.speed) : null;
    const byId = (a, b) => compareId(a.id, b.id);
    const shelves = new Map([...scenario.shelves].sort(byId).map(shelf => [
      shelf.id, {
        id: shelf.id, node: shelf.node, capacity: shelf.capacity,
        stock: new Map(Object.entries(shelf.stock).filter(([, quantity]) => quantity > 0)),
        reserved: new Map(), projected: new Map(), tripId: null, phase: "stored", station: null, workNumber: 0,
      },
    ]));
    const robots = new Map([...scenario.robots].sort(byId).map(robot => [robot.id, { ...robot, tripId: null }]));
    const calendars = {
      pick: [],
      replenish: scenario.replenishmentReadyAt ? [{ start: 0, end: scenario.replenishmentReadyAt, tripId: null }] : [],
    };
    const queue = [
      ...scenario.orders.map(order => ({ type: "order", time: order.arrival, key: order.id, order })),
      ...scenario.receipts.map(receipt => ({ type: "receipt", time: receipt.arrival, key: receipt.id, receipt })),
    ].sort(byTime);
    return {
      scenario, route, traffic, now: 0, shelves, robots, calendars, queue,
      orders: new Map(), receipts: new Map(), byTrip: new Map(), trips: [],
      events: [], snapshots: [], shelfCalls: 0,
    };
  }

  function reserveTrip(state, trip) {
    const shelf = state.shelves.get(trip.podId);
    trip.id = "T" + String(state.trips.length + 1).padStart(3, "0");
    const actions = trip.visits.flatMap(visit => visit.actions);
    let replenishmentId = null;
    for (const action of actions) {
      shelf.workNumber += 1;
      action.id = shelf.id + "-" + String(shelf.workNumber).padStart(3, "0");
      if (action.kind === "replenish") {
        replenishmentId = action.id;
        state.receipts.get(action.receiptId).reserved += action.quantity;
        continue;
      }
      const order = state.orders.get(action.orderId);
      addQuantity(order.reserved, action.sku, action.quantity);
      order.pending.set(action.id, action);
      addQuantity(shelf.reserved, action.sku, action.quantity - action.projectedQuantity);
      if (action.projectedQuantity) {
        action.dependsOn = replenishmentId;
        addQuantity(shelf.projected, action.sku, action.projectedQuantity);
      }
    }

    const events = [];
    function schedule(type, time, suffix, details = {}) {
      events.push({ type, time, tripId: trip.id, podId: trip.podId, key: shelf.id + ":" + suffix, ...details });
    }

    schedule("departed", trip.departure, "depart");
    for (const [index, move] of trip.moves.entries()) {
      for (const [step, wait] of move.waits.entries()) {
        const key = index + ":" + step + ":aisle-wait";
        schedule("aisle-wait-start", wait.start, key + ":start", { node: wait.node });
        schedule("aisle-wait-end", wait.end, key + ":end", { node: wait.node });
      }
    }
    for (const [index, visit] of trip.visits.entries()) {
      const { station } = visit;
      state.calendars[station].push({ start: visit.start, end: visit.end, tripId: trip.id, podId: trip.podId });
      schedule("arrived", visit.arrive, index + ":arrive", { station });
      schedule("work-start", visit.start, index + ":start", { station });
      for (const work of visit.actions) {
        const type = work.kind === "pick" ? "pick-complete" : "replenish-complete";
        schedule(type, work.end, work.id, { work });
      }
      schedule("moving", visit.end, index + ":move");
    }
    schedule("returned", trip.end, "return");

    state.calendars.pick.sort((a, b) => a.start - b.start);
    state.calendars.replenish.sort((a, b) => a.start - b.start);
    state.queue.push(...events);
    state.queue.sort(byTime);

    shelf.tripId = trip.id;
    state.robots.get(trip.robotId).tripId = trip.id;
    state.trips.push(trip);
    state.byTrip.set(trip.id, trip);
    state.traffic?.reserve(trip);
    state.events.push({ type: "dispatched", time: state.now, tripId: trip.id, podId: shelf.id, robotId: trip.robotId });
  }

  function pickComplete(state, shelf, work) {
    const order = state.orders.get(work.orderId);
    addQuantity(shelf.stock, work.sku, -work.quantity);
    addQuantity(shelf.reserved, work.sku, -work.quantity);
    addQuantity(order.remaining, work.sku, -work.quantity);
    addQuantity(order.reserved, work.sku, -work.quantity);
    order.pending.delete(work.id);
    if (!order.remaining.size) order.completedAt = state.now;
  }

  function replenishComplete(state, trip, shelf, work) {
    const receipt = state.receipts.get(work.receiptId);
    receipt.remaining -= work.quantity;
    receipt.reserved -= work.quantity;
    receipt.waitSeconds += (state.now - receipt.arrival) * work.quantity;
    addQuantity(shelf.stock, work.sku, work.quantity);
    let forLaterPicks = 0;
    for (const visit of trip.visits) {
      for (const action of visit.actions) {
        if (action.dependsOn === work.id) forLaterPicks += action.projectedQuantity;
      }
    }
    addQuantity(shelf.projected, work.sku, -forLaterPicks);
    addQuantity(shelf.reserved, work.sku, forLaterPicks);
  }

  function applyEvent(state, event) {
    const { type, time, podId, station, work } = event;
    if (type === "order") {
      const { order } = event;
      state.orders.set(order.id, {
        ...order, remaining: new Map(Object.entries(order.items)), reserved: new Map(), pending: new Map(), completedAt: null,
      });
      state.events.push({ type, time, orderId: order.id });
      return;
    }
    if (type === "receipt") {
      const { receipt } = event;
      state.receipts.set(receipt.id, { ...receipt, remaining: receipt.quantity, reserved: 0, waitSeconds: 0 });
      state.events.push({ type, time, receiptId: receipt.id });
      return;
    }

    const trip = state.byTrip.get(event.tripId);
    const shelf = state.shelves.get(podId);
    switch (type) {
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
        shelf.station = station;
        break;
      case "work-start":
        shelf.phase = "working";
        break;
      case "pick-complete":
        pickComplete(state, shelf, work);
        break;
      case "replenish-complete":
        replenishComplete(state, trip, shelf, work);
        break;
      case "returned": {
        shelf.phase = "stored";
        shelf.station = null;
        shelf.tripId = null;
        const robot = state.robots.get(trip.robotId);
        robot.node = shelf.node;
        robot.tripId = null;
        break;
      }
    }
    state.events.push({
      type, time, podId, tripId: trip.id, robotId: trip.robotId,
      ...(station ? { station } : {}),
      ...(event.node ? { node: event.node } : {}),
      ...(work ? { workId: work.id, orderId: work.orderId, receiptId: work.receiptId, sku: work.sku, quantity: work.quantity } : {}),
    });
  }

  function trafficMetrics(trips, time) {
    let aisleWaitSeconds = 0;
    let aisleWaitingRobots = 0;
    let detours = 0;
    let robotBusySeconds = 0;
    for (const trip of trips) {
      robotBusySeconds += Math.min(time, trip.end) - trip.start;
      for (const move of trip.moves) {
        if (move.detour && move.departure <= time) detours += 1;
        for (const wait of move.waits) {
          if (wait.start > time) continue;
          aisleWaitSeconds += Math.min(time, wait.end) - wait.start;
          if (time < wait.end) aisleWaitingRobots += 1;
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
      if (order.completedAt !== null) completedOrders += 1;
      if (order.due <= time) {
        dueOrders += 1;
        if (order.completedAt !== null && order.completedAt <= order.due) onTimeOrders += 1;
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
      completedOrders, remainingOrders: state.orders.size - completedOrders, dueOrders, onTimeOrders,
      onTimeRate: dueOrders ? onTimeOrders / dueOrders : null,
      replenishedUnits, unreplenishedUnits, averageReplenishmentSeconds: replenishedUnits ? waitSeconds / replenishedUnits : null,
      shelfCalls: state.shelfCalls,
      ...trafficMetrics(state.trips, time),
    };
  }

  function recordSnapshot(state) {
    const { now, shelves, robots } = state;
    state.snapshots.push({
      time: now,
      shelves: Array.from(shelves.values(), shelf => ({
        id: shelf.id, node: shelf.node, phase: shelf.phase, station: shelf.station, tripId: shelf.tripId,
        stock: Object.fromEntries(shelf.stock),
        reserved: Object.fromEntries(shelf.reserved),
        projected: Object.fromEntries(shelf.projected),
      })),
      robots: Array.from(robots.values(), robot => ({ ...robot })),
      metrics: collectMetrics(state),
    });
  }

  function processCurrentEvents(state) {
    while (state.queue[0]?.time === state.now) applyEvent(state, state.queue.shift());
  }

  function simulate(scenario, policy) {
    const policyId = typeof policy === "string" ? policy : policy?.id;
    if (!POLICIES.some(entry => entry.id === policyId)) throw new RangeError("比較する搬送方式が無効です。");
    const state = initialState(scenario);
    while (true) {
      processCurrentEvents(state);
      if (state.now < scenario.horizon) {
        let trip = chooseTrip(state, policyId);
        while (trip) {
          reserveTrip(state, trip);
          trip = chooseTrip(state, policyId);
        }
        processCurrentEvents(state);
      }
      recordSnapshot(state);
      if (state.now === scenario.horizon) break;
      state.now = Math.min(state.queue[0]?.time ?? scenario.horizon, scenario.horizon);
    }
    return {
      horizon: scenario.horizon,
      policyId,
      events: state.events,
      snapshots: state.snapshots,
      trips: state.trips,
      calendars: state.calendars,
      trafficReservations: state.traffic ? Object.fromEntries(state.traffic.reservations) : null,
      orders: Array.from(state.orders.values(), order => ({
        id: order.id, arrival: order.arrival, due: order.due, completedAt: order.completedAt,
        remaining: Object.fromEntries(order.remaining), reserved: Object.fromEntries(order.reserved),
      })),
      receipts: Array.from(state.receipts.values(), receipt => ({
        id: receipt.id, sku: receipt.sku, quantity: receipt.quantity, remaining: receipt.remaining, reserved: receipt.reserved,
      })),
      metrics: state.snapshots.at(-1).metrics,
    };
  }

  function snapshotAt(result, time) {
    const { snapshots } = result;
    let before = 0;
    let after = snapshots.length;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (snapshots[middle].time <= time) before = middle;
      else after = middle;
    }
    return snapshots[before];
  }

  const api = { simulate, snapshotAt };
  if (local) module.exports = api;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).engine = api;
})();
