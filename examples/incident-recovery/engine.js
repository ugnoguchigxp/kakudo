(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/incident/engine.js") : globalThis.Kakudo.incident.engine;
  const batch = node ? require("../global-batch-scheduling/presets.js") : globalThis.BatchPresets;
  const catalog = node ? require("../cloud-architecture/catalog.json") : globalThis.CloudCatalog;
  const ledger = node ? require("./ledger-data.js") : globalThis.IncidentLedger;

  function evaluate(input, options) {
    const fallback = options?.architecture !== false && !input?.batchScenario ? batch.create("outage") : undefined;
    return core.evaluate(input, { catalog, ledger, batch: fallback, ...options });
  }

  const api = { ...core, evaluate };
  if (node) module.exports = api;
  else globalThis.IncidentRecoveryEngine = api;
})();
