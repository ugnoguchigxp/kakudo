(() => {
  "use strict";

  const node = typeof module === "object";
  const { requireThat } = node ? require("./topology.js") : globalThis.Kakudo.incident.topology;
  const { distribution } = node ? require("./recovery.js") : globalThis.Kakudo.incident.recovery;
  const { randomGenerator, triangular, quantile } = node ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const { fluid } = node ? require("../batch/recovery.js") : globalThis.Kakudo.batch.recovery;

  function hash(value) {
    let seed = 2166136261;
    for (const char of value) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
    return seed;
  }

  function indexedStream(seed, trial) {
    const base = (seed ^ Math.imul(trial + 1, 0x9E3779B9)) >>> 0;
    return (name) => randomGenerator((base ^ hash(name)) >>> 0)();
  }

  function draw(value, uniform) {
    if (!value.history) return triangular(value, uniform);
    return value.history[Math.floor(uniform * value.history.length)];
  }

  function metrics(values) {
    if (!values.length) return { mean: null, p50: null, p80: null, p90: null, p99: null, max: null };
    values.sort((a, b) => a - b);
    return { mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      p50: quantile(values, 0.5), p80: quantile(values, 0.8), p90: quantile(values, 0.9), p99: quantile(values, 0.99), max: values.at(-1) };
  }

  function histogram(values) {
    if (!values.length) return [];
    if (values[0] === values.at(-1)) return [{ low: values[0], high: values[0], count: values.length }];
    const lower = values[0], width = (values.at(-1) - lower) / 12;
    const bins = Array.from({ length: 12 }, (_, index) => ({ low: lower + width * index, high: lower + width * (index + 1), count: 0 }));
    for (const value of values) bins[Math.min(bins.length - 1, Math.floor((value - lower) / width))].count++;
    return bins;
  }

  function setup(input) {
    const raw = input.timing ?? {};
    const trials = raw.trials ?? 400, seed = raw.seed ?? 42;
    const rto = input.rtoMinutes ?? null;
    requireThat(Number.isSafeInteger(trials) && trials >= 1 && trials <= 20000, "モンテカルロ試行数は1〜20000です。");
    requireThat(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xFFFFFFFF, "乱数シードは32ビット非負整数です。");
    requireThat(rto == null || Number.isFinite(rto) && rto > 0, "RTOを確認してください。");
    const backlog = input.backlog ?? null;
    if (backlog !== null) {
      requireThat(Number.isSafeInteger(backlog.initial) && backlog.initial >= 0 && Number.isFinite(backlog.arrivalPerMinute) &&
        backlog.arrivalPerMinute >= 0 && Number.isFinite(backlog.recoveryPerMinute) && backlog.recoveryPerMinute > 0,
      "バックログの件数と到着・処理能力を確認してください。");
    }
    const scale = distribution(raw.sharedDelayMultiplier ?? 1);
    requireThat(scale.low > 0, "共有遅延倍率には正の値が必要です。");
    const detection = distribution(raw.detection ?? { low: 1, base: 3, high: 10 });
    const investigation = distribution(raw.investigation ?? { low: 3, base: 8, high: 25 });
    const information = distribution(raw.additionalInformation ?? 0);
    return { trials, seed, rto, scale, detection, investigation, information, backlog,
      confidence: raw.provenance === "observed" && [detection, investigation, information].every((value) => value.history && value.history.length >= 20)
        ? "実測入力あり" : "合成値・仮定による概算" };
  }

  function trial(plan, config, index) {
    const uniform = indexedStream(config.seed, index);
    const detect = draw(config.detection, uniform("detect"));
    const investigate = draw(config.investigation, uniform("investigate"));
    const information = draw(config.information, uniform("additional-information"));
    // Lookup and infrastructure investigation can be assigned to different operators.
    const repairStart = detect + Math.max(investigate + information, plan.lookupMinutes);
    const end = new Map(), failed = new Set();
    let attempted = 0, cost = plan.lookupCost ?? 0, temporary = repairStart, permanent = repairStart, data = repairStart;
    let peak = config.backlog?.initial ?? 0, clearance = 0;
    for (const action of plan.steps) {
      if (action.after.some((dependency) => failed.has(dependency))) {
        failed.add(action.id);
        continue;
      }
      const start = Math.max(repairStart, ...action.after.map((id) => end.get(id))) + action.confirmationMinutes;
      const factor = action.sharedDelayGroup ? draw(config.scale, uniform("shared/" + action.sharedDelayGroup)) : 1;
      let duration = factor * draw(action.minutes, uniform("duration/" + action.id));
      if (action.type === "DRAIN_BACKLOG" && config.backlog) {
        const { initial, arrivalPerMinute, recoveryPerMinute } = config.backlog;
        const variation = 0.8 + 0.4 * uniform("backlog-arrival");
        const recentArrival = Math.min(recoveryPerMinute + arrivalPerMinute, arrivalPerMinute * variation);
        peak = initial + Math.ceil(recentArrival * Math.max(0, start - repairStart));
        clearance = fluid(peak, recentArrival, recoveryPerMinute / factor);
        if (clearance === null) {
          failed.add(action.id);
        } else {
          duration += clearance;
        }
      }
      const finish = start + duration;
      cost += action.cost;
      attempted += action.recordIds.length;
      end.set(action.id, finish);
      if (uniform("outcome/" + action.id) < action.failureProbability) failed.add(action.id);
      if (action.phase === "restore") temporary = Math.max(temporary, finish);
      if (action.phase === "permanent") permanent = Math.max(permanent, finish);
      if (action.phase === "data") data = Math.max(data, finish);
    }
    const total = Math.max(temporary, permanent, data, ...end.values());
    return { succeeded: failed.size === 0, total, detect, investigate, information,
      temporary: temporary - repairStart, permanent: permanent - repairStart, data: data - repairStart,
      attempted, cost, peak, clearance, affected: plan.affectedProcessingCount ?? 0 };
  }

  function estimate(recovery, input) {
    const config = setup(input);
    const options = recovery.options.filter(({ verification }) => verification.status === "FEASIBLE");
    const results = [];
    for (const plan of options) {
      const samples = Array.from({ length: config.trials }, (_, index) => trial(plan, config, index));
      const successes = samples.filter(({ succeeded }) => succeeded);
      const total = successes.map((row) => row.total);
      const summary = metrics(total);
      results.push({
        planId: plan.id, completedTrials: successes.length, successRate: successes.length / config.trials,
        rtoProbability: config.rto === null ? null : successes.filter((row) => row.total <= config.rto).length / config.trials,
        recoveryMinutes: summary, histogram: histogram(total),
        detectMinutes: metrics(samples.map((row) => row.detect)), investigationMinutes: metrics(samples.map((row) => row.investigate)),
        additionalInformationMinutes: metrics(samples.map((row) => row.information)),
        temporaryMinutesAfterInvestigation: metrics(successes.map((row) => row.temporary)),
        permanentMinutesAfterInvestigation: metrics(successes.map((row) => row.permanent)),
        dataMinutesAfterInvestigation: metrics(successes.map((row) => row.data)),
        replayRecordsReached: metrics(samples.map((row) => row.attempted)),
        affectedProcessing: metrics(samples.map((row) => row.affected)),
        recoveryCost: metrics(samples.map((row) => row.cost)), backlogPeak: metrics(samples.map((row) => row.peak)),
        clearanceMinutes: metrics(successes.map((row) => row.clearance).filter(Number.isFinite)),
      });
    }
    return { trials: config.trials, seed: config.seed, rtoMinutes: config.rto, confidence: config.confidence, plans: results,
      basis: "分位点は完了した試行、RTO達成率は失敗を含む全試行。共通乱数を使い、同じ依存先には共通遅延倍率を適用。" };
  }

  const api = { estimate, setup };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).simulation = api;
})();
