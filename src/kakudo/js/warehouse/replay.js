// Generated from src/kakudo/ts/warehouse/replay.ts. Do not edit.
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

// src/kakudo/ts/warehouse/replay.ts
var exports_replay = {};
__export(exports_replay, {
  LAYOUT: () => LAYOUT,
  mapScale: () => mapScale,
  overlapSeconds: () => overlapSeconds,
  prepareReplay: () => prepareReplay,
  sceneAt: () => sceneAt
});
module.exports = __toCommonJS(exports_replay);

// src/kakudo/ts/warehouse/_lookup.ts
function itemAt(list, index) {
  const value = list[index];
  if (value === undefined)
    throw new RangeError("一覧の" + index + "番目がありません。");
  return value;
}

// src/kakudo/ts/warehouse/replay.ts
var import_scenario = require("kakudo:warehouse/scenario");
var ASSUMED_SCALE = 2;
var EASE_SECONDS = 2;
var OVERLAP_METERS = 1;
var LAYOUT = {
  shelfHome: { x: 3, z: 3 },
  bays: [1.9, 3.4],
  stationSide: 2.6,
  queuePitch: 3.2,
  queueLength: 7,
  queueColumn: 2.4
};
var NONE = { x: 0, z: 0 };
var distanceBetween = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
var between = (a, b, share) => ({
  x: a.x + share * (b.x - a.x),
  z: a.z + share * (b.z - a.z)
});
var placeOf = (places, node) => {
  const place = places[node];
  if (!place)
    throw new RangeError("地点 " + node + " が通路にありません。");
  return place;
};
function mapScale(graph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  let scale = null;
  for (const { from, to, distance } of graph.edges) {
    const a = nodes.get(from);
    const b = nodes.get(to);
    const length = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    if (!length)
      return null;
    scale ??= distance / length;
    if (Math.abs(distance / length - scale) > 1e-9)
      return null;
  }
  return scale;
}
function sections(move) {
  if (move.legs)
    return move.legs;
  const seconds = (move.end - move.start) / move.distance;
  return move.path.slice(1).map((point, index) => {
    const previous = itemAt(move.path, index);
    return {
      from: previous.node,
      to: point.node,
      start: move.start + previous.offset * seconds,
      end: move.start + point.offset * seconds,
      distance: point.offset - previous.offset
    };
  });
}
function draftTrip(scenario, trip) {
  const drafts = [];
  for (const [index, move] of trip.moves.entries()) {
    const shared = { tripId: trip.id, shelfId: index ? trip.podId : null };
    const legs = sections(move);
    let time = move.start;
    for (const [step, leg] of legs.entries()) {
      if (leg.start > time) {
        const after = index === 1 && step === 0 ? LAYOUT.shelfHome : null;
        const stay = { from: leg.from, to: leg.from, start: time, end: leg.start };
        drafts.push({ ...shared, ...stay, state: "aisle-wait", after });
      }
      const atShelf = (index === 0 || index === trip.moves.length - 1) && step === legs.length - 1;
      const run = { from: leg.from, to: leg.to, start: leg.start, end: leg.end };
      drafts.push({ ...shared, ...run, state: "run", after: atShelf ? LAYOUT.shelfHome : NONE });
      time = leg.end;
    }
    const visit = trip.visits[index - 1];
    if (visit) {
      const node = scenario.stations[visit.station];
      const place = { ...shared, from: node, to: node, after: null };
      if (visit.start > visit.arrive) {
        drafts.push({ ...place, state: "queue", start: visit.arrive, end: visit.start });
      }
      drafts.push({ ...place, state: "work", start: visit.start, end: visit.end });
    }
  }
  return drafts;
}
function bay(slot, stationSide) {
  const corners = stationSide ? [
    { x: -stationSide, z: -1 },
    { x: -stationSide, z: 1 }
  ] : [
    { x: -1, z: 1 },
    { x: 1, z: -1 },
    { x: -1, z: -1 }
  ];
  const corner = itemAt(corners, slot % corners.length);
  const depth = Math.floor(slot / corners.length) % 4;
  return {
    x: corner.x * itemAt(LAYOUT.bays, depth % 2),
    z: corner.z * itemAt(LAYOUT.bays, Math.floor(depth / 2))
  };
}
function queuePlace(slot, side) {
  const column = Math.floor(slot / LAYOUT.queueLength);
  return {
    x: side * (LAYOUT.stationSide + LAYOUT.queueColumn * column),
    z: -LAYOUT.queuePitch * (1 + slot % LAYOUT.queueLength)
  };
}
function assignPlaces(drafts, sides) {
  const groups = new Map;
  for (const [robotId, list] of drafts) {
    for (const draft of list) {
      if (draft.after || draft.start === draft.end && draft !== list[0])
        continue;
      const side = sides.get(draft.from);
      if (draft.state === "work") {
        draft.after = { x: (side ?? 1) * LAYOUT.stationSide, z: 0 };
        continue;
      }
      const key = (draft.state === "queue" ? "queue " : "bay ") + draft.from;
      const group = groups.get(key) ?? [];
      groups.set(key, group);
      group.push({ robotId, draft });
    }
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.draft.start - b.draft.start || import_scenario.compareId(a.robotId, b.robotId));
    const freeAt = [];
    for (const { draft } of group) {
      const free = freeAt.findIndex((time) => time <= draft.start);
      const slot = free < 0 ? freeAt.length : free;
      freeAt[slot] = draft.end + EASE_SECONDS;
      const side = sides.get(draft.from);
      draft.after = draft.state === "queue" ? queuePlace(slot, side ?? 1) : bay(slot, side);
    }
  }
}
var easeSeconds = (distance, speed) => distance ? Math.max(EASE_SECONDS, distance / speed) : 0;
function offsetAt(segment, time, speed) {
  const { before, after, start, end } = segment;
  if (segment.state !== "run") {
    const seconds = easeSeconds(distanceBetween(before, after), speed);
    return time - start >= seconds ? after : between(before, after, (time - start) / seconds);
  }
  const leaving = easeSeconds(distanceBetween(before, NONE), speed);
  const arriving = easeSeconds(distanceBetween(after, NONE), speed);
  const limit = leaving && arriving ? (end - start) / 2 : end - start;
  const out = Math.min(limit, leaving);
  const into = Math.min(limit, arriving);
  if (out && time < start + out)
    return between(before, NONE, (time - start) / out);
  if (into && time > end - into)
    return between(NONE, after, Math.min(1, (time - end + into) / into));
  return NONE;
}
function finish(drafts, places, speed) {
  const segments = [];
  let before = drafts[0]?.after ?? NONE;
  let heading = 0;
  for (const draft of drafts) {
    if (draft.end === draft.start)
      continue;
    if (draft.from !== draft.to) {
      const from = placeOf(places, draft.from);
      const to = placeOf(places, draft.to);
      heading = Math.atan2(to.x - from.x, to.z - from.z);
    }
    const segment = { ...draft, before, after: draft.after ?? NONE, heading };
    segments.push(segment);
    before = offsetAt(segment, draft.end, speed);
  }
  return segments;
}
function prepareReplay(scenario, result) {
  const { graph, speed, stations } = scenario;
  const scale = mapScale(graph);
  const xs = graph.nodes.map((node) => node.x);
  const ys = graph.nodes.map((node) => node.y);
  const middle = (values) => (Math.min(...values) + Math.max(...values)) / 2;
  const [middleX, middleY] = [middle(xs), middle(ys)];
  const meters = scale ?? ASSUMED_SCALE;
  const places = Object.fromEntries(graph.nodes.map((node) => [node.id, { x: (node.x - middleX) * meters, z: (node.y - middleY) * meters }]));
  const outerSide = (node) => placeOf(places, node).x < 0 ? -1 : 1;
  const sides = new Map([stations.pick, stations.replenish].map((node) => [node, outerSide(node)]));
  const approach = easeSeconds(distanceBetween(LAYOUT.shelfHome, NONE), speed);
  const homeUses = new Map;
  const robots = [...scenario.robots].sort((a, b) => import_scenario.compareId(a.id, b.id));
  const drafts = new Map;
  const parked = [];
  const startNodes = new Set;
  for (const { id, node: startNode } of robots) {
    const list = [];
    let node = startNode;
    let time = 0;
    let mayUseHome = !startNodes.has(node);
    startNodes.add(node);
    const park = (end) => {
      const place = { from: node, to: node, start: time, end };
      const draft = { ...place, state: "parked", tripId: null, shelfId: null, after: null, mayUseHome };
      list.push(draft);
      parked.push({ robotId: id, draft });
    };
    for (const trip of result.trips) {
      if (trip.robotId !== id)
        continue;
      park(trip.start);
      list.push(...draftTrip(scenario, trip));
      const first = itemAt(trip.moves, 0);
      node = first.to;
      time = trip.end;
      mayUseHome = true;
      const uses = homeUses.get(node) ?? [];
      homeUses.set(node, uses);
      uses.push({ robotId: id, start: first.end - approach, end: trip.departure + approach });
      uses.push({ robotId: id, start: trip.end - approach, end: trip.end + approach });
    }
    park(Infinity);
    drafts.set(id, list);
  }
  const homes = new Set(scenario.shelves.map((shelf) => shelf.node));
  for (const { robotId, draft } of parked) {
    const needed = homeUses.get(draft.from)?.some((use) => use.robotId !== robotId && use.start < draft.end && use.end > draft.start);
    if (draft.mayUseHome && homes.has(draft.from) && !needed)
      draft.after = LAYOUT.shelfHome;
  }
  assignPlaces(drafts, sides);
  const replayRobots = robots.map(({ id }) => ({ id, segments: finish(drafts.get(id) ?? [], places, speed) }));
  const homeOf = (node) => {
    const place = placeOf(places, node);
    return { x: place.x + LAYOUT.shelfHome.x, z: place.z + LAYOUT.shelfHome.z };
  };
  const shelves = scenario.shelves.map((shelf) => {
    const home = homeOf(shelf.node);
    const carries = result.trips.flatMap((trip) => {
      if (trip.podId !== shelf.id)
        return [];
      const start = itemAt(trip.moves, 0).end;
      const robot = robots.findIndex(({ id }) => id === trip.robotId);
      const position = positionOf(places, itemAt(replayRobots, robot).segments, start, speed);
      return [{ start, end: trip.end, robot, gap: { x: home.x - position.x, z: home.z - position.z } }];
    });
    return { id: shelf.id, home, carries };
  });
  const station = (node) => {
    const junction = placeOf(places, node);
    return { node, junction, work: { x: junction.x + (sides.get(node) ?? 1) * LAYOUT.stationSide, z: junction.z } };
  };
  return {
    horizon: result.horizon,
    speed,
    scale,
    places,
    aisles: graph.edges.map(({ from, to }) => ({ from, to })),
    stations: { pick: station(stations.pick), replenish: station(stations.replenish) },
    robots: replayRobots,
    shelves
  };
}
function current(list, time) {
  let before = 0;
  let after = list.length;
  while (before < after) {
    const middle = Math.floor((before + after) / 2);
    if (itemAt(list, middle).start <= time)
      before = middle + 1;
    else
      after = middle;
  }
  return list[before - 1];
}
function positionOf(places, segments, time, speed) {
  const segment = current(segments, time) ?? itemAt(segments, 0);
  const offset = offsetAt(segment, time, speed);
  const from = placeOf(places, segment.from);
  const share = segment.state === "run" ? Math.min(1, (time - segment.start) / (segment.end - segment.start)) : 0;
  const point = between(from, placeOf(places, segment.to), share);
  return { x: point.x + offset.x, z: point.z + offset.z, segment };
}
function sceneAt(replay, time) {
  const { places, speed } = replay;
  const robots = replay.robots.map(({ id, segments }) => {
    const { x, z, segment } = positionOf(places, segments, time, speed);
    const { state, heading, tripId, shelfId } = segment;
    return { id, x, z, state, heading, node: state === "run" ? null : segment.from, tripId, shelfId };
  });
  const shelves = replay.shelves.map(({ id, home, carries }) => {
    const carry = current(carries, time);
    if (!carry || time >= carry.end)
      return { id, x: home.x, z: home.z, robotId: null };
    const robot = itemAt(robots, carry.robot);
    const seconds = easeSeconds(distanceBetween(carry.gap, NONE), speed);
    const left = seconds ? Math.max(0, 1 - (time - carry.start) / seconds) : 0;
    return { id, x: robot.x + carry.gap.x * left, z: robot.z + carry.gap.z * left, robotId: robot.id };
  });
  return { time, robots, shelves };
}
function overlapSeconds(replay, perSecond = 1, start = 0, end = replay.horizon) {
  let count = 0;
  for (let step = Math.ceil(start * perSecond);step < end * perSecond; step += 1) {
    if (hasOverlap(sceneAt(replay, step / perSecond).robots))
      count += 1;
  }
  return count / perSecond;
}
function hasOverlap(robots) {
  for (const [index, robot] of robots.entries()) {
    for (let other = index + 1;other < robots.length; other += 1) {
      if (distanceBetween(robot, itemAt(robots, other)) < OVERLAP_METERS)
        return true;
    }
  }
  return false;
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).replay = own.exports;
})();
