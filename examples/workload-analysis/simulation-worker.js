"use strict";

importScripts("../shared/probability.js", "../shared/arrival-intervals.js", "simulation.js");

self.addEventListener("message", ({ data: { scan, input } }) => {
  try {
    self.postMessage({ profile: WorkloadAnalysis.simulate(scan, input) });
  } catch (error) {
    self.postMessage({ error: error instanceof RangeError ? error.message : "負荷の試算に失敗しました。" });
  }
});
