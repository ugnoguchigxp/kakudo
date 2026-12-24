// Generated from src/kakudo/ts/warehouse/traffic.ts. Do not edit.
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

// src/kakudo/ts/warehouse/traffic.ts
var exports_traffic = {};
__export(exports_traffic, {
  createTraffic: () => createTraffic
});
module.exports = __toCommonJS(exports_traffic);

// src/kakudo/ts/warehouse/_lookup.ts
function required(map, key) {
  const value = map.get(key);
  if (value === undefined)
    throw new RangeError(String(key) + "が見つかりません。");
  return value;
}

// src/kakudo/ts/warehouse/traffic.ts
var import_scenario = require("kakudo:warehouse/scenario");
var JUNCTION_SECONDS = 2;
function aisleKey(from, to) {
  return "aisle:" + JSON.stringify([from, to].sort(import_scenario.compareId));
}
function junctionKey(node) {
  return "junction:" + node;
}
function nextFree(slots, earliest, duration, robotId) {
  let start = earliest;
  for (const slot of slots) {
    if (slot.start >= start + duration)
      break;
    if (slot.robotId !== robotId && slot.end > start)
      start = slot.end;
  }
  return start;
}
function createTraffic(links, speed) {
  const adjacency = new Map(Array.from(links, ([node, neighbors]) => [
    node,
    neighbors.map((link) => ({
      ...link,
      key: aisleKey(node, link.to),
      seconds: Math.max(1, Math.ceil(link.distance / speed))
    })).sort((left, right) => import_scenario.compareId(left.to, right.to))
  ]));
  const reservations = new Map;
  function findMove(active, from, to, ready, robotId) {
    const slots = (key) => active.get(key) ?? [];
    const labels = new Map([[from, { arrival: ready, distance: 0 }]]);
    const unsettled = new Set(adjacency.keys());
    while (unsettled.size) {
      let node = null;
      let best;
      for (const id of unsettled) {
        const label = labels.get(id);
        if (!label)
          continue;
        if (node === null || !best || label.arrival < best.arrival || label.arrival === best.arrival && (label.distance < best.distance || label.distance === best.distance && import_scenario.compareId(id, node) < 0)) {
          node = id;
          best = label;
        }
      }
      if (node === null || !best || node === to)
        break;
      unsettled.delete(node);
      const current = best;
      for (const link of required(adjacency, node)) {
        if (!unsettled.has(link.to))
          continue;
        let start = current.arrival;
        while (true) {
          const departure = Math.max(nextFree(slots(junctionKey(node)), start, JUNCTION_SECONDS, robotId), nextFree(slots(link.key), start, link.seconds, robotId), nextFree(slots(junctionKey(link.to)), start + link.seconds, JUNCTION_SECONDS, robotId) - link.seconds);
          if (departure === start)
            break;
          start = departure;
        }
        const arrival = start + link.seconds;
        const distance = current.distance + link.distance;
        const existing = labels.get(link.to);
        if (!existing || arrival < existing.arrival || arrival === existing.arrival && distance < existing.distance) {
          labels.set(link.to, {
            arrival,
            distance,
            leg: { from: node, to: link.to, start, end: arrival, distance: link.distance }
          });
        }
      }
    }
    const destination = labels.get(to);
    if (!destination)
      throw new RangeError(from + "から" + to + "へ移動できません。");
    const legs = [];
    for (let label = destination;label.leg; label = required(labels, label.leg.from))
      legs.push(label.leg);
    legs.reverse();
    const waits = [];
    const path = [{ node: from, offset: 0 }];
    let last = ready;
    let offset = 0;
    for (const leg of legs) {
      if (leg.start > last)
        waits.push({ node: leg.from, start: last, end: leg.start });
      offset += leg.distance;
      path.push({ node: leg.to, offset });
      last = leg.end;
    }
    return {
      path,
      legs,
      waits,
      distance: destination.distance,
      departure: legs[0]?.start ?? ready,
      end: destination.arrival,
      duration: destination.arrival - ready
    };
  }
  function planner(now) {
    const active = new Map;
    const owners = new Set;
    for (const [resource, slots] of reservations) {
      const open = slots.filter((slot) => slot.end > now);
      if (open.length) {
        active.set(resource, open);
        for (const slot of open)
          owners.add(slot.robotId);
      }
    }
    const cache = new Map;
    return (from, to, ready, robotId) => {
      if (from === to) {
        return {
          path: [{ node: from, offset: 0 }],
          legs: [],
          waits: [],
          distance: 0,
          departure: ready,
          end: ready,
          duration: 0
        };
      }
      const key = JSON.stringify([from, to, ready, owners.has(robotId) ? robotId : null]);
      const cached = cache.get(key);
      if (cached)
        return cached;
      const move = findMove(active, from, to, ready, robotId);
      cache.set(key, move);
      return move;
    };
  }
  function reserve(trip) {
    const touched = new Set;
    function add(resource, start, end) {
      const slots = reservations.get(resource) ?? [];
      reservations.set(resource, slots);
      if (!slots.some((slot) => slot.tripId === trip.id && slot.start === start && slot.end === end)) {
        slots.push({ start, end, robotId: trip.robotId, tripId: trip.id });
        touched.add(slots);
      }
    }
    for (const move of trip.moves) {
      if (!move.legs)
        throw new TypeError("通路の区間がない移動は予約できません。");
      for (const leg of move.legs) {
        add(junctionKey(leg.from), leg.start, leg.start + JUNCTION_SECONDS);
        add(aisleKey(leg.from, leg.to), leg.start, leg.end);
        add(junctionKey(leg.to), leg.end, leg.end + JUNCTION_SECONDS);
      }
    }
    for (const slots of touched)
      slots.sort((a, b) => a.start - b.start || import_scenario.compareId(a.tripId, b.tripId));
  }
  return { planner, reserve, reservations };
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).traffic = own.exports;
})();
