"use strict";

const { amount } = require("../../src/kakudo/js/effort/system-estimate.js");
const { prepare, timestamp, GROUPS } = require("../../src/kakudo/js/effort/system-input.js");
const { checksum } = require("../../src/kakudo/js/effort/system-record.js");
const { readSnapshot } = require("./system-report.js");
const { dateNumber } = require("../../src/kakudo/js/effort/schedule.js");

const usage = require("./token-actuals.cjs");

const METRICS = {
  totalTokens: "totalTokens", aiCost: "aiCost", aiCostAtInitialRates: "aiCost",
  hours: "hours", inputTokens: "inputTokens", outputTokens: "outputTokens", equipmentHours: "equipmentHours",
  writeTokens: "writeTokens", writeLongTokens: "writeLongTokens", cachedTokens: "cachedTokens", agentHours: "agentHours", days: "duration", cost: "cost", costAtInitialRates: "cost",
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function recordMetrics(forecast, metrics, accepted) {
  const errors = {};
  for (const [metric, key] of Object.entries(METRICS)) {
    const range = forecast[key] ?? (key === "cost" && forecast.spending
      ? { p10: forecast.spending[0], p50: forecast.spending[1], p90: forecast.spending[2] } : null);
    if (metrics[metric] == null || !range || metric === "days" && accepted !== true) continue;
    if (forecast.incompleteCost && metric.startsWith("cost")) continue;
    if (forecast.incompleteTokens && (metric.endsWith("Tokens") || metric.startsWith("aiCost"))) continue;
    const actual = metrics[metric];
    const width = range.p90 - range.p10;
    errors[metric] = {
      sampled: forecast.draws !== 0, actual, predicted: range.p50, absoluteError: Math.abs(actual - range.p50),
      underestimate: Math.max(0, actual - range.p50), contained: actual >= range.p10 && actual <= range.p90,
      width, intervalScore: width + 10 * (Math.max(0, range.p10 - actual) + Math.max(0, actual - range.p90)),
    };
  }
  return { errors, p80: forecast.acceptanceP80 == null || accepted == null || (accepted && metrics.cost == null) ? null : {
    budget: forecast.acceptanceP80, reached: Boolean(accepted && metrics.cost <= forecast.acceptanceP80),
  } };
}

function aggregate(rows, sampleCount, majorOverrun) {
  const mean = (records, select) => records.reduce((sum, row) => sum + select(row), 0) / records.length;
  const metrics = {};
  for (const key of Object.keys(METRICS)) {
    const data = rows.map(row => row.errors[key]).filter(Boolean);
    const sampled = data.filter(row => row.sampled);
    const volume = data.reduce((n, r) => n + r.actual, 0);
    metrics[key] = { count: data.length, missing: sampleCount - data.length,
      ...(data.length ? { mae: mean(data, row => row.absoluteError), underestimateRate: mean(data, row => Number(row.underestimate > 0)),
        underestimateAmount: mean(data, row => row.underestimate),
        underestimates: data.filter(row => row.underestimate > 0).length,
        wape: volume ? data.reduce((n, row) => n + row.absoluteError, 0) / volume : null,
        intervals: sampled.length, coverage80: sampled.length ? mean(sampled, row => Number(row.contained)) : null,
        intervalWidth: sampled.length ? mean(sampled, row => row.width) : null,
        intervalScore: sampled.length ? mean(sampled, row => row.intervalScore) : null,
        ...(key.startsWith("cost") ? { majorOverruns: data.filter(row => row.underestimate > majorOverrun).length } : {}) } : {}) };
  }
  const p80 = rows.map(row => row.p80).filter(Boolean);
  return { metrics, p80: { count: p80.length, missing: sampleCount - p80.length,
    reached: p80.length ? mean(p80, row => Number(row.reached)) : null } };
}

function reconcileActuals(record, bundle, row, actual, ai) {
  const stages = {}, tasks = [], seen = new Set();
  const prepared = prepare(bundle);
  for (const measured of record.tasks ?? []) {
    const task = row.point.taskRows.find(t => t.id === measured.id);
    assert(task && !seen.has(task.id), "実績の作業IDが重複または未定義です。");
    seen.add(task.id);
    const totals = {};
    const add = values => {
      for (const [key, value] of Object.entries(values)) totals[key] = (totals[key] ?? 0) + value;
    };
    const ids = new Set();
    for (const entry of measured.entries ?? []) {
      const old = task.entries.find(e => e.id === entry.id);
      assert(old && !ids.has(entry.id) && Number.isFinite(entry.quantity) && entry.quantity >= 0, "実測明細を確認してください。");
      ids.add(entry.id);
      add(amount(old, entry.quantity, prepared));
    }
    const complete = task.entries.every(e => ids.has(e.id));
    for (const key of ["waitDays", "reworkHours"]) {
      assert(measured[key] == null || Number.isFinite(measured[key]) && measured[key] >= 0, "実績の待ち時間・手戻りを確認してください。");
    }
    const cost = measured.cost ?? null;
    assert(cost == null || Number.isFinite(cost) && cost >= 0, "請求額を確認してください。");
    const result = { id: task.id, stage: task.stage, complete, cost, forecast: task.cost,
      atInitialRates: complete ? totals.cost ?? 0 : null,
      quantityDelta: complete ? (totals.cost ?? 0) - task.cost : null,
      priceDelta: complete && cost != null ? cost - (totals.cost ?? 0) : null,
      waitDays: measured.waitDays ?? null, reworkHours: measured.reworkHours ?? null,
      resources: complete ? totals : null };
    tasks.push(result);
    const stage = stages[task.stage] ??= { forecast: 0, cost: 0, hours: 0, delta: 0, missing: 0 };
    if (cost == null) stage.missing++;
    else {
      stage.forecast += task.cost;
      stage.cost += cost;
      stage.delta += cost - task.cost;
    }
    if (complete) stage.hours += totals.hours ?? 0;
  }
  const stageScores = {};
  const quantities = ["hours", "inputTokens", "cachedTokens", "writeTokens", "writeLongTokens", "outputTokens", "agentHours", "equipmentHours"];
  for (const stage of row.stages) {
    const entries = tasks.filter(t => t.stage === stage.id);
    const required = row.point.taskRows.filter(t => t.stage === stage.id).length;
    const missing = required - entries.length;
    const observed = {};
    if (!missing && entries.every(t => t.complete)) {
      for (const key of [...quantities, "cost", "aiCost"]) {
        if (ai && (key.endsWith("Tokens") || key === "aiCost" || key === "cost")) continue;
        const field = key === "cost" ? "costAtInitialRates" : key === "aiCost" ? "aiCostAtInitialRates" : key;
        observed[field] = entries.reduce((n, t) => n + (t.resources[key] ?? 0), 0);
      }
      if (!ai) observed.totalTokens = observed.inputTokens + observed.outputTokens;
    }
    if (ai?.complete && !ai.unallocated.totalTokens) {
      const measurement = ai.byStage[stage.id];
      for (const key of [...quantities.filter(k => k.endsWith("Tokens")), "totalTokens", "aiCost", "aiCostAtInitialRates"])
        observed[key] = measurement ? measurement[key] : 0;
      if (!missing && entries.every(t => t.complete) && observed.aiCostAtInitialRates != null) {
        observed.costAtInitialRates = observed.aiCostAtInitialRates + entries.reduce((n, t) => n + t.resources.cost - t.resources.aiCost, 0);
      }
    }
    if (!missing && entries.every(t => t.cost != null)) observed.cost = entries.reduce((n, t) => n + t.cost, 0);
    const prices = row.summary.stages?.[stage.id];
    const totals = { ...stage, totalTokens: stage.inputTokens + stage.outputTokens };
    const forecast = prices ?? Object.fromEntries([...quantities, "totalTokens", "aiCost", "cost"].filter(k => totals[k] != null)
      .map(k => [k, { p10: totals[k], p50: totals[k], p90: totals[k] }]));
    stageScores[stage.id] = recordMetrics({ ...forecast, draws: prices ? row.summary.draws : 0 }, observed);
    const detail = stages[stage.id] ??= { forecast: 0, cost: 0, hours: 0, delta: 0, missing: 0 };
    detail.missing += missing;
    detail.actual = observed;
    detail.hours = observed.hours ?? null;
  }
  if (tasks.length === row.point.taskRows.length && tasks.every(t => t.complete)) {
    const sum = key => tasks.reduce((s, t) => s + (t.resources[key] ?? 0), 0);
    for (const key of quantities) {
      if (record.aiRequests && key.endsWith("Tokens")) continue;
      actual[key] ??= sum(key);
      assert(Math.abs(actual[key] - sum(key)) < 1e-5, "実測明細と総量が一致しません。");
    }
    if (!ai) {
      actual.aiCostAtInitialRates ??= sum("aiCost");
      assert(Math.abs(actual.aiCostAtInitialRates - sum("aiCost")) < 1e-5, "初回単価でのAI費が一致しません。");
      actual.totalTokens ??= actual.inputTokens + actual.outputTokens;
      assert(Math.abs(actual.totalTokens - actual.inputTokens - actual.outputTokens) < 1e-5, "AI実績の総量が一致しません。");
    }
    if (actual.aiCostAtInitialRates != null) {
      const repriced = sum("cost") - sum("aiCost") + actual.aiCostAtInitialRates;
      actual.costAtInitialRates ??= repriced;
      assert(Math.abs(actual.costAtInitialRates - repriced) < 1e-5, "初回単価での合計が一致しません。");
    }
    if (tasks.every(t => t.cost != null)) {
      const billed = tasks.reduce((s, t) => s + t.cost, 0);
      actual.cost ??= billed;
      // Invoices can contain project-wide charges. Do not allocate the difference to a task.
    }
  }
  const tests = row.tests.map(t => {
    function hours(ids) {
      const linked = (ids ?? []).map(id => tasks.find(x => x.id === id));
      return linked.some(x => !x?.complete) ? null : linked.reduce((n, x) => n + (x.resources.hours ?? 0), 0);
    }
    return { id: t.id, setup: hours(t.setup), execution: hours([...t.execution, ...(t.additional ?? [])]), recovery: hours(t.recovery) };
  });
  const delta = actual.cost == null ? null : actual.cost - row.point.cost;
  const unallocated = delta == null ? null : delta - Object.values(stages).reduce((n, s) => n + s.delta, 0);
  return { actual, stages, stageScores, tasks, tests, delta, unallocated };
}

function recommendCalibration(candidate, baseline) {
  if (!candidate?.count || candidate.count !== baseline?.count || ![candidate, baseline].every(row =>
    [row.mae, row.majorOverruns, row.underestimateAmount].every(Number.isFinite)) || candidate.mae >= baseline.mae ||
      candidate.majorOverruns > baseline.majorOverruns || candidate.underestimateAmount > baseline.underestimateAmount) return "retain";
  return "candidate";
}

function observedSystemBacktest(records, readEstimate, { majorOverrun = 0, majorTokens = 0, through, from } = {}) {
  assert(Array.isArray(records) && records.length, "評価する開発実績を指定してください。");
  assert(Number.isFinite(majorOverrun) && majorOverrun >= 0, "予算超過と判定する金額を指定してください。");
  if (through) timestamp(through, "評価期限");
  if (from) timestamp(from, "評価の開始日時");
  if (from && through) assert(from <= through, "評価期間の順序を確認してください。");
  assert(Number.isFinite(majorTokens) && majorTokens >= 0, "重大なトークン超過量を指定してください。");
  const requestIds = new Set(), tokenRows = [];
  const excluded = [];
  const cohorts = new Map(), byStage = new Map(), comparisons = new Map();
  const paired = new Map([["adjusted", []], ["neutral", []]]);
  const ablations = new Map();
  const comparable = [];
  const unique = new Map(), reports = new Map();
  const signature = ({ actual, answers, tasks, additionalScope, state, reworkHours, baselines, aiRequests, aiRequestsComplete }) =>
    checksum({ actual, answers, tasks, additionalScope, state, reworkHours, baselines, aiRequests, aiRequestsComplete });
  const ordered = records.slice().sort((a, b) => String(a.observedAt).localeCompare(String(b.observedAt)));
  for (const record of ordered) {
    timestamp(record.observedAt, "実績の利用可能日時");
    if (through && record.observedAt > through) {
      excluded.push({ id: record.id, reason: "future" });
      continue;
    }
    if (!reports.has(record.estimate)) reports.set(record.estimate, readSnapshot(readEstimate(record.estimate)));
    const report = reports.get(record.estimate);
    if (from && report.savedAt < from) {
      excluded.push({ id: record.id, reason: "prior" });
      continue;
    }
    const key = JSON.stringify([report.config.bundle.project.id, report.id, record.scopeId ?? "original",
      record.interval ?? record.startedAt ?? record.startedOn]);
    const previous = unique.get(key);
    if (previous && signature(previous) !== signature(record)) {
      assert(record.corrects === previous.id && record.observedAt > previous.observedAt, "実績の訂正元と観測日時を確認してください。");
    }
    if (!previous || signature(previous) !== signature(record)) unique.set(key, record);
  }
  const submitted = records.length;
  records = [...unique.values()];
  const ids = new Set(), presented = [], integrated = [];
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
    if (actual.acceptedAt != null) {
      timestamp(actual.acceptedAt, "受入日時");
      assert(actual.accepted === true && actual.acceptedAt <= observedAt, "受入実績の日時を確認してください。");
    }
    assert(record.reworkHours == null || Number.isFinite(record.reworkHours) && record.reworkHours >= 0, "手戻り時間を確認してください。");
    const report = reports.get(estimate);
    const { config, result, savedAt } = report;
    const asOf = config?.bundle?.project?.asOf;
    assert(!report.parent && !config.bundle.project.synthetic,
      id + " は実案件の初回見積もりの保存版を指定してください。");
    const projectDate = value => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(value));
    const sequence = startedAt ? savedAt <= startedAt && startedAt <= observedAt
      : projectDate(savedAt) < startedOn && projectDate(observedAt) >= startedOn;
    assert(asOf <= savedAt && observedAt > savedAt && sequence,
      id + " の見積、開発着手、実績確定の日時を確認してください。");
    assert(result.references.every(row => row.availableAt <= asOf && row.id !== id),
      id + " の初回見積もりに確定前の実績が混じっています。");
    const cohort = config.bundle.project.cohort ?? "unspecified";
    assert(typeof cohort === "string" && cohort.trim(), "案件群を確認してください。");
    if (!cohorts.has(cohort)) cohorts.set(cohort, []);
    const first = result.scenarios[0];
    const row = result.scenarios.find(candidate => Object.keys(candidate.answers).length === Object.keys(answers).length
      && Object.entries(candidate.answers).every(([key, value]) => value === answers[key]));
    const measured = { ...actual };
    const ai = usage.reconcile(record, config.bundle, (row ?? first).point, measured, requestIds);
    const details = row ? reconcileActuals(record, config.bundle, row, measured, ai) : { actual: measured };
    if (ai) details.ai = ai;
    const observed = details.actual;
    const pending = observed.accepted == null || record.state === "pending";
    const final = pending ? {} : observed;
    const tokenOptions = first.point.ai?.options;
    tokenRows.push({ cohort, projectId: config.bundle.project.id, familyId: config.bundle.project.familyId, actual: final,
      references: result.references.flatMap(r => [r.id, r.projectId, r.familyId, r.parentProjectId].filter(Boolean)),
      incomplete: Boolean(first.point.ai?.unknown.length || first.point.ai?.gaps.length),
      reconciled: Boolean(ai?.complete && ai.priceDelta != null && Math.abs(ai.priceDelta) <= .5 &&
        ai.requests.every(request => Math.abs(request.aiCost - request.aiCostAtInitialRates) <= .5)),
      options: tokenOptions && Object.fromEntries(tokenOptions.map(o => [o.mode === "scale" ? "scale" + o.factor : o.mode, o])) });
    const offered = recordMetrics(first.summary, final, final.accepted);
    const scope = ({ project, pricing, settings, requirements, tests }) => checksum([
      project.id, project.source.text, project.asOf, requirements, pricing, settings.start, settings.deadline, settings.budget,
      settings.budgetMode ?? "total", settings.holidays, settings.seed, settings.trials,
      tests.map(t => [t.requirements, t.mandatory, t.method, t.coverageModel]),
    ]);
    const comparedVersions = {};
    for (const [method, path] of Object.entries(record.baselines ?? {})) {
      assert(["simple", "previous"].includes(method) && typeof path === "string", "比較方式と対照見積版を確認してください。");
      if (!reports.has(path)) reports.set(path, readSnapshot(readEstimate(path)));
      const other = reports.get(path);
      const prior = other.result.scenarios[0];
      assert(!other.parent && !other.config.bundle.project.synthetic && other.id !== report.id &&
        other.savedAt >= asOf && (startedAt ? other.savedAt <= startedAt : projectDate(other.savedAt) < startedOn) &&
        scope(other.config.bundle) === scope(config.bundle) && prior.id === first.id &&
        checksum(prior.tests.map(t => t.cases)) === checksum(first.tests.map(t => t.cases)) &&
        other.result.references.every(r => r.availableAt <= asOf && r.id !== id),
      "対照となる着手前の初回版の範囲・単価・回答・試行条件をそろえてください。");
      comparedVersions[method] = other.id;
      if (!comparisons.has(method)) comparisons.set(method, { adjusted: [], baseline: [] });
      const pair = comparisons.get(method);
      pair.adjusted.push(offered);
      pair.baseline.push(recordMetrics(prior.summary, final, final.accepted));
    }
    presented.push(offered);
    cohorts.get(cohort).push(offered);
    const mixture = result.mixture?.available ? recordMetrics(result.mixture, final, final.accepted) : null;
    if (mixture) integrated.push(mixture);
    const initial = { pending, comparedVersions, projectId: config.bundle.project.id, familyId: config.bundle.project.familyId, cohort, version: report.id, scenarioId: first.id, cost: first.point.cost, finish: first.point.finish,
      presented: offered.p80, integrated: mixture?.p80 ?? null };
    if (!row) {
      comparable.push({ id, status: "unmatched-scenario", answers, savedAt, observedAt, initial, details });
      continue;
    }
    for (const [stage, score] of Object.entries(details.stageScores)) {
      if (!byStage.has(stage)) byStage.set(stage, []);
      byStage.get(stage).push(pending ? { errors: {}, p80: null } : score);
    }
    paired.get("adjusted").push(recordMetrics(row.summary, final, final.accepted));
    paired.get("neutral").push(recordMetrics(row.neutral, final, final.accepted));
    for (const [group, forecast] of Object.entries(row.ablations ?? {})) {
      if (!ablations.has(group)) ablations.set(group, { label: GROUPS[group], adjusted: [], neutralGroup: [] });
      const entry = ablations.get(group);
      entry.adjusted.push(recordMetrics(row.summary, final, final.accepted));
      entry.neutralGroup.push(recordMetrics(forecast, final, final.accepted));
    }
    comparable.push({ id, status: "matched", answers, savedAt, observedAt, initial, details,
      realized: paired.get("adjusted").at(-1).p80, state: record.state ?? (observed.accepted == null ? "pending" : observed.accepted ? "accepted" : "failed"),
      ...(record.additionalScope ? { additionalScope: record.additionalScope } : {}),
      ...(record.reworkHours != null ? { reworkHours: record.reworkHours } : {}) });
  }
  const matched = paired.get("adjusted").length;
  const adjusted = aggregate(paired.get("adjusted"), records.length, majorOverrun);
  const neutral = aggregate(paired.get("neutral"), records.length, majorOverrun);
  const grouped = groups => Object.fromEntries([...groups].map(([key, rows]) =>
    [key, { records: rows.length, ...aggregate(rows, rows.length, majorOverrun) }]));
  return { schemaVersion: 2, records: records.length, duplicates: submitted - excluded.length - records.length, matched, majorOverrun, cases: comparable,
    period: { from: from ?? null, through: through ?? records.map(r => r.observedAt).sort().at(-1) ?? null }, excluded,
    tokenComparison: usage.compare(tokenRows, majorTokens, majorOverrun),
    presentedByCohort: grouped(cohorts), realizedByStage: grouped(byStage),
    comparisons: Object.fromEntries([...comparisons].map(([key, pair]) => {
      const adjusted = aggregate(pair.adjusted, pair.adjusted.length, majorOverrun);
      const baseline = aggregate(pair.baseline, pair.baseline.length, majorOverrun);
      return [key, { adjusted, baseline, decision: recommendCalibration(adjusted.metrics.cost, baseline.metrics.cost) }];
    })),
    pending: comparable.filter(c => c.initial.pending).length,
    calibration: recommendCalibration(adjusted.metrics.cost, neutral.metrics.cost),
    presented: aggregate(presented, records.length, majorOverrun), integrated: aggregate(integrated, records.length, majorOverrun),
    models: Object.fromEntries([...paired].map(([method, rows]) => [method, aggregate(rows, records.length, majorOverrun)])),
    conditions: Object.fromEntries([...ablations].map(([group, entry]) => [group, {
      label: entry.label, adjusted: aggregate(entry.adjusted, entry.adjusted.length, majorOverrun),
      neutralGroup: aggregate(entry.neutralGroup, entry.adjusted.length, majorOverrun),
    }])) };
}

// The estimate keeps only a dated aggregate. Do not carry source files or measurements into the next project.
function evaluationSummary(report, project) {
  assert(report?.schemaVersion === 2 && report.records > 0 && report.cases?.length === report.records,
    "第2版の実績評価結果を指定してください。");
  const through = timestamp(report.period?.through, "評価期限");
  assert(through <= project.asOf && report.cases.every(row => row.observedAt <= through &&
    row.initial.projectId !== project.id && (!project.familyId || row.initial.familyId !== project.familyId)),
  "同一案件、派生案件または見積基準日時より後の実績が含まれています。");
  const value = project.cohort ? report.presentedByCohort[project.cohort] : report.presented;
  assert(value?.metrics?.cost, "同じ案件群の評価実績がありません。");
  const { count, missing, mae, wape, majorOverruns, underestimates } = value.metrics.cost;
  return { through, cohort: project.cohort ?? "全案件群", source: checksum(report),
    count, missing, mae, wape, majorOverruns, underestimates,
    ...(report.tokenComparison ? { tokenComparison: {
      decision: report.tokenComparison.decision, pairedCount: report.tokenComparison.pairedCount,
      median: report.tokenComparison.ratios.median, atLeastTen: report.tokenComparison.ratios.atLeastTen,
    } } : {}) };
}

module.exports = { observedSystemBacktest, recommendCalibration, evaluationSummary };
