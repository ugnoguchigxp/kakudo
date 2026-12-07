"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { DEFAULTS, BREAKS, FURNACE, RACK, REST, DAY_END, SHIFT_LENGTH, HANDLING, deadlineBatches, simulate, snapshotAt } = require("./engine.js");
const { baselinePolicies, optimize } = require("./optimizer.js");

const simple = { ...DEFAULTS, minutes: [1, 1, 4, 1, 1], lot: 2, variation: 0, scrapRate: 0 };

test("加工済みの2個を準備してから炉に入れ、遅番が始業したあとの08:34に最初の良品が出る", () => {
  const { snapshots } = simulate(simple, { mode: "push", rests: BREAKS.together }, { record: true });
  assert.equal(snapshotAt(snapshots, 6).stations[FURNACE].queue, 1);
  assert.equal(snapshotAt(snapshots, 7).crew[2], "prepare");
  assert.equal(snapshotAt(snapshots, 9).stations[FURNACE].phase, "load");
  assert.equal(snapshotAt(snapshots, 11).stations[FURNACE].phase, "heat");
  assert.equal(snapshotAt(snapshots, 17).moves.find((movement) => movement.from === FURNACE).count, 2);
  assert.equal(snapshotAt(snapshots, 29).crew[4], "before");
  assert.equal(snapshotAt(snapshots, 30).stations[3].phase, "work");
  assert.equal(snapshotAt(snapshots, 33).good, 0);
  assert.equal(snapshotAt(snapshots, 34).good, 1);
});

test("炉の2人が一斉休憩中も加熱は続き、取り出しは先に始業した担当の休憩明けに行う", () => {
  const rests = [240, 240, 40, 240, 240];
  const config = { ...simple, minutes: [1, 1, 35, 1, 1] };
  const { snapshots, metrics } = simulate(config, { mode: "push", rests }, { record: true });
  assert.deepEqual(snapshotAt(snapshots, 40).crew.slice(2, 4), ["rest", "rest"]);
  assert.equal(snapshotAt(snapshots, 40).stations[FURNACE].phase, "heat");
  assert.equal(snapshotAt(snapshots, 46).stations[FURNACE].phase, "ready");
  assert.equal(snapshotAt(snapshots, 84).stations[FURNACE].phase, "ready");
  assert.equal(snapshotAt(snapshots, 85).stations[FURNACE].phase, "unload");
  assert.equal(snapshotAt(snapshots, 85).crew[2], "unload");
  assert.equal(snapshotAt(snapshots, 93).good, 1);
  assert.equal(metrics.furnaceUnstaffed, 45);
});

test("16:30ちょうどに取り出せるロットは投入し、加熱か取り出しが時間を超えるロットは炉前に残す", () => {
  const config = { ...simple, minutes: [45, 45, 35, 1, 1], lot: 8, demand: 60 };
  const policy = { mode: "push", rests: BREAKS.together };
  const { snapshots } = simulate(config, policy, { record: true });
  assert.equal(snapshotAt(snapshots, 471).stations[FURNACE].phase, "load");
  assert.equal(snapshotAt(snapshots, 508).stations[FURNACE].phase, "unload");
  const outgoing = snapshotAt(snapshots, DAY_END).moves.find(({ from }) => from === FURNACE);
  assert.equal(outgoing.start, DAY_END);
  assert.equal(outgoing.count, config.lot);
  for (const heat of [36, 38]) {
    const late = simulate({ ...config, minutes: [45, 45, heat, 1, 1] }, policy, { record: true });
    assert.ok(late.snapshots.every(({ stations }) => stations[FURNACE].phase === "idle"));
    assert.ok(late.snapshots.every(({ crew }) => !crew.includes("prepare")));
    const furnace = late.snapshots.at(-1).stations[FURNACE];
    assert.equal(furnace.reason, "closing");
    assert.equal(furnace.queue, config.lot);
    assert.equal(furnace.load, 0);
  }
});

test("4方式で部品数、置き場の容量、連続休憩を守り、平均仕掛品が再生履歴と一致する", () => {
  const baselines = baselinePolicies(DEFAULTS);
  const { policy } = optimize(DEFAULTS, baselines);
  for (const candidate of [...baselines, policy]) {
    const { metrics, snapshots, crew } = simulate(DEFAULTS, candidate, { record: true });
    assert.equal(crew.length, 6);
    assert.ok(crew.every(({ start, end }) => end - start === SHIFT_LENGTH && end - start - REST === 435));
    assert.equal(crew.reduce((sum, { start, end }) => sum + end - start - REST, 0), 2610);
    let wipMinutes = 0;
    for (const [index, sample] of snapshots.entries()) {
      const inStages = sample.stations.reduce((sum, { queue, load }) => sum + queue + load, 0);
      const inTransit = sample.moves.reduce((sum, { count }) => sum + count, 0);
      assert.equal(sample.wip, inStages + inTransit);
      assert.equal(sample.released, sample.good + sample.scrap + sample.wip);
      const capacity = candidate.mode === "kanban" ? candidate.cards : RACK;
      for (const [position, station] of sample.stations.entries()) {
        assert.ok(station.queue + station.incoming <= capacity);
        if (["work", "load", "unload"].includes(station.phase)) {
          const assigned = crew.filter(({ stage }, person) => stage === position && sample.crew[person] === station.phase);
          assert.equal(assigned.length, 1);
          const [{ start, end, rest }] = assigned;
          assert.ok(start <= station.since && station.until <= end);
          assert.ok(station.until <= rest || station.since >= rest + REST);
        }
      }
      for (const [person, state] of sample.crew.entries()) {
        const { start, end, rest } = crew[person];
        if (["work", "load", "unload", "prepare"].includes(state)) {
          assert.ok(start <= sample.time && sample.time < end);
          assert.ok(sample.time < rest || sample.time >= rest + REST);
        }
      }
      if (index > 0) {
        assert.ok(snapshots[index - 1].time < sample.time);
        wipMinutes += (sample.time - snapshots[index - 1].time) * snapshots[index - 1].wip;
      }
    }
    assert.equal(snapshots.at(-1).time, DAY_END);
    assert.ok(["idle", "output"].includes(snapshots.at(-1).stations[FURNACE].phase));
    assert.equal(metrics.avgWip, wipMinutes / DAY_END);
    assert.ok(metrics.onTime <= Math.min(metrics.good, DEFAULTS.demand));
  }
});

test("初期条件の休憩込み改善案では炉の2人が交代で休み、炉の2分作業を引き継げる", () => {
  const baselines = baselinePolicies(DEFAULTS);
  const { policy } = optimize(DEFAULTS, baselines);
  const result = simulate(DEFAULTS, policy, { record: true });
  const operators = result.crew.filter(({ stage }) => stage === FURNACE);
  assert.deepEqual(operators.map(({ start, end }) => [start, end]), [[0, 480], [30, 510]]);
  assert.deepEqual(operators.map(({ rest }) => rest), [225, 275]);
  for (let minute = 0; minute + HANDLING <= DAY_END; minute++) {
    assert.ok(operators.some(({ start, end, rest }) => minute >= start && minute + HANDLING <= end
      && (minute + HANDLING <= rest || minute >= rest + REST)));
  }
  for (const base of baselines) assert.equal(simulate(DEFAULTS, base).metrics.furnaceUnstaffed, REST);
  assert.equal(result.metrics.furnaceUnstaffed, 0);
  assert.equal(snapshotAt(result.snapshots, 255).crew[2], "rest");
  assert.notEqual(snapshotAt(result.snapshots, 255).crew[3], "rest");
  assert.equal(snapshotAt(result.snapshots, 275).crew[3], "rest");
});

test("かんばんが熱処理の1ロットに足りない場合は良品が出ず、その理由を再生できる", () => {
  const policy = { mode: "kanban", rests: BREAKS.together, cards: 3 };
  const { metrics, snapshots } = simulate(DEFAULTS, policy, { record: true });
  const furnace = snapshotAt(snapshots, 150).stations[FURNACE];
  assert.equal(furnace.reason, "lot");
  assert.equal(furnace.queue, 3);
  assert.equal(metrics.good, 0);
  assert.equal(metrics.avgLead, null);
});

test("DBRは制約を再判定し、ドラム予定と材料投入の上限を守る", () => {
  for (const config of [DEFAULTS, { ...DEFAULTS, minutes: [3, 10, 28, 5, 3] }]) {
    const result = simulate(config, baselinePolicies(config)[2], { record: true });
    assert.equal(result.constraint, config === DEFAULTS ? FURNACE : 1);
    for (const { time, released } of result.snapshots) {
      const permit = result.drum.findLast((slot) => slot.release <= time)?.units ?? 0;
      assert.ok(released <= permit);
    }
    let started = 0;
    let last = -1;
    for (const { stations } of result.snapshots) {
      const state = stations[result.constraint];
      if (!["load", "work"].includes(state.phase) || state.since === last) continue;
      assert.ok(state.since >= result.drum[started++].start);
      last = state.since;
    }
    assert.ok(started > 0);
  }
});

test("炉より前に制約があるとき、DBRは受注5個に2ロット分の投入を計画する", () => {
  for (const minutes of [[10, 1, 4, 1, 1], [1, 10, 4, 1, 1]]) {
    const config = { ...simple, minutes, demand: 5, lot: 4 };
    const result = simulate(config, baselinePolicies(config)[2]);
    assert.equal(result.drum.at(-1).units, 8);
    assert.equal(result.metrics.good, 5);
    assert.equal(result.metrics.unfilled, 0);
  }
});

test("DBRは終業までに1ロット分の枠を確保できない端数を投入しない", () => {
  const config = { ...simple, minutes: [45, 1, 4, 1, 1], demand: 24, lot: 4 };
  const result = simulate(config, baselinePolicies(config)[2]);
  assert.equal(result.drum.at(-1).units, 8);
  assert.equal(result.metrics.released, 8);
  assert.equal(result.metrics.good, 8);
});

test("納期配分の0.5個は四捨五入し、不合格を見込むDBRの必要数は整数ちょうどで切り上げない", () => {
  assert.deepEqual(deadlineBatches(45).map(({ cumulative }) => cumulative), [7, 18, 32, 45]);
  const config = { ...simple, minutes: [1, 1, 4, 1, 10], demand: 21, scrapRate: 0.3 };
  const result = simulate(config, baselinePolicies(config)[2]);
  assert.equal(result.constraint, 4);
  assert.equal(result.drum.at(-1).units, 30);
});

test("すべての方式で完成が難しい条件でも、探索は炉に部品を送れない枚数を採用しない", () => {
  const config = { ...simple, minutes: [45, 45, 120, 45, 45], lot: 8, demand: 4, cards: 1 };
  const result = optimize(config, baselinePolicies(config));
  assert.equal(result.review.at(-1).unfilled, config.demand);
  assert.ok(result.policy.mode !== "kanban" || result.policy.cards >= config.lot);
});

test("標準の52個が全納期に間に合い、選定に使っていない10試行でも全納期を守る", () => {
  const baselines = baselinePolicies(DEFAULTS);
  const result = optimize(DEFAULTS, baselines);
  assert.deepEqual(result, optimize(DEFAULTS, baselines));
  assert.equal(result.review.length, 4);
  assert.equal(result.trials, 10);
  assert.ok(result.candidates > 3);
  assert.ok(result.policy.rests.every((start) => start >= 210 && start <= 270 && start % 15 === 0));
  const optimized = simulate(DEFAULTS, result.policy);
  const sameBreak = simulate(DEFAULTS, { ...result.policy, furnaceRests: undefined });
  assert.equal(optimized.constraint, FURNACE);
  assert.equal(optimized.metrics.onTime, 52);
  assert.deepEqual(optimized.deadlines.map(({ time, onTime }) => [time, onTime]), [[120, 8], [240, 13], [360, 15], [480, 16]]);
  assert.equal(result.review[3].daysMet, result.trials);
  assert.ok(sameBreak.metrics.onTime < optimized.metrics.onTime);
  assert.ok(sameBreak.metrics.furnaceOperatorWait > optimized.metrics.furnaceOperatorWait);
  assert.ok(result.review[3].avgWip < result.review[0].avgWip);
  assert.ok(Math.abs(simulate(DEFAULTS, baselines[0]).metrics.avgWip - 43.4) < 0.05);
  assert.ok(Math.abs(optimized.metrics.avgWip - 10.5) < 0.05);
});

test("固定勤務の探索は全方式と勤務表を共有し、炉担当の交代だけを同じDBR設定で比較できる", () => {
  const results = [];
  for (const furnaceBreaks of ["together", "rotation"]) {
    const config = { ...DEFAULTS, furnaceBreaks };
    const baselines = baselinePolicies(config);
    const search = optimize(config, baselines, { allowBreakChanges: false });
    const replays = [...baselines, search.policy].map((policy) => simulate(config, policy, { record: true }));
    const crew = replays[0].crew;
    for (const result of replays) assert.deepEqual(result.crew, crew);
    const furnaceRests = crew.filter(({ stage }) => stage === FURNACE).map(({ rest }) => rest);
    assert.deepEqual(furnaceRests, furnaceBreaks === "rotation" ? [225, 275] : [240, 240]);
    assert.equal(search.trials, 10);
    assert.equal(search.review.length, 4);
    results.push(replays[2]);
  }
  const [together, rotating] = results;
  assert.equal(together.policy.buffer, rotating.policy.buffer);
  assert.deepEqual([
    [together.metrics.onTime, together.metrics.furnaceOperatorWait],
    [rotating.metrics.onTime, rotating.metrics.furnaceOperatorWait],
  ], [[48, 34], [51, 0]]);
  assert.equal(snapshotAt(together.snapshots, 255).crew[3], "rest");
  assert.notEqual(snapshotAt(rotating.snapshots, 255).crew[3], "rest");
});
