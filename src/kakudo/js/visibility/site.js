// Generated from src/kakudo/ts/visibility/site.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
    "kakudo:visibility/geometry": () => local ? require("./geometry.js") : globalThis.Kakudo.visibility.geometry,
    "kakudo:visibility/vehicle": () => local ? require("./vehicle.js") : globalThis.Kakudo.visibility.vehicle,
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

// src/kakudo/ts/visibility/site.ts
var exports_site = {};
__export(exports_site, {
  DEFAULT_SITE: () => DEFAULT_SITE,
  RACK: () => RACK,
  createSite: () => createSite,
  roadPose: () => roadPose
});
module.exports = __toCommonJS(exports_site);
var import_geometry = require("kakudo:visibility/geometry");
var import_vehicle = require("kakudo:visibility/vehicle");
var DEFAULT_SITE = { aisleWidth: 3.5, rackLoads: "high" };
var RACK = {
  rows: 4,
  depth: 1.1,
  length: 8.06,
  levels: 3,
  levelPitch: 1.9,
  bays: 6,
  bayPitch: 1.33,
  loadWidth: 1.1,
  beamHeight: 0.12,
  beamDepth: 0.05,
  postWidth: 0.08,
  postDepth: 0.07,
  postHeight: 4
};
var LOAD_HEIGHT = { high: 1.7, low: 1.35, none: 0 };
var CORNER_RADIUS = 1.5;
var ROAD_MARGIN = 2.5;
function rack(x, z, rackLoads) {
  const { depth, length, levels, levelPitch, bays, bayPitch, loadWidth, beamHeight, beamDepth } = RACK;
  const { postWidth, postDepth, postHeight } = RACK;
  const firstLoad = (postWidth + bayPitch - loadWidth) / 2;
  const loads = [];
  const beams = [];
  const posts = [];
  const height = LOAD_HEIGHT[rackLoads];
  for (let level = 0;level < levels; level += 1) {
    const base = level * levelPitch;
    if (height) {
      for (let bay = 0;bay < bays; bay += 1) {
        const start = z + firstLoad + bay * bayPitch;
        loads.push(import_vehicle.palletLoad([x, x + depth], base, height, [start, start + loadWidth]));
      }
    }
    if (level) {
      for (const face of [x, x + depth - beamDepth]) {
        beams.push(import_geometry.box([face, face + beamDepth], [base - beamHeight, base], [z, z + length]));
      }
    }
  }
  for (let post = 0;post <= bays; post += 1) {
    const start = z + post * bayPitch;
    for (const face of [x, x + depth - postDepth]) {
      posts.push(import_geometry.box([face, face + postDepth], [0, postHeight], [start, start + postWidth]));
    }
  }
  const top = Math.max(postHeight, (levels - 1) * levelPitch + height);
  return { bounds: import_geometry.box([x, x + depth], [0, top], [z, z + length]), loads, beams, posts };
}
function createSite({ aisleWidth, rackLoads }) {
  if (!Number.isFinite(aisleWidth) || aisleWidth < 2.5 || aisleWidth > 6) {
    throw new RangeError("通路の幅は2.5〜6 mで指定してください。");
  }
  if (!Object.hasOwn(LOAD_HEIGHT, rackLoads))
    throw new RangeError("棚の荷を選択してください。");
  const width = RACK.rows * RACK.depth + (RACK.rows + 1) * aisleWidth;
  const length = 2 * RACK.length + 3 * aisleWidth;
  const rowPitch = RACK.depth + aisleWidth;
  const racks = [];
  for (let row = 0;row < RACK.rows; row += 1) {
    const x = -width / 2 + aisleWidth + row * rowPitch;
    racks.push(rack(x, -aisleWidth / 2 - RACK.length, rackLoads), rack(x, aisleWidth / 2, rackLoads));
  }
  const quarter = Math.PI / 2 * CORNER_RADIUS;
  const run = length / 2 - ROAD_MARGIN - CORNER_RADIUS;
  const [startX, endX] = [-rowPitch, rowPitch];
  const road = [
    { kind: "straight", length: run, x: startX, z: -length / 2 + ROAD_MARGIN, heading: 0 },
    { kind: "corner", length: quarter, x: startX + CORNER_RADIUS, z: -CORNER_RADIUS, heading: 0, turn: 1 },
    {
      kind: "straight",
      length: endX - startX - 2 * CORNER_RADIUS,
      x: startX + CORNER_RADIUS,
      z: 0,
      heading: Math.PI / 2
    },
    { kind: "corner", length: quarter, x: endX - CORNER_RADIUS, z: CORNER_RADIUS, heading: Math.PI / 2, turn: -1 },
    { kind: "straight", length: run, x: endX, z: CORNER_RADIUS, heading: 0 }
  ];
  const roadLength = road.reduce((total, part) => total + part.length, 0);
  return { width, length, aisleWidth, racks, road, roadLength };
}
function roadPose(site, distance) {
  let left = Math.min(site.roadLength, Math.max(0, distance));
  let axle = { x: 0, z: 0, heading: 0, steer: 0 };
  for (const part of site.road) {
    const along = Math.min(left, part.length);
    if (part.kind === "straight") {
      const { x, z, heading } = part;
      axle = { x: x + along * Math.sin(heading), z: z + along * Math.cos(heading), heading, steer: 0 };
    } else {
      const heading = part.heading + part.turn * along / CORNER_RADIUS;
      axle = {
        x: part.x - part.turn * CORNER_RADIUS * Math.cos(heading),
        z: part.z + part.turn * CORNER_RADIUS * Math.sin(heading),
        heading,
        steer: -part.turn * Math.atan(import_vehicle.CATALOG.wheelbase / CORNER_RADIUS)
      };
    }
    left -= along;
    if (left <= 0)
      break;
  }
  return {
    ...axle,
    x: axle.x - import_vehicle.FRONT_AXLE * Math.sin(axle.heading),
    z: axle.z - import_vehicle.FRONT_AXLE * Math.cos(axle.heading)
  };
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).visibility ??= {}).site = own.exports;
})();
