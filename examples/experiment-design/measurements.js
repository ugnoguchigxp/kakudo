(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const { qualityScore, meetsConstraints } = local ? require("./config.js") : globalThis.expConfig;
  const { createMeasurements } = local ? require("../../src/kakudo/js/experiment/measurements.js") : globalThis.Kakudo.experiment.measurements;
  const api = createMeasurements({
    qualityFields: [["dimError", "寸法誤差 mm"], ["surface", "表面品質", 100], ["warp", "反り mm"], ["strength", "強度 MPa"]],
    metadataKeys: ["batch", "printer", "resin", "date", "env"],
    successLabel: "造形成功", materialLabel: "樹脂 g",
    qualityScore, meetsConstraints,
  });
  if (local) module.exports = api;
  else globalThis.expMeasurements = api;
})();
