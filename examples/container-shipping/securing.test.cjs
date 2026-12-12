"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { plan } = require("../../src/kakudo/js/shipping/securing.js");
const grouped = require("../../src/kakudo/js/shipping/group-securing.js");
const { normalize, sample } = require("./scenario.js");

const type = normalize(sample("individual")).containers[0];
const cargo = [
  { x: 410, y: 410, z: 0, length: 800, width: 600, height: 580, grossGrams: 200000, support: null },
  { x: 460, y: 490, z: 580, length: 650, width: 480, height: 180, grossGrams: 50000, support: 0 },
];
const weightKn = 0.25 * 9.81;

test("each horizontal direction has a positioned stop and the stack has distinct vertical ties", () => {
  const result = plan(type, cargo, [], "sea", "C");
  assert.equal(result.status, "calculated");
  assert.deepEqual(result.directions.map(({ horizontalKn }) => horizontalKn), Array(4).fill(weightKn * 0.8));
  assert.deepEqual(result.blocks.map(({ direction }) => direction), ["奥", "扉", "左", "右"]);
  assert.ok(result.belts.length >= 2);
  const { x, y, length, width } = cargo[0];
  const contacts = result.blocks.map((block) => [
    block.x + block.length === x, block.x === x + length,
    block.y + block.width === y, block.y === y + width,
  ].filter(Boolean).length);
  assert.deepEqual(contacts, [1, 1, 1, 1]);
  assert.ok(result.blocks.every(({ capacityKn, loadKn }) => loadKn <= capacityKn));
  const anchors = [...result.blocks, ...result.belts].map(({ anchor }) => `${anchor.x},${anchor.y}`);
  assert.equal(new Set(anchors).size, anchors.length);
  assert.ok(result.belts.every(({ anchor, lug, lengthMm }) =>
    anchor.x === lug.x && anchor.y === lug.y && lug.z - anchor.z === lengthMm));
});

test("sea area changes holding force and rail includes the short impact case", () => {
  const mildSea = plan(type, cargo, [], "sea", "A");
  const rail = plan(type, cargo, [], "rail");
  assert.equal(mildSea.directions[2].horizontalKn, weightKn * 0.5);
  assert.equal(rail.directions[0].horizontalKn, weightKn);
});

test("a force or anchor deficit never becomes a calculated plan", () => {
  for (const [change, expected] of [
    [{ blockKn: 0.01 }, /当て木/], [{ beltKn: 0.001 }, /ベルト/],
    [{ deckHorizontalKn: 0.01 }, /固定床/], [{ reserveGrams: 1 }, /重量予約/],
  ]) {
    const outcome = plan({ ...type, restraint: { ...type.restraint, ...change } }, cargo, [], "sea", "C");
    assert.equal(outcome.status, "insufficient");
    assert.match(outcome.issues.join(" "), expected);
    assert.deepEqual(outcome.blocks, []);
    assert.deepEqual(outcome.belts, []);
  }
  assert.equal(plan({ ...type, restraint: null }, cargo, [], "sea", "C").status, "unconfigured");
});

test("the parts of a tie must fit around the cargo and clear registered material", () => {
  const baseline = plan(type, cargo, [], "sea", "C");
  const [block] = baseline.blocks;
  const obstruction = { ...block };
  const result = plan(type, cargo, [obstruction], "sea", "C");
  assert.equal(result.status, "insufficient");
  assert.match(result.issues.join(" "), /固定具の位置/);
});

const ringType = normalize(sample()).containers[0];
const [bay] = grouped.areas(ringType);
const bayCenter = { x: bay.x + bay.length / 2, y: bay.y + bay.width / 2 };
const unitCargo = [-950, 50].map((offset) => ({
  bay: bay.bay, x: bayCenter.x + offset, y: bayCenter.y - 300, z: ringType.restraint.baseMm,
  length: 900, width: 600, height: 760, support: null, grossGrams: 1950000,
}));

test("one unit shares the minimum number of top-over belts on measured pairs of floor rings", () => {
  const exportPlan = grouped.plan(ringType, unitCargo, "sea", "C");
  const railPlan = grouped.plan(ringType, unitCargo, "rail");
  assert.equal(exportPlan.status, "calculated");
  assert.equal(railPlan.status, "calculated");
  assert.equal(exportPlan.blocks.length, 0);
  assert.equal(exportPlan.belts.length, 2);
  assert.equal(railPlan.belts.length, 4);
  assert.equal(railPlan.limiting.transport, "鉄道（短時間衝撃）");
  const [group] = railPlan.groups;
  assert.equal(group.packages, 2);
  assert.equal(group.stacks, 2);
  assert.equal(railPlan.grams, group.kit.grams + ringType.restraint.beltGrams * 4);
  assert.ok(group.limiting.holdingKn >= group.limiting.demandKn);
  assert.ok(group.compressionKn <= ringType.restraint.capKn);
  assert.equal(new Set(railPlan.belts.map(({ anchor }) => anchor.x)).size, railPlan.belts.length);
  for (const belt of railPlan.belts) {
    assert.ok(ringType.restraint.anchorXsMm.includes(belt.anchor.x));
    assert.equal(belt.anchor.y, ringType.restraint.anchorInsetMm);
    assert.equal(belt.farAnchor.y, ringType.width - ringType.restraint.anchorInsetMm);
    assert.equal(belt.lug.z, group.top);
    assert.equal(belt.farLug.z, group.top);
    assert.equal(belt.points.length, 4);
  }
  assert.equal(group.kit.posts.length, 4);
  assert.ok(group.kit.posts.every(({ z, height }) => z === group.kit.height && z + height === group.cap.z));
  assert.equal(group.cap.z - unitCargo[0].z - unitCargo[0].height, ringType.restraint.capGapMm);
});

test("unsafe friction, unitization, top load and equipment constraints leave the load unresolved", () => {
  for (const [change, expected] of [
    [{ friction: 0.18 }, /摩擦/], [{ unitKn: 5 }, /内部固定/], [{ capKn: 8 }, /天板/],
    [{ anchorKn: 3 }, /床リング/], [{ beltLengthMm: 1200 }, /ベルト長さ/],
    [{ sideRailKn: 9 }, /側面レール/], [{ reserveGrams: 1 }, /重量予約/], [{ unitGrams: 4000000 }, /質量/],
  ]) {
    const result = grouped.plan({ ...ringType, restraint: { ...ringType.restraint, ...change } }, unitCargo, "sea", "C");
    assert.equal(result.status, "insufficient");
    assert.match(result.issues.join(" "), expected);
    assert.deepEqual(result.belts, []);
    assert.deepEqual(result.groups, []);
  }
});

test("a rail load cannot use a belt blocked by an obstruction or a package outside its unit", () => {
  const [x] = ringType.restraint.anchorXsMm;
  const obstruction = { x: x - 30, y: 0, z: 0, length: 60, width: 30, height: 150 };
  const blocked = grouped.plan({ ...ringType, materials: [obstruction] }, unitCargo, "rail");
  assert.equal(blocked.status, "insufficient");
  const outside = grouped.plan(ringType, [{ ...unitCargo[0], x: bay.x + ringType.restraint.postMm - 1 }, unitCargo[1]], "sea", "C");
  assert.equal(outside.status, "insufficient");
  assert.match(outside.issues[0], /区画外/);
  const input = sample();
  input.containers[0].restraint.anchorXsMm[0] = input.containers[0].restraint.anchorXsMm[1];
  assert.throws(() => normalize(input), /床リング位置/);
});
