"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { STATUS } = require("../../src/kakudo/js/group-testing/algorithms.js");
const { assumptions, settings } = require("./config.js");
const { drawDay } = require("../../src/kakudo/js/group-testing/factory.js");
const { createStudy, makePlans, planFor } = require("../../src/kakudo/js/group-testing/optimization.js");
const { createPlayback } = require("./playback.js");
const { executePlan, prepare, runDay } = require("../../src/kakudo/js/group-testing/simulation.js");

function knownSettings(count, defectives, overrides = {}) {
  return settings({ count, defectiveCountMode: "known", knownDefectives: defectives, ...overrides });
}

test("既知数版と未知数版で全ての小規模な不良配置を復元し、設備容量を守る", () => {
  for (let count = 1; count <= 8; count++) {
    for (const maxPool of [1, 3, 6, 8]) {
      for (let pattern = 0; pattern < 2 ** count; pattern++) {
        const truth = Uint8Array.from({ length: count }, (_, id) => (pattern >> id) & 1);
        const defectives = truth.reduce((total, value) => total + value, 0);
        const config = knownSettings(count, defectives, { maxPool, rate: pattern % 2 ? 0 : 100, machineCount: 4 });
        const prepared = prepare(config);
        for (const method of ["hwang-known", "hwang-unknown"]) {
          const result = runDay(config, prepared, planFor(method, config), config.seed, { truth }, true);
          assert.equal(result.evaluation.exact, true, `N=${count} cap=${maxPool} pattern=${pattern} method=${method}`);
          for (const assay of result.timeline.tests) {
            assert.ok(assay.items.length <= prepared.equipment[assay.machine].capacity);
          }
        }
      }
    }
  }
});

test("Hwang法は既知の残数に合わせてプールサイズを更新し、陽性枝の右側を未判定のまま戻す", () => {
  const config = knownSettings(12, 2, { maxPool: 12, groupSize: 2 });
  const prepared = prepare(config);
  const truth = Uint8Array.from({ length: 12 }, (_, id) => Number(id === 0 || id === 11));
  const result = runDay(config, prepared, planFor("hwang-known", config), config.seed, { truth }, true);
  const assays = result.timeline.tests;
  assert.deepEqual(assays.filter(({ depth }) => depth === 0).map(({ selection }) =>
    [selection.remaining, selection.count, selection.size]), [[12, 2, 4], [11, 1, 8], [3, 1, 2]]);
  assert.deepEqual(assays[3].items, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(assays[3].retestSamples, 3);
  assert.equal(result.evaluation.detected, 2);
  assert.equal(result.evaluation.exact, true);
  assert.equal(result.schedule.stages, assays.length);
  const previouslyMeasured = new Set();
  let retestSamples = 0;
  for (let index = 0; index < assays.length; index++) {
    const assay = assays[index];
    const expectation = assay.items.filter((id) => previouslyMeasured.has(id)).length;
    assert.equal(assay.retestSamples, expectation);
    retestSamples += expectation;
    for (const id of assay.items) previouslyMeasured.add(id);
    if (index > 0) {
      const previous = assays[index - 1];
      assert.ok(assay.start >= previous.end);
      assert.ok(assay.dependencies.some(({ id }) => id === previous.id));
    }
  }
  assert.ok(Math.abs(result.schedule.work.retest - retestSamples * assumptions.retestWork) < 1e-9);
});

test("既知数から陽性と分かるプールの測定を省略し、残りの不良数が0なら検査を終える", () => {
  const config = knownSettings(8, 1, { maxPool: 8 });
  const truth = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
  const prepared = prepare(config);
  const result = runDay(config, prepared, planFor("hwang-known", config), config.seed, { truth }, true);
  assert.deepEqual(result.timeline.tests.map(({ items }) => items), [[0, 1, 2, 3], [0, 1], [0]]);
  assert.deepEqual(result.timeline.tests.map(({ retestSamples }) => retestSamples), [0, 2, 1]);
  assert.match(result.timeline.notes.at(-1).reason, /残りの不良数が0個/);
  assert.equal(result.evaluation.exact, true);
});

test("既知の不良数が0または全品なら、採取・測定・費用なしで判定できる", () => {
  for (const defectives of [0, 9]) {
    const config = knownSettings(9, defectives, { budgetEnabled: true, budget: 0 });
    const result = runDay(config, prepare(config), planFor("hwang-known", config), config.seed, undefined, true);
    assert.equal(result.evaluation.exact, true);
    assert.equal(result.schedule.tests, 0);
    assert.equal(result.schedule.stopped, null);
    assert.equal(result.schedule.work.total, 0);
    assert.equal(result.schedule.time, 0);
    assert.equal(result.schedule.cost, 0);
    const playback = createPlayback(result);
    assert.equal(playback.stateOf(0), STATUS.untested);
    playback.step();
    assert.equal(playback.finished, true);
    assert.equal(playback.stateOf(0), defectives ? STATUS.defective : STATUS.negative);
  }
});

test("未知数版は真の総数を使わず、事前不良率が0でも残る製品を観測で判定する", () => {
  const evaluatePlan = (knownDefectives) => {
    const config = knownSettings(12, knownDefectives, { maxPool: 7, rate: 0 });
    return executePlan(config, prepare(config), planFor("hwang-unknown", config), (items) => items.includes(11), true);
  };
  const result = evaluatePlan(1);
  assert.deepEqual(result, evaluatePlan(11));
  assert.equal(result.status[11], STATUS.defective);
  assert.equal(result.status.filter((value) => value === STATUS.negative).length, 11);
  assert.equal(result.timeline.tests[0].items.length, 4);
  assert.ok(result.timeline.tests.every(({ selection }) => !selection.known));
});

test("予算で陽性プールの絞り込みが中断された場合、残る製品を保留する", () => {
  const config = knownSettings(12, 2, { machineCount: 1, maxPool: 12, budgetEnabled: true, budget: 550, rate: 12 });
  const truth = Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const prepared = prepare(config);
  for (const method of ["hwang-known", "hwang-unknown"]) {
    const result = runDay(config, prepared, planFor(method, config), config.seed, { truth }, true);
    assert.equal(result.schedule.tests, 1);
    assert.equal(result.schedule.stopped, "assay");
    assert.ok(result.schedule.cost <= config.budget);
    assert.equal(result.evaluation.unresolved, 12);
  }
});

test("既知数は全方式で同じ合成日に固定し、一様と異常ロットのどちらでも再現する", () => {
  const count = 300;
  const seed = 41;
  const variable = settings({ count, rate: 11 });
  const uniform = drawDay(variable, prepare(variable).layout, seed);
  const total = uniform.truth.reduce((sum, value) => sum + value, 0);
  const fixed = knownSettings(count, total);
  assert.deepEqual(drawDay(fixed, prepare(fixed).layout, seed), uniform);
  const fault = knownSettings(count, total, { defectModel: "fault", faultChance: 100, trials: 8 });
  const prepared = prepare(fault);
  const day = drawDay(fault, prepared.layout, seed);
  assert.deepEqual(drawDay(fault, prepared.layout, seed), day);
  assert.equal(day.truth.reduce((sum, value) => sum + value, 0), total);
  const { start, end } = prepared.layout.lots[day.affected.lot];
  assert.ok(day.truth.slice(start, end).reduce((sum, value) => sum + value, 0)
    > uniform.truth.slice(start, end).reduce((sum, value) => sum + value, 0));

  const study = createStudy(fault, prepared);
  while (study.step()) {}
  const { comparison, byPlan } = study.result();
  for (const plan of comparison) {
    assert.equal(byPlan.get(plan.id).mean.defectives, total);
    assert.equal(byPlan.get(plan.id).mean.exact, 1);
  }
  assert.deepEqual(comparison.map(({ method }) => method).filter((id) =>
    ["binary", "hwang-known", "hwang-unknown"].includes(id)), ["binary", "hwang-known", "hwang-unknown"]);
});

test("入力範囲を検証し、既知版は既知数がある理想検査でだけ選べる", () => {
  for (const invalid of [null, "", -1, 10, 1.2]) assert.throws(() => knownSettings(9, invalid), RangeError);
  const unknown = settings({ count: 9, knownDefectives: 1 });
  assert.equal(unknown.knownDefectives, null);
  const choices = (config) => makePlans(config).comparison.map(({ method }) => method);
  assert.ok(choices(unknown).includes("hwang-unknown"));
  assert.ok(!choices(unknown).includes("hwang-known"));
  const noisy = knownSettings(9, 1, { ideal: false });
  assert.ok(choices(noisy).every((id) => !id.startsWith("hwang-")));
  assert.throws(() => runDay(noisy, prepare(noisy), planFor("hwang-known", noisy), noisy.seed), RangeError);
});
