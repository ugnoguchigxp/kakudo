"use strict";

const { performance } = require("node:perf_hooks");
const { projects } = require("./scenarios.js");
const { records } = require("./history.js");
const { getInput, estimate } = require("./workspace.js");
const { simulate } = require("../../src/kakudo/js/effort/simulation.js");
const { mean, stats, sum, randomGenerator, triangular } = require("../../src/kakudo/js/effort/model.js");
const { dateNumber } = require("../../src/kakudo/js/effort/schedule.js");

const methods = [
  "bottom-up", "three-point", "analog", "parametric", "fixed-ai", "people", "people-and-tasks", "calibrated",
];

// Synthetic outcomes fixed independently of the model. Later changes are recorded separately from the original scope.
const outcomes = [
  ["web", 135, 157, 11, 2], ["change", 154, 184, 38, 12], ["if", 146, 166, 5, 14], ["cloud", 151, 158, 10, 6],
  ["migration", 190, 179, 28, 7], ["rollout", 192, 196, 25, 14], ["agents", 157, 161, 5, 3], ["sdk", 148, 157, 7, 3],
  ["web", 152, 165, 18, 9], ["change", 190, 208, 21, 9], ["if", 170, 192, 3, 21], ["cloud", 165, 165, 9, 5],
  ["migration", 156, 165, 4, 2], ["rollout", 208, 211, 32, 18], ["agents", 180, 176, 16, 7], ["sdk", 139, 155, 4, 6],
].map(([project, effort, duration, scopeEffort, externalDelay], i) => ({
  id: "holdout-" + (i + 1), project, effort, duration, scopeEffort, externalDelay,
  asOf: i < 8 ? "2025-10-01" : "2026-01-01",
  availableAt: i < 8 ? "2026-06-15" : "2026-11-06",
}));

function settings(case_, trials) {
  return { trials, start: case_.asOf, deadline: "2026-12-01", seed: 18097 + outcomes.indexOf(case_), holidays: [] };
}

function predictions(case_, trials) {
  const context = getInput({ project: case_.project, team: "random", settings: settings(case_, trials) });
  const { input, reference } = context;
  const taskEffort = input.tasks.map(task => task.effort);
  const basic = sum(taskEffort.map(task => task.base));
  const capacity = sum(input.people.map(person => person.availability.base));
  // Published baseline before observing the project, with a fixed planning estimate for serial work and calendar conversion.
  const leadTime = effort => effort / (0.35 * capacity) * 1.4 + 28;
  const random = randomGenerator(input.settings.seed);
  const three = stats(Array.from({ length: trials }, () => sum(taskEffort.map(task => triangular(task, random())))));
  const answers = new Map([
    ["bottom-up", { forecast: { p50: basic }, duration: leadTime(basic) }],
    ["three-point", { forecast: three, duration: leadTime(three.p50) }],
    ["analog", { forecast: reference.analogy, duration: reference.analogy && leadTime(reference.analogy.p50) }],
    ["parametric", { forecast: reference.parametric, duration: reference.parametric && leadTime(reference.parametric.p50) }],
  ]);
  const methods = [
    ["fixed-ai", { ...input, settings: { ...input.settings, distribution: { kind: "discrete", rows: [{ multiplier: 2, probability: 1 }] } } }],
    ["people", { ...input, tasks: input.tasks.map(task => ({ ...task, suitability: 1, difficulty: 1,
      aiShare: task.aiShare ? 0.6 : 0 })) }],
    ["people-and-tasks", input],
    ["calibrated", { ...input, settings: { ...input.settings, useCalibration: true } }],
  ];
  const calibration = [];
  for (const [method, candidate] of methods) {
    const result = simulate(candidate, { detail: false });
    if (result.calibration) calibration.push(...result.calibration.records);
    answers.set(method, { forecast: result.summary.effort, duration: result.summary.completion.p50 });
  }
  return { answers, trainingIds: reference.trainingIds, analogIds: reference.ids, calibration };
}

function metrics(rows) {
  if (!rows.length) return null;
  const misses = rows.map(row => row.p50 - row.actual);
  const actual = sum(rows.map(row => row.actual));
  const ratios = rows.filter(row => row.p50 > 0).map(row => row.actual / row.p50);
  const percentErrors = rows.filter(row => row.actual > 0).map(row => Math.abs(row.p50 / row.actual - 1));
  const byQuantile = key => {
    const data = rows.filter(row => Number.isFinite(row[key]));
    return data.length ? mean(data.map(row => +(row.actual <= row[key]))) : null;
  };
  const intervals = rows.filter(row => Number.isFinite(row.p10) && Number.isFinite(row.p90));
  const schedules = rows.filter(row => Number.isFinite(row.daysForecast) && Number.isFinite(row.daysActual));
  return {
    n: rows.length, actualToEstimate: ratios.length ? mean(ratios) : null, mae: mean(misses.map(Math.abs)),
    wape: actual > 0 ? sum(misses.map(Math.abs)) / actual : null,
    mdape: percentErrors.length ? stats(percentErrors).p50 : null,
    underestimate: mean(misses.map(miss => +(miss < 0))), overestimate: mean(misses.map(miss => +(miss > 0))),
    coverageP50: byQuantile("p50"), coverageP80: byQuantile("p80"), coverageP90: byQuantile("p90"),
    intervalWidth: intervals.length ? mean(intervals.map(row => row.p90 - row.p10)) : null,
    durationMAE: schedules.length ? mean(schedules.map(row => Math.abs(row.daysActual - row.daysForecast))) : null,
  };
}

function compareForecasts(forecasts) {
  return Object.fromEntries([...forecasts].map(([method, rows]) => [method, {
    originalScope: metrics(rows),
    includingChanges: metrics(rows.map(row => ({ ...row, actual: row.realized, daysActual: row.daysIncludingExternalDelay }))),
  }]));
}

function observedBacktest(records, readEstimate) {
  if (!Array.isArray(records) || !records.length) throw new Error("案件の実績を1件以上の配列で指定してください。");
  const forecasts = new Map([["three-point", []], ["detailed", []]]);
  const ids = new Set();
  const cases = records.map((record, index) => {
    const {
      id, estimate, estimatedOn, observedOn, originalScopePersonDays, additionalScopePersonDays, reworkPersonDays,
      elapsedDays, externalWaitDays,
    } = record ?? {};
    const name = `案件 ${index + 1}`;
    if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof estimate !== "string" || !estimate.trim()) {
      throw new Error(`${name}のIDの重複または初回見積JSONのパスを確認してください。`);
    }
    ids.add(id);
    const estimateDay = dateNumber(estimatedOn), observedDay = dateNumber(observedOn);
    if (estimateDay >= observedDay) throw new Error(`${id}の実績確定日は見積日より後にしてください。`);
    const personDays = [originalScopePersonDays, additionalScopePersonDays, reworkPersonDays];
    if (![...personDays, elapsedDays, externalWaitDays].every(value => Number.isFinite(value) && value >= 0) ||
        reworkPersonDays > originalScopePersonDays + additionalScopePersonDays || externalWaitDays > elapsedDays) {
      throw new Error(`${id}の実績人日、総経過日数、外部待ち日数の内訳を確認してください。`);
    }
    const report = readEstimate(estimate);
    if (report?.schemaVersion !== 1 || report.result?.estimate?.actualEffort > 0 || report.config?.progress) {
      throw new Error(`${id}の作業着手前に保存した見積JSONを指定してください。`);
    }
    const estimateSavedAt = report.savedAt ?? (Array.isArray(report.history) ? report.history.at(-1)?.savedAt : null) ?? null;
    if (estimateSavedAt !== null) {
      const instant = typeof estimateSavedAt === "string" ? Date.parse(estimateSavedAt) : NaN;
      if (!Number.isFinite(instant) || new Date(instant).toISOString() !== estimateSavedAt) {
        throw new Error(`${id}の見積JSONに記録された保存日時を確認してください。`);
      }
      const savedDay = dateNumber(estimateSavedAt.slice(0, 10));
      if (savedDay >= observedDay) throw new Error(`${id}は実績確定日より前に保存した見積JSONを指定してください。`);
      if (savedDay > estimateDay) throw new Error(`${id}の見積日が見積JSONの保存日より前です。`);
    }
    const summary = report.result?.summary;
    const values = [["three-point", summary?.original], ["detailed", summary?.effort]];
    for (const [method, forecast] of values) {
      if (!Number.isFinite(forecast?.p50) || !Number.isFinite(forecast?.p80) || forecast.p50 < 0 || forecast.p80 < forecast.p50) {
        throw new Error(`${id}の保存済み見積にP50・P80の人日が必要です。`);
      }
      forecasts.get(method).push({ ...forecast, actual: originalScopePersonDays,
        realized: originalScopePersonDays + additionalScopePersonDays, daysActual: null, daysIncludingExternalDelay: elapsedDays,
        daysForecast: method === "detailed" ? summary.completion?.p50 : null });
    }
    return { id, estimatedOn, observedOn, estimateSavedAt, originalScopePersonDays, additionalScopePersonDays, reworkPersonDays,
      elapsedDays, externalWaitDays, modelVersion: report.modelVersion };
  });
  const recorded = cases.filter(row => row.estimateSavedAt !== null).length;
  return { dataKind: "supplied-observations", estimateDates: { recorded, declaredOnly: cases.length - recorded },
    cases, models: compareForecasts(forecasts) };
}

function benchmark(trials = 350) {
  const start = performance.now();
  const forecasts = new Map(methods.map(method => [method, []]));
  const audits = [];
  for (const row of outcomes) {
    const { answers, trainingIds, analogIds, calibration } = predictions(row, trials);
    audits.push({ asOf: row.asOf, target: row.id, trainingIds, analogIds, calibration });
    for (const [method, values] of answers) {
      if (!values.forecast) continue;
      forecasts.get(method).push({ id: row.id, actual: row.effort, realized: row.effort + row.scopeEffort,
        daysActual: row.duration, daysIncludingExternalDelay: row.duration + row.externalDelay,
        daysForecast: values.duration, ...values.forecast });
    }
  }
  const models = compareForecasts(forecasts);
  const estimateStart = performance.now();
  const demonstration = estimate({ settings: { trials: 10000 } });
  const elapsed = performance.now() - estimateStart;
  return {
    synthetic: true, cases: outcomes.length, trials, models,
    audits, outcomes, forecastCount: sum([...forecasts.values()].map(rows => rows.length)),
    runtime: { backtestMs: Math.round(estimateStart - start), standard10000Ms: Math.round(elapsed) },
    standard: { project: demonstration.scope.id, work: demonstration.wbs.length, p50: demonstration.summary.effort.p50,
      p80: demonstration.summary.effort.p80, p90: demonstration.summary.effort.p90,
      acceptance: demonstration.summary.accepted, onTime: demonstration.summary.onTime },
  };
}

if (require.main === module) {
  const trials = process.argv[2] === undefined ? 350 : Number(process.argv[2]);
  if (!Number.isInteger(trials) || trials < 10 || trials > 5000) {
    console.error("試行数は10〜5,000の整数を指定してください。");
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify(benchmark(trials), null, 2) + "\n");
  }
}

module.exports = { benchmark, observedBacktest, outcomes, predictions, metrics };
