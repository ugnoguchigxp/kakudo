"use strict";

importScripts("../../src/kakudo/js/statistics/probability.js", "../../src/kakudo/js/workload/arrival-intervals.js", "../../src/kakudo/js/workload/simulation.js");

self.addEventListener("message", ({ data: { scan, input } }) => {
  try {
    self.postMessage({ profile: globalThis.Kakudo.workload.simulation.simulate(scan, input) });
  } catch (error) {
    self.postMessage({ error: error instanceof RangeError ? error.message : "負荷の試算に失敗しました。" });
  }
});
