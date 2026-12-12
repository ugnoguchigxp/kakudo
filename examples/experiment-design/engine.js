(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/experiment/engine.js") : globalThis.Kakudo.experiment.engine;
  const { qualityScore, meetsConstraints } = node ? require("./config.js") : globalThis.expConfig;
  const api = { ...core, createEngine: input => core.createEngine({ qualityScore, meetsConstraints, ...input }) };
  if (node) module.exports = api;
  else globalThis.expEngine = api;
})();
