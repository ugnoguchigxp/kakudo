"use strict";
// 獲得関数。観測ノイズがある場合は EI の解釈に注意（README参照）。
(function () {
  const M = typeof module === "object" && module.exports ? require("./math.js") : globalThis.Kakudo.experiment.math;
  function ei(mu, sd, best, xi = 0.01) {
    if (sd <= 1e-12) return Math.max(0, mu - best - xi);
    const imp = mu - best - xi, z = imp / sd;
    return imp * M.normCdf(z) + sd * M.normPdf(z);
  }
  function pi(mu, sd, best, xi = 0.01) {
    if (sd <= 1e-12) return mu > best ? 1 : 0;
    return M.normCdf((mu - best - xi) / sd);
  }
  const ucb = (mu, sd, kappa = 2) => mu + kappa * sd;
  // 制約付き: EI × 制約充足確率（各制約の充足確率の積を近似）
  function constrainedEI(mu, sd, best, feasProb) { return ei(mu, sd, best) * M.clamp(feasProb, 0, 1); }
  function acquisitionValue(kind, mu, sd, best, opts = {}) {
    if (kind === "pi") return pi(mu, sd, best);
    if (kind === "ucb") return ucb(mu, sd, opts.kappa ?? 2);
    if (kind === "ts") return mu + sd * (opts.sample ?? 0); // Thompson: 呼び出し側が乱数標本を渡す
    return ei(mu, sd, best);
  }
  const api = { ei, pi, ucb, constrainedEI, acquisitionValue };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).acquisitions = api;
})();
