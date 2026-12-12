(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/quality/planning.js") : globalThis.Kakudo.quality.planning;
  const { utilizationBands } = node ? require("./data.js") : globalThis.qualityData;
  const api = {
    ...core,
    monthPlan: (dataset, month, assumptions, riskMode = "utilization") =>
      core.monthPlan(dataset, month, assumptions, riskMode, { utilizationBands }),
  };
  if (node) module.exports = api;
  else globalThis.qualityPlanning = api;
})();
