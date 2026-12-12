(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { clamp, randomGenerator } = node ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const randomSource = seed => randomGenerator(seed >>> 0);

  function binomial(n, probability, random) {
    if (probability <= 0 || n === 0) return 0;
    if (probability >= 1) return n;
    if (probability > 0.5) return n - binomial(n, 1 - probability, random);
    // The count of geometric gaps that fit in n Bernoulli trials has a binomial distribution.
    const logFailure = Math.log1p(-probability);
    let count = 0;
    let position = 0;
    while (true) {
      position += 1 + Math.floor(Math.log1p(-random()) / logFailure);
      if (position > n) return count;
      count += 1;
    }
  }

  function apportion(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!sum) {
      if (total) throw new RangeError("A positive quantity requires positive weights");
      return weights.map(() => 0);
    }
    const quotas = weights.map((weight) => total * weight / sum);
    const counts = quotas.map(Math.floor);
    const remainder = total - counts.reduce((a, b) => a + b, 0);
    const order = quotas.map((quota, i) => ({ i, fraction: quota - counts[i] }))
      .sort((a, b) => b.fraction - a.fraction || a.i - b.i);
    for (const { i } of order.slice(0, remainder)) counts[i] += 1;
    return counts;
  }

  const api = { apportion, binomial, clamp, randomSource };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).quality ??= {}).sampling = api;
})();
