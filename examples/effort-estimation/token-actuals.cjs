"use strict";

const { tokens, timestamp } = require("../../src/kakudo/js/effort/system-input.js");
const { amount } = require("../../src/kakudo/js/effort/system-estimate.js");

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function agree(actual, key, measured) {
  if (measured == null) return;
  check(actual[key] == null || Math.abs(actual[key] - measured) < 1e-6, "AI実績の明細と合計が一致しません。" + key);
  actual[key] = measured;
}

// Requests are an independent measurement stream. Never add them to the same task totals twice.
function reconcile(record, bundle, point, actual, seen) {
  const requests = record.aiRequests;
  if (actual.inputTokens != null) {
    const cache = ["cachedTokens","writeTokens","writeLongTokens"].reduce((n, key) => n + (actual[key] ?? 0), 0);
    check(cache <= actual.inputTokens, "AI実績のキャッシュ量が入力を超えています。");
  }
  if (requests == null) {
    if (actual.inputTokens != null && actual.outputTokens != null) agree(actual, "totalTokens", actual.inputTokens + actual.outputTokens);
    return null;
  }
  check(Array.isArray(requests) && typeof record.aiRequestsComplete === "boolean", "AIリクエスト明細と全件収集の有無を指定してください。");
  const models = new Map(bundle.pricing.models.map(m => [m.id, m]));
  const taskMap = new Map(point.taskRows.map(t => [t.id, t]));
  const original = [], additional = [];
  for (const request of requests) {
    const { id, model, task, purpose, at, scope = "original" } = request;
    const key = JSON.stringify([bundle.project.id, id]);
    check(typeof id === "string" && id.trim() && !seen.has(key), "AIリクエストIDが重複または未指定です。");
    seen.add(key);
    timestamp(at, "AI実行日時");
    check(at <= record.observedAt && (record.startedAt ? at >= record.startedAt :
      new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(at)) >= record.startedOn),
    "AI実行日時が計測期間外です。");
    check(scope === "original" || scope === "additional", "AI実績の対象範囲を確認してください。");
    check(Object.hasOwn(tokens.purposes, purpose) && typeof model === "string" && model.length,
      "AI実績のモデルと用途を指定してください。");
    check(request.inputTokens != null && request.outputTokens != null, "実測の入出力が欠けています。");
    const parts = tokens.partitions(request, true);
    const rate = models.get(model);
    const cacheKnown = ["cachedTokens", "writeTokens", "writeLongTokens"].every(k => request[k] != null);
    const tier = rate && (request.inputTokens > rate.threshold ? rate.longContext : rate);
    const priced = cacheKnown && parts.every(([kind]) => Number.isFinite(tier?.[kind + "Rate"]));
    const initial = priced ? parts.reduce((n, [kind, quantity]) =>
      n + amount({ owner: model, kind, requestInputTokens: request.inputTokens }, quantity, { models }).aiCost, 0) : null;
    check(request.aiCost == null || Number.isFinite(request.aiCost) && request.aiCost >= 0, "AIの実請求額を確認してください。");
    const expected = taskMap.get(task);
    const uses = point.ai?.rows.filter(r => r.task === task) ?? [];
    const planned = expected && (uses.length ? uses.some(r => r.purpose === purpose && r.status === "priced")
      : expected.entries.some(tokens.isToken));
    (scope === "additional" ? additional : original).push({
      id, at, model, task: task ?? null, stage: expected?.stage ?? null, purpose,
      outcome: request.outcome ?? null, retryReason: request.retryReason ?? null, planned: Boolean(planned),
      inputTokens: request.inputTokens, outputTokens: request.outputTokens, cachedTokens: request.cachedTokens ?? null,
      writeTokens: request.writeTokens ?? null, writeLongTokens: request.writeLongTokens ?? null,
      totalTokens: request.inputTokens + request.outputTokens, aiCostAtInitialRates: initial, aiCost: request.aiCost ?? null,
    });
  }
  const sum = (rows, key) => rows.every(r => r[key] != null) ? rows.reduce((n, r) => n + r[key], 0) : null;
  const totals = rows => Object.fromEntries(["inputTokens", "outputTokens", "cachedTokens", "writeTokens", "writeLongTokens",
    "totalTokens", "aiCostAtInitialRates", "aiCost"].map(k => [k, sum(rows, k)]));
  const measured = totals(original);
  if (record.aiRequestsComplete) {
    for (const [key, n] of Object.entries(measured)) agree(actual, key, n);
  } else {
    for (const [key, n] of Object.entries(measured)) {
      if (actual[key] != null && n != null) check(n <= actual[key] + 1e-6, "部分実績がAIの合計を超えています。" + key);
    }
  }
  if (actual.inputTokens != null && actual.outputTokens != null) agree(actual, "totalTokens", actual.inputTokens + actual.outputTokens);
  return { complete: record.aiRequestsComplete, requests: original, measured, additional: totals(additional),
    unplanned: totals(original.filter(r => !r.planned)), unallocated: totals(original.filter(r => !r.stage)),
    byPurpose: Object.fromEntries([...new Set(original.map(r => r.purpose))].map(purpose =>
      [purpose, totals(original.filter(r => r.purpose === purpose))])),
    byStage: Object.fromEntries([...new Set(original.map(r => r.stage).filter(Boolean))].map(stage =>
      [stage, totals(original.filter(r => r.stage === stage))])),
    priceDelta: measured.aiCost == null || measured.aiCostAtInitialRates == null ? null : measured.aiCost - measured.aiCostAtInitialRates };
}

function metrics(pairs, field, actualField, threshold) {
  const observed = pairs.filter(p => p.actual[actualField] != null);
  const sum = fn => observed.reduce((n, p) => n + fn(p), 0);
  const volume = sum(p => p.actual[actualField]);
  const error = p => p.actual[actualField] - p.prediction[field];
  return { count: observed.length, missing: pairs.length - observed.length, actual: volume,
    wape: volume ? sum(p => Math.abs(error(p))) / volume : null, underestimates: sum(p => Number(error(p) > 0)),
    shortfall: sum(p => Math.max(0, error(p))), majorOverruns: sum(p => Number(error(p) > threshold)) };
}

function compare(rows, majorTokens, majorCost) {
  const methods = ["base", "legacy", "scale10", "detail"];
  const calibration = new Set(rows.flatMap(r => r.references ?? []));
  const independentRows = rows.filter(r => !calibration.has(r.projectId) && !calibration.has(r.familyId));
  const eligible = independentRows.filter(r => r.actual.accepted === true && !r.incomplete && r.options &&
    methods.every(k => r.options[k]) && r.actual.totalTokens != null && r.actual.aiCostAtInitialRates != null);
  function results(group) {
    return Object.fromEntries(methods.map(method => {
      const pairs = group.filter(r => r.options?.[method]).map(r => ({ prediction: r.options[method], actual: r.actual }));
      return [method, { samples: pairs.length, totalTokens: metrics(pairs, "totalTokens", "totalTokens", majorTokens),
        inputTokens: metrics(pairs, "inputTokens", "inputTokens", majorTokens),
        outputTokens: metrics(pairs, "outputTokens", "outputTokens", majorTokens),
        aiCost: metrics(pairs, "aiCost", "aiCostAtInitialRates", majorCost) }];
    }));
  }
  const observed = independentRows.filter(r => r.actual.accepted === true && r.actual.totalTokens != null && r.options?.legacy);
  const positive = observed.filter(r => r.options.legacy.totalTokens > 0);
  const ratios = positive.map(r => r.actual.totalTokens / r.options.legacy.totalTokens).sort((a, b) => a - b);
  const zero = observed.filter(r => !r.options.legacy.totalTokens);
  const quantile = q => {
    if (!ratios.length) return null;
    const i = (ratios.length - 1) * q, lo = Math.floor(i);
    return ratios[lo] + (ratios[Math.ceil(i)] - ratios[lo]) * (i - lo);
  };
  const cohorts = [...new Set(eligible.map(r => r.cohort))];
  const paired = results(eligible);
  const better = (group, method) => ["aiCost", "totalTokens"].every(key => {
    const a = group.detail[key], b = group[method][key];
    return a.wape != null && b.wape != null && a.wape < b.wape && a.majorOverruns <= b.majorOverruns;
  });
  const byCohort = Object.fromEntries(cohorts.map(key => [key, results(eligible.filter(r => r.cohort === key))]));
  const independent = new Set(eligible.map(r => r.familyId ?? r.projectId));
  const sufficient = independent.size >= 20 && independent.size === eligible.length &&
    cohorts.filter(k => k !== "unspecified").length >= 2 && eligible.every(r => r.actual.aiCost != null && r.reconciled);
  return { majorTokens, majorCost, independent: independent.size, pairedCount: eligible.length, excluded: rows.length - eligible.length,
    usedAsReference: rows.length - independentRows.length,
    paired, byCohort, available: results(rows.filter(r => r.actual.accepted === true)),
    ratios: { count: ratios.length, q25: quantile(.25), median: quantile(.5), q75: quantile(.75),
      atLeastTen: ratios.filter(r => r >= 10).length, zeroForecast: zero.length,
      missingFromZero: zero.reduce((n, r) => n + r.actual.totalTokens, 0) },
    decision: !sufficient ? "unevaluated" : better(paired, "legacy") && better(paired, "base") &&
      Object.values(byCohort).every(g => better(g, "scale10")) ? "candidate" : "retain" };
}

module.exports = { reconcile, compare };
