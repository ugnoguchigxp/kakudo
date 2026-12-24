"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { blocks, box, toLocal, toWorld } = require("../../src/kakudo/js/visibility/geometry.js");
const { ASSUMED, CATALOG, DEFAULT_VEHICLE, eyePoints, requiredAisle, vehicleParts } = require("../../src/kakudo/js/visibility/vehicle.js");
const { DEFAULT_SITE, createSite, roadPose } = require("../../src/kakudo/js/visibility/site.js");
const {
  CELL, FLOOR, HEIGHTS, cellCenter, clearEyes, createObserver, floorView, isVisible, personView, snapToCell,
} = require("../../src/kakudo/js/visibility/sight.js");

// 手計算の配置は、目の高さ1.6 m、左右に0.1 m間隔の5点。座標は（左右、高さ、前後）。
const point = (x, y, z) => ({ x, y, z });
const eyes = [-.2, -.1, 0, .1, .2].map(x => point(x, 1.6, 0));
const ahead = { x: 0, z: 0, heading: 0 };
const outlined = boxes => boxes.map(item => ({ bounds: item, boxes: [item] }));
const view = ({ parts = [], racks = [], pose = ahead, from = eyes }) => ({ pose, eyes: from, parts, obstacles: outlined(racks) });
const load = box([-1, 1], [0, 1.2], [3, 4]);
const post = box([-.04, .04], [0, 2], [.8, .96]);
const carried = box([-.55, .55], [.15, 1.25], [.94, 2.04]);

const cases = [
  { name: "1 遮る物がない床", observer: view({}), at: point(0, 0, 8), clear: 5 },
  { name: "2 荷の後ろの床", observer: view({ racks: [load] }), at: point(0, 0, 8), clear: 0 },
  { name: "3 荷の後ろの高さ1.5 m", observer: view({ racks: [load] }), at: point(0, 1.5, 8), clear: 5 },
  { name: "4 影の端16 mの手前", observer: view({ racks: [load] }), at: point(0, 0, 15.9), clear: 0 },
  { name: "4 影の端16 mの先", observer: view({ racks: [load] }), at: point(0, 0, 16.1), clear: 5 },
  { name: "5 柱と中央の目だけ", observer: view({ parts: [post], from: [eyes[2]] }), at: point(0, 0, 4), clear: 0 },
  { name: "5 柱と5点の目", observer: view({ parts: [post] }), at: point(0, 0, 4), clear: 4 },
  {
    name: "6 2本の柱の間", at: point(0, 0, 4), clear: 5,
    observer: view({ parts: [box([-.34, -.26], [0, 2], [.8, .96]), box([.26, .34], [0, 2], [.8, .96])] }),
  },
  { name: "7 積荷の先6 mの床", observer: view({ parts: [carried] }), at: point(0, 0, 6), clear: 0 },
  { name: "7 積荷の先10 mの床", observer: view({ parts: [carried] }), at: point(0, 0, 10), clear: 5 },
  { name: "8 目より高い積荷の先の床", observer: view({ parts: [box([-.55, .55], [.15, 1.65], [.94, 2.04])] }), at: point(0, 0, 20), clear: 0 },
  { name: "8 目より高い積荷の先の高さ1.5 m", observer: view({ parts: [box([-.55, .55], [.15, 1.65], [.94, 2.04])] }), at: point(0, 1.5, 20), clear: 0 },
  { name: "9 棚の列の角の陰", observer: view({ racks: [box([2, 3], [0, 3], [2, 10])] }), at: point(4, 1.5, 4), clear: 0 },
  { name: "9 棚の列の手前", observer: view({ racks: [box([2, 3], [0, 3], [2, 10])] }), at: point(4, 1.5, 1), clear: 5 },
  { name: "10 左へ90度回した車の正面", observer: view({ parts: [carried], pose: { x: 0, z: 0, heading: Math.PI / 2 } }), at: point(6, 0, 0), clear: 0 },
  { name: "10 左へ90度回した車の横", observer: view({ parts: [carried], pose: { x: 0, z: 0, heading: Math.PI / 2 } }), at: point(0, 0, 6), clear: 5 },
  {
    name: "11 2段の荷のすき間1.20〜1.60", at: point(0, 1.5, 8), clear: 5,
    observer: view({ racks: [load, box([-1, 1], [1.6, 2.8], [3, 4])] }),
  },
  {
    name: "11 2段の荷のすき間1.57〜1.70", at: point(0, 1.5, 8), clear: 0,
    observer: view({ racks: [box([-1, 1], [0, 1.57], [3, 4]), box([-1, 1], [1.7, 2.8], [3, 4])] }),
  },
];

for (const { name, observer, at, clear } of cases) {
  test("手計算の配置 " + name, () => {
    assert.equal(clearEyes(observer, at), clear);
    assert.equal(isVisible(observer, at), clear > 0);
  });
}

test("直方体の面や辺に触れるだけの線は遮られない", () => {
  const cube = box([0, 1], [0, 1], [0, 1]);
  assert.equal(blocks(cube, point(-1, 1, .5), point(2, 1, .5)), false);
  assert.equal(blocks(cube, point(-1, .5, 0), point(2, .5, 0)), false);
  assert.equal(blocks(cube, point(0, 2, .5), point(2, 0, .5)), false);
  assert.equal(blocks(cube, point(-1, .5, .5), point(2, .5, .5)), true);
  assert.equal(blocks(cube, point(-1, .5, .5), point(0, .5, .5)), false);
  assert.equal(blocks(cube, point(.5, .5, .5), point(.5, 3, .5)), true);
});

test("車の座標と床の座標を行き来しても同じ点に戻り、左へ90度回すと正面が+xを向く", () => {
  const pose = { x: 3, z: -2, heading: Math.PI / 2 };
  const front = toWorld(pose, point(0, 1, 4));
  assert.ok(Math.abs(front.x - 7) < 1e-12 && Math.abs(front.z + 2) < 1e-12 && front.y === 1);
  const back = toLocal({ ...pose, heading: 1.1 }, toWorld({ ...pose, heading: 1.1 }, point(.4, .2, -.9)));
  for (const [axis, value] of Object.entries(point(.4, .2, -.9))) assert.ok(Math.abs(back[axis] - value) < 1e-12);
});

test("必要な通路幅はカタログの3.265 mになる", () => {
  assert.equal(requiredAisle(), 3.265);
  assert.ok(requiredAisle(1.1, 1.1, .3) > 3.265);
});

test("車の部品はカタログの外形に収まり、目は部品の中に入らない", () => {
  const parts = vehicleParts(DEFAULT_VEHICLE);
  const body = parts.filter(({ name }) => name !== "load" && name !== "forks").map(({ box: shape }) => shape);
  const range = axis => [Math.min(...body.map(({ min }) => min[axis])), Math.max(...body.map(({ max }) => max[axis]))];
  assert.deepEqual(range("x"), [-CATALOG.width / 2, CATALOG.width / 2]);
  assert.equal(range("y")[1], CATALOG.guardHeight);
  assert.ok(range("z")[0] === -CATALOG.bodyLength / 2 && range("z")[1] <= CATALOG.bodyLength / 2);
  const forks = parts.filter(({ name }) => name === "forks").map(({ box: shape }) => shape.max.z);
  assert.ok(Math.abs(Math.max(...forks) + CATALOG.bodyLength / 2 - CATALOG.length) < 1e-12);
  assert.deepEqual([...new Set(parts.map(({ name }) => name))], ["body", "mast", "forks", "load"]);
  assert.equal(vehicleParts({ loadHeight: null }).some(({ name }) => name === "load"), false);
  for (const seatHeight of [.8, .95, 1.1]) {
    for (const eye of eyePoints({ seatHeight, eyeSpacing: .2 })) {
      assert.equal(eye.y, seatHeight + ASSUMED.seatToEye);
      for (const { box: { min, max } } of parts) {
        const inside = ["x", "y", "z"].every(axis => eye[axis] > min[axis] && eye[axis] < max[axis]);
        assert.equal(inside, false);
      }
    }
  }
});

test("道は途切れず、車は棚に入らず、曲がるときの速さと後輪の向きが合う", () => {
  const site = createSite(DEFAULT_SITE);
  const step = .01;
  let previous = roadPose(site, 0);
  assert.deepEqual([previous.heading, previous.steer], [0, 0]);
  for (let distance = step; distance <= site.roadLength; distance += step) {
    const pose = roadPose(site, distance);
    assert.ok(Math.hypot(pose.x - previous.x, pose.z - previous.z) < step * 1.2, String(distance));
    assert.ok(Math.abs(pose.heading - previous.heading) < step, String(distance));
    const inRack = site.racks.some(({ bounds: { min, max } }) => pose.x > min.x && pose.x < max.x && pose.z > min.z && pose.z < max.z);
    assert.equal(inRack, false);
    // 左へ曲がる間は、後輪を右へ向ける。
    assert.equal(Math.sign(pose.heading - previous.heading + 0), Math.abs(pose.heading - previous.heading) < 1e-9 ? 0 : -Math.sign(pose.steer || previous.steer));
    previous = pose;
  }
  const end = roadPose(site, site.roadLength);
  assert.ok(Math.abs(end.heading) < 1e-12 && end.x > 0);
  assert.deepEqual(roadPose(site, 1e9), end);
  assert.deepEqual(roadPose(site, -1), roadPose(site, 0));
});

test("床の色は、升の中心に立つ歩行者の判定と全部の升で一致する", () => {
  const site = createSite({ aisleWidth: 3.5, rackLoads: "high" });
  const observer = createObserver(site, roadPose(site, 3), DEFAULT_VEHICLE);
  const floors = HEIGHTS.map(height => floorView(site, observer, height));
  const { columns, rows } = floors[0];
  const states = new Set();
  let compared = 0;
  // 全部は調べず、縦横の並びとずれる間隔で升を選ぶ。
  for (let index = 0; index < columns * rows; index += 7) {
    const place = cellCenter(site, index % columns, Math.floor(index / columns));
    const cells = floors.map(({ cells: values }) => values[index]);
    if (cells[0] === FLOOR.rack) {
      assert.equal(snapToCell(site, place), null);
      continue;
    }
    const person = personView(observer, place);
    assert.deepEqual(person.visible, cells.map(cell => cell === FLOOR.visible));
    states.add(person.state);
    compared += 1;
  }
  assert.ok(compared > 1000);
  assert.deepEqual([...states].sort(), ["hidden", "partly", "visible"]);
});

test("升への変換は中心を返し、床の外と棚の下はnullになる", () => {
  const site = createSite(DEFAULT_SITE);
  const place = snapToCell(site, { x: .1, z: .1 });
  assert.ok(Math.abs(place.x - .1) <= CELL / 2 && Math.abs(place.z - .1) <= CELL / 2);
  assert.deepEqual(snapToCell(site, place), place);
  assert.equal(snapToCell(site, { x: site.width, z: 0 }), null);
  assert.equal(snapToCell(site, { x: NaN, z: 0 }), null);
  const { min, max } = site.racks[0].bounds;
  assert.equal(snapToCell(site, { x: (min.x + max.x) / 2, z: (min.z + max.z) / 2 }), null);
});

test("棚の荷が高いと奥の人が隠れ、低いとすき間から一部が見える", () => {
  const share = rackLoads => {
    const site = createSite({ aisleWidth: 3.5, rackLoads });
    const observer = createObserver(site, roadPose(site, 0), DEFAULT_VEHICLE);
    let hidden = 0;
    let open = 0;
    for (let row = 0; row < 104; row += 4) {
      for (let column = 0; column < 87; column += 3) {
        const place = snapToCell(site, cellCenter(site, column, row));
        if (!place) continue;
        open += 1;
        hidden += Number(personView(observer, place).state === "hidden");
      }
    }
    return hidden / open;
  };
  assert.ok(share("high") > .4);
  assert.equal(share("low"), 0);
  assert.equal(share("none"), 0);
});

test("使えない値は理由を付けて断る", () => {
  assert.throws(() => createSite({ aisleWidth: 1, rackLoads: "high" }), /通路の幅/);
  assert.throws(() => createSite({ aisleWidth: NaN, rackLoads: "high" }), /通路の幅/);
  assert.throws(() => createSite({ aisleWidth: 3.5, rackLoads: "toString" }), /棚の荷/);
  assert.throws(() => vehicleParts({ loadHeight: 0 }), /積荷の高さ/);
  assert.throws(() => eyePoints({ seatHeight: NaN, eyeSpacing: .1 }), /座席の高さ/);
  assert.throws(() => eyePoints({ seatHeight: 1, eyeSpacing: -1 }), /目の間隔/);
});
