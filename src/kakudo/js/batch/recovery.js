(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND } = node ? require("./model.js") : globalThis.Kakudo.batch.model;
  const { randomGenerator } = node ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const { retryDelay, plannedDuration, commit } = node ? require("./scheduler.js") : globalThis.Kakudo.batch.scheduler;

  const policies = {
    immediate: "即時", fixed: "固定間隔", backoff: "指数バックオフ", jitter: "ジッター",
    roundRobin: "拠点順で再処理", priority: "優先度順で再処理",
  };

  function fluid(backlog, arrivalPerMinute, recoveryPerMinute) {
    if (!backlog) return 0;
    return recoveryPerMinute === null || recoveryPerMinute <= arrivalPerMinute ? null :
      backlog / (recoveryPerMinute - arrivalPerMinute);
  }

  function roundRobin(items) {
    const sites = new Map(), ordered = [];
    for (const item of items) {
      if (!sites.has(item.job.site.id)) sites.set(item.job.site.id, []);
      sites.get(item.job.site.id).push(item);
    }
    for (let depth = 0; ordered.length < items.length; depth++) {
      for (const queue of sites.values()) if (depth < queue.length) ordered.push(queue[depth]);
    }
    return ordered;
  }

  function peakPerMinute(times) {
    times.sort((left, right) => left - right);
    let peak = 0, first = 0;
    for (let index = 0; index < times.length; index++) {
      while (times[index] - times[first] >= 60 * SECOND) first++;
      peak = Math.max(peak, index - first + 1);
    }
    return peak;
  }

  function replay(id, delayed, outage, arrivalRate, seed) {
    const retries = [], requests = [];
    const rng = randomGenerator(seed);
    let held = 0, exhausted = 0;
    for (const op of delayed) {
      const { retry } = op.job;
      if (retry.idempotent !== true || !retry.limit) {
        held++;
        continue;
      }
      if (id === "roundRobin" || id === "priority") {
        requests.push({ ...op, ready: outage.end });
        continue;
      }
      let retryAt = op.ready;
      for (let count = 1; count <= retry.limit; count++) {
        retryAt += SECOND + retryDelay({ ...retry, policy: id }, count, rng());
        retries.push(retryAt);
        if (retryAt >= outage.end) {
          requests.push({ ...op, ready: retryAt });
          break;
        }
        if (count === retry.limit) exhausted++;
      }
    }
    const order = id === "roundRobin" ? roundRobin(requests) : requests.sort((a, b) =>
      a.ready - b.ready || (id === "priority" ? b.job.priority - a.job.priority : 0) ||
      a.release - b.release || a.index - b.index);
    const admitted = [], remaining = outage.recoveryRate === null ? null : outage.recoveryRate - arrivalRate;
    let next = outage.end, clearedAt = outage.end, missed = 0;
    if (remaining > 0) {
      const slot = 60 * SECOND / remaining;
      for (const op of order) {
        const start = Math.max(next, op.ready);
        const end = start + plannedDuration(op.job);
        const late = end > op.release + commit(op.job);
        if (late) missed++;
        clearedAt = Math.max(clearedAt, end);
        admitted.push({ jobId: op.job.id, siteId: op.job.site.id, from: start, to: end, late });
        next = start + slot;
      }
    }
    const uncleared = delayed.length - admitted.length;
    return { id, label: policies[id], held, exhausted, recovered: admitted.length, uncleared, missed,
      attempts: retries.length, retryPeakPerMinute: peakPerMinute(retries),
      recoveryPeakPerMinute: peakPerMinute(admitted.map(({ from }) => from)),
      recoveredMinutes: uncleared ? null : (clearedAt - outage.end) / SECOND / 60, admitted };
  }

  function assess(model, calendar, execution, offsets) {
    const outage = model.outage;
    if (!outage) return null;
    const usesResource = (op) => op.job.usage.some(({ resource }) => resource.id === outage.resource);
    const affected = calendar.occurrences.filter((op) => op.release >= outage.start && op.release < outage.end && usesResource(op));
    const delayed = new Map(affected.map((op) => [op.index, { ...op, ready: Math.min(outage.end - 1,
      Math.max(outage.start, op.release + (offsets.get(op.job.id) ?? 0))) }]));
    let carryIn = 0;
    for (const run of execution.runs) {
      if (run.start >= outage.start || run.end <= outage.start) continue;
      for (const index of run.members) {
        const op = calendar.occurrences[index];
        if (!usesResource(op) || delayed.has(index)) continue;
        carryIn++;
        delayed.set(index, { ...op, ready: outage.start });
      }
    }
    const backlog = [...delayed.values()].sort((left, right) => left.ready - right.ready || left.index - right.index);
    const arrivalPerMinute = affected.length / ((outage.end - outage.start) / SECOND / 60);
    return { resource: outage.resource, start: outage.start, end: outage.end, backlog: backlog.length, carryIn,
      arrivalPerMinute, recoveryPerMinute: outage.recoveryRate, fluidMinutes: fluid(backlog.length, arrivalPerMinute, outage.recoveryRate),
      policies: Object.keys(policies).map((policy) => replay(policy, backlog, outage, arrivalPerMinute, model.seed)) };
  }

  const api = { fluid, assess };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).recovery = api;
})();
