// Generated from src/kakudo/ts/visibility/sight.ts. Do not edit.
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

// src/kakudo/ts/visibility/sight.ts
var exports_sight = {};
__export(exports_sight, {
  CELL: () => CELL,
  FLOOR: () => FLOOR,
  HEIGHTS: () => HEIGHTS,
  cellCenter: () => cellCenter,
  clearEyes: () => clearEyes,
  createObserver: () => createObserver,
  floorGrid: () => floorGrid,
  floorView: () => floorView,
  isVisible: () => isVisible,
  personView: () => personView,
  snapToCell: () => snapToCell
});
module.exports = __toCommonJS(exports_sight);
var import_geometry = require("kakudo:visibility/geometry");
var import_vehicle = require("kakudo:visibility/vehicle");
var CELL = 0.25;
var HEIGHTS = [0, 0.9, 1.5];
function createObserver(site, pose, vehicle) {
  return {
    pose,
    eyes: import_vehicle.eyePoints(vehicle),
    parts: import_vehicle.vehicleParts(vehicle).map((part) => part.box),
    obstacles: site.racks.map(({ bounds, loads, beams, posts }) => ({
      bounds,
      boxes: [...loads.flatMap(import_vehicle.loadBoxes), ...beams, ...posts]
    }))
  };
}
function findBlocker({ parts, obstacles }, eye, worldEye, local, point) {
  for (const shape of parts)
    if (import_geometry.blocks(shape, eye, local))
      return { shape, onVehicle: true };
  for (const { bounds, boxes } of obstacles) {
    if (!import_geometry.blocks(bounds, worldEye, point))
      continue;
    for (const shape of boxes)
      if (import_geometry.blocks(shape, worldEye, point))
        return { shape, onVehicle: false };
  }
  return null;
}
function sightLines(observer) {
  const { pose, eyes } = observer;
  return eyes.map((eye) => {
    const worldEye = import_geometry.toWorld(pose, eye);
    let last = null;
    return (point) => {
      const local = import_geometry.toLocal(pose, point);
      if (last && (last.onVehicle ? import_geometry.blocks(last.shape, eye, local) : import_geometry.blocks(last.shape, worldEye, point)))
        return false;
      const found = findBlocker(observer, eye, worldEye, local, point);
      if (found)
        last = found;
      return !found;
    };
  });
}
function clearEyes(observer, point) {
  return sightLines(observer).filter((isClear) => isClear(point)).length;
}
function isVisible(observer, point) {
  return sightLines(observer).some((isClear) => isClear(point));
}
function floorGrid(site) {
  return { columns: Math.floor(site.width / CELL + 1e-9), rows: Math.floor(site.length / CELL + 1e-9) };
}
function cellCenter(site, column, row) {
  return { x: -site.width / 2 + (column + 0.5) * CELL, z: -site.length / 2 + (row + 0.5) * CELL };
}
function insideRack(site, { x, z }) {
  return site.racks.some(({ bounds: { min, max } }) => x > min.x && x < max.x && z > min.z && z < max.z);
}
function snapToCell(site, { x, z }) {
  const { columns, rows } = floorGrid(site);
  const column = Math.floor((x + site.width / 2) / CELL);
  const row = Math.floor((z + site.length / 2) / CELL);
  if (!(column >= 0 && column < columns && row >= 0 && row < rows))
    return null;
  const center = cellCenter(site, column, row);
  return insideRack(site, center) ? null : center;
}
var FLOOR = { rack: 0, visible: 1, hidden: 2 };
function floorView(site, observer, height) {
  const { columns, rows } = floorGrid(site);
  const cells = new Uint8Array(columns * rows);
  const lines = sightLines(observer);
  let open = 0;
  let hidden = 0;
  for (let row = 0;row < rows; row += 1) {
    for (let column = 0;column < columns; column += 1) {
      const place = cellCenter(site, column, row);
      if (insideRack(site, place))
        continue;
      open += 1;
      const point = { ...place, y: height };
      const visible = lines.some((isClear) => isClear(point));
      if (!visible)
        hidden += 1;
      cells[row * columns + column] = visible ? FLOOR.visible : FLOOR.hidden;
    }
  }
  return { columns, rows, height, cells, hiddenShare: open ? hidden / open : 0 };
}
function personView(observer, { x, z }) {
  const visible = HEIGHTS.map((y) => isVisible(observer, { x, y, z }));
  const count = visible.filter(Boolean).length;
  return { visible, state: count === HEIGHTS.length ? "visible" : count ? "partly" : "hidden" };
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).visibility ??= {}).sight = own.exports;
})();
