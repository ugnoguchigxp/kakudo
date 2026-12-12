(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const model = node ? require("./engine.js") : globalThis.ProductionLine;
  const { createOptimizer } = node ? require("../../src/kakudo/js/production-line/optimizer.js") : globalThis.Kakudo.productionLine.optimizer;
  const api = createOptimizer(model, { breaks: model.BREAKS, furnaceRotation: model.FURNACE_ROTATION,
    restStarts: [210, 225, 240, 255, 270] });
  if (node) module.exports = api;
  else globalThis.ProductionLineOptimizer = api;
})();
