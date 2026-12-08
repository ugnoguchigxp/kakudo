"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { measurePath, positionAt, createJourney, stateAt } = require("./map.js");

require("./map-data.js");
require("./nationwide-roads.js");
const { japan, routes } = globalThis.KakudoLogisticsMapData;

const time = (value) => `2026-12-08T${value}:00+09:00`;
const event = (kind, site, start, end) => ({ kind, site, start: time(start), end: time(end) });
const trip = { origin: "A", destination: "B", vehicle: "V01", route: "A-B",
  line_supply: time("11:15"), received: time("11:00"), pickup_at: time("11:00"), empty_received: time("12:30"),
  delivered: [{ quantity: 80 }], empties: [{ boxes: 8 }],
  events: [event("inspection", "A", "08:50", "09:00"), event("load", "A", "09:00", "09:30"),
    event("drive", "A", "09:30", "10:30"), event("receive", "B", "10:30", "11:00"),
    event("pickup", "B", "11:00", "11:15"), event("drive", "B", "11:15", "12:15"),
    event("return", "A", "12:15", "12:30"), event("inspection", "A", "12:30", "12:40")] };
const stocks = [{ site: "A", initial: 0, history: [{ at: time("12:30"), balance: 8 }] },
  { site: "B", initial: 8, history: [{ at: time("11:00"), balance: 0 }] }];

test("移動距離に応じて線上を補間し、往復の端点を保つ", () => {
  const line = measurePath([[0, 0], [1, 0], [10, 0]]);
  assert.deepEqual(positionAt(line, 0), [0, 0]);
  assert.deepEqual(positionAt(line, 0.5), [5, 0]);
  assert.deepEqual(positionAt(line, 1), [10, 0]);
  assert.ok(routes["A-B"].points.length > 100);
});

test("荷役中は拠点に停車し、往路と復路で同じ道路線を逆にたどる", () => {
  const road = routes["A-B"];
  const replay = createJourney(trip, stocks, road);
  const at = (value) => stateAt(replay, Date.parse(time(value)));
  assert.deepEqual(at("09:20").point, road.points[0]);
  assert.deepEqual(at("09:30").load, { kind: "parts", quantity: 80 });
  assert.deepEqual(at("10:00").point, at("11:45").point);
  assert.equal(at("10:00").forward, true);
  assert.equal(at("11:45").forward, false);
  assert.deepEqual(at("10:30").point, road.points.at(-1));
  assert.deepEqual(at("12:15").point, road.points[0]);
  assert.equal(at("12:40").event, undefined);
});

test("回収時は納入先から引き、帰着側の受入完了で空箱を加える", () => {
  const replay = createJourney(trip, stocks, routes["A-B"]);
  const at = (value) => stateAt(replay, Date.parse(time(value)));
  assert.deepEqual(at("10:59").inventory, [0, 8]);
  assert.deepEqual(at("11:00").inventory, [0, 0]);
  assert.deepEqual(at("11:00").load, { kind: "boxes", quantity: 8 });
  assert.equal(at("11:14").supplied, false);
  assert.equal(at("11:15").supplied, true);
  assert.deepEqual(at("12:29").inventory, [0, 0]);
  assert.deepEqual(at("12:30").inventory, [8, 0]);
  assert.equal(at("12:30").returned, true);
  assert.equal(at("12:30").load, null);
  assert.equal(createJourney(trip, stocks), null);
  assert.equal(createJourney(null, stocks, routes["A-B"]), null);
});

test("広域地図は本州・四国・九州と橋を経由する道路を表示する", () => {
  const roads = globalThis.KakudoNationwideRoads;
  const coordinates = japan.flat(2);
  assert.ok(coordinates.every(([, latitude]) => 30 <= latitude && latitude < 41.6));
  assert.ok(coordinates.some(([, latitude]) => latitude > 41.4), "本州北端");
  assert.ok(coordinates.some(([longitude, latitude]) => longitude > 133 && 32.7 < latitude && latitude < 34.4), "四国");
  assert.ok(coordinates.some(([, latitude]) => latitude < 31.2), "九州南部");
  assert.equal(Object.keys(roads).length, 19);
  assert.ok(roads["AOMORI-MORIOKA"].points.some(([, latitude]) => latitude > 40.7));
  assert.ok(roads["KUMAMOTO-KAGOSHIMA"].points.some(([, latitude]) => latitude < 31.7));
  assert.ok(roads["OKAYAMA-TAKAMATSU"].points.some(([x, y]) => 133.78 < x && x < 133.85 && 34.37 < y && y < 34.43));
  assert.ok(roads["SHIMONOSEKI-FUKUOKA"].points.some(([x, y]) => 130.94 < x && x < 131 && 33.95 < y && y < 33.98));
  assert.ok(Object.values(roads).every(({ points }) => points.length > 20));
});
