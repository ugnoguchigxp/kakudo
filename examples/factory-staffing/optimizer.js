(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/staffing/optimizer.js") : globalThis.Kakudo.staffing.optimizer;
  const ledgerData = node
    ? require("./ledger-data.js")
    : globalThis.factoryStaffingLedgerData;

  const ESTIMATES = ledgerData?.estimates ?? {};
  const DEFAULT_E005 = ESTIMATES["E-005"]?.typical ?? 0.045;

  function defaultParams(overrides = {}) {
    return {
      hourlyWage: ESTIMATES["E-001"]?.typical ?? 1850,
      reserveIdleCredit: ESTIMATES["E-002"]?.typical ?? 0.35,
      reserveEfficiency: ESTIMATES["E-003"]?.typical ?? 0.9,
      lineStopPenalty: ESTIMATES["E-004"]?.typical ?? 12000,
      baseAbsentRate: DEFAULT_E005,
      referenceAbsentRate: DEFAULT_E005,
      maxOvertimeHours: ESTIMATES["E-006"]?.typical ?? 2.0,
      targetServiceLevel: ESTIMATES["E-007"]?.typical ?? 0.97,
      lineCount: 3,
      shiftHours: 8,
      ...overrides,
    };
  }

  const api = { ...core, defaultParams,
    computeSensitivity: (result, params, estimates = ESTIMATES) => core.computeSensitivity(result, params, estimates),
  };
  if (node) module.exports = api;
  else globalThis.FactoryStaffingOptimizer = api;
})();
