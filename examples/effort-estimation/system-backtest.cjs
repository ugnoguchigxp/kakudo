"use strict";

const { timestamp, GROUPS } = require("./system-input.js");
const { dateNumber } = require("../shared/effort-schedule.js");

const METRICS = {
  hours: "hours", inputTokens: "inputTokens", outputTokens: "outputTokens", equipmentHours: "equipmentHours",
  days: "duration", cost: "cost", costAtInitialRates: "cost",
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function recordMetrics(forecast, metrics, accepted) {
  const errors = {};
  for (const [metric, key] of Object.entries(METRICS)) {
    const range = forecast[key];
    if (metrics[metric] == null || !range || metric === "days" && accepted === false) continue;
    const actual = metrics[metric];
    const width = range.p90 - range.p10;
    errors[metric] = {
      actual, predicted: range.p50, absoluteError: Math.abs(actual - range.p50),
      underestimate: Math.max(0, actual - range.p50), contained: actual >= range.p10 && actual <= range.p90,
      width, intervalScore: width + 10 * (Math.max(0, range.p10 - actual) + Math.max(0, actual - range.p90)),
    };
  }
  return { errors, p80: forecast.acceptanceP80 == null || metrics.cost == null || accepted == null ? null : {
    budget: forecast.acceptanceP80, reached: Boolean(accepted && metrics.cost <= forecast.acceptanceP80),
  } };
}

function aggregate(rows, sampleCount, majorOverrun) {
  const mean = (records, select) => records.reduce((sum, row) => sum + select(row), 0) / records.length;
  const metrics = {};
  for (const key of Object.keys(METRICS)) {
    const data = rows.map(row => row.errors[key]).filter(Boolean);
    metrics[key] = { count: data.length, missing: sampleCount - data.length,
      ...(data.length ? { mae: mean(data, row => row.absoluteError), underestimateRate: mean(data, row => Number(row.underestimate > 0)),
        underestimateAmount: mean(data, row => row.underestimate), coverage80: mean(data, row => Number(row.contained)),
        intervalWidth: mean(data, row => row.width), intervalScore: mean(data, row => row.intervalScore),
        ...(key.startsWith("cost") ? { majorOverruns: data.filter(row => row.underestimate > majorOverrun).length } : {}) } : {}) };
  }
  const p80 = rows.map(row => row.p80).filter(Boolean);
  return { metrics, p80: { count: p80.length, missing: sampleCount - p80.length,
    reached: p80.length ? mean(p80, row => Number(row.reached)) : null } };
}

function observedSystemBacktest(records, readEstimate, { majorOverrun = 0 } = {}) {
  assert(Array.isArray(records) && records.length, "評価する開発実績を指定してください。");
  assert(Number.isFinite(majorOverrun) && majorOverrun >= 0, "予算超過と判定する金額を指定してください。");
  const paired = new Map([["adjusted", []], ["neutral", []]]);
  const ablations = new Map();
  const comparable = [];
  const ids = new Set();
  for (const record of records) {
    const { id, estimate, startedOn, startedAt, observedAt, actual, answers = {} } = record;
    assert(typeof id === "string" && id && !ids.has(id) && typeof estimate === "string", "実績の案件IDと見積ファイルを確認してください。");
    ids.add(id);
    if (startedAt) timestamp(startedAt, "開発の着手日時");
    else dateNumber(startedOn);
    timestamp(observedAt, "実績の利用可能日時");
    assert(actual && typeof actual === "object", id + " の当初範囲の実績を確認してください。");
    assert(actual.accepted == null || typeof actual.accepted === "boolean", id + " の実績受入状態を確認してください。");
    for (const metric of Object.keys(METRICS)) {
      const value = actual[metric];
      assert(value == null || Number.isFinite(value) && value >= 0, id + " の " + metric + " を確認してください。");
    }
    const report = readEstimate(estimate);
    const { config, result, savedAt } = report;
    const asOf = config?.bundle?.project?.asOf;
    assert(report.schemaVersion === 2 && result?.scenarios?.length && !report.parent && !config.bundle.project.synthetic,
      id + " は実案件の初回見積もりの保存版を指定してください。");
    timestamp(savedAt, "初回見積もりの保存日時");
    timestamp(asOf, "初回の見積基準日時");
    const projectDate = value => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(value));
    const sequence = startedAt ? savedAt <= startedAt && startedAt <= observedAt
      : projectDate(savedAt) < startedOn && projectDate(observedAt) >= startedOn;
    assert(asOf <= savedAt && observedAt > savedAt && sequence,
      id + " の見積、開発着手、実績確定の日時を確認してください。");
    assert(result.references.every(row => row.availableAt <= asOf && row.id !== id),
      id + " の初回見積もりに確定前の実績が混じっています。");
    const row = result.scenarios.find(candidate => Object.keys(candidate.answers).length === Object.keys(answers).length
      && Object.entries(candidate.answers).every(([key, value]) => value === answers[key]));
    if (!row) {
      comparable.push({ id, status: "unmatched-scenario", answers, savedAt });
      continue;
    }
    paired.get("adjusted").push(recordMetrics(row.summary, actual, actual.accepted));
    paired.get("neutral").push(recordMetrics(row.neutral, actual, actual.accepted));
    for (const [group, forecast] of Object.entries(row.ablations ?? {})) {
      if (!ablations.has(group)) ablations.set(group, { label: GROUPS[group], adjusted: [], neutralGroup: [] });
      const entry = ablations.get(group);
      entry.adjusted.push(recordMetrics(row.summary, actual, actual.accepted));
      entry.neutralGroup.push(recordMetrics(forecast, actual, actual.accepted));
    }
    comparable.push({ id, status: "matched", answers, savedAt, observedAt,
      ...(record.additionalScope ? { additionalScope: record.additionalScope } : {}),
      ...(record.reworkHours != null ? { reworkHours: record.reworkHours } : {}) });
  }
  const matched = paired.get("adjusted").length;
  return { schemaVersion: 2, records: records.length, matched, majorOverrun, cases: comparable,
    models: Object.fromEntries([...paired].map(([method, rows]) => [method, aggregate(rows, records.length, majorOverrun)])),
    conditions: Object.fromEntries([...ablations].map(([group, entry]) => [group, {
      label: entry.label, adjusted: aggregate(entry.adjusted, entry.adjusted.length, majorOverrun),
      neutralGroup: aggregate(entry.neutralGroup, entry.adjusted.length, majorOverrun),
    }])) };
}

module.exports = { observedSystemBacktest };
