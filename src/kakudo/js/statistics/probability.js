(function () {
  "use strict";

  function randomGenerator(seed) {
    // Mulberry32 keeps the same stream across repeated trials and runtimes.
    let state = seed;
    return () => {
      state = (state + 0x6D2B79F5) | 0;
      let value = Math.imul(state ^ (state >>> 15), state | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function linearCongruentialGenerator(seed) {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  function triangular({ low, base, high }, probability) {
    if (low === high) return low;
    const width = high - low;
    const split = (base - low) / width;
    return probability < split
      ? low + width * Math.sqrt(probability * split)
      : high - width * Math.sqrt((1 - probability) * (1 - split));
  }

  // Identical to the copies that lived in the cloud-sizing and
  // tolerance engines (Abramowitz-Stegun approximation).
  function erf(x) {
    const sign = x < 0 ? -1 : 1;
    const abs = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * abs);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-abs * abs);
    return sign * y;
  }

  function normalCdf(x, mu = 0, sigma = 1) {
    if (sigma <= 0) return x >= mu ? 1 : 0;
    return 0.5 * (1 + erf((x - mu) / (sigma * Math.SQRT2)));
  }

  // Marsaglia polar method with a cached spare, as in the demo engines.
  function makeNormal(rng) {
    let spare = null;
    return function () {
      if (spare !== null) { const value = spare; spare = null; return value; }
      let u = 0, v = 0, s = 0;
      do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
      const multiplier = Math.sqrt(-2 * Math.log(s) / s);
      spare = v * multiplier;
      return u * multiplier;
    };
  }

  function quantile(sorted, probability) {
    const offset = (sorted.length - 1) * probability;
    const index = Math.floor(offset);
    return sorted[index] + (sorted[Math.ceil(offset)] - sorted[index]) * (offset - index);
  }

  function sum(values) {
    return values.reduce((total, value) => total + value, 0);
  }

  function mean(values) {
    return sum(values) / values.length;
  }

  function median(values) {
    const usable = values.filter(Number.isFinite).sort((a, b) => a - b);
    return usable.length ? quantile(usable, 0.5) : null;
  }

  function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
  }

  const api = { randomGenerator, linearCongruentialGenerator, triangular, quantile, erf, normalCdf, makeNormal, sum, mean, median, clamp };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).statistics ??= {}).probability = api;
})();
