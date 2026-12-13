"use strict";

importScripts("../../src/kakudo/js/statistics/probability.js", "../../src/kakudo/js/effort/model.js",
  "../../src/kakudo/js/effort/schedule.js", "../../src/kakudo/js/information-value/value.js",
  "../../src/kakudo/js/effort/evidence.js", "../../src/kakudo/js/estimation/fermi.js",
  "../../src/kakudo/js/effort/system-tokens.js", "../../src/kakudo/js/effort/system-input.js", "../../src/kakudo/js/effort/system-estimate.js");

self.onmessage = ({ data: bundle }) => {
  try {
    const result = self.Kakudo.effort.systemEstimate.estimate(bundle, { detailedComparison: Boolean(bundle.settings.detailedComparison) });
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
