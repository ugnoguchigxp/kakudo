(function (probability) {
  "use strict";

  const { randomGenerator, quantile } = probability;
  const VERSION = "effort-1.1.0";
  const PROFILES = [
    { multiplier: 0.5, probability: 0.10, label: "生産性低下" },
    { multiplier: 1, probability: 0.30, label: "従来と同程度" },
    { multiplier: 2, probability: 0.30, label: "効率的な活用" },
    { multiplier: 5, probability: 0.20, label: "高度な活用" },
    { multiplier: 20, probability: 0.10, label: "卓越した活用" },
  ].map(Object.freeze);
  Object.freeze(PROFILES);

  const sum = values => values.reduce((total, value) => total + value, 0);
  const mean = values => sum(values) / values.length;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const BASIS = ["ACTUAL", "ANALOG", "ORG-BENCH", "EXT-BENCH", "MODEL", "EXPERT", "ASSUMPTION"];

  function requireValue(condition, message) {
    if (!condition) throw new Error(message);
  }

  function bounded(value, low, high, label) {
    requireValue(Number.isFinite(value) && low <= value && value <= high, `${label} は ${low}〜${high} の数値で指定してください。`);
    return value;
  }

  function integer(value, low, high, label) {
    requireValue(Number.isInteger(value), `${label} は整数で指定してください。`);
    return bounded(value, low, high, label);
  }

  function range(value, label, low = 0, high = 100000) {
    requireValue(value && typeof value === "object", `${label}の3点見積が必要です。`);
    bounded(value.low, low, high, label);
    bounded(value.base, value.low, high, label);
    bounded(value.high, value.base, high, label);
    return value;
  }

  function stats(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const average = mean(sorted);
    return {
      min: sorted[0], max: sorted.at(-1), mean: average,
      sd: Math.sqrt(mean(sorted.map(value => (value - average) ** 2))),
      p10: quantile(sorted, 0.1), p50: quantile(sorted, 0.5), p80: quantile(sorted, 0.8),
      p90: quantile(sorted, 0.9), p95: quantile(sorted, 0.95),
    };
  }

  function probabilityTable(spec, depth = 0) {
    requireValue(spec && depth < 5, "AI倍率の分布を指定してください。");
    if (["discrete", "empirical", "posterior"].includes(spec.kind)) {
      requireValue(Array.isArray(spec.rows) && spec.rows.length > 0 && spec.rows.length <= 1000, "倍率の分布は1〜1,000行で指定してください。");
      const rows = spec.rows.map(row => ({
        ...row,
        multiplier: bounded(row.multiplier, 0.5, 20, "倍率"),
        probability: bounded(row.probability, 0, 1, "確率"),
      }));
      const total = sum(rows.map(row => row.probability));
      requireValue(Math.abs(total - 1) < 1e-8, "倍率の出現確率の合計は100%にしてください。");
      return rows.map(row => ({ ...row, probability: row.probability / total }));
    }
    if (spec.kind === "mixture") {
      requireValue(Array.isArray(spec.components) && spec.components.length >= 2 && spec.components.length <= 5,
        "混合分布には2〜5個の成分が必要です。");
      const weights = spec.components.map(part => bounded(part.weight, 0, 1, "混合比率"));
      const total = sum(weights);
      requireValue(Math.abs(total - 1) < 1e-8, "混合比率の合計は100%にしてください。");
      return spec.components.flatMap((part, i) => probabilityTable(part.distribution, depth + 1)
        .map(row => ({ ...row, probability: row.probability * weights[i] / total })));
    }
    requireValue(["lognormal", "beta"].includes(spec.kind), "倍率の分布形式を確認してください。");
    const low = bounded(spec.min, 0.5, 20, "倍率の下限");
    const high = bounded(spec.max, low, 20, "倍率の上限");
    if (low === high) return [{ multiplier: low, probability: 1 }];
    const lognormal = spec.kind === "lognormal";
    const a = lognormal ? Math.log(bounded(spec.median, low, high, "切断前の中央値")) : bounded(spec.alpha, 1, 20, "α");
    const b = lognormal ? bounded(spec.logSd, 0.05, 3, "対数標準偏差") : bounded(spec.beta, 1, 20, "β");
    // Midpoint quadrature in log space for lognormal and on [0,1] for beta.
    const rows = Array.from({ length: 256 }, (_, i) => {
      const fraction = (i + 0.5) / 256;
      const logMultiplier = Math.log(low) + fraction * Math.log(high / low);
      return lognormal
        ? { multiplier: Math.exp(logMultiplier), probability: Math.exp(-0.5 * ((logMultiplier - a) / b) ** 2) }
        : { multiplier: low + fraction * (high - low), probability: fraction ** (a - 1) * (1 - fraction) ** (b - 1) };
    });
    const total = sum(rows.map(row => row.probability));
    return rows.map(row => ({ ...row, probability: row.probability / total }));
  }

  function sampler(rows) {
    const active = rows.filter(row => row.probability > 0);
    let cumulative = 0;
    const cdf = active.map(row => cumulative += row.probability);
    return draw => {
      let low = 0;
      let high = cdf.length - 1;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (draw < cdf[mid]) high = mid;
        else low = mid + 1;
      }
      return active[low].multiplier;
    };
  }

  function moments(rows, threshold = 5) {
    return {
      multiplier: sum(rows.map(row => row.probability * row.multiplier)),
      inverse: sum(rows.map(row => row.probability / row.multiplier)),
      highProbability: sum(rows.filter(row => row.multiplier >= threshold).map(row => row.probability)),
    };
  }

  function aiEffort(base, share, multiplier, extra = 0) {
    return base * (1 - share) + base * share / multiplier + extra;
  }

  function reciprocalExample(rows, base = 100, share = 0.6) {
    const m = moments(rows);
    return { ...m, direct: aiEffort(base, share, m.multiplier), expected: aiEffort(base, share, 1 / m.inverse) };
  }

  function stream(seed, label) {
    let key = 2166136261;
    for (let i = 0; i < label.length; i++) key = Math.imul(key ^ label.charCodeAt(i), 16777619);
    return randomGenerator(seed ^ key);
  }

  function dependencyOrder(tasks) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    requireValue(byId.size === tasks.length, "WBSの作業IDが重複しています。");
    const following = new Map(tasks.map(task => [task.id, []]));
    const pending = new Map();
    for (const task of tasks) {
      requireValue(new Set(task.dependencies).size === task.dependencies.length, `${task.id} の依存先が重複しています。`);
      pending.set(task.id, task.dependencies.length);
      for (const before of task.dependencies) {
        requireValue(byId.has(before), `${task.id} の依存先 ${before} が見つかりません。`);
        following.get(before).push(task.id);
      }
    }
    const queue = tasks.filter(task => !pending.get(task.id));
    for (let i = 0; i < queue.length; i++) {
      for (const next of following.get(queue[i].id)) {
        pending.set(next, pending.get(next) - 1);
        if (!pending.get(next)) queue.push(byId.get(next));
      }
    }
    requireValue(queue.length === tasks.length, "WBSの依存関係に循環があります。");
    return { order: queue, following };
  }

  function rateFor(task, person) {
    return person.skillRates?.[task.skill] ?? 1;
  }

  function canAssign(task, person) {
    return person.skills.includes(task.skill) && (!task.eligible || task.eligible.includes(person.id));
  }

  function taskMultiplier(personMultiplier, task, environment, person, variation = 1) {
    const dimensions = ["context", "decomposition", "toolSelection", "automation", "codebase", "debugging"];
    const proficiency = mean(dimensions.map(key => person.aiSkills?.[key] ?? 1));
    const conditions = mean([environment.docs, environment.tests, environment.structure, environment.clarity, environment.harness]);
    const exponent = clamp(task.suitability * conditions * proficiency / Math.sqrt(task.difficulty), 0, 1);
    return clamp(personMultiplier ** exponent * environment.modelSpeed ** exponent * variation, 0.5, 20);
  }

  function scalability(agents, contention, coordination) {
    return agents / (1 + contention * (agents - 1) + coordination * agents * (agents - 1));
  }

  function severityRank(values) {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
    const ranks = new Array(values.length);
    for (let start = 0; start < order.length;) {
      let end = start + 1;
      while (end < order.length && order[end].value === order[start].value) end++;
      for (let i = start; i < end; i++) ranks[order[i].index] = (start + end - 1) / 2;
      start = end;
    }
    return ranks;
  }

  function spearman(left, right) {
    const x = severityRank(left);
    const y = severityRank(right);
    const center = (x.length - 1) / 2;
    const xx = sum(x.map(value => (value - center) ** 2));
    const yy = sum(y.map(value => (value - center) ** 2));
    return xx && yy ? sum(x.map((value, i) => (value - center) * (y[i] - center))) / Math.sqrt(xx * yy) : 0;
  }

  const api = { VERSION, PROFILES, BASIS, sum, mean, clamp, requireValue, bounded, integer, range, stats,
    probabilityTable, sampler, moments, aiEffort, reciprocalExample, stream, dependencyOrder,
    canAssign, rateFor, taskMultiplier, scalability, spearman, ...probability };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).model = api;
})(typeof module === "object" && module.exports ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability);
