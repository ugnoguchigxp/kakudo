"use strict";
// 応答曲面（二次回帰）＋ガウス過程回帰。正解関数には触れない。
(function () {
  const M = typeof module === "object" && module.exports ? require("./math.js") : globalThis.Kakudo.experiment.math;

  function rsmFeatures(x) {
    const v = [1, ...x, ...x.map((t) => t * t)];
    for (let i = 0; i < x.length; i++) for (let j = i + 1; j < x.length; j++) v.push(x[i] * x[j]);
    return v;
  }
  function rsmTermNames(labels) {
    const names = ["切片", ...labels, ...labels.map((l) => `${l}²`)];
    for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) names.push(`${labels[i]}×${labels[j]}`);
    return names;
  }
  // 最小二乗（必要ならリッジ）。ランク不足・共線性を報告する。
  function fitRSM(points, ridge = 1e-8, skipCV = false) {
    // points: {x:[], y}
    const X = points.map((p) => rsmFeatures(p.x));
    const y = points.map((p) => p.y);
    const p = X.length ? X[0].length : 0;
    const rank = M.matrixRank(X);
    const XtX = Array.from({ length: p }, () => Array(p).fill(0));
    const Xty = Array(p).fill(0);
    X.forEach((row, r) => row.forEach((v, i) => { Xty[i] += v * y[r]; row.forEach((w, j) => XtX[i][j] += v * w); }));
    let lam = ridge;
    let beta = M.solveLinear(XtX.map((r, i) => r.map((v, j) => v + (i === j ? lam : 0))), Xty);
    while (!beta && lam < 1) { lam = lam ? lam * 100 : 1e-6; beta = M.solveLinear(XtX.map((r, i) => r.map((v, j) => v + (i === j ? lam : 0))), Xty); }
    const predict = (x) => { const f = rsmFeatures(x); return beta ? f.reduce((s, v, i) => s + v * beta[i], 0) : M.mean(y); };
    const fitted = points.map((pt) => predict(pt.x));
    const resid = y.map((v, i) => v - fitted[i]);
    const sse = resid.reduce((s, v) => s + v * v, 0);
    const ybar = M.mean(y);
    const sst = y.reduce((s, v) => s + (v - ybar) ** 2, 0);
    const sigma2 = points.length > p ? sse / (points.length - p) : sse / Math.max(1, points.length);
    // 係数標準誤差
    const XtXinv = beta ? M.invertMatrix(XtX.map((r, i) => r.map((v, j) => v + (i === j ? lam : 0)))) : null;
    const se = beta ? beta.map((_, i) => Math.sqrt(Math.max(0, sigma2 * (XtXinv ? XtXinv[i][i] : 0)))) : [];
    // K-fold CV（決定的分割）
    let cvSse = 0, cvN = 0;
    const K = Math.min(5, points.length);
    if (!skipCV && points.length >= 6) {
      for (let k = 0; k < K; k++) {
        const train = points.filter((_, i) => i % K !== k), test = points.filter((_, i) => i % K === k);
        const sub = fitRSM(train, Math.max(lam, 1e-6), true);
        test.forEach((pt) => { cvSse += (pt.y - sub.predict(pt.x)) ** 2; cvN++; });
      }
    }
    return {
      beta: beta || [], se, predict, rank, nTerms: p, n: points.length, lam,
      rankDeficient: rank < p, r2: sst > 0 ? 1 - sse / sst : 0,
      rmse: Math.sqrt(sse / Math.max(1, points.length)),
      cvRmse: cvN ? Math.sqrt(cvSse / cvN) : null, residuals: resid, fitted,
      estimable: rank >= p,
      note: rank < p ? `計画行列ランク不足（ランク${rank} < 項数${p}）：一部の交互作用・二次項は推定不能です` : "全項推定可能",
    };
  }
  // ガウス過程回帰（RBF, ノイズあり）。数値安定のためジッタを段階的に増やす。
  function fitGP(points, { lengthScale = 0.85, signalSd = 12, noiseSd = 2.5 } = {}) {
    const y = points.map((p) => p.y);
    const ybar = M.mean(y), ysd = M.sd(y) || 1;
    const yn = y.map((v) => (v - ybar) / ysd);
    const n = points.length;
    const kernel = (a, b) => {
      let d = 0; for (let i = 0; i < a.length; i++) d += ((a[i] - b[i]) / lengthScale) ** 2;
      return signalSd * signalSd * Math.exp(-0.5 * d) / (ysd * ysd) * ysd * ysd / (ysd * ysd) * 1; // 後段で正規化空間に合わせ再計算
    };
    // 正規化空間カーネル
    const kN = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += ((a[i] - b[i]) / lengthScale) ** 2; return Math.exp(-0.5 * d); };
    let alpha = null, L = null, jitterUsed = 0;
    for (const jitter of [1e-10, 1e-8, 1e-6, 1e-4, 1e-2]) {
      const K = points.map((a) => points.map((b) => kN(a.x, b.x) + (noiseSd / ysd) ** 2 * (a === b ? 1 : 0)));
      K.forEach((row, i) => row[i] += jitter);
      L = M.cholesky(K);
      if (L) {
        jitterUsed = jitter;
        // alpha = K^{-1} yn （コレスキーで解く）
        const z = Array(n).fill(0);
        for (let i = 0; i < n; i++) { let s = yn[i]; for (let k = 0; k < i; k++) s -= L[i][k] * z[k]; z[i] = s / L[i][i]; }
        alpha = Array(n).fill(0);
        for (let i = n - 1; i >= 0; i--) { let s = z[i]; for (let k = i + 1; k < n; k++) s -= L[k][i] * alpha[k]; alpha[i] = s / L[i][i]; }
        break;
      }
    }
    function predict(x) {
      if (!alpha) return { mean: ybar, sd: ysd };
      const ks = points.map((p) => kN(p.x, x));
      const mu = ybar + ysd * ks.reduce((s, v, i) => s + v * alpha[i], 0);
      // 分散: k(x,x) - k^T K^{-1} k
      const v = Array(n).fill(0);
      for (let i = 0; i < n; i++) { let s = ks[i]; for (let k = 0; k < i; k++) s -= L[i][k] * v[k]; v[i] = s / L[i][i]; }
      const varN = Math.max(0, 1 - v.reduce((s, t) => s + t * t, 0));
      return { mean: mu, sd: ysd * Math.sqrt(varN) };
    }
    return { predict, n, ybar, ysd, jitterUsed, stable: !!alpha };
  }
  const api = { rsmFeatures, rsmTermNames, fitRSM, fitGP };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).models = api;
})();
