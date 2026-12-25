"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { blocks, box, toLocal, toWorld } = require("../../src/kakudo/js/visibility/geometry.js");
const { ASSUMED, CATALOG, DEFAULT_VEHICLE, eyePoints, loadBoxes, requiredAisle, vehicleParts } = require("../../src/kakudo/js/visibility/vehicle.js");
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
const rackPost = box([-.04, .04], [0, 4], [5, 5.07]);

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
  // いちばん外の目からの線は、柱の奥の面で左右0.2×(1−5.07/z)を通る。これが柱の端0.04になるz=6.3375が境目。
  { name: "12 棚の柱のすぐ後ろ", observer: view({ racks: [rackPost] }), at: point(0, 0, 6.3), clear: 0 },
  { name: "12 棚の柱から離れた床", observer: view({ racks: [rackPost] }), at: point(0, 0, 6.4), clear: 2 },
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

test("棚の荷が高いと奥の人が隠れ、低いとほとんどの場所で一部が見えるが、柱の陰は残る", () => {
  const share = (rackLoads, withPosts = true) => {
    const site = createSite({ aisleWidth: 3.5, rackLoads });
    const observer = createObserver(site, roadPose(site, 7.5), DEFAULT_VEHICLE);
    const posts = new Set(site.racks.flatMap(rack => rack.posts));
    const obstacles = observer.obstacles.map(({ bounds, boxes }) => ({ bounds, boxes: boxes.filter(item => !posts.has(item)) }));
    const seen = withPosts ? observer : { ...observer, obstacles };
    const { columns, rows } = floorView(site, observer, 0);
    let hidden = 0;
    let open = 0;
    for (let index = 0; index < columns * rows; index += 7) {
      const place = snapToCell(site, cellCenter(site, index % columns, Math.floor(index / columns)));
      if (!place) continue;
      open += 1;
      hidden += Number(personView(seen, place).state === "hidden");
    }
    return hidden / open;
  };
  assert.ok(share("high") > .6);
  for (const rackLoads of ["low", "none"]) {
    // 柱を外すとほぼ0になるので、残る陰は柱が重なってできたもの。
    assert.ok(share(rackLoads, false) < .005, rackLoads);
    const withPosts = share(rackLoads);
    assert.ok(withPosts > .05 && withPosts < .2, rackLoads + " " + withPosts);
  }
});

test("棚は柱、荷、梁が外形に収まり、荷は柱の間に立つ", () => {
  for (const rackLoads of ["high", "low", "none"]) {
    const { racks } = createSite({ aisleWidth: 3.5, rackLoads });
    for (const { bounds, loads, beams, posts } of racks) {
      assert.ok(Math.abs(bounds.max.z - bounds.min.z - 8.06) < 1e-9);
      assert.equal(posts.length, 14);
      // 外形で先に外すので、はみ出した物は遮らないことになってしまう。
      for (const { min, max } of [...loads.flatMap(loadBoxes), ...beams, ...posts]) {
        for (const axis of ["x", "y", "z"]) assert.ok(min[axis] >= bounds.min[axis] - 1e-9 && max[axis] <= bounds.max[axis] + 1e-9, rackLoads);
      }
      for (const { pallet: load } of loads) {
        const apart = posts.every(post => load.min.z >= post.max.z || load.max.z <= post.min.z);
        assert.ok(apart, rackLoads);
        const middle = (load.min.z + load.max.z) / 2 - bounds.min.z;
        const bay = Math.round((middle - .705) / 1.33);
        assert.ok(Math.abs(middle - .705 - 1.33 * bay) < 1e-9);
      }
    }
  }
});

test("車の箱は、モデルを測って決めた寸法のまま変わっていない", () => {
  // 名前、左右、高さ、前後。左右に2つある物は、左（+x）だけを書く。前の柱は後ろへ、後ろの柱は前へ傾く。
  const pairs = [
    ["body", .393, .455, .78, 1.0675, .54975, .617],
    ["body", .393, .455, 1.0675, 1.355, .49725, .565],
    ["body", .393, .455, 1.355, 1.6425, .44475, .513],
    ["body", .393, .455, 1.6425, 1.93, .39225, .461],
    ["body", .393, .455, .92, 1.425, -.62425, -.55525],
    ["body", .393, .455, 1.425, 1.93, -.59275, -.52375],
    ["mast", .168, .352, .08, 1.97, .71, .85],
    ["forks", .404, .436, .395, 1.135, .86, .893],
    ["forks", .19, .29, .215, .25, .9375, 1.8575],
  ];
  const single = [
    ["body", -.5375, .5375, .08, .6, -.9375, .72],
    ["body", -.5375, .5375, .6, .91, -.9375, -.5],
    ["body", -.4, .4, .6, .85, -.5, -.05],
    ["body", -.4, .4, .6, 1, .45, .65],
    ["body", -.5, .5, 1.93, 1.98, -.62, .47],
    ["mast", -.352, .352, 1.87, 1.96, .694, .774],
    ["forks", -.436, .436, 1.105, 1.135, .86, .893],
    ["forks", -.436, .436, .395, .665, .86, .9375],
  ];
  const text = ([name, ...values]) => name + " " + values.map(value => value.toFixed(5)).join(" ");
  const expected = [...single, ...pairs, ...pairs.map(([name, low, high, ...rest]) => [name, -high, -low, ...rest])];
  const actual = vehicleParts({ loadHeight: null }).map(({ name, box: { min, max } }) => [name, min.x, max.x, min.y, max.y, min.z, max.z]);
  assert.deepEqual(actual.map(text).sort(), expected.map(text).sort());
});

test("積荷はパレットと荷に分かれ、フォークはパレットの穴の高さに入る", () => {
  const boxes = (name, loadHeight) => vehicleParts({ loadHeight }).filter(part => part.name === name).map(part => part.box);
  const [goods, pallet] = boxes("load", 1.1);
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " / " + expected);
  close(pallet.min.y, .15);
  close(pallet.max.y, .294);
  close(goods.min.y, pallet.max.y);
  close(goods.max.y, 1.25);
  close(goods.max.x, .525);
  close(goods.min.z, pallet.min.z + .025);
  const tines = boxes("forks", 1.1).filter(({ max }) => max.z > 1);
  assert.equal(tines.length, 2);
  for (const { min, max } of tines) {
    close(min.y, .215);
    assert.ok(min.y > pallet.min.y && max.y < pallet.max.y);
  }
  // パレットより低い荷は、裏返った箱を作らずにパレットだけにする。
  assert.equal(boxes("load", .1).length, 1);
  close(boxes("load", .1)[0].max.y, .25);
});

test("埋め込んだ3Dモデルは、記録したSHA-256のGLBと一致する", () => {
  const expected = {
    forklift: "82dcd6361f18b0512c9a02efa15f4e3b5f233aa2e71d4d4081e77fd1fdfd5a64",
    pallet: "1ea190d5eb0413d77c982a91accb2a0fae5642713eac6aa61d922eb0fa396c2c",
    rack: "0dadd0e87ba81e749433595d3ff53bfd1fe15907762aea5bb65465a34dfc77cf",
  };
  for (const [name, sha256] of Object.entries(expected)) {
    const source = readFileSync(join(__dirname, name + "-model.js"), "utf8");
    const context = {};
    runInNewContext(source, context);
    const model = context.ForkliftModels[name];
    const bytes = Buffer.from(model.base64, "base64");
    assert.equal(bytes.toString("latin1", 0, 4), "glTF");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    assert.equal(model.sha256, sha256);
    const header = source.slice(0, source.indexOf("*/"));
    for (const text of [sha256, model.commit, "MIT License", "Copyright (c) 2026"]) assert.ok(header.includes(text), name + " " + text);
  }
});

test("使えない値は理由を付けて断る", () => {
  assert.throws(() => createSite({ aisleWidth: 1, rackLoads: "high" }), /通路の幅/);
  assert.throws(() => createSite({ aisleWidth: NaN, rackLoads: "high" }), /通路の幅/);
  assert.throws(() => createSite({ aisleWidth: 3.5, rackLoads: "toString" }), /棚の荷/);
  assert.throws(() => vehicleParts({ loadHeight: 0 }), /積荷の高さ/);
  assert.throws(() => eyePoints({ seatHeight: NaN, eyeSpacing: .1 }), /座席の高さ/);
  assert.throws(() => eyePoints({ seatHeight: 1, eyeSpacing: -1 }), /目の間隔/);
});
