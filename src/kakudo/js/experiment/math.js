"use strict";
// 線形代数・乱数・正規分布の最小実装（外部依存なし）
(function () {
  const probability = typeof module === "object" && module.exports
    ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function makeGaussian(rng) {
    let spare = null;
    return function () {
      if (spare !== null) { const v = spare; spare = null; return v; }
      let u = 0, v = 0, s = 0;
      do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
      const m = Math.sqrt(-2 * Math.log(s) / s);
      spare = v * m;
      return u * m;
    };
  }
  function normCdf(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
    const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return x >= 0 ? 1 - p : p;
  }
  const normPdf = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  // 連立方程式 Ax=b（ガウス消去・部分ピボット）。特異なら null
  function solveLinear(A, b) {
    const n = A.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < n; c++) {
      let piv = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      if (Math.abs(M[piv][c]) < 1e-12) return null;
      [M[c], M[piv]] = [M[piv], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((row, i) => row[n] / row[i]);
  }
  function invertMatrix(A) {
    const n = A.length;
    const cols = [];
    for (let j = 0; j < n; j++) {
      const e = Array(n).fill(0); e[j] = 1;
      const col = solveLinear(A, e);
      if (!col) return null;
      cols.push(col);
    }
    return Array.from({ length: n }, (_, i) => cols.map((c) => c[i]));
  }
  // 計画行列のランク（行列 X: 行=実験, 列=項）
  function matrixRank(X, tol = 1e-9) {
    if (!X.length) return 0;
    const M = X.map((r) => [...r]);
    const rows = M.length, cols = M[0].length;
    let rank = 0;
    for (let c = 0; c < cols && rank < rows; c++) {
      let piv = -1, best = tol;
      for (let r = rank; r < rows; r++) if (Math.abs(M[r][c]) > best) { best = Math.abs(M[r][c]); piv = r; }
      if (piv < 0) continue;
      [M[rank], M[piv]] = [M[piv], M[rank]];
      for (let r = 0; r < rows; r++) {
        if (r === rank) continue;
        const f = M[r][c] / M[rank][c];
        for (let k = c; k < cols; k++) M[r][k] -= f * M[rank][k];
      }
      rank++;
    }
    return rank;
  }
  function cholesky(A) {
    const n = A.length;
    const L = Array.from({ length: n }, () => Array(n).fill(0));
    for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) { if (s <= 0) return null; L[i][j] = Math.sqrt(s); }
      else L[i][j] = s / L[j][j];
    }
    return L;
  }
  const clamp = probability.clamp;
  const mean = (a) => (a.length ? probability.mean(a) : 0);
  const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };

  const api = { mulberry32, makeGaussian, normCdf, normPdf, solveLinear, invertMatrix, matrixRank, cholesky, clamp, mean, sd };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).math = api;
})();
