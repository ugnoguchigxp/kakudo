"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { assumptions, presets, settings } = require("./config.js");
const { drawDay, makeLayout, mixSeed } = require("../../src/kakudo/js/group-testing/factory.js");
const { createAssay, majorityProbability, positiveProbability } = require("../../src/kakudo/js/group-testing/assay.js");
const { bestDorfman, countingBound, dorfmanMoments, riskUpper } = require("../../src/kakudo/js/group-testing/math.js");
const { decode, makeDesign, methodAvailable, methods, STATUS } = require("../../src/kakudo/js/group-testing/algorithms.js");
const { prepare, evaluate, executePlan, runDay } = require("../../src/kakudo/js/group-testing/simulation.js");
const { createStudy, planFor } = require("../../src/kakudo/js/group-testing/optimization.js");
const { createPlayback } = require("./playback.js");

function fixture(config, truth, method, record = true) {
  const prepared = prepare(config);
  const day = { truth: Uint8Array.from(truth) };
  return runDay(config, prepared, planFor(method, config), config.seed, day, record);
}

const available = (config) => methods.filter((method) => methodAvailable(method, config));

test("理想の個別・Dorfman・二分探索で、小規模な全不良配置と端数を正確に復元する", () => {
  for (let count = 1; count <= 8; count++) {
    for (let size = 1; size <= Math.min(count, 6); size++) {
      const config = settings({ count, groupSize: size });
      const prepared = prepare(config);
      for (let pattern = 0; pattern < 2 ** count; pattern++) {
        const truth = Uint8Array.from(prepared.layout.ids, (id) => (pattern >> id) & 1);
        for (const method of ["individual", "dorfman", "binary"]) {
          const result = runDay(config, prepared, planFor(method, config), config.seed, { truth });
          assert.deepEqual(result.status, truth.map((value) => (value ? STATUS.defective : STATUS.negative)));
          assert.equal(result.evaluation.exact, true);
        }
      }
    }
  }
});

test("二分探索は理想の右枝を推論し、陽性の左右に複数不良があっても調べる", () => {
  const config = settings({ count: 4, groupSize: 4 });
  const single = fixture(config, [0, 0, 0, 1], "binary");
  assert.deepEqual(single.timeline.tests.map(({ items }) => items), [[0, 1, 2, 3], [0, 1], [2]]);
  assert.deepEqual(single.timeline.notes.map(({ items }) => items), [[2, 3], [3]]);
  const multiple = fixture(config, [1, 0, 0, 1], "binary");
  assert.equal(multiple.evaluation.detected, 2);
  assert.ok(multiple.timeline.tests.some(({ items }) => items.join() === "2,3"));
  const fallible = fixture(settings({ ...config, ideal: false, dilutionModel: "none", individualSensitivity: 100,
    individualSpecificity: 100, poolSensitivity: 100, poolSpecificity: 100 }), [0, 0, 0, 1], "binary");
  assert.equal(fallible.timeline.notes.length, 0);
  assert.ok(fallible.timeline.tests.some(({ items }) => items.join() === "2,3"));
});

test("行・列の曖昧な対角配置を保留し、追加の個別検査で解消する", () => {
  const config = settings({ count: 4, groupSize: 2, verify: false });
  for (const method of ["matrix-comp", "matrix-dd"]) {
    const result = fixture(config, [1, 0, 0, 1], method);
    assert.deepEqual([...result.status], Array(4).fill(STATUS.unresolved));
    assert.deepEqual([...result.timeline.matrix.outcomes], [1, 1, 1, 1]);
    assert.deepEqual([...result.timeline.matrix.evidence.residualCounts], [2, 2, 2, 2]);
    assert.equal(result.evaluation.missed, 0);
    assert.equal(result.evaluation.heldDefects, 2);
    assert.equal(result.evaluation.allFound, false);
    assert.equal(result.schedule.tests, 4);
    const verified = fixture(settings({ ...config, verify: true }), [1, 0, 0, 1], method);
    assert.equal(verified.evaluation.exact, true);
    assert.equal(verified.schedule.tests, 8);
    assert.equal(verified.schedule.stages, 2);
  }
});

test("DDの根拠とCOMPの候補を別々に記録し、ノイズ下で同じ推論を使わない", () => {
  const rows = [{ items: [0, 1] }, { items: [1, 2] }];
  const outcomes = [1, 0];
  const comp = decode(rows, outcomes, 3, true, "comp");
  const dd = decode(rows, outcomes, 3, true, "dd");
  assert.deepEqual([...dd.excludedBy], [-1, 1, 1]);
  assert.equal(comp.definiteBy[0], -1);
  assert.equal(dd.definiteBy[0], 0);
  assert.equal(dd.residualCounts[0], 1);
  const noisy = decode(rows, outcomes, 3, false, "dd");
  assert.deepEqual([...noisy.excludedBy], [-1, -1, -1]);
  assert.deepEqual([...noisy.definiteBy], [-1, -1, -1]);

  const config = settings({ count: 4, groupSize: 2, ideal: false, verify: false, poolSensitivity: 0, poolSpecificity: 100 });
  const result = fixture(config, [1, 0, 0, 0], "matrix-dd");
  assert.equal(result.evaluation.unresolved, 4);
  assert.equal(result.evaluation.missed, 0);
  assert.equal(fixture(settings({ ...config, verify: true, individualSensitivity: 100, individualSpecificity: 100 }),
    [1, 0, 0, 0], "matrix-dd").evaluation.exact, true);
});

test("Dorfman期待値と分散を境界も含めて計算し、多数回の試行が理論と整合する", () => {
  assert.deepEqual(dorfmanMoments(1, 1, 1), { mean: 1, variance: 0 });
  assert.deepEqual(dorfmanMoments(9, 0, 4), { mean: 3, variance: 0 });
  assert.deepEqual(dorfmanMoments(9, 1, 4), { mean: 11, variance: 0 });
  assert.equal(bestDorfman(17, 0, 16).mean, 2);
  assert.equal(bestDorfman(17, 1, 16).size, 1);
  assert.equal(bestDorfman(1, 0, 24).size, 1);

  const config = settings({ count: 301, rate: 2.3, groupSize: 11 });
  const prepared = prepare(config);
  const days = 1800;
  const moments = dorfmanMoments(config.count, config.rate / 100, config.groupSize);
  let sum = 0;
  for (let day = 0; day < days; day++) sum += runDay(config, prepared, planFor("dorfman", config), mixSeed(506, day)).schedule.tests;
  const error = Math.abs(sum / days - moments.mean);
  assert.ok(error < 4.5 * Math.sqrt(moments.variance / days), `標本平均の差: ${error}`);
});

test("全方式で設備容量、相互排他、結果依存、工数、判定数を守る", () => {
  const config = settings({ count: 513, rate: 12, maxPool: 9, groupSize: 9, machineCount: 6, ideal: false, repeats: 3 });
  const prepared = prepare(config);
  for (const { id } of available(config)) {
    const result = runDay(config, prepared, planFor(id, config), 179, undefined, true);
    const { schedule, evaluation, timeline } = result;
    assert.equal(evaluation.released + evaluation.rejected + evaluation.unresolved, config.count);
    assert.equal(evaluation.detected + evaluation.missed + evaluation.heldDefects, evaluation.defectives);
    assert.equal(schedule.tests, timeline.tests.length);
    assert.equal(schedule.sampleVisits, timeline.tests.reduce((sum, row) => sum + row.items.length, 0));
    assert.equal(schedule.work.total, schedule.work.collection + schedule.work.mixing + schedule.work.retest);
    assert.ok(schedule.utilization > 0 && schedule.utilization <= 1);
    const previous = schedule.equipment.map(() => schedule.collectionComplete);
    for (const assay of timeline.tests) {
      assert.ok(assay.items.length <= schedule.equipment[assay.machine].capacity);
      assert.ok(assay.start >= previous[assay.machine]);
      assert.equal(new Set(assay.items).size, assay.items.length);
      previous[assay.machine] = assay.end;
      for (const dependency of assay.dependencies) {
        if (dependency.id) assert.ok(dependency.end <= assay.start);
        assert.ok(dependency.stage < assay.stage);
      }
      if (assay.dependencies.some(({ label }) => label === "初回の全プール")) {
        assert.ok(timeline.matrix.decodedAt <= assay.start);
      }
    }
    assert.equal(Math.max(...previous), schedule.time);
    assert.ok(Math.abs(schedule.cost - schedule.work.collection * assumptions.wage
      - timeline.tests.reduce((sum, assay) => sum + assay.cost, 0)) < 0.01);
  }
});

test("検査の回数と並列スケジュールの完了時刻が異なる順序になり得る", () => {
  const config = settings();
  const prepared = prepare(config);
  const dorfman = runDay(config, prepared, planFor("dorfman", config), config.seed).schedule;
  const binary = runDay(config, prepared, planFor("binary", config), config.seed).schedule;
  assert.ok(binary.tests < dorfman.tests);
  assert.ok(binary.time > dorfman.time);
});

test("合成誤判定、過半数判定、希釈での感度変化を正しく計算する", () => {
  const config = settings({ count: 4, groupSize: 2, ideal: false, individualSensitivity: 0, individualSpecificity: 0 });
  const result = fixture(config, [1, 0, 1, 0], "individual");
  assert.equal(result.evaluation.missed, 2);
  assert.equal(result.evaluation.falseRejected, 2);
  assert.equal(result.evaluation.unresolved, 0);
  assert.equal(result.evaluation.detectionRate, 0);
  for (const model of ["exponential", "hyperbolic"]) {
    const selected = settings({ ideal: false, dilutionModel: model });
    assert.ok(positiveProbability(selected, 8, 1) > positiveProbability(selected, 16, 1));
    assert.ok(positiveProbability(selected, 16, 2) > positiveProbability(selected, 16, 1));
    assert.equal(positiveProbability(selected, 16, 16), selected.poolSensitivity / 100);
  }
  assert.ok(majorityProbability(0.99, 3) > 0.99);
  assert.ok(majorityProbability(0.01, 3) < 0.01);
  const repeated = settings({ ...config, count: 1, repeats: 3 });
  const votes = [false, true, true];
  const measured = executePlan(repeated, prepare(repeated), planFor("individual", repeated), () => votes.shift(), true);
  assert.equal(measured.status[0], STATUS.defective);
  assert.equal(measured.schedule.tests, 3);
});

test("全方式と全確率モデルで不良率0%・100%と1製品を再現する", () => {
  for (const defectModel of ["independent", "line", "lot", "fault", "prior"]) {
    for (const rate of [0, 100]) {
      for (const count of [1, 23]) {
        const config = settings({ rate, count, defectModel, verify: true });
        const prepared = prepare(config);
        const day = drawDay(config, prepared.layout, 33);
        assert.equal(day.truth.reduce((total, value) => total + value, 0), rate ? count : 0);
        for (const { id } of available(config)) {
          const result = runDay(config, prepared, planFor(id, config), 33);
          assert.equal(result.evaluation.exact, true, id);
          if (count === 1) assert.equal(result.schedule.tests, 1);
        }
      }
    }
  }
});

test("集中と異常は対象のライン・ロットにだけ同じ基準抽選から不良を上乗せする", () => {
  const config = settings({ count: 10000, rate: 1 });
  const layout = makeLayout(config);
  const independent = drawDay(config, layout, 41);
  for (const defectModel of ["line", "lot", "fault"]) {
    const burst = drawDay(settings({ ...config, defectModel, faultChance: 100 }), layout, 41);
    const added = Array.from(burst.truth).flatMap((value, id) => value === independent.truth[id] ? [] : [id]);
    assert.ok(added.length > 0);
    for (const id of added) {
      const lot = layout.lots[layout.lotAt[id]];
      assert.equal(burst.truth[id], 1);
      if (defectModel === "line") assert.equal(lot.line, burst.affected.line);
      else assert.equal(lot.id, burst.affected.lot);
    }
  }
  const noFault = drawDay(settings({ ...config, defectModel: "fault", faultChance: 0 }), layout, 41);
  assert.deepEqual(noFault.truth, independent.truth);
  const prior = drawDay(settings({ ...config, defectModel: "prior" }), layout, 41);
  assert.notDeepEqual(prior.truth, independent.truth);
});

test("採取・検査で予算を超える前に停止し、検査できなかった製品を保留にする", () => {
  for (const budget of [0, 500.13]) {
    const config = settings({ count: 12, rate: 100, groupSize: 4, budgetEnabled: true, budget });
    const prepared = prepare(config);
    for (const { id } of available(config)) {
      const result = runDay(config, prepared, planFor(id, config), 33, undefined, true);
      assert.ok(result.schedule.cost <= budget);
      assert.ok(result.evaluation.unresolved > 0);
      assert.equal(result.evaluation.released, 0);
      assert.equal(result.evaluation.missed, 0);
      assert.equal(result.schedule.stopped, budget ? "assay" : "collection");
      if (budget === 0) assert.equal(result.schedule.tests, 0);
    }
  }
  const config = settings({ count: 1, machineCount: 1, budgetEnabled: true, budget: 285.4 });
  const result = runDay(config, prepare(config), planFor("individual", config), 22);
  assert.equal(result.schedule.stopped, null);
  assert.equal(result.schedule.cost, 285.4);
});

test("探索への入力は観測結果だけで、真値は同じ判定の事後評価だけを変える", () => {
  const config = settings({ count: 16, groupSize: 4 });
  const prepared = prepare(config);
  for (const { id } of available(config)) {
    const log = [];
    const observation = (items) => items.includes(3);
    const result = executePlan(config, prepared, planFor(id, config), (items) => {
      log.push(items);
      return observation(items);
    }, true);
    assert.equal(log.length, result.schedule.tests);
    assert.equal(result.status[3], STATUS.defective);
    const match = Uint8Array.from(prepared.layout.ids, (n) => Number(n === 3));
    const miss = Uint8Array.from(prepared.layout.ids, (n) => Number(n === 0));
    assert.equal(evaluate(result.status, match).exact, true);
    assert.equal(evaluate(result.status, miss).exact, false);
    assert.equal(result.status[0], STATUS.negative);
  }
});

test("シードを再現し、各デコーダーで同じ設計・検査と同じ合成日を使う", () => {
  const config = settings({ count: 513, seed: 731, groupSize: 12, rate: 7, defectModel: "fault", ideal: false, repeats: 3 });
  const prepared = prepare(config);
  const day = drawDay(config, prepared.layout, config.seed);
  assert.deepEqual(drawDay(config, prepared.layout, config.seed), day);
  for (const { id } of available(config)) {
    const plan = planFor(id, config);
    const first = runDay(config, prepared, plan, config.seed, day, true);
    const repeat = runDay(config, prepare(config), plan, config.seed, undefined, true);
    assert.deepEqual(first, repeat);
    assert.equal(first.evaluation.defectives, day.truth.reduce((total, value) => total + value, 0));
  }
  for (const type of ["matrix", "random"]) {
    const comp = runDay(config, prepared, planFor(type + "-comp", config), config.seed, day, true);
    const dd = runDay(config, prepared, planFor(type + "-dd", config), config.seed, day, true);
    assert.equal(comp.timeline.matrix.rows, dd.timeline.matrix.rows);
    assert.deepEqual(comp.timeline.matrix.outcomes, dd.timeline.matrix.outcomes);
    assert.deepEqual(comp.timeline.tests.filter((row) => row.stage === 1), dd.timeline.tests.filter((row) => row.stage === 1));
  }
  const coverage = new Uint8Array(config.count);
  for (const row of makeDesign(prepared.layout.ids, 12, "random", config.seed)) {
    assert.ok(row.items.length <= 12);
    for (const id of row.items) coverage[id]++;
  }
  assert.deepEqual([...coverage], Array(config.count).fill(assumptions.randomPasses));
  const left = createAssay(config, day.truth, config.seed);
  const right = createAssay(config, day.truth, config.seed);
  right([44, 45]);
  for (let repeat = 0; repeat < 5; repeat++) assert.equal(left([3, 5]), right([3, 5]));
});

test("計数下限と片側二項上限はゼロ観測を含めて境界を扱う", () => {
  assert.equal(countingBound(10000, 0), 0);
  assert.equal(countingBound(10000, 10000), 0);
  assert.equal(countingBound(8, 1), 3);
  assert.equal(countingBound(10000, 40), 373);
  assert.equal(countingBound(9, 2), 6);
  assert.throws(() => countingBound(5, 6), RangeError);
  assert.ok(Math.abs(riskUpper(0, 100, 0.95) - 0.0295130496) < 1e-8);
  assert.ok(Math.abs(riskUpper(1, 10, 0.95) - 0.3941633024) < 1e-8);
  assert.equal(riskUpper(10, 10, 0.95), 1);
});

test("最適化は見逃し上限・予算・未確定を制限し、条件に応じて方式を変える", () => {
  function study(config) {
    const runner = createStudy(config);
    while (runner.step()) {}
    return runner.result();
  }
  const stable = study(settings({ count: 3000 }));
  assert.ok(stable.best);
  assert.notEqual(stable.best.plan.method, "individual");
  const quality = study(settings({ ...presets.find(({ id }) => id === "quality").overrides, count: 1500 }));
  assert.equal(quality.best.plan.method, "individual");
  assert.ok(quality.best.upper <= 0.06);
  const zero = study(settings({ count: 25, trials: 8, riskLimit: 0 }));
  assert.equal(zero.best, null);
  assert.equal(zero.requiredDays, Infinity);
  const stopped = study(settings({ count: 25, trials: 8, riskLimit: 100, budgetEnabled: true, budget: 0 }));
  assert.equal(stopped.best, null);
  const held = study(settings({ count: 4, trials: 8, rate: 100, groupSize: 2, verify: false, riskLimit: 100, holdLimit: 0 }));
  assert.ok(held.byPlan.get("matrix-dd:2").worstHold > 0);
  assert.equal(held.byPlan.get("matrix-dd:2").eligible, false);
});

test("推奨は探索と別の試行で1案を評価し、32日では保留し299日で1%を判定する", (t) => {
  const engine = require("../../src/kakudo/js/group-testing/simulation.js");
  const runDay = engine.runDay;
  const seen = [];
  t.mock.method(engine, "runDay", (...args) => {
    seen.push({ plan: args[2].id, seed: args[3] });
    return runDay(...args);
  });
  function study(validationTrials) {
    seen.length = 0;
    const run = createStudy(settings({ count: 30, trials: 8, ideal: true, rate: 10, riskLimit: 1, validationTrials }));
    while (run.step()) {}
    const result = run.result();
    const search = seen.slice(0, run.totalPlans * 8);
    const validation = seen.slice(search.length);
    assert.equal(new Set(search.map(({ seed }) => seed)).size, 8);
    assert.equal(validation.length, validationTrials);
    assert.equal(new Set(validation.map(({ seed }) => seed)).size, validationTrials);
    assert.ok(validation.every(({ plan, seed }) => plan === result.candidate.plan.id && !search.some((day) => day.seed === seed)));
    assert.equal(result.validation.trials, validationTrials);
    assert.equal(result.validation.requiredDays, 299);
    return result;
  }
  const short = study(32);
  assert.equal(short.validation.status, "insufficient");
  assert.ok(Math.abs(short.validation.upper - 0.0893682) < 1e-6);
  assert.equal(short.best, null);
  const sufficient = study(299);
  assert.equal(sufficient.candidate.plan.id, short.candidate.plan.id);
  assert.equal(sufficient.validation.status, "confirmed");
  assert.ok(sufficient.best.upper <= 0.01);
});

test("独立評価で見逃し上限・予算・未確定のいずれかが条件を超えると推奨を保留する", (t) => {
  const engine = require("../../src/kakudo/js/group-testing/simulation.js");
  const original = engine.runDay;
  let update;
  let calls;
  let selectionCalls;
  t.mock.method(engine, "runDay", (...args) => {
    const result = original(...args);
    if (++calls === selectionCalls + 1) update(result);
    return result;
  });
  const config = settings({
    count: 24, trials: 8, validationTrials: 32, ideal: true, riskLimit: 10, holdLimit: 0, budgetEnabled: true, budget: 1e6,
  });
  function study(change) {
    calls = 0;
    update = change;
    const run = createStudy(config);
    selectionCalls = run.totalPlans * config.trials;
    while (run.step()) {}
    return run.result();
  }
  const confirmed = study(() => {});
  assert.ok(confirmed.best);
  for (const [change, observed] of [
    [({ evaluation }) => { evaluation.escaped = true; }, ({ upper }) => upper > 0.1],
    [({ schedule }) => { schedule.stopped = true; }, ({ stoppedDays }) => stoppedDays === 1],
    [({ evaluation }) => { evaluation.unresolved = 1; }, ({ worstHold }) => worstHold === 1 / config.count],
  ]) {
    const result = study(change);
    assert.equal(result.candidate.plan.id, confirmed.candidate.plan.id);
    assert.ok(observed(result.validation));
    assert.equal(result.validation.status, "failed");
    assert.equal(result.best, null);
  }
});

test("再生は測定開始から進み、巻き戻しても終了時の判定を先に表示しない", () => {
  const config = settings({ count: 8, groupSize: 4 });
  const result = fixture(config, [0, 1, 0, 1, 0, 0, 0, 0], "binary");
  const playback = createPlayback(result);
  assert.equal(playback.stateOf(1), STATUS.untested);
  playback.step();
  assert.equal(playback.stateOf(1), STATUS.testing);
  assert.equal(playback.tests, 0);
  playback.advance(result.schedule.time);
  assert.ok(playback.finished);
  assert.equal(playback.stateOf(1), STATUS.defective);
  assert.equal(playback.detections, 2);
  playback.reset();
  assert.equal(playback.finished, false);
  assert.equal(playback.stateOf(1), STATUS.untested);
});
