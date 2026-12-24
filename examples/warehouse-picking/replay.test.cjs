"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { PRESETS, createScenario } = require("./scenario.js");
const { simulate } = require("../../src/kakudo/js/warehouse/engine.js");
const { LAYOUT, mapScale, overlapSeconds, prepareReplay, sceneAt } = require("../../src/kakudo/js/warehouse/replay.js");

const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}

function replayOf(key, options, policy = "placement") {
  const scenario = createScenario(key, options);
  const result = simulate(scenario, policy);
  return { scenario, result, replay: freeze(prepareReplay(scenario, result)) };
}

test("縮尺が一定の地図だけが、1座標あたりのメートルを返す", () => {
  const scales = Object.fromEntries(Object.keys(PRESETS).map(key => [key, mapScale(createScenario(key).graph)]));
  assert.deepEqual(scales, { standard: 2, popular: 2, urgent: 2, delayed: 2, s07: null, twoShelves: null, traffic: null });
});

test("同じ時刻は、昇順、降順、順不同、1倍と60倍の刻みのどれでも同じ場面になる", () => {
  for (const [key, options] of [["standard", {}], ["standard", { robotCount: 12, avoidCongestion: false }], ["traffic", {}]]) {
    const { replay } = replayOf(key, options);
    const end = Math.min(600, replay.horizon);
    const direct = new Map();
    for (let time = 0; time <= end; time += 1) direct.set(time, JSON.stringify(sceneAt(replay, time)));
    for (let time = end; time >= 0; time -= 1) assert.equal(JSON.stringify(sceneAt(replay, time)), direct.get(time));
    for (let index = 0; index <= end; index += 1) {
      const time = (index * 389) % (end + 1);
      assert.equal(JSON.stringify(sceneAt(replay, time)), direct.get(time));
    }
    // 画面は毎秒60回描く。1倍は1/60秒ずつ、60倍は1秒ずつ進む。
    for (const step of [1 / 60, 1]) {
      for (let frame = 0; frame * step <= Math.min(60, end); frame += 1) {
        const time = frame * step;
        const scene = JSON.stringify(sceneAt(replay, time));
        if (Number.isInteger(time)) assert.equal(scene, direct.get(time));
      }
    }
  }
});

test("ロボットと棚は瞬間移動せず、毎秒3 m を超えない", () => {
  for (const options of [{}, { robotCount: 12 }, { avoidCongestion: false }]) {
    const { replay } = replayOf("standard", options);
    let previous = sceneAt(replay, 0);
    for (let step = 1; step <= replay.horizon * 10; step += 1) {
      const scene = sceneAt(replay, step / 10);
      for (const kind of ["robots", "shelves"]) {
        for (const [index, item] of scene[kind].entries()) {
          assert.ok(distance(item, previous[kind][index]) <= .3, item.id + " " + step / 10 + "秒");
        }
      }
      previous = scene;
    }
  }
});

test("走行の途中は計算上の点と一致し、棚はロボットと一緒に動く", () => {
  for (const avoidCongestion of [true, false]) {
    const { result, replay } = replayOf("standard", { avoidCongestion });
    let compared = 0;
    for (const trip of result.trips) {
      const robot = replay.robots.findIndex(({ id }) => id === trip.robotId);
      const shelf = replay.shelves.findIndex(({ id }) => id === trip.podId);
      for (const move of trip.moves) {
        // 出発と到着の近くだけ脇へ寄る。途中の交差点は、待たなければ計算どおりに通る。
        for (const point of move.path.slice(1, -1)) {
          const leg = move.legs?.find(({ to }) => to === point.node);
          const waits = move.waits.some(({ node }) => node === point.node);
          const time = leg ? leg.end : move.start + point.offset;
          if (waits || time > replay.horizon) continue;
          const scene = sceneAt(replay, time);
          assert.ok(distance(scene.robots[robot], replay.places[point.node]) < 1e-9);
          if (move.loaded) assert.ok(distance(scene.shelves[shelf], scene.robots[robot]) < 1e-9);
          compared += 1;
        }
      }
    }
    assert.ok(compared > 100);
  }
});

test("止まる場所は状態で決まり、4台ではどの棚も置き場でロボットに載る", () => {
  const { result, replay } = replayOf("standard");
  for (const shelf of replay.shelves) for (const { gap } of shelf.carries) assert.ok(Math.hypot(gap.x, gap.z) < 1e-9);
  const visits = result.trips.flatMap(trip => trip.visits.map(visit => ({ ...visit, trip })));
  const working = visits.find(visit => visit.end - visit.start >= 5 && visit.start === visit.arrive);
  const robot = sceneAt(replay, working.end - .5).robots.find(({ id }) => id === working.trip.robotId);
  assert.equal(robot.state, "work");
  assert.ok(distance(robot, replay.stations[working.station].work) < 1e-9);
  const queued = visits.find(visit => visit.start - visit.arrive > 10);
  const waiting = sceneAt(replay, queued.start - .5).robots.find(({ id }) => id === queued.trip.robotId);
  assert.equal(waiting.state, "queue");
  const { junction } = replay.stations[queued.station];
  assert.ok(Math.abs(waiting.x - junction.x) >= LAYOUT.stationSide - 1e-9 && waiting.z <= junction.z - LAYOUT.queuePitch + 1e-9);
});

test("残る重なりの秒数が、確かめた値から増えていない", () => {
  const { replay } = replayOf("standard");
  assert.equal(overlapSeconds(replay), 5);
  assert.equal(overlapSeconds(replay, 10), 7);
});
