(function (configModule) {
  "use strict";

  const { assumptions } = configModule;
  const moneyUnits = (yen) => Math.round(yen * 100);

  function makeEquipment(config) {
    const fastCount = Math.floor(config.machineCount * assumptions.fastShare);
    const fastCapacity = Math.max(1, Math.floor(config.maxPool * assumptions.fastCapacity));
    return Array.from({ length: config.machineCount }, (_, id) => {
      const fast = id >= config.machineCount - fastCount;
      return {
        id,
        fast,
        label: (fast ? "高速 " : "標準 ") + (fast ? id - (config.machineCount - fastCount) + 1 : id + 1),
        capacity: fast ? fastCapacity : config.maxPool,
        timeFactor: fast ? assumptions.fastTime : 1,
        costFactor: fast ? assumptions.fastCost : 1,
      };
    });
  }

  function createScheduler(config, equipment, observe, record) {
    const maximum = Math.max(...equipment.map((device) => device.capacity));
    const minimum = Math.min(...equipment.map((device) => device.capacity));
    const collectionWork = config.count * assumptions.collectWork;
    const budget = config.budgetEnabled ? Math.floor(config.budget * 100 + 1e-9) : Infinity;
    const collectionCost = moneyUnits(collectionWork * assumptions.wage);
    let stopped = null;
    let collected = false;
    let collectionComplete = 0;
    let time = 0;
    let cost = 0;
    let mixWork = 0;
    let retestWork = 0;
    let sampleVisits = 0;
    let tests = 0;
    let stages = 0;
    let wait = 0;
    let nextId = 1;
    const queued = [[], []];
    const heads = [0, 0];
    const bench = equipment.map((device) => ({ ...device, busy: 0, current: null }));
    const trace = record ? [] : null;

    function request(items, options, done) {
      if (stopped) return;
      if (items.length === 0 || items.length > maximum) throw new RangeError("プールが設備容量を超えています。");
      if (!collected) {
        if (collectionCost > budget) {
          stopped = "collection";
          return;
        }
        collected = true;
        collectionComplete = collectionWork / assumptions.collectionCrew;
        time = collectionComplete;
        cost = collectionCost;
      }
      const dependencies = options.dependencies ?? [];
      let stage = 1;
      for (const dependency of dependencies) stage = Math.max(stage, dependency.stage + 1);
      const repeats = config.ideal ? 1 : config.repeats;
      const group = items.length > 1;
      const mixing = group ? items.length * assumptions.mixWork : 0;
      const assayMinutes = group ? config.poolMinutes : config.individualMinutes;
      const assayCost = group ? config.poolCost : config.individualCost;
      const queue = queued[Number(items.length > minimum)];
      const evidence = [];
      let positives = 0;
      function combine(result, token) {
        evidence.push(token);
        positives += Number(result);
        if (evidence.length === repeats) done(positives > repeats / 2, evidence);
      }
      for (let repeat = 0; repeat < repeats; repeat++) {
        const retestSamples = (options.rework || repeat > 0) ? items.length : (options.retestSamples ?? 0);
        const handling = retestSamples * assumptions.retestWork;
        queue.push({
          id: nextId++, items, stage, mixing, handling, retestSamples,
          ready: time, assayMinutes, assayCost, done: combine,
          label: options.label, depth: options.depth ?? 0,
          dependencies, repeat: repeat + 1, repeats, selection: options.selection,
        });
      }
    }

    function assign(category) {
      const job = queued[category][heads[category]];
      if (!job) return false;
      const remaining = budget - cost;
      const labor = (job.mixing + job.handling) * assumptions.wage;
      let anyAffordable = false;
      let selected = null;
      let price;
      let duration;
      for (const device of bench) {
        if (device.capacity < job.items.length) continue;
        const candidatePrice = moneyUnits(job.assayCost * device.costFactor + labor);
        if (candidatePrice > remaining) continue;
        anyAffordable = true;
        if (device.current) continue;
        const candidateDuration = job.assayMinutes * device.timeFactor + job.mixing + job.handling;
        if (!selected || candidateDuration < duration || (candidateDuration === duration && candidatePrice < price)) {
          selected = device;
          duration = candidateDuration;
          price = candidatePrice;
        }
      }
      if (!anyAffordable) {
        stopped = "assay";
        return false;
      }
      if (!selected) return false;

      queued[category][heads[category]++] = null;
      const end = time + duration;
      const entry = record ? {
        id: job.id, items: job.items, machine: selected.id, start: time, end,
        stage: job.stage, depth: job.depth, label: job.label, rework: job.retestSamples > 0,
        dependencies: job.dependencies, repeat: job.repeat, repeats: job.repeats, cost: price / 100,
        retestSamples: job.retestSamples, selection: job.selection,
      } : null;
      selected.current = { job, end, entry };
      selected.busy += duration;
      if (entry) trace.push(entry);
      tests++;
      wait += time - job.ready;
      stages = Math.max(stages, job.stage);
      cost += price;
      mixWork += job.mixing;
      retestWork += job.handling;
      sampleVisits += job.items.length;
      return true;
    }

    function dispatch() {
      while (!stopped) {
        const small = queued[0][heads[0]];
        const large = queued[1][heads[1]];
        const first = large && (!small || large.id < small.id) ? 1 : 0;
        if (!assign(first) && (stopped || !assign(1 - first))) break;
      }
    }

    function run() {
      for (;;) {
        dispatch();
        let nextTime = Infinity;
        for (const device of bench) {
          if (device.current) nextTime = Math.min(nextTime, device.current.end);
        }
        if (nextTime === Infinity) break;
        time = nextTime;
        // All departures at a timestamp are visible before ready work is dispatched again.
        for (const device of bench) {
          const active = device.current;
          if (active?.end !== time) continue;
          device.current = null;
          const { job, entry } = active;
          const result = observe(job.items);
          if (entry) entry.positive = result;
          job.done(result, { id: job.id, stage: job.stage, end: time });
        }
      }
    }

    function summary() {
      const busy = bench.reduce((total, device) => total + device.busy, 0);
      const collection = collected ? collectionWork : 0;
      return {
        time, stages, cost: cost / 100, tests, sampleVisits, stopped, collectionComplete,
        averageWait: tests ? wait / tests : 0,
        utilization: time ? busy / (time * bench.length) : 0,
        equipment: record ? bench.map(({ current, ...device }) => device) : null,
        work: { collection, mixing: mixWork, retest: retestWork, total: collection + mixWork + retestWork },
      };
    }

    return { request, run, summary, trace, now: () => time };
  }

  const api = { createScheduler, makeEquipment };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingScheduler = api;
})(typeof module === "object" && module.exports ? require("./config.js") : globalThis.GroupTestingConfig);
