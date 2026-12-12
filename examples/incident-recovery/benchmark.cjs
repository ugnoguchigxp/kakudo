"use strict";

const { parseArgs } = require("node:util");
const { create } = require("./scenarios.js");
const { evaluate, recordProbe } = require("./engine.js");
const { probeCatalog } = require("../../src/kakudo/js/incident/catalog.js");
const ledger = require("./ledger-data.js");
const { truth, calibratedProbeCase } = require("./evaluation-cases.cjs");

function checkSet(candidate, expected) {
  return candidate?.split("+").sort().join("+") === expected.slice().sort().join("+");
}

function measureRanking(rankings, fixtures) {
  const total = fixtures.length;
  const hits = (size) => fixtures.filter(({ id, causes }) => rankings[id].slice(0, size).some((row) => checkSet(row, causes))).length;
  return { top1: hits(1), top3: hits(3), total, top1Rate: hits(1) / total, top3Rate: hits(3) / total };
}

function compareProbes(useGain) {
  const sample = calibratedProbeCase();
  const settings = { estimate: false, architecture: false };
  let input = sample.input, report = evaluate(input, settings);
  const steps = [];
  while (steps.length < sample.checklist.length && !(report.diagnosis.ranked[0].id === sample.truth &&
    report.diagnosis.ranked[0].probability >= 0.7)) {
    const id = useGain ? report.probes.recommended.find((probe) => probe.efficiency > 0)?.id : sample.checklist[steps.length];
    if (!id) break;
    const [type, target] = id.split("@");
    const minutes = report.probes.all.find((probe) => probe.id === id)?.minutes ?? probeCatalog[type][1];
    steps.push({ id, minutes, outcome: sample.results[id] });
    input = useGain ? recordProbe(input, report, id, sample.results[id]) : { ...input, observations: [...input.observations, {
      componentId: target, occurredAt: input.asOf, eventType: "probe_result", probeType: type, outcome: sample.results[id],
      source: "固定チェックリストの合成応答", reliability: 0.99,
    }] };
    report = evaluate(input, settings);
  }
  const top = report.diagnosis.ranked[0];
  return { steps, count: steps.length, minutes: steps.reduce((sum, step) => sum + step.minutes, 0),
    reached: top.id === sample.truth && top.probability >= 0.7, top: top.id, modelProbability: top.probability };
}

function assessRecovery(report, expected) {
  const operation = report.recovery.options.find(({ id }) => id === report.recovery.choices.fastest);
  const run = report.recoveryTimeEstimate.plans.find(({ planId }) => planId === operation?.id);
  const required = new Set(expected.replay ?? []);
  const committed = new Set(expected.committed ?? []);
  const actual = new Set(report.reprocessing.replay.map(({ id }) => id));
  const baselineReplay = [...report.reprocessing.replay, ...report.reprocessing.skip, ...report.reprocessing.held].map(({ id }) => id);
  const evaluateReplay = (ids) => {
    const issued = new Set(ids);
    const duplicateCommitRisk = ids.filter((id) => committed.has(id)).length;
    const missing = [...required].filter((id) => !issued.has(id)).length;
    return { records: ids.length, unnecessary: ids.filter((id) => !required.has(id)).length, missed: missing,
      knownCommittedReplay: duplicateCommitRisk, duplicateCommitRisk, dataLossRisk: missing,
      invariantViolations: ids.length - issued.size + ids.filter((id) => committed.has(id) || expected.held?.includes(id)).length };
  };
  const restartTypes = new Set(["VM", "Worker", "Process", "Container", "API Service"]);
  const restarts = report.topology.nodes.filter(({ kind }) => restartTypes.has(kind));
  const baselineMinutes = restarts.reduce((total, { kind }) =>
    total + ledger.estimates[kind === "VM" ? "E-002" : "E-001"].base, 0);
  return {
    expectedFeasible: expected.feasible, generatedFeasible: Boolean(operation),
    allRestart: { operations: restarts.length, sequentialMinutes: baselineMinutes },
    allReplay: evaluateReplay(baselineReplay),
    optimized: { operations: operation?.operationCount ?? null, recoveryMinutes: run?.recoveryMinutes.mean ?? null,
      rtoProbability: run?.rtoProbability ?? null, ...evaluateReplay([...actual]) },
  };
}

function timing(input, repeat, options) {
  const milliseconds = [];
  for (let index = 0; index < repeat; index++) {
    const start = performance.now();
    evaluate(input, options);
    milliseconds.push(performance.now() - start);
  }
  return { observations: input.observations.length, nodes: input.topology.nodes.length, records: input.transactions?.length ?? 0,
    runs: repeat, meanMs: milliseconds.reduce((sum, value) => sum + value, 0) / repeat,
    minMs: Math.min(...milliseconds), maxMs: Math.max(...milliseconds) };
}

function benchmark(repeat = 5) {
  const byId = Object.fromEntries(Object.keys(truth).map((id) => [id, evaluate(create(id))]));
  const cases = Object.entries(truth).map(([id, expected]) => ({ id, ...expected }));
  const rank = (method) => Object.fromEntries(Object.entries(byId).map(([id, report]) => [id, method(report.diagnosis)]));
  const rankings = rank(({ ranked }) => ranked.map(({ id }) => id));
  const complex = cases.filter(({ causes }) => causes.length > 1);
  const composites = cases.filter(({ id }) => rankings[id][0].includes("+"));
  const unknownExpected = cases.filter((item) => item.unknownExpected);
  const large = create("s01");
  large.observations.push(...Array.from({ length: 10000 }, (_, index) => ({
    eventType: "cpu_sample", componentId: "vm/tokyo", id: "load-" + index, source: "合成負荷",
    occurredAt: "2026-03-09T01:11:00Z", value: 20 + index % 50, reliability: 0.7,
  })));
  return {
    source: "synthetic", runtime: process.version, diagnosis: {
      evidenceAndTopology: measureRanking(rankings, cases), severity: measureRanking(rank(({ baseline }) => baseline.severity), cases),
      topologyOnly: measureRanking(rank(({ baseline }) => baseline.topology), cases),
      compound: { matches: complex.filter(({ id, causes }) => checkSet(rankings[id][0], causes)).length,
        truthCases: complex.length, predictedCases: composites.length },
      unknown: { appropriate: unknownExpected.filter(({ id }) => rankings[id][0] === "UNKNOWN_OTHER").length, expected: unknownExpected.length },
      strongIncorrect: cases.filter(({ id, causes }) => byId[id].diagnosis.ranked[0].strength === "STRONGLY_SUPPORTED" &&
        !checkSet(rankings[id][0], causes)).length,
      cases: cases.map(({ id, causes }) => ({ id, causes, top3: rankings[id].slice(0, 3) })),
    },
    investigations: { fixedChecklist: compareProbes(false), informationGain: compareProbes(true),
      basis: "同じ合成の調査応答を使用し、真因の条件付きモデル確率が0.7に達するまでの回数と推定時間を比較" },
    recovery: { basis: "全再起動は対象VM、Worker、プロセス、コンテナ、Serviceの順次再起動。全件再処理は処理IDを状態にかかわらず送る仮定。",
      cases: cases.map(({ id, ...expected }) => ({ id, ...assessRecovery(byId[id], expected) })) },
    timings: {
      twentyFourSites: timing(create("s01"), repeat), oneThousandRecords: timing(create("s12"), repeat),
      tenThousandObservations: timing(large, repeat, { architecture: false, estimate: false }),
    },
  };
}

if (require.main === module) {
  const { values } = parseArgs({ options: { repeat: { type: "string", default: "5" } } });
  const repeat = Number(values.repeat);
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    console.error("--repeat は1〜100の整数で指定してください。");
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(benchmark(repeat), null, 2));
  }
}

module.exports = { benchmark, compareProbes };
