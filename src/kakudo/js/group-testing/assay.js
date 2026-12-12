(function (factory) {
  "use strict";

  // Model functions return sensitivity among positive pools. Specificity is specified separately.
  const dilutionModels = Object.freeze({
    none: (base) => base,
    exponential: (base, size, count, strength) => base * Math.exp(-strength * (Math.sqrt(size / count) - 1)),
    hyperbolic: (base, size, count, strength) => base / (1 + strength * (size / count - 1)),
  });

  function positiveProbability(config, size, defectives) {
    if (config.ideal) return Number(defectives > 0);
    if (size === 1) return defectives ? config.individualSensitivity / 100 : (100 - config.individualSpecificity) / 100;
    if (defectives === 0) return (100 - config.poolSpecificity) / 100;
    return dilutionModels[config.dilutionModel](config.poolSensitivity / 100, size, defectives, config.dilution);
  }

  function majorityProbability(probability, repeats) {
    let result = 0;
    let combinations = 1;
    for (let successes = 0; successes <= repeats; successes++) {
      if (successes > repeats / 2) result += combinations * probability ** successes * (1 - probability) ** (repeats - successes);
      combinations *= (repeats - successes) / (successes + 1);
    }
    return result;
  }

  function createAssay(config, truth, seed) {
    if (config.ideal) return (items) => items.some((id) => truth[id] === 1);
    const noiseSeed = factory.mixSeed(seed, 0x78946bf3);
    const occurrences = new Map();
    return (items) => {
      let defectives = 0;
      for (const id of items) defectives += truth[id];
      const probability = positiveProbability(config, items.length, defectives);
      if (probability === 0 || probability === 1) return probability === 1;
      // Canonical item order and an occurrence counter pair identical assays across plans.
      const key = items.length === 1 ? items[0] : items.join(",");
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      let groupSeed = noiseSeed;
      for (const id of items) groupSeed = factory.mixSeed(groupSeed, id + 1);
      return factory.randomAt(groupSeed, occurrence) < probability;
    };
  }

  const api = { createAssay, majorityProbability, positiveProbability };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).groupTesting ??= {}).assay = api;
})(typeof module === "object" && module.exports ? require("./factory.js") : globalThis.Kakudo.groupTesting.factory);
