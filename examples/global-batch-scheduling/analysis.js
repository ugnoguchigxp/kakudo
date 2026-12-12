(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/batch/analysis.js") : globalThis.Kakudo.batch.analysis;
  const catalog = node ? require("../cloud-architecture/catalog.json") : globalThis.CloudCatalog;
  const ledger = node ? require("./ledger-data.js") : globalThis.BatchLedger;
  const api = {
    ...core,
    evaluate: (input, options) => core.evaluate(input, { catalog, ledger, ...options }),
    steps: (input, options) => core.steps(input, { catalog, ledger, ...options }),
  };
  if (node) module.exports = api;
  else globalThis.BatchAnalysis = api;
})();
