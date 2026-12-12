(function () {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { createProductionLine } = node ? require("../../src/kakudo/js/production-line/engine.js") : globalThis.Kakudo.productionLine.engine;
  const STAGES = [
    { id: "cut", name: "切断" },
    { id: "machine", name: "加工" },
    { id: "heat", name: "熱処理" },
    { id: "assembly", name: "組み立て" },
    { id: "inspection", name: "検査" },
  ];
  const FURNACE = 2;
  const SHIFT_LENGTH = 480;
  const LATE_START = 30;
  const REST = 45;
  const TRANSFER = 2;
  const HANDLING = 2;
  const PREPARATION = 2;
  const RACK = 24;
  const BREAKS = { together: [240, 240, 240, 240, 240], staggered: [210, 225, 240, 255, 270] };
  const FURNACE_ROTATION = [225, 275];
  const CREW = [
    { id: "cut", label: "切断", stage: 0, start: 0 },
    { id: "machine", label: "加工", stage: 1, start: 0 },
    { id: "heat-a", label: "熱処理 A", stage: FURNACE, start: 0, furnaceRest: 0 },
    { id: "heat-b", label: "段取り・搬送 B", stage: FURNACE, start: LATE_START, furnaceRest: 1 },
    { id: "assembly", label: "組み立て", stage: 3, start: LATE_START },
    { id: "inspection", label: "検査", stage: 4, start: LATE_START },
  ];
  const DEFAULTS = {
    minutes: [3, 4, 28, 4, 3], lot: 5, variation: 0.15, scrapRate: 0.03,
    demand: 52, seed: 23, cards: 6, buffer: 20, breaks: "together", furnaceBreaks: "together",
  };

  const model = createProductionLine({
    stages: STAGES, furnaceStage: FURNACE, shiftMinutes: SHIFT_LENGTH, restMinutes: REST,
    transferMinutes: TRANSFER, handlingMinutes: HANDLING, preparationMinutes: PREPARATION, rackCapacity: RACK, crew: CREW,
    deadlines: [{ time: 120, percent: 16 }, { time: 240, percent: 40 }, { time: 360, percent: 70 }, { time: 480, percent: 100 }],
  });
  const api = { ...model, BREAKS, FURNACE_ROTATION, DEFAULTS };
  if (node) module.exports = api;
  else globalThis.ProductionLine = api;
})();
