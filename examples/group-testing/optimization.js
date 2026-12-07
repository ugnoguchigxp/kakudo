(function (configModule, factory, math, algorithms, simulation) {
  "use strict";

  const selectionSeedTag = 0xafbed083;
  const validationSeedTag = 0xb2ea4100;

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
    const operational = !totals.stopped && worstHold <= config.holdLimit / 100;
    return {
      plan, mean, eligible: operational && mean.escaped <= config.riskLimit / 100,
      upper, worstHold, escapedDays: totals.escaped, stoppedDays: totals.stopped,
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
    const reviewDays = config.validationTrials ?? configModule.defaults.validationTrials;
    const validationSamples = [];
    const riskLimit = config.riskLimit / 100;
    const requiredDays = math.minimumValidationDays(riskLimit, configModule.assumptions.confidence);
    let trial = 0;
    let index = 0;
    let seed;
    let day;
    let selection = null;

    function runSample(plan, seed, day) {
      const { evaluation, schedule } = simulation.runDay(config, prepared, plan, seed, day);
      return { ...evaluation, ...schedule, ...schedule.work, work: schedule.work.total, stopped: Number(Boolean(schedule.stopped)) };
    }

    function step() {
      if (selection) {
        if (!selection.candidate || validationSamples.length >= reviewDays) return false;
        const validationSeed = factory.mixSeed(config.seed, validationSeedTag + validationSamples.length);
        const validationDay = factory.drawDay(config, prepared.layout, validationSeed);
        validationSamples.push(runSample(selection.candidate.plan, validationSeed, validationDay));
        return validationSamples.length < reviewDays;
      }
      if (index === 0) {
        seed = factory.mixSeed(config.seed, selectionSeedTag + trial);
        day = factory.drawDay(config, prepared.layout, seed);
      }
      samples[index].push(runSample(plans[index], seed, day));
      index++;
      if (index === plans.length) {
        index = 0;
        trial++;
      }
      if (trial < config.trials) return true;
      selection = select();
      return Boolean(selection.candidate);
    }

    function select() {
      const entries = plans.map((plan, position) => summarize(plan, samples[position], config));
      const byPlan = new Map(entries.map((entry) => [entry.plan.id, entry]));
      const objective = config.objective;
      const secondary = objective === "cost" ? "time" : "cost";
      const ranked = entries.filter((entry) => entry.eligible).sort((a, b) =>
        a.mean[objective] - b.mean[objective] || a.mean[secondary] - b.mean[secondary] || a.upper - b.upper);
      const frontier = pareto(entries.filter(({ stoppedDays, worstHold }) => !stoppedDays && worstHold <= config.holdLimit / 100));
      return { entries, byPlan, comparison, candidate: ranked[0] ?? null, frontier, trials: trial };
    }

    function result() {
      if (!selection || (selection.candidate && validationSamples.length !== reviewDays)) {
        throw new Error("モンテカルロ試行が完了していません。");
      }
      if (!selection.candidate) return { ...selection, requiredDays, validation: null, best: null };
      const review = summarize(selection.candidate.plan, validationSamples, config);
      let status = "confirmed";
      if (review.stoppedDays || review.worstHold > config.holdLimit / 100) status = "failed";
      else if (reviewDays < requiredDays) status = "insufficient";
      else if (review.upper > riskLimit) status = "failed";
      const validation = { ...review, status, trials: reviewDays, requiredDays };
      return { ...selection, requiredDays, validation, best: status === "confirmed" ? validation : null };
    }

    return {
      step, result, totalPlans: plans.length, phase: () => selection ? "validation" : "selection",
      progress() {
        if (selection && !selection.candidate) return 1;
        const completed = trial * plans.length + index + validationSamples.length;
        return completed / (config.trials * plans.length + reviewDays);
      },
    };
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
