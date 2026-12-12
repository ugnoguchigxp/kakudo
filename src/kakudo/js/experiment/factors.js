(() => {
  "use strict";

  function candidateKey(values) { return values.join("|"); }
  function generateCandidates(factors) {
    const out = [];
    const idx = Array(factors.length).fill(0);
    for (;;) {
      const values = factors.map((f, i) => f.levels[idx[i]]);
      out.push({ id: out.length, values, key: candidateKey(values) });
      let p = factors.length - 1;
      while (p >= 0 && ++idx[p] === factors[p].levels.length) { idx[p] = 0; p--; }
      if (p < 0) break;
    }
    return out;
  }
  function codedValues(candidate, factors) {
    return candidate.values.map((v, i) => {
      const f = factors[i];
      return (v - (f.min + f.max) / 2) / ((f.max - f.min) / 2);
    });
  }
  const api = { candidateKey, generateCandidates, codedValues };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).factors = api;
})();
