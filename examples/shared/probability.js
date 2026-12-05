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

  function triangular({ low, base, high }, probability) {
    if (low === high) return low;
    const width = high - low;
    const split = (base - low) / width;
    return probability < split
      ? low + width * Math.sqrt(probability * split)
      : high - width * Math.sqrt((1 - probability) * (1 - split));
  }

  function quantile(sorted, probability) {
    const offset = (sorted.length - 1) * probability;
    const index = Math.floor(offset);
    return sorted[index] + (sorted[Math.ceil(offset)] - sorted[index]) * (offset - index);
  }

  const api = { randomGenerator, triangular, quantile };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoProbability = api;
})();
