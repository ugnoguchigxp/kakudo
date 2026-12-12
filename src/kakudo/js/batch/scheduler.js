(() => {
  "use strict";

  const node = typeof module === "object";
  const { SECOND, milliseconds, EPSILON } = node ? require("./model.js") : globalThis.Kakudo.batch.model;
  const { nextWindow } = node ? require("./calendar.js") : globalThis.Kakudo.batch.calendar;
  const { randomGenerator } = node ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;

  class ReadyQueue {
    constructor(occurrences) {
      this.items = [];
      this.occurrences = occurrences;
    }

    before(left, right) {
      if (left.time !== right.time) return left.time < right.time;
      const a = this.occurrences[left.index], b = this.occurrences[right.index];
      return a.job.priority !== b.job.priority ? a.job.priority > b.job.priority : left.index < right.index;
    }

    push(item) {
      let position = this.items.length;
      this.items.push(item);
      while (position > 0) {
        const parent = (position - 1) >>> 1;
        if (!this.before(item, this.items[parent])) break;
        this.items[position] = this.items[parent];
        position = parent;
      }
      this.items[position] = item;
    }

    pop() {
      const top = this.items[0], last = this.items.pop();
      if (!this.items.length) return top;
      let position = 0;
      while (2 * position + 1 < this.items.length) {
        let child = 2 * position + 1;
        if (child + 1 < this.items.length && this.before(this.items[child + 1], this.items[child])) child++;
        if (!this.before(this.items[child], last)) break;
        this.items[position] = this.items[child];
        position = child;
      }
      this.items[position] = last;
      return top;
    }
  }

  function commit(job) {
    return Math.min(job.deadline, job.freshness);
  }

  function plannedDuration(job) {
    return Math.max(1, milliseconds(job.duration.base * job.volume));
  }

  function lockKeys(job) {
    return job.exclusionGroup ? [["job:" + job.id, job.maxConcurrency], ["group:" + job.exclusionGroup, 1]] :
      [["job:" + job.id, job.maxConcurrency]];
  }

  function retryDelay(retry, count, jitter) {
    if (retry.policy === "immediate") return 0;
    const delay = retry.interval * (retry.policy === "backoff" || retry.policy === "jitter" ? 2 ** (count - 1) : 1);
    return Math.round(delay * (retry.policy === "jitter" ? 0.5 + jitter : 1));
  }

  function attempt(op, start, members, options) {
    const { job } = op;
    const modeled = plannedDuration(job);
    const duration = (member) => options.durations?.[member] ?? modeled;
    const memberWork = members.length > 1 ? members.map(duration) : null;
    const work = memberWork ? memberWork.reduce((total, elapsed) => total + elapsed, 0) : duration(op.index);
    let end = start + (job.interruptible ? Math.min(job.retry.timeout, work) : work);
    let status = work > job.retry.timeout ? "timeout" : "completed";
    const outage = options.outage;
    if (outage && start < outage.end && end > outage.start && job.usage.some(({ resource }) => resource.id === outage.resource)) {
      if (start >= outage.start) end = Math.min(end, start + SECOND);
      else if (job.interruptible) end = outage.start;
      status = "outage";
    }
    return { index: op.index, start, end, status, work, members, memberWork };
  }

  function fulfilled(result) {
    return result?.status === "completed" || result?.status === "merged";
  }

  function dispatch(model, calendar, offsets, options = {}) {
    const { occurrences, availability } = calendar;
    const results = new Array(occurrences.length), runs = [];
    const attempts = new Uint8Array(occurrences.length);
    const initial = new Float64Array(occurrences.length).fill(NaN);
    const lastFinish = new Float64Array(occurrences.length).fill(NaN);
    const waiters = new Map(), active = new Map(), mergeOwners = new Map(), groups = new Map();
    const locks = new Map(model.jobs.map((job) => [job.id, lockKeys(job)]));
    const events = new ReadyQueue(occurrences);
    const desired = (op) => op.release + (offsets.get(op.job.id) ?? 0) + (options.startDelay ?? 0);
    const enqueue = (index, time) => events.push({ index, time });
    const waitFor = (index, required, time) => {
      if (!waiters.has(required)) waiters.set(required, []);
      waiters.get(required).push({ index, time });
    };
    const finish = (index, status, reason, end, start = initial[index]) => {
      results[index] = { status, reason, start: Number.isNaN(start) ? null : start, end };
      if (waiters.has(index)) {
        for (const waiting of waiters.get(index)) enqueue(waiting.index, Math.max(waiting.time, end));
        waiters.delete(index);
      }
    };

    // A later job occurrence cannot reserve an exclusion group ahead of a ready occurrence.
    for (const op of occurrences) enqueue(op.index, desired(op));
    while (events.items.length) {
      const { index, time } = events.pop();
      if (results[index] || mergeOwners.has(index)) continue;
      const op = occurrences[index], { job, release } = op;
      const previous = results[op.previous];
      const retrying = attempts[index] > 0;
      const latest = release + job.latest;
      const needs = op.needs.map((required) => results[required]);
      if (job.requiredEnvironment && job.requiredEnvironment !== job.environment) {
        finish(index, "unplaced", "environment", time);
        continue;
      }
      if (op.needs.includes(-1) || needs.some((result) => result && !fulfilled(result))) {
        finish(index, "unplaced", "dependency", time);
        continue;
      }
      if (!retrying && job.policy === "skip" && op.previous >= 0 && (!previous || previous.end > time)) {
        finish(index, "skipped", "overlap-policy", time);
        continue;
      }
      const unresolved = op.needs.find((required) => !results[required]);
      const ordered = job.policy === "queue" || job.policy === "merge";
      const waitingFor = unresolved ?? (ordered && op.previous >= 0 && !previous ? op.previous : -1);
      if (waitingFor >= 0) {
        waitFor(index, waitingFor, time);
        continue;
      }

      let start = Math.max(time, release + job.earliest, ...needs.map((result) => result.end));
      if (op.parent >= 0 && !retrying) {
        start = Math.max(start, results[op.parent].end + (offsets.get(job.id) ?? 0) + (options.startDelay ?? 0));
      }
      if (ordered && previous) start = Math.max(start, previous.end);
      const existingGroup = groups.get(index) ?? [index];
      const estimate = Math.min(job.interruptible ? job.retry.timeout : Infinity, plannedDuration(job) * existingGroup.length);
      const available = nextWindow(availability.get(job.id), start, estimate);
      const groupLatest = Math.min(latest, ...existingGroup.map((member) => occurrences[member].release + job.latest));
      if (available > groupLatest) {
        const reason = start > groupLatest ? "latest-start" : "window";
        const failedAt = retrying ? lastFinish[index] : Math.max(time, Number.isFinite(available) ? groupLatest : time);
        for (const member of existingGroup) finish(member, retrying ? "failed" : "unplaced", reason, failedAt);
        continue;
      }

      start = available;
      for (const [key, limit] of locks.get(job.id)) {
        const endings = active.get(key);
        if (!endings) continue;
        while (endings.length && endings[0] <= time) endings.shift();
        if (endings.length >= limit) start = Math.max(start, endings[0]);
      }
      if (start > time) {
        enqueue(index, start);
        continue;
      }

      const members = existingGroup;
      if (!retrying && job.policy === "merge") {
        for (let next = op.next; next >= 0; next = occurrences[next].next) {
          const candidate = occurrences[next];
          const longer = plannedDuration(job) * (members.length + 1);
          if (results[next] || desired(candidate) > start || start < candidate.release + job.earliest ||
              start > candidate.release + job.latest ||
              candidate.needs.some((required) => !fulfilled(results[required]) || results[required].end > start) ||
              longer > job.retry.timeout || nextWindow(availability.get(job.id), start, longer) !== start) break;
          members.push(next);
          mergeOwners.set(next, index);
        }
        groups.set(index, members);
      }

      const run = attempt(op, start, members, options);
      runs.push(run);
      for (const member of members) if (Number.isNaN(initial[member])) initial[member] = start;
      lastFinish[index] = run.end;
      attempts[index]++;
      for (const [key] of locks.get(job.id)) {
        if (!active.has(key)) active.set(key, []);
        const endings = active.get(key);
        endings.push(run.end);
        if (endings.length > 1) endings.sort((left, right) => left - right);
      }
      if (run.status !== "completed" && job.retry.idempotent === true && attempts[index] <= job.retry.limit) {
        const jitter = options.jitter?.[index] ?? 0.5;
        enqueue(index, run.end + retryDelay(job.retry, attempts[index], jitter));
      } else {
        for (const member of members) {
          const status = run.status !== "completed" ? "failed" : member === index ? "completed" : "merged";
          const reason = run.status === "completed" ? null :
            job.retry.limit && job.retry.idempotent !== true ? "idempotency" : run.status;
          finish(member, status, reason, run.end);
        }
      }
    }

    return { results, runs };
  }

  function bounds(job) {
    const max = Math.min(job.latest, commit(job) - plannedDuration(job),
      job.trigger.period == null ? Infinity : job.trigger.period - 1);
    return [job.earliest, Math.max(job.earliest, max)];
  }

  function hashUnit(input) {
    let hash = 2166136261;
    for (let index = 0; index < input.length; index++) hash = Math.imul(hash ^ input.charCodeAt(index), 16777619);
    return (hash >>> 0) / 2 ** 32;
  }

  function offsetVariants(model) {
    const rng = randomGenerator(model.seed);
    const variants = Object.fromEntries(["current", "random", "uniform", "hash"].map((name) => [name, new Map()]));
    const groups = new Map();
    const jobs = model.jobs.slice().sort((left, right) => left.id < right.id ? -1 : left.id === right.id ? 0 : 1);
    for (const job of jobs) {
      const { trigger } = job;
      const [low, high] = bounds(job);
      variants.current.set(job.id, job.current);
      variants.random.set(job.id, Math.round(low + (high - low) * rng()));
      variants.hash.set(job.id, Math.round(low + (high - low) * hashUnit(job.site.id + "/" + job.id)));
      const phase = trigger.kind === "elapsed" ? [trigger.period, trigger.anchor % trigger.period] :
        [trigger.times ?? trigger.parent, trigger.kind === "local" ? job.site.tz : null];
      const key = JSON.stringify([trigger.kind, phase]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(job);
    }
    for (const group of groups.values()) {
      group.forEach((job, index) => {
        const [low, high] = bounds(job);
        const span = Math.min(job.trigger.period ?? Infinity, high - low + 1);
        variants.uniform.set(job.id, Math.min(high, low + Math.round(span * index / group.length)));
      });
    }
    return variants;
  }

  function compare(left, right) {
    for (let index = 0; index < left.length; index++) {
      if (Math.abs(left[index] - right[index]) > EPSILON) return left[index] - right[index];
    }
    return 0;
  }

  function sampledOccurrences(plan, job, model) {
    const relevant = plan.byJob.get(job.id).filter((op) =>
      op.release >= model.start - (job.trigger.period ?? job.latest) && op.release < model.end);
    if (relevant.length <= 28) return relevant;
    return Array.from({ length: 28 }, (_, index) => relevant[Math.round(index * (relevant.length - 1) / 27)]);
  }

  function greedy(model, plan, variants, stopAt) {
    const { start, end } = model;
    const resolution = Math.max(model.resolution, Math.ceil((end - start) / 100000));
    const slots = Math.ceil((end - start) / resolution);
    const grid = new Map(), offsets = new Map(variants.uniform);
    const ordered = model.jobs.slice().sort((left, right) => right.priority - left.priority ||
      right.cpu * plannedDuration(right) - left.cpu * plannedDuration(left) ||
      right.memory - left.memory);
    const column = (key) => {
      if (!grid.has(key)) grid.set(key, new Float64Array(slots));
      return grid.get(key);
    };

    function place(job, windows, releases, demands, offset, save) {
      const pressure = [0, 0, 0, 0, 0, 0];
      const duration = plannedDuration(job);
      for (const op of releases) {
        const proposed = op.release + offset;
        if (nextWindow(windows, proposed, duration) !== proposed || proposed + duration > op.release + commit(job)) {
          pressure[0]++;
          continue;
        }
        const first = Math.max(0, Math.floor((proposed - start) / resolution));
        const last = Math.min(slots, Math.ceil((proposed + duration - start) / resolution));
        for (const [key, demand, cap, rank] of demands) {
          if (!demand) continue;
          const values = column(key);
          for (let index = first; index < last; index++) {
            const combined = save ? (values[index] += demand) : values[index] + demand;
            if (cap != null) pressure[1] += Math.max(0, combined - cap) / Math.max(1, cap);
            pressure[rank] = Math.max(pressure[rank], combined / (cap || 1));
          }
        }
      }
      return pressure;
    }

    let placed = 0;
    for (const job of ordered) {
      if (performance.now() >= stopAt) break;
      const [low, high] = bounds(job);
      const windows = plan.availability.get(job.id);
      const releases = sampledOccurrences(plan, job, model);
      const interval = Math.max(resolution, Math.ceil((high - low) / (48 * resolution)) * resolution);
      const choices = new Set([low, high, variants.uniform.get(job.id), variants.hash.get(job.id),
        Math.min(high, Math.max(low, job.current))]);
      for (let offset = low; offset <= high; offset += interval) choices.add(offset);
      for (const { release } of releases) {
        const opening = nextWindow(windows, release + low, plannedDuration(job)) - release;
        if (opening <= high) choices.add(opening);
      }
      const demands = [["cpu", job.cpu, null, 3], ["memory", job.memory, null, 4], ["workers", job.workers, null, 5]];
      if (job.exclusionGroup) demands.unshift(["group:" + job.exclusionGroup, 1, 1, 2]);
      for (const { key, resource, amount, bursts } of job.usage) {
        const total = amount + bursts.reduce((sum, burst) => sum + burst.count, 0);
        const demand = job.volume * (resource.mode === "rate" ? total * SECOND / plannedDuration(job) : total);
        const limit = resource.windowLimit == null ? null : resource.windowLimit * SECOND / resource.window;
        const cap = resource.capacity == null ? limit : limit == null ? resource.capacity : Math.min(resource.capacity, limit);
        // Unknown units do not dictate the comparison of otherwise unrelated resources.
        if (cap != null) demands.unshift(["resource:" + key, demand, cap, 2]);
      }
      let best = offsets.get(job.id), score = null;
      for (const offset of choices) {
        const proposal = [...place(job, windows, releases, demands, offset, false), offset];
        if (!score || compare(proposal, score) < 0) {
          score = proposal;
          best = offset;
        }
        if (performance.now() >= stopAt) break;
      }
      offsets.set(job.id, best);
      place(job, windows, releases, demands, best, true);
      placed++;
    }
    return { offsets, placed, complete: placed === ordered.length };
  }

  const api = { commit, plannedDuration, retryDelay, lockKeys, fulfilled, dispatch, offsetVariants, greedy, compare };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).batch ??= {}).scheduler = api;
})();
