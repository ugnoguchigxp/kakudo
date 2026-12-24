// Generated from src/kakudo/ts/visibility/geometry.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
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

// src/kakudo/ts/visibility/geometry.ts
var exports_geometry = {};
__export(exports_geometry, {
  blocks: () => blocks,
  box: () => box,
  toLocal: () => toLocal,
  toWorld: () => toWorld
});
module.exports = __toCommonJS(exports_geometry);
var TOUCH = 1e-9;
function box(x, y, z) {
  return { min: { x: x[0], y: y[0], z: z[0] }, max: { x: x[1], y: y[1], z: z[1] } };
}
function blocks({ min, max }, from, to) {
  let enter = 0;
  let leave = 1;
  const crosses = (start, end, low, high) => {
    const length = end - start;
    if (Math.abs(length) < 1e-12)
      return start > low && start < high;
    const first = (low - start) / length;
    const second = (high - start) / length;
    enter = Math.max(enter, Math.min(first, second));
    leave = Math.min(leave, Math.max(first, second));
    return leave - enter > TOUCH;
  };
  return crosses(from.x, to.x, min.x, max.x) && crosses(from.y, to.y, min.y, max.y) && crosses(from.z, to.z, min.z, max.z);
}
function toWorld(pose, point) {
  const [sin, cos] = [Math.sin(pose.heading), Math.cos(pose.heading)];
  return { x: pose.x + point.x * cos + point.z * sin, y: point.y, z: pose.z - point.x * sin + point.z * cos };
}
function toLocal(pose, point) {
  const [sin, cos] = [Math.sin(pose.heading), Math.cos(pose.heading)];
  const [x, z] = [point.x - pose.x, point.z - pose.z];
  return { x: x * cos - z * sin, y: point.y, z: x * sin + z * cos };
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).visibility ??= {}).geometry = own.exports;
})();
