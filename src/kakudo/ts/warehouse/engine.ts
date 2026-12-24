import { itemAt, required } from "./_lookup";
import { POLICIES, chooseTrip } from "./policies";
import type { ChosenTrip, DecisionState, OrderState, ReceiptState } from "./policies";
import { compareId, prepareRouting } from "./scenario";
import type { RouteFinder } from "./scenario";
import { createTraffic } from "./traffic";
import type { Traffic } from "./traffic";
import type {
  Action,
  Metrics,
  PickAction,
  PolicyId,
  ReplenishAction,
  Scenario,
  ScenarioOrder,
  ScenarioReceipt,
  ShelfPhase,
  SimulationEvent,
  SimulationResult,
  Snapshot,
  StationName,
  StationSlot,
  Trip,
  TripEventType,
  Visit,
} from "./types";

interface ShelfState {
  readonly id: string;
  readonly node: string;
  readonly capacity: number;
  readonly stock: Map<string, number>;
  readonly reserved: Map<string, number>;
  readonly projected: Map<string, number>;
  tripId: string | null;
  phase: ShelfPhase;
  station: StationName | null;
  workNumber: number;
}

interface RobotState {
  readonly id: string;
  node: string;
  tripId: string | null;
}

interface QueuedAt {
  readonly time: number;
  /** Breaks ties between events of the same kind at the same time. */
  readonly key: string;
}

type TripEventDetail =
  | { readonly type: "departed" | "moving" | "returned" }
  | { readonly type: "aisle-wait-start" | "aisle-wait-end"; readonly node: string }
  | { readonly type: "arrived" | "work-start"; readonly station: StationName }
  | { readonly type: "pick-complete"; readonly work: PickAction }
  | { readonly type: "replenish-complete"; readonly work: ReplenishAction };

type TripEvent = QueuedAt & { readonly tripId: string } & TripEventDetail;

type QueuedEvent =
  | (QueuedAt & { readonly type: "order"; readonly order: ScenarioOrder })
  | (QueuedAt & { readonly type: "receipt"; readonly receipt: ScenarioReceipt })
  | TripEvent;

interface State extends DecisionState {
  readonly route: RouteFinder;
  readonly traffic: Traffic | null;
  now: number;
  readonly shelves: Map<string, ShelfState>;
  readonly robots: Map<string, RobotState>;
  readonly calendars: Record<StationName, StationSlot[]>;
  readonly queue: QueuedEvent[];
  readonly orders: Map<string, OrderState>;
  readonly receipts: Map<string, ReceiptState>;
  readonly byTrip: Map<string, Trip>;
  readonly trips: Trip[];
  readonly events: SimulationEvent[];
  readonly snapshots: Snapshot[];
  shelfCalls: number;
}

const PRIORITY: Readonly<Record<"order" | "receipt" | TripEventType, number>> = {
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
  "work-start": 4,
};

function addQuantity(quantities: Map<string, number>, sku: string, change: number): void {
  const quantity = (quantities.get(sku) ?? 0) + change;
  if (quantity === 0) quantities.delete(sku);
  else quantities.set(sku, quantity);
}

function byTime(a: QueuedEvent, b: QueuedEvent): number {
  return a.time - b.time || PRIORITY[a.type] - PRIORITY[b.type] || compareId(a.key, b.key) || compareId(a.type, b.type);
}

function initialState(scenario: Scenario): State {
  const { route, links } = prepareRouting(scenario);
  const traffic = scenario.avoidCongestion ? createTraffic(links, scenario.speed) : null;
  const byId = (a: { readonly id: string }, b: { readonly id: string }) => compareId(a.id, b.id);
  const shelves = new Map(
    [...scenario.shelves].sort(byId).map((shelf): [string, ShelfState] => [
      shelf.id,
      {
        id: shelf.id,
        node: shelf.node,
        capacity: shelf.capacity,
        stock: new Map(Object.entries(shelf.stock).filter(([, quantity]) => quantity > 0)),
        reserved: new Map(),
        projected: new Map(),
        tripId: null,
        phase: "stored",
        station: null,
        workNumber: 0,
      },
    ]),
  );
  const robots = new Map(
    [...scenario.robots].sort(byId).map((robot): [string, RobotState] => [robot.id, { ...robot, tripId: null }]),
  );
  const calendars = {
    pick: [],
    replenish: scenario.replenishmentReadyAt ? [{ start: 0, end: scenario.replenishmentReadyAt, tripId: null }] : [],
  };
  const queue: QueuedEvent[] = [
    ...scenario.orders.map((order) => ({ type: "order" as const, time: order.arrival, key: order.id, order })),
    ...scenario.receipts.map((receipt) => ({
      type: "receipt" as const,
      time: receipt.arrival,
      key: receipt.id,
      receipt,
    })),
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
    orders: new Map(),
    receipts: new Map(),
    byTrip: new Map(),
    trips: [],
    events: [],
    snapshots: [],
    shelfCalls: 0,
  };
}

/** Numbers the work of a chosen trip and reserves the stock, orders and receipts it uses. */
function reserveWork(state: State, shelf: ShelfState, chosen: ChosenTrip): Visit[] {
  let replenishmentId: string | null = null;
  return chosen.visits.map((visit) => ({
    ...visit,
    actions: visit.actions.map((planned): Action => {
      shelf.workNumber += 1;
      const id = shelf.id + "-" + String(shelf.workNumber).padStart(3, "0");
      if (planned.kind === "replenish") {
        replenishmentId = id;
        required(state.receipts, planned.receiptId).reserved += planned.quantity;
        return { ...planned, id };
      }
      const action: PickAction = planned.projectedQuantity
        ? { ...planned, id, dependsOn: replenishmentId }
        : { ...planned, id };
      const order = required(state.orders, action.orderId);
      addQuantity(order.reserved, action.sku, action.quantity);
      order.pending.set(action.id, action);
      addQuantity(shelf.reserved, action.sku, action.quantity - action.projectedQuantity);
      if (action.projectedQuantity) addQuantity(shelf.projected, action.sku, action.projectedQuantity);
      return action;
    }),
  }));
}

function reserveTrip(state: State, chosen: ChosenTrip): void {
  const shelf = required(state.shelves, chosen.podId);
  const visits = reserveWork(state, shelf, chosen);
  const trip: Trip = { ...chosen, visits, id: "T" + String(state.trips.length + 1).padStart(3, "0") };

  const events: TripEvent[] = [];
  function schedule(time: number, suffix: string, detail: TripEventDetail): void {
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
      if (work.kind === "pick") schedule(work.end, work.id, { type: "pick-complete", work });
      else schedule(work.end, work.id, { type: "replenish-complete", work });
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
    robotId: trip.robotId,
  });
}

function pickComplete(state: State, shelf: ShelfState, work: PickAction): void {
  const order = required(state.orders, work.orderId);
  addQuantity(shelf.stock, work.sku, -work.quantity);
  addQuantity(shelf.reserved, work.sku, -work.quantity);
  addQuantity(order.remaining, work.sku, -work.quantity);
  addQuantity(order.reserved, work.sku, -work.quantity);
  order.pending.delete(work.id);
  if (!order.remaining.size) order.completedAt = state.now;
}

function replenishComplete(state: State, trip: Trip, shelf: ShelfState, work: ReplenishAction): void {
  const receipt = required(state.receipts, work.receiptId);
  receipt.remaining -= work.quantity;
  receipt.reserved -= work.quantity;
  receipt.waitSeconds += (state.now - receipt.arrival) * work.quantity;
  addQuantity(shelf.stock, work.sku, work.quantity);
  let forLaterPicks = 0;
  for (const visit of trip.visits) {
    for (const action of visit.actions) {
      if (action.kind === "pick" && action.dependsOn === work.id) forLaterPicks += action.projectedQuantity;
    }
  }
  addQuantity(shelf.projected, work.sku, -forLaterPicks);
  addQuantity(shelf.reserved, work.sku, forLaterPicks);
}

function applyTripEvent(state: State, event: TripEvent): void {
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
    ...("station" in event ? { station: event.station } : {}),
    ...("node" in event ? { node: event.node } : {}),
    ...("work" in event ? workDetail(event.work) : {}),
  });
}

/** Records keep both id fields, and the one that does not apply is undefined. */
function workDetail(work: Action): Partial<SimulationEvent> {
  return {
    workId: work.id,
    orderId: work.kind === "pick" ? work.orderId : undefined,
    receiptId: work.kind === "replenish" ? work.receiptId : undefined,
    sku: work.sku,
    quantity: work.quantity,
  };
}

function applyEvent(state: State, event: QueuedEvent): void {
  if (event.type === "order") {
    const { type, time, order } = event;
    state.orders.set(order.id, {
      ...order,
      remaining: new Map(Object.entries(order.items)),
      reserved: new Map(),
      pending: new Map(),
      completedAt: null,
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

function trafficMetrics(trips: readonly Trip[], time: number) {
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

function collectMetrics(state: State): Metrics {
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
    completedOrders,
    remainingOrders: state.orders.size - completedOrders,
    dueOrders,
    onTimeOrders,
    onTimeRate: dueOrders ? onTimeOrders / dueOrders : null,
    replenishedUnits,
    unreplenishedUnits,
    averageReplenishmentSeconds: replenishedUnits ? waitSeconds / replenishedUnits : null,
    shelfCalls: state.shelfCalls,
    ...trafficMetrics(state.trips, time),
  };
}

function recordSnapshot(state: State): void {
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
      projected: Object.fromEntries(shelf.projected),
    })),
    robots: Array.from(robots.values(), (robot) => ({ ...robot })),
    metrics: collectMetrics(state),
  });
}

function processCurrentEvents(state: State): void {
  for (let event = state.queue[0]; event?.time === state.now; event = state.queue[0]) {
    state.queue.shift();
    applyEvent(state, event);
  }
}

/** Runs one policy from time 0 to the horizon. The scenario is not changed. */
export function simulate(scenario: Scenario, policy: PolicyId | { readonly id: PolicyId }): SimulationResult {
  const requested = typeof policy === "string" ? policy : policy?.id;
  const policyId = POLICIES.find((entry) => entry.id === requested)?.id;
  if (!policyId) throw new RangeError("比較する搬送方式が無効です。");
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
      reserved: Object.fromEntries(order.reserved),
    })),
    receipts: Array.from(state.receipts.values(), (receipt) => ({
      id: receipt.id,
      sku: receipt.sku,
      quantity: receipt.quantity,
      remaining: receipt.remaining,
      reserved: receipt.reserved,
    })),
    metrics: itemAt(snapshots, snapshots.length - 1).metrics,
  };
}

/** The last recorded state at or before `time`. */
export function snapshotAt(result: Pick<SimulationResult, "snapshots">, time: number): Snapshot {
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
    } else after = middle;
  }
  return found;
}
