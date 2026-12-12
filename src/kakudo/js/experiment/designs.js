"use strict";
// 実験計画：L9/L27（GF(3)構成）、部分実施、LHS、D-optimal、Box-Behnken/CCD の水準提示
(function () {
  const M = typeof module === "object" && module.exports ? require("./math.js") : globalThis.Kakudo.experiment.math;

  // GF(3) 上の線形列で直交表を構成する。列同士は非比例に選び強さ2を満たす。
  function orthogonalArray(runsPow, nFactors) {
    const base = runsPow; // 27 なら 3, 9 なら 2
    const rows = [];
    const total = 3 ** base;
    // 係数ベクトル候補（最初の非ゼロ成分を1に正規化し重複を除く）
    const vecs = [];
    const gen = (pos, cur) => {
      if (pos === base) {
        const first = cur.find((v) => v !== 0);
        if (first === 1) vecs.push([...cur]);
        return;
      }
      for (let v = 0; v < 3; v++) { cur[pos] = v; gen(pos + 1, cur); }
    };
    gen(0, Array(base).fill(0));
    const chosen = vecs.slice(0, nFactors);
    for (let r = 0; r < total; r++) {
      const digits = [];
      let t = r;
      for (let i = 0; i < base; i++) { digits.push(t % 3); t = Math.floor(t / 3); }
      rows.push(chosen.map((vec) => vec.reduce((s, c, i) => (s + c * digits[i]) % 3, 0)));
    }
    return rows; // 各行: 水準index(0..2)の配列
  }
  // L9は最大4列のため、6因子では残り列を既存列の和で埋める（交絡し直交でないことを明示する）
  function expandColumns(rows, nFactors) {
    return rows.map((row) => {
      const r = [...row];
      while (r.length < nFactors) r.push(r.reduce((s, v, i) => (s + v * (i + 1)) % 3, 0));
      return r;
    });
  }
  function designToCandidates(levelRows, candidates, factors) {
    const byKey = new Map(candidates.map((c) => [c.key, c]));
    return levelRows.map((row) => {
      const values = factors.map((f, i) => f.levels[row[i]]);
      return byKey.get(values.join("|"));
    }).filter(Boolean);
  }
  function checkOrthogonality(levelRows) {
    if (!levelRows.length) return { balanced: false, orthogonal: false, counts: [] };
    const k = levelRows[0].length;
    const counts = [];
    let balanced = true;
    for (let j = 0; j < k; j++) {
      const c = [0, 0, 0];
      levelRows.forEach((r) => c[r[j]]++);
      counts.push(c);
      if (c[0] !== c[1] || c[1] !== c[2]) balanced = false;
    }
    let orthogonal = balanced;
    for (let a = 0; a < k && orthogonal; a++) for (let b = a + 1; b < k; b++) {
      const pair = Array.from({ length: 3 }, () => [0, 0, 0]);
      levelRows.forEach((r) => pair[r[a]][r[b]]++);
      const expect = levelRows.length / 9;
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (pair[i][j] !== expect) orthogonal = false;
    }
    return { balanced, orthogonal, counts };
  }
  // 主効果モデル（切片+各因子2自由度ダミー）の計画行列とランク
  function mainEffectMatrix(levelRows) {
    return levelRows.map((row) => {
      const v = [1];
      row.forEach((lv) => { v.push(lv === 1 ? 1 : 0, lv === 2 ? 1 : 0); });
      return v;
    });
  }
  function latinHypercube(n, factors, candidates, seed) {
    const rng = M.mulberry32(seed);
    const dims = factors.length;
    const cols = [];
    for (let d = 0; d < dims; d++) {
      const perm = Array.from({ length: n }, (_, i) => i);
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
      cols.push(perm.map((p) => (p + rng()) / n));
    }
    const byKey = new Map(candidates.map((c) => [c.key, c]));
    const seen = new Set(); const out = [];
    for (let i = 0; i < n; i++) {
      const values = factors.map((f, d) => {
        const t = cols[d][i]; // [0,1)
        const pos = t * (f.levels.length - 1);
        // 実数マッピング：連続値を最も近い実水準へ（不等間隔を保持）
        let best = f.levels[0], bd = 1e9;
        f.levels.forEach((lv) => { const cont = f.min + t * (f.max - f.min); const dd = Math.abs(lv - cont); if (dd < bd) { bd = dd; best = lv; } });
        return best;
      });
      const c = byKey.get(values.join("|"));
      if (c && !seen.has(c.id)) { seen.add(c.id); out.push(c); }
    }
    return out;
  }
  function dOptimal(n, factors, candidates, seed) {
    // 主効果+二次+交互作用の特徴で貪欲に det(X'X) を増やす
    const feat = (c) => {
      const x = factors.map((f, i) => (c.values[i] - (f.min + f.max) / 2) / ((f.max - f.min) / 2));
      const v = [1, ...x, ...x.map((v) => v * v)];
      for (let i = 0; i < x.length; i++) for (let j = i + 1; j < x.length; j++) v.push(x[i] * x[j]);
      return v;
    };
    const rng = M.mulberry32(seed);
    const pool = [...candidates];
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const chosen = [];
    let XtX = null;
    const detGain = (f) => { // 行列式補題による追加利得
      if (!XtX) return 1;
      const inv = M.invertMatrix(XtX);
      if (!inv) return 0;
      let q = 0; for (let i = 0; i < f.length; i++) for (let j = 0; j < f.length; j++) q += f[i] * inv[i][j] * f[j];
      return 1 + q;
    };
    while (chosen.length < n && pool.length) {
      let bi = 0, bg = -1;
      pool.forEach((c, i) => { const g = detGain(feat(c)); if (g > bg) { bg = g; bi = i; } });
      const c = pool.splice(bi, 1)[0];
      const f = feat(c);
      if (!XtX) XtX = f.map((a) => f.map((b) => a * b));
      else f.forEach((a, i) => f.forEach((b, j) => XtX[i][j] += a * b));
      // 正則化で初期特異を回避
      chosen.push(c);
      if (chosen.length === 1) for (let i = 0; i < XtX.length; i++) XtX[i][i] += 1e-6;
    }
    return chosen;
  }
  function boxBehnken(factors, candidates) {
    const byKey = new Map(candidates.map((c) => [c.key, c]));
    const mid = factors.map((f) => f.levels[1]);
    const out = [];
    const push = (vals) => { const c = byKey.get(vals.join("|")); if (c) out.push(c); };
    for (let i = 0; i < factors.length; i++) for (let j = i + 1; j < factors.length; j++)
      for (const a of [0, 2]) for (const b of [0, 2]) {
        const vals = [...mid]; vals[i] = factors[i].levels[a]; vals[j] = factors[j].levels[b]; push(vals);
      }
    push(mid); push(mid); push(mid);
    return out;
  }
  const api = { orthogonalArray, expandColumns, designToCandidates, checkOrthogonality, mainEffectMatrix, latinHypercube, dOptimal, boxBehnken };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).designs = api;
})();
