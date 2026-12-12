(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND, EPSILON } = node ? require("./model.js") : globalThis.Kakudo.batch.model;
  const { firstAfter, intersect, subtract, nextWindow } = node ? require("./calendar.js") : globalThis.Kakudo.batch.calendar;
  const { fulfilled, lockKeys } = node ? require("./scheduler.js") : globalThis.Kakudo.batch.scheduler;

  const fields = ["cpu", "memory", "workers", "io", "rps", "users", "temporaryGb", "concurrency"];
  const CPU = 2, MEMORY = 3, WORKERS = 4, IO = 5, RPS = 6, USERS = 7, TEMP = 8, CONCURRENCY = 9;
  const zero = () => fields.map(() => 0);

  function add(events, start, end, amounts, from, to) {
    if (end <= from || start >= to || start >= end) return;
    if (!amounts.some(Boolean)) return;
    events.push([Math.max(start, from), amounts, 1], [Math.min(end, to), amounts, -1]);
  }

  function sweep(events, from, to, width = fields.length) {
    events.sort((left, right) => left[0] - right[0]);
    const values = Array(width).fill(0), output = [];
    let position = 0, previous = from;
    while (position < events.length) {
      const time = events[position][0];
      if (time > previous) output.push([previous, time, ...values]);
      while (position < events.length && events[position][0] === time) {
        const [, amounts, sign] = events[position++];
        for (let index = 0; index < width; index++) values[index] += amounts[index] * sign;
      }
      for (let index = 0; index < width; index++) {
        if (Math.abs(values[index]) < 1e-11) values[index] = 0;
      }
      previous = time;
    }
    if (previous < to) output.push([previous, to, ...values]);
    return output;
  }

  function aligned(left, right, visit) {
    let a = 0, b = 0;
    while (a < left.length && b < right.length) {
      const service = left[a], batch = right[b];
      const start = Math.max(service[0], batch[0]), end = Math.min(service[1], batch[1]);
      if (start < end) visit(start, end, service, batch);
      if (service[1] <= batch[1]) a++;
      if (batch[1] <= service[1]) b++;
    }
  }

  function combine(service, batch) {
    const points = [];
    aligned(service, batch, (from, to, left, right) => {
      points.push([from, to, ...fields.map((_, index) => left[index + 2] + right[index + 2])]);
    });
    return points;
  }

  function describe(series, from, to) {
    const peaks = zero(), means = zero(), integrals = zero();
    let activeSeconds = 0;
    for (const [start, end, ...values] of series) {
      const seconds = (Math.min(end, to) - Math.max(start, from)) / SECOND;
      if (seconds <= 0) continue;
      if (values[CONCURRENCY - 2] > 0) activeSeconds += seconds;
      values.forEach((value, index) => {
        peaks[index] = Math.max(peaks[index], value);
        integrals[index] += seconds * value;
        means[index] = integrals[index] * SECOND / (to - from);
      });
    }
    const named = (values) => Object.fromEntries(fields.map((field, index) => [field, values[index]]));
    return { peaks: named(peaks), means: named(means), integrals: named(integrals), activeSeconds };
  }

  function profileOf(series) {
    let area = 0;
    const prefix = series.map(([start, end, value]) => {
      const previous = area;
      area += value * (end - start) / SECOND;
      return previous;
    });
    return (time) => {
      const index = firstAfter(series, time, (point) => point[0]) - 1;
      if (index < 0) return 0;
      const [start, end, value] = series[index];
      return prefix[index] + (Math.min(time, end) - start) * value / SECOND;
    };
  }

  function rolling(series, bursts, window, from, to) {
    const checkpoints = new Set([from, to]);
    for (const [time] of series) {
      if (time > from && time < to) checkpoints.add(time);
      if (time + window > from && time + window < to) checkpoints.add(time + window);
    }
    for (const [time] of bursts) {
      if (time > from && time < to) checkpoints.add(time);
      if (time + window > from && time + window < to) checkpoints.add(time + window);
    }
    const area = profileOf(series);
    const count = [0];
    for (const [, value] of bursts) count.push(count.at(-1) + value);
    const times = [...checkpoints].sort((left, right) => left - right);
    let left = 0, right = 0, peak = 0, at = from;
    for (const time of times) {
      const cutoff = time - window;
      while (left < bursts.length && bursts[left][0] < cutoff) left++;
      while (right < bursts.length && bursts[right][0] < time) right++;
      const continuous = area(time) - area(cutoff);
      const before = continuous + count[right] - count[left];
      if (before > peak) {
        peak = before;
        at = time;
      }
      while (left < bursts.length && bursts[left][0] === cutoff) left++;
      while (right < bursts.length && bursts[right][0] === time) right++;
      const after = continuous + count[right] - count[left];
      if (time < to && after > peak) {
        peak = after;
        at = time;
      }
    }
    return { observed: peak, at };
  }

  function reportResource(group, from, to, verifiedTo, loadStart, detailed) {
    const { resource, bursts } = group;
    const series = sweep(group.events, loadStart, verifiedTo, 1);
    bursts.sort((left, right) => left[0] - right[0]);
    let peak = 0, verifiedPeak = 0, at = from, secondsOver = 0;
    const hotspots = [];
    for (const [start, end, value] of series) {
      if (end <= from) continue;
      if (start < to) peak = Math.max(peak, value);
      if (value > verifiedPeak) {
        verifiedPeak = value;
        at = Math.max(start, from);
      }
      if (resource.capacity !== null && value > resource.capacity + EPSILON) {
        const beginning = Math.max(start, from);
        secondsOver += (end - beginning) / SECOND;
        if (hotspots.length < 12) hotspots.push({ from: beginning, to: end, value });
      }
    }
    const check = (kind, limit, observed, time) => ({
      kind, limit, observed, at: time, excess: Math.max(0, observed - limit),
    });
    const checks = resource.capacity === null ? [] : [check("capacity", resource.capacity, verifiedPeak, at)];
    if (resource.windowLimit !== null) {
      const value = rolling(series, bursts, resource.window, from, verifiedTo);
      checks.push(check("window", resource.windowLimit, value.observed, value.at));
    }
    if (resource.burstLimit !== null) {
      const value = rolling(series, bursts, resource.burstWindow, from, verifiedTo);
      checks.push(check("burst", resource.burstLimit, value.observed, value.at));
    }
    const area = profileOf(series);
    const total = area(to) - area(from) + bursts.reduce((sum, [time, value]) => sum + (time >= from && time < to ? value : 0), 0);
    const report = { id: resource.id, kind: resource.kind ?? resource.id, scope: resource.scope,
      mode: resource.mode, unit: resource.unit ?? null, peak, total, average: total * SECOND / (to - from), checks,
      secondsOver, hotspots, unknown: checks.length === 0, windowSeconds: resource.window === null ? null : resource.window / SECOND,
      burstSeconds: resource.burstWindow / SECOND };
    if (detailed) Object.assign(report, { series, bursts });
    return report;
  }

  function resourceGroups(model, calendar, execution, options, verifiedTo) {
    const { loadStart, calendars } = calendar;
    const resourceGroups = new Map(), serviceEvents = [], batchEvents = [], regional = new Map();
    const { start, end } = model;
    const serviceFactor = options.serviceFactor ?? 1, batchFactor = options.batchFactor ?? 1;
    const serviceCpuFactor = options.serviceCpuFactor ?? 1, batchCpuFactor = options.batchCpuFactor ?? 1;
    const regionFor = (site) => {
      if (!regional.has(site.region)) regional.set(site.region, { service: [], batch: [] });
      return regional.get(site.region);
    };
    const groupFor = ({ key, resource }) => {
      if (!resourceGroups.has(key)) resourceGroups.set(key, { resource, events: [], bursts: [] });
      return resourceGroups.get(key);
    };

    function addService(site, load, from, to, hoursFactor) {
      const factor = hoursFactor * serviceFactor;
      const amounts = [load.cpu * factor * serviceCpuFactor, load.memory + load.requestMemory * factor, 0,
        load.io * factor, load.requests * factor, load.users * factor, 0, 0];
      add(serviceEvents, from, to, amounts, start, verifiedTo);
      add(regionFor(site).service, from, to, amounts, start, verifiedTo);
      for (const item of load.usage) {
        const cpuFactor = item.resource.kind === "cpu" ? serviceCpuFactor : 1;
        add(groupFor(item).events, from, to, [item.amount * factor * cpuFactor, 0], loadStart, verifiedTo);
      }
    }

    for (const site of model.sites.values()) {
      if (site.service) {
        const business = calendars.get(site.id).business;
        const full = [[loadStart, verifiedTo]];
        for (const [from, to] of intersect(full, business)) addService(site, site.service, from, to, 1);
        for (const [from, to] of subtract(full, business)) addService(site, site.service, from, to, site.offHoursFactor);
      }
      for (const row of site.explicitService) addService(site, row.load, row.from, row.to, 1);
    }

    let transferredGb = 0, interRegionGb = 0, regionalInterRegionGb = 0;
    const activeSites = new Set();
    for (const run of execution.runs) {
      if (run.end <= loadStart || run.start >= verifiedTo) continue;
      const { job } = calendar.occurrences[run.index];
      const factor = job.volume * batchFactor;
      const amounts = [job.cpu * factor * batchCpuFactor, job.memory * factor, job.workers,
        job.io * factor, 0, 0, job.temporaryGb * factor, 1];
      add(batchEvents, run.start, run.end, amounts, start, verifiedTo);
      add(regionFor(job.site).batch, run.start, run.end, amounts, start, verifiedTo);
      const evaluatedMs = Math.min(run.end, end) - Math.max(run.start, start);
      if (evaluatedMs > 0) {
        activeSites.add(job.site.id);
        const transfer = job.networkGb * factor * run.members.length * evaluatedMs / run.work;
        transferredGb += transfer;
        interRegionGb += transfer * job.site.network.crossRegionFraction;
        regionalInterRegionGb += transfer * job.site.network.regionalCrossRegionFraction;
      }
      for (const item of job.usage) {
        const { resource, amount, bursts } = item;
        const group = groupFor(item);
        const cpuFactor = resource.kind === "cpu" ? batchCpuFactor : 1;
        const quantity = amount * factor * cpuFactor;
        if (resource.mode === "capacity") {
          add(group.events, run.start, run.end, [quantity, quantity], loadStart, verifiedTo);
          continue;
        }
        let segmentStart = run.start;
        for (const elapsed of run.memberWork ?? [run.work]) {
          if (segmentStart >= run.end) break;
          const segmentEnd = Math.min(run.end, segmentStart + elapsed);
          const rate = quantity * SECOND / elapsed;
          add(group.events, segmentStart, segmentEnd, [rate, rate], loadStart, verifiedTo);
          for (const burst of bursts) {
            const time = segmentStart + Math.min(burst.offset, elapsed - 1);
            if (time >= loadStart && time < segmentEnd && time < verifiedTo) {
              group.bursts.push([time, burst.count * factor]);
            }
          }
          segmentStart = segmentEnd;
        }
      }
    }
    return { resourceGroups, serviceEvents, batchEvents, regional, transferredGb, interRegionGb, regionalInterRegionGb, activeSites };
  }

  function collect(model, calendar, execution, options = {}) {
    const { start, end } = model;
    let verifiedTo = end;
    for (const run of execution.runs) {
      const index = run.members[0];
      if (calendar.occurrences[index].release < end && run.end > verifiedTo) verifiedTo = run.end;
    }
    const groups = resourceGroups(model, calendar, execution, options, verifiedTo);
    const service = sweep(groups.serviceEvents, start, verifiedTo);
    const batch = sweep(groups.batchEvents, start, verifiedTo);
    const shared = combine(service, batch);
    const peakBatchPart = { cpu: 0, memory: 0 };
    let cpuPeak = 0, memoryPeak = 0;
    aligned(service, batch, (from, to, serviceRow, batchRow) => {
      if (from >= end || to <= start) return;
      if (serviceRow[CPU] + batchRow[CPU] > cpuPeak) {
        cpuPeak = serviceRow[CPU] + batchRow[CPU];
        peakBatchPart.cpu = batchRow[CPU];
      }
      if (serviceRow[MEMORY] + batchRow[MEMORY] > memoryPeak) {
        memoryPeak = serviceRow[MEMORY] + batchRow[MEMORY];
        peakBatchPart.memory = batchRow[MEMORY];
      }
    });
    let fixedMemoryGb = 0;
    for (const site of model.sites.values()) {
      if (site.service) fixedMemoryGb += site.service.memory;
      else {
        let coveredUntil = start, minimum = Infinity;
        for (const row of site.explicitService) {
          if (row.from >= end) break;
          if (row.to <= start) continue;
          if (row.from > coveredUntil) break;
          coveredUntil = row.to;
          minimum = Math.min(minimum, row.load.memory);
        }
        if (coveredUntil >= end) fixedMemoryGb += minimum;
      }
    }
    const regional = Object.fromEntries([...groups.regional].map(([region, events]) => {
      const service = sweep(events.service, start, verifiedTo), batch = sweep(events.batch, start, verifiedTo);
      return [region, { service, batch }];
    }));
    const resources = Object.fromEntries([...groups.resourceGroups].map(([key, group]) => [key,
      reportResource(group, start, end, verifiedTo, calendar.loadStart, options.detailed)]));
    const sharedDbPeak = (unit) => {
      const events = [];
      for (const { resource, events: group } of groups.resourceGroups.values()) {
        if (resource.kind !== "db" || resource.unit !== unit) continue;
        for (const event of group) events.push(event);
      }
      const peak = { total: 0, batch: 0 };
      for (const [from, to, value, batch] of sweep(events, calendar.loadStart, verifiedTo, 2)) {
        if (from < end && to > start && value > peak.total) Object.assign(peak, { total: value, batch });
      }
      return peak;
    };
    const dbQueries = sharedDbPeak("queries/s");
    return { service, batch, shared, regional, resources, verifiedTo,
      transferredGb: groups.transferredGb, interRegionGb: groups.interRegionGb, regionalInterRegionGb: groups.regionalInterRegionGb,
      activeSites: groups.activeSites,
      dbQps: dbQueries.total, dbConnections: sharedDbPeak("connections").total,
      peakBatchPart: { ...peakBatchPart, dbQps: dbQueries.batch }, fixedMemoryGb,
      peaks: { service: describe(service, start, end), batch: describe(batch, start, end), shared: describe(shared, start, end) } };
  }

  function verify(model, calendar, execution, loads, options = {}) {
    const { start, end } = model;
    const { occurrences, availability } = calendar;
    const failures = [], counts = {};
    const issue = (code, details) => {
      counts[code] = (counts[code] ?? 0) + 1;
      if (failures.length < 200) failures.push({ code, ...details });
    };
    const firstRun = new Map(), finalRun = new Map(), limits = new Map();
    for (const run of execution.runs) {
      for (const index of run.members) {
        if (!firstRun.has(index)) firstRun.set(index, run);
        finalRun.set(index, run);
      }
      if (run.end <= start || run.start >= loads.verifiedTo) continue;
      const op = occurrences[run.index], { job } = op;
      for (const index of run.members) {
        const member = occurrences[index], ref = { index, start: run.start, end: run.end };
        if (run.start < member.release + job.earliest || run.start > member.release + job.latest || run.end <= run.start) issue("start", ref);
        if (nextWindow(availability.get(job.id), run.start, run.end - run.start) !== run.start) issue("window", ref);
        if (job.requiredEnvironment && job.requiredEnvironment !== job.environment) issue("environment", ref);
        for (const required of member.needs) {
          const result = execution.results[required];
          if (!fulfilled(result) || result.end > run.start) issue("dependency", { ...ref, required });
        }
        const first = firstRun.get(index) === run;
        if (first && options.offsets) {
          const origin = member.parent >= 0 ? execution.results[member.parent]?.end : member.release;
          if (run.start < origin + (options.offsets.get(job.id) ?? 0) + (options.startDelay ?? 0)) issue("offset", ref);
        }
      }
      for (const [key, cap] of lockKeys(job)) {
        if (!limits.has(key)) limits.set(key, { cap, events: [] });
        add(limits.get(key).events, run.start, run.end, [1], start, loads.verifiedTo);
      }
    }
    for (const [key, { cap, events }] of limits) {
      for (const [from, to, value] of sweep(events, start, loads.verifiedTo, 1)) {
        if (value > cap) issue("concurrency", { key, from, to, observed: value, limit: cap });
      }
    }

    let target = 0, deadlineMet = 0, freshnessMet = 0, missed = 0, lateSeconds = 0, failed = 0, skipped = 0, merged = 0;
    const waiting = new Map();
    const queue = [];
    for (const op of occurrences) {
      if (op.release >= end) continue;
      const result = execution.results[op.index], first = firstRun.get(op.index);
      const done = fulfilled(result);
      const queueEnd = first?.start ?? result?.end ?? op.release + op.job.latest;
      add(queue, op.release, queueEnd, [1], start, end);
      if (op.release < start) continue;
      target++;
      const last = finalRun.get(op.index);
      const ref = { index: op.index, time: result?.end ?? op.release + op.job.deadline };
      if (!done) {
        issue(result?.reason ?? "missing", ref);
        if (result?.status === "skipped") skipped++;
        else failed++;
      } else {
        if (!first || last?.status !== "completed" || last.end !== result.end ||
            (result.status === "merged" && op.job.policy !== "merge")) issue("execution", ref);
        if (result.status === "merged") merged++;
      }
      if (done && result.end <= op.release + op.job.deadline) deadlineMet++;
      else issue("deadline", ref);
      if (done && result.end <= op.release + op.job.freshness) freshnessMet++;
      else issue("freshness", ref);
      if (!done || result.end > op.release + Math.min(op.job.deadline, op.job.freshness)) missed++;
      if (done) lateSeconds += Math.max(0, result.end - op.release - op.job.deadline) / SECOND;
      const local = waiting.get(op.job.site.id) ?? { seconds: 0, count: 0 };
      local.seconds += (queueEnd - op.release) / SECOND;
      local.count++;
      waiting.set(op.job.site.id, local);
    }

    let resourceViolations = 0, resourceExcess = 0, peakUtilization = 0;
    for (const [key, resource] of Object.entries(loads.resources)) {
      for (const check of resource.checks) {
        const ratio = check.observed / (check.limit || 1);
        peakUtilization = Math.max(peakUtilization, ratio);
        if (check.excess <= EPSILON) continue;
        resourceViolations++;
        resourceExcess += check.excess / (check.limit || 1);
        issue("resource", { key, ...check });
      }
    }
    const avgWaitBySite = Object.fromEntries([...waiting].map(([id, value]) => [id, value.seconds / value.count]));
    const waits = Object.values(avgWaitBySite);
    const peakQueue = sweep(queue, start, end, 1).reduce((peak, point) => Math.max(peak, point[2]), 0);
    const executionViolations = Object.entries(counts).reduce((count, [key, value]) =>
      count + (["deadline", "freshness", "resource"].includes(key) ? 0 : value), 0);
    const hard = executionViolations + missed;
    return { target, deadlineMet, freshnessMet, missed, failed, skipped, merged, lateSeconds, counts, failures, hard,
      resourceViolations, resourceExcess, peakUtilization, peakQueue, avgWaitBySite,
      waitSpread: waits.length ? Math.max(...waits) - Math.min(...waits) : 0,
      deadlineRate: target ? deadlineMet / target : 1, freshnessRate: target ? freshnessMet / target : 1,
      feasible: hard === 0 && resourceViolations === 0 };
  }

  const api = { fields, CPU, MEMORY, WORKERS, IO, RPS, USERS, TEMP, CONCURRENCY, sweep, aligned, combine, describe,
    rolling, collect, verify };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).loads = api;
})();
