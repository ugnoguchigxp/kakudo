// Generated from src/kakudo/ts/visibility/vehicle.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
    "kakudo:visibility/geometry": () => local ? require("./geometry.js") : globalThis.Kakudo.visibility.geometry,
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

// src/kakudo/ts/visibility/vehicle.ts
var exports_vehicle = {};
__export(exports_vehicle, {
  ASSUMED: () => ASSUMED,
  CATALOG: () => CATALOG,
  DEFAULT_VEHICLE: () => DEFAULT_VEHICLE,
  FORK_RAISE: () => FORK_RAISE,
  FRONT_AXLE: () => FRONT_AXLE,
  REAR_AXLE: () => REAR_AXLE,
  STEER_WHEEL: () => STEER_WHEEL,
  carriedLoad: () => carriedLoad,
  eyePoints: () => eyePoints,
  loadBoxes: () => loadBoxes,
  palletLoad: () => palletLoad,
  requiredAisle: () => requiredAisle,
  vehicleParts: () => vehicleParts
});
module.exports = __toCommonJS(exports_vehicle);
var import_geometry = require("kakudo:visibility/geometry");
var CATALOG = {
  length: 2.795,
  bodyLength: 1.875,
  width: 1.075,
  wheelbase: 1.31,
  frontOverhang: 0.35,
  turningRadius: 1.515,
  mastHeight: 1.97,
  guardHeight: 1.98,
  forkLength: 0.92,
  forkWidth: 0.1,
  forkThickness: 0.035
};
var ASSUMED = {
  seatToEye: 0.6875,
  eyeBehindCenter: 0.3,
  seatHeight: 0.95,
  eyeSpacing: 0.075,
  liftHeight: 0.15,
  loadHeight: 1.1,
  pallet: 1.1,
  palletHeight: 0.144,
  goodsInset: 0.025,
  clearance: 0.2
};
var FORK_RAISE = ASSUMED.liftHeight + 0.1 - CATALOG.forkThickness;
var FRONT_AXLE = CATALOG.bodyLength / 2 - CATALOG.frontOverhang;
var REAR_AXLE = FRONT_AXLE - CATALOG.wheelbase;
var DEFAULT_VEHICLE = {
  seatHeight: ASSUMED.seatHeight,
  eyeSpacing: ASSUMED.eyeSpacing,
  loadHeight: ASSUMED.loadHeight
};
function positive(value, label) {
  if (!Number.isFinite(value) || value <= 0)
    throw new RangeError(label + "は正の数値で指定してください。");
  return value;
}
function eyePoints({ seatHeight, eyeSpacing }) {
  const y = positive(seatHeight, "座席の高さ") + ASSUMED.seatToEye;
  const spacing = positive(eyeSpacing, "目の間隔");
  return [-2, -1, 0, 1, 2].map((step) => ({ x: step * spacing, y, z: -ASSUMED.eyeBehindCenter }));
}
var mirrored = (low, high, y, z) => [
  import_geometry.box([low, high], y, z),
  import_geometry.box([-high, -low], y, z)
];
function leaning(x, y, bottom, top, steps) {
  const height = (y[1] - y[0]) / steps;
  return Array.from({ length: steps }, (_, step) => {
    const share = (step + 0.5) / steps;
    const at = (low, high) => low + (high - low) * share;
    const base = y[0] + step * height;
    return mirrored(x[0], x[1], [base, base + height], [at(bottom[0], top[0]), at(bottom[1], top[1])]);
  }).flat();
}
function loadBoxes({ pallet, goods }) {
  return goods ? [goods, pallet] : [pallet];
}
function palletLoad(x, base, height, z) {
  const { palletHeight, goodsInset } = ASSUMED;
  const pallet = import_geometry.box(x, [base, base + Math.min(height, palletHeight)], z);
  if (height <= palletHeight)
    return { pallet, goods: null };
  const inside = ([low, high]) => [
    low + goodsInset,
    high - goodsInset
  ];
  return { pallet, goods: import_geometry.box(inside(x), [base + palletHeight, base + height], inside(z)) };
}
function carriedLoad({ loadHeight }) {
  if (loadHeight === null)
    return null;
  const front = CATALOG.bodyLength / 2;
  const side = ASSUMED.pallet / 2;
  return palletLoad([-side, side], ASSUMED.liftHeight, positive(loadHeight, "積荷の高さ"), [
    front,
    front + ASSUMED.pallet
  ]);
}
function vehicleParts(settings) {
  const load = carriedLoad(settings);
  const half = CATALOG.width / 2;
  const [back, front] = [-CATALOG.bodyLength / 2, CATALOG.bodyLength / 2];
  const { mastHeight, guardHeight, forkLength, forkWidth, forkThickness } = CATALOG;
  const raise = FORK_RAISE;
  const roof = guardHeight - 0.05;
  const parts = {
    body: [
      import_geometry.box([-half, half], [0.08, 0.6], [back, 0.72]),
      import_geometry.box([-half, half], [0.6, 0.91], [back, -0.5]),
      import_geometry.box([-0.4, 0.4], [0.6, 0.85], [-0.5, -0.05]),
      import_geometry.box([-0.4, 0.4], [0.6, 1], [0.45, 0.65]),
      ...leaning([0.393, 0.455], [0.78, roof], [0.576, 0.643], [0.366, 0.435], 4),
      ...leaning([0.393, 0.455], [0.92, roof], [-0.64, -0.571], [-0.577, -0.508], 2),
      import_geometry.box([-0.5, 0.5], [roof, guardHeight], [-0.62, 0.47])
    ],
    mast: [
      ...mirrored(0.168, 0.352, [0.08, mastHeight], [0.71, 0.85]),
      import_geometry.box([-0.352, 0.352], [1.87, 1.96], [0.694, 0.774])
    ],
    forks: [
      ...mirrored(0.404, 0.436, [raise + 0.18, raise + 0.92], [0.86, 0.893]),
      import_geometry.box([-0.436, 0.436], [raise + 0.89, raise + 0.92], [0.86, 0.893]),
      import_geometry.box([-0.436, 0.436], [raise + 0.18, raise + 0.45], [0.86, front]),
      ...mirrored(0.19, 0.19 + forkWidth, [raise, raise + forkThickness], [front, front + forkLength])
    ],
    load: load ? loadBoxes(load) : []
  };
  const named = (name) => parts[name].map((shape) => ({ name, box: shape }));
  return [...named("body"), ...named("mast"), ...named("forks"), ...named("load")];
}
var STEER_WHEEL = import_geometry.box([-0.16, 0.16], [0, 0.4], [REAR_AXLE - 0.2, REAR_AXLE + 0.2]);
function requiredAisle(palletLength = ASSUMED.pallet, palletWidth = ASSUMED.pallet, clearance = ASSUMED.clearance) {
  const reach = Math.hypot(CATALOG.frontOverhang + palletLength, palletWidth / 2);
  return Math.floor((CATALOG.turningRadius + reach + clearance) * 1000 + 0.000001) / 1000;
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).visibility ??= {}).vehicle = own.exports;
})();
