(function (configModule, factory, math, algorithms, simulation) {
  "use strict";

  function planFor(method, config, size = config.groupSize) {
    const requested = algorithms.methodById[method].hwang ? config.maxPool : size;
    const group = method === "individual" ? 1 : Math.min(requested, config.maxPool, config.count);
    return { method, size: group, id: `${method}:${group}` };
  }

  function makePlans(config) {
    const comparison = algorithms.methods.filter((method) => algorithms.methodAvailable(method, config))
      .map(({ id }) => planFor(id, config));
    const plans = new Map(comparison.map((plan) => [plan.id, plan]));
    const optimum = math.bestDorfman(config.count, config.rate / 100, config.maxPool).size;
    const max = Math.min(config.count, config.maxPool);
    const sizes = new Set([
      ...Array.from({ length: Math.min(max, 12) }, (_, index) => index + 1),
      16, 24, 32, 48, config.groupSize, optimum, max,
    ].filter((size) => size >= 2 && size <= max));
    for (const size of sizes) {
      const plan = planFor("dorfman", config, size);
      plans.set(plan.id, plan);
    }
    for (const size of new Set([4, 8, optimum, max].filter((value) => value >= 2 && value <= max))) {
      const plan = planFor("binary", config, size);
      plans.set(plan.id, plan);
    }
    return { comparison, plans: [...plans.values()] };
  }

  function quantiles(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    function at(q) {
      const index = q * (sorted.length - 1);
      const floor = Math.floor(index);
      return sorted[floor] + (sorted[Math.ceil(index)] - sorted[floor]) * (index - floor);
    }
    return { low: at(0.05), median: at(0.5), high: at(0.95), values: sorted };
  }

  function summarize(plan, samples, config) {
    const totals = {};
    const keys = [
      "tests", "stages", "time", "cost", "sampleVisits", "utilization", "averageWait", "collection",
      "mixing", "retest", "work", "defectives", "detected", "missed", "falseRejected",
      "unresolved", "heldDefects", "escaped", "allFound", "exact", "stopped",
    ];
    for (const key of keys) totals[key] = samples.reduce((total, sample) => total + sample[key], 0);
    const mean = Object.fromEntries(keys.map((key) => [key, totals[key] / samples.length]));
    const upper = math.riskUpper(totals.escaped, samples.length, configModule.assumptions.confidence);
    const worstHold = Math.max(...samples.map((sample) => sample.unresolved)) / config.count;
    const eligible = !totals.stopped && upper <= config.riskLimit / 100 && worstHold <= config.holdLimit / 100;
    return {
      plan, mean, eligible, upper, worstHold, escapedDays: totals.escaped, stoppedDays: totals.stopped,
      detectionRate: totals.defectives ? totals.detected / totals.defectives : null,
      distributions: { tests: quantiles(samples.map((sample) => sample.tests)), cost: quantiles(samples.map((sample) => sample.cost)) },
    };
  }

  function pareto(entries) {
    return entries.filter((entry) => !entries.some((other) => other !== entry
      && other.mean.cost <= entry.mean.cost + 1e-6 && other.upper <= entry.upper
      && (other.mean.cost < entry.mean.cost - 1e-6 || other.upper < entry.upper)))
      .sort((a, b) => a.mean.cost - b.mean.cost || b.upper - a.upper);
  }

  function createStudy(config, prepared = simulation.prepare(config)) {
    const { comparison, plans } = makePlans(config);
    const samples = plans.map(() => []);
    let trial = 0;
    let index = 0;
    let seed;
    let day;

    function step() {
      if (trial >= config.trials) return false;
      if (index === 0) {
        seed = factory.mixSeed(config.seed, 0xafbed083 + trial);
        day = factory.drawDay(config, prepared.layout, seed);
      }
      const { evaluation, schedule } = simulation.runDay(config, prepared, plans[index], seed, day);
      samples[index].push({
        ...evaluation, ...schedule, ...schedule.work,
        work: schedule.work.total, stopped: Number(Boolean(schedule.stopped)),
      });
      index++;
      if (index === plans.length) {
        index = 0;
        trial++;
      }
      return trial < config.trials;
    }

    function result() {
      if (trial !== config.trials) throw new Error("モンテカルロ試行が完了していません。");
      const entries = plans.map((plan, position) => summarize(plan, samples[position], config));
      const byPlan = new Map(entries.map((entry) => [entry.plan.id, entry]));
      const objective = config.objective;
      const secondary = objective === "cost" ? "time" : "cost";
      const ranked = entries.filter((entry) => entry.eligible).sort((a, b) =>
        a.mean[objective] - b.mean[objective] || a.mean[secondary] - b.mean[secondary] || a.upper - b.upper);
      const frontier = pareto(entries.filter(({ stoppedDays, worstHold }) => !stoppedDays && worstHold <= config.holdLimit / 100));
      return { entries, byPlan, comparison, best: ranked[0] ?? null, frontier, trials: trial };
    }

    return { step, result, progress: () => (trial + index / plans.length) / config.trials, totalPlans: plans.length };
  }

  const api = { createStudy, makePlans, pareto, planFor, quantiles };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingOptimization = api;
})(
  typeof module === "object" && module.exports ? require("./config.js") : globalThis.GroupTestingConfig,
  typeof module === "object" && module.exports ? require("./factory.js") : globalThis.GroupTestingFactory,
  typeof module === "object" && module.exports ? require("./math.js") : globalThis.GroupTestingMath,
  typeof module === "object" && module.exports ? require("./algorithms.js") : globalThis.GroupTestingAlgorithms,
  typeof module === "object" && module.exports ? require("./simulation.js") : globalThis.GroupTestingSimulation,
);
