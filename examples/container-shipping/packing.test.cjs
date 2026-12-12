"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const packing = require("../../src/kakudo/js/shipping/packing.js");
const { packagedPart } = require("./scenario.js");

const type = {
  length: 1000, width: 1000, height: 1100, doorWidth: 1000, doorHeight: 1000,
  payloadGrams: 1_000_000, materials: [], materialGrams: 0,
};
const route = { slots: [1], loadGrams: 1_000_000 };

function part(id, unitKg, settings = {}) {
  return packagedPart({ id, name: id, length: 1000, width: 1000, height: 300,
    unitKg, unitsPerPack: 1, packageKg: 0, rotate: false, stack: 3,
    maxTopKg: 100, mixedStack: true, ...settings });
}

test("distinct locations on the same support share its load limit", () => {
  const base = part("base", 100, { maxTopKg: 70 });
  const top = part("top", 35, { width: 500, stack: 1 });
  const pool = packing.makePool([type], route, 0);
  const bin = packing.placePackage(pool, base, "F1", "large");
  assert.ok(packing.place(pool, top, "F2", "large"));
  assert.ok(packing.place(pool, top, "F3", "large"));
  const layout = packing.report(bin);
  assert.deepEqual(layout.placements.map(({ y, z, layer, support, loadAboveGrams }) => [y, z, layer, support, loadAboveGrams]),
    [[0, 0, 1, null, 70000], [0, 300, 2, 0, 0], [500, 300, 2, 0, 0]]);
  const parts = new Map([[base.id, base], [top.id, top]]);
  packing.inspect(type, layout, parts, assert, "test");
  const damaged = structuredClone(layout);
  damaged.placements[2].y += 1;
  assert.throws(() => packing.inspect(type, damaged, parts, assert, "test"), /内寸/);
  const narrower = part("base", 100, { maxTopKg: 69.999 });
  const limited = packing.makePool([type], route, 0);
  assert.ok(packing.place(limited, narrower, "F1", "large"));
  assert.ok(packing.place(limited, top, "F2", "large"));
  assert.equal(packing.place(limited, top, "F3", "large"), false);
});

test("a third layer transfers its mass to every supporting package", () => {
  const pool = packing.makePool([type], route, 0);
  const bin = packing.placePackage(pool, part("base", 100, { maxTopKg: 59.999 }), "F1", "large");
  assert.ok(packing.place(pool, part("middle", 40), "F2", "large"));
  assert.equal(packing.place(pool, part("top", 20), "F3", "large"), false);
  assert.equal(bin.placements[0].loadAboveGrams, 40000);
});

test("a heavy or floor-only package cannot be supported by a lighter package", () => {
  const pool = packing.makePool([type], route, 0);
  assert.ok(packing.place(pool, part("base", 40), "F1", "large"));
  assert.equal(packing.place(pool, part("heavy", 41), "F2", "large"), false);
  assert.equal(packing.place(pool, part("floorOnly", 10, { floorOnly: true }), "F2", "large"), false);
  assert.ok(packing.place(pool, part("lighter", 39), "F2", "large"));
});

test("a narrower package may be supported, and an overhang is rejected on validation", () => {
  const base = part("base", 100, { width: 900 });
  const top = part("top", 50, { width: 800 });
  const pool = packing.makePool([type], route, 0);
  const bin = packing.placePackage(pool, base, "F1", "large");
  assert.ok(packing.place(pool, top, "F2", "large"));
  const parts = new Map([[base.id, base], [top.id, top]]);
  const layout = packing.report(bin);
  layout.placements[1].y = 101;
  assert.throws(() => packing.inspect(type, layout, parts, assert, "test"), /支持面/);
});

test("removing unreceived freight leaves the surviving stack supported and recomputes its loads", () => {
  const base = part("base", 100);
  const middle = part("middle", 40);
  const top = part("top", 20);
  const pool = packing.makePool([type], route, 0);
  const bin = packing.placePackage(pool, base, "F1", "large");
  assert.ok(packing.place(pool, middle, "F2", "large"));
  assert.ok(packing.place(pool, top, "F3", "large"));
  const parts = new Map([[base.id, base], [top.id, top]]);
  const retained = packing.report(packing.retainLoad(bin, ({ partId }) => partId !== middle.id));
  assert.deepEqual(retained.placements.map(({ z, support, layer, loadAboveGrams }) => [z, support, layer, loadAboveGrams]),
    [[0, null, 1, 20000], [300, 0, 2, 0]]);
  packing.inspect(type, retained, parts, assert, "test");
  const onlyTop = packing.report(packing.retainLoad(bin, ({ partId }) => partId === top.id));
  assert.equal(onlyTop.placements[0].z, 0);
  assert.equal(onlyTop.placements[0].support, null);
  packing.inspect(type, onlyTop, parts, assert, "test");
  assert.equal(bin.placements[0].loadAboveGrams, 60000);
});

test("the load shifts toward the center up to an obstruction and reports the resulting gaps and contact", () => {
  const material = { x: 550, y: 0, z: 0, length: 100, width: 1000, height: 120, grams: 1000 };
  const obstructed = { ...type, materials: [material], materialGrams: material.grams };
  const cargo = part("cargo", 100, { length: 400 });
  const pool = packing.makePool([obstructed], route, 0);
  const bin = packing.placePackage(pool, cargo, "F1", "large");
  const original = packing.report(bin);
  assert.equal(original.center.x, 200);
  assert.equal(original.securingReview.contactingMaterials, 0);

  const balanced = packing.report(bin, true);
  assert.equal(balanced.center.x, 350);
  assert.equal(balanced.placements[0].x, 150);
  assert.deepEqual(balanced.securingReview, {
    status: "unconfigured", frontGapMm: 150, doorGapMm: 450,
    nearSideGapMm: 0, farSideGapMm: 0, contactingMaterials: 1,
  });
  const parts = new Map([[cargo.id, cargo]]);
  packing.inspect(obstructed, balanced, parts, assert, "test");
  balanced.securingReview.contactingMaterials = 0;
  assert.throws(() => packing.inspect(obstructed, balanced, parts, assert, "test"), /荷締め確認情報/);
});

test("cargo left near the door can also move back toward the center", () => {
  const cargo = part("cargo", 100, { length: 200, floorOnly: true });
  const pool = packing.makePool([type], route, 0);
  for (const factoryId of ["F1", "F2", "F3", "F4"]) assert.ok(packing.place(pool, cargo, factoryId, "large"));
  const retained = packing.retainLoad(pool.bins[0], ({ factoryId }) => factoryId === "F4");
  assert.equal(packing.report(retained).center.x, 700);
  assert.equal(packing.report(retained, true).center.x, 500);
});
