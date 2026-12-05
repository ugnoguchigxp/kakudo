"use strict";
// 因子定義・制約・予算の既定値。台帳の推定値を初期値に使う。
(function (ledger) {
  const est = (id) => ledger.estimates[id].typical;
  // levels は実数値。coded は (値-中心)/(許容幅/2) で計算し、不等間隔をそのまま保持する。
  const defaultFactors = [
    { id: "nozzleTemp", label: "ノズル温度", unit: "℃", levels: [190, 205, 220], min: 180, max: 230 },
    { id: "bedTemp", label: "ベッド温度", unit: "℃", levels: [50, 60, 70], min: 40, max: 80 },
    { id: "speed", label: "造形速度", unit: "mm/s", levels: [40, 70, 100], min: 20, max: 120 },
    { id: "fan", label: "冷却ファン出力", unit: "%", levels: [30, 60, 100], min: 0, max: 100 },
    { id: "layer", label: "積層ピッチ", unit: "mm", levels: [0.12, 0.20, 0.28], min: 0.08, max: 0.32 },
    { id: "infill", label: "インフィル密度", unit: "%", levels: [15, 30, 45], min: 10, max: 60 },
  ];
  const functionTypes = {
    main: "主効果が支配的",
    interaction: "強い交互作用",
    smooth: "滑らかな非線形",
    multimodal: "複数の局所最適解",
    boundary: "失敗境界が急峻",
    noisy: "観測誤差が大きい",
  };
  const defaults = Object.freeze({
    seed: 42,
    functionType: "interaction",
    budgetRuns: est("E-001"),
    budgetMaterialG: 1200,
    budgetTimeMin: 2400,
    budgetCostYen: 15000,
    parallel: 1,
    dimMax: est("E-002"),
    strengthMin: est("E-003"),
    surfaceMin: est("E-004"),
    noiseSd: est("E-007"),
    replicateAllowed: false,
    acquisition: "ei",
    kappa: 2,
  });
  function candidateKey(values) { return values.join("|"); }
  function generateCandidates(factors) {
    const out = [];
    const idx = Array(factors.length).fill(0);
    for (;;) {
      const values = factors.map((f, i) => f.levels[idx[i]]);
      out.push({ id: out.length, values, key: candidateKey(values) });
      let p = factors.length - 1;
      while (p >= 0 && ++idx[p] === factors[p].levels.length) { idx[p] = 0; p--; }
      if (p < 0) break;
    }
    return out;
  }
  function codedValues(candidate, factors) {
    return candidate.values.map((v, i) => {
      const f = factors[i];
      return (v - (f.min + f.max) / 2) / ((f.max - f.min) / 2);
    });
  }
  // 品質スコア（成功時のみ）。欠測は null のまま扱いゼロ埋めしない。
  function qualityScore(obs) {
    if (!obs || !obs.success) return null;
    const dimScore = Math.max(0, 100 - obs.dimError * 260);
    const surf = obs.surface;
    const warpScore = Math.max(0, 100 - obs.warp * 90);
    const strengthScore = Math.min(100, obs.strength * 1.9);
    return 0.34 * dimScore + 0.24 * surf + 0.18 * warpScore + 0.24 * strengthScore;
  }
  function meetsConstraints(obs, c) {
    if (!obs || !obs.success) return false;
    return obs.dimError <= c.dimMax && obs.strength >= c.strengthMin && obs.surface >= c.surfaceMin;
  }
  const api = { defaultFactors, functionTypes, defaults, generateCandidates, codedValues, candidateKey, qualityScore, meetsConstraints };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.expConfig = api;
})(typeof module === "object" && module.exports ? require("./ledger-data.js") : globalThis.experimentDesignLedger);
