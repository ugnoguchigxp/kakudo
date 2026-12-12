(function () {
  "use strict";

  function dorfmanMoments(count, rate, size) {
    if (count === 0) return { mean: 0, variance: 0 };
    const moment = (length) => {
      if (length < 2) return { mean: length, variance: 0 };
      const positive = -Math.expm1(length * Math.log1p(-rate));
      return { mean: 1 + length * positive, variance: length ** 2 * positive * (1 - positive) };
    };
    const full = Math.floor(count / size);
    const group = moment(size);
    const remainder = moment(count % size);
    return { mean: full * group.mean + remainder.mean, variance: full * group.variance + remainder.variance };
  }

  function bestDorfman(count, rate, maxPool) {
    let best = { size: 1, mean: count };
    for (let size = 2; size <= Math.min(maxPool, count); size++) {
      const { mean } = dorfmanMoments(count, rate, size);
      if (mean < best.mean - 1e-10) best = { size, mean };
    }
    return best;
  }

  function countingBound(count, defectives) {
    if (!Number.isInteger(defectives) || defectives < 0 || defectives > count) throw new RangeError("既知不良数は0〜製品数で指定してください。");
    const choose = Math.min(defectives, count - defectives);
    if (choose === 0) return 0;
    let combinations = 1n;
    for (let index = 1; index <= choose; index++) {
      combinations = combinations * BigInt(count - choose + index) / BigInt(index);
    }
    return (combinations - 1n).toString(2).length;
  }

  // Exact one-sided Clopper–Pearson upper bound, by inversion of the binomial CDF.
  function riskUpper(events, trials, confidence) {
    if (events === trials) return 1;
    const alpha = 1 - confidence;
    if (events === 0) return -Math.expm1(Math.log(alpha) / trials);
    let logChoose = 0;
    let low = 0;
    let high = 1;
    for (let index = 1; index <= events; index++) logChoose += Math.log((trials - index + 1) / index);
    for (let step = 0; step < 44; step++) {
      const p = (low + high) / 2;
      let logMass = logChoose + events * Math.log(p) + (trials - events) * Math.log1p(-p);
      let cdf = Math.exp(logMass);
      for (let index = events; index > 0; index--) {
        logMass += Math.log(index / (trials - index + 1)) + Math.log1p(-p) - Math.log(p);
        cdf += Math.exp(logMass);
      }
      if (cdf > alpha) low = p;
      else high = p;
    }
    return high;
  }

  function minimumValidationDays(limit, confidence) {
    if (limit === 0) return Infinity;
    const days = Math.max(1, Math.ceil(Math.log1p(-confidence) / Math.log1p(-limit)));
    if (!Number.isSafeInteger(days)) return Infinity;
    if (days > 1 && riskUpper(0, days - 1, confidence) <= limit) return days - 1;
    return riskUpper(0, days, confidence) <= limit ? days : days + 1;
  }

  const api = { bestDorfman, countingBound, dorfmanMoments, riskUpper, minimumValidationDays };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).groupTesting ??= {}).math = api;
})();
