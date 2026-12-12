(() => {
  "use strict";
  const node = typeof module === "object" && module.exports;
  const core = node ? require("../../src/kakudo/js/data-architecture/engine.js") : globalThis.Kakudo.dataArchitecture.engine;

  /* ---------- 合成単価（変更可能。実製品の価格ではない） ---------- */
  const DEFAULT_PRICES = {
    currencyNote: "合成単価（費用単位）。Snowflake/AWS/Azure 等の実価格ではない。",
    liveStoragePerGBMonth: 0.20, lakeStoragePerGBMonth: 0.02, warehouseStoragePerGBMonth: 0.08,
    martStoragePerGBMonth: 0.15, replicaStoragePerGBMonth: 0.20, cacheStoragePerGBMonth: 0.50,
    archiveStoragePerGBMonth: 0.005,
    computePerVcpuMonth: 30,           // 1 vCPU を1か月専有する合成費用
    replicaFixedPerMonth: 120, cacheFixedPerMonth: 80, lakehouseFixedPerMonth: 150,
    liveFixedPerMonth: 200,            // 固定容量型DBの契約費。負荷が下がっても直ちには減らない
    syncPerGB: 0.05, syncFixedCdcPerMonth: 90, syncFixedBatchPerMonth: 20,
    networkPerGB: 0.02, operationPerComponentMonth: 50, backupPerGBMonth: 0.03,
    lakeQueryPerTBScanned: 5, warehouseQueryPerTBScanned: 3,
  };

  const withPrices = opts => ({ basePrices: DEFAULT_PRICES, ...opts });
  const api = {
    ...core, DEFAULT_PRICES,
    chooseSync: (seconds, gb, prices = DEFAULT_PRICES) => core.chooseSync(seconds, gb, prices),
    evaluate: (profile, id, opts, factors) => core.evaluate(profile, id, withPrices(opts), factors),
    evaluateCell: (profile, opts) => core.evaluateCell(profile, withPrices(opts)),
    retentionComparison: (profile, id, opts) => core.retentionComparison(profile, id, withPrices(opts)),
    rankPurposes: (profile, results, opts) => core.rankPurposes(profile, results, withPrices(opts)),
    monteCarlo: (profile, ids, { opts, ...config } = {}) => core.monteCarlo(profile, ids, { ...config, opts: withPrices(opts) }),
  };
  if (node) module.exports = api;
  else globalThis.DataArch = api;
})();
