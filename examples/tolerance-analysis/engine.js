"use strict";
// 公差解析エンジン（合成データ専用）。ブラウザと Node の両方で動く。
function mulberry32(seed) { let a = seed >>> 0; return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function makeNormal(rng) { let spare = null; return function () { if (spare !== null) { const v = spare; spare = null; return v; } let u = 0, v = 0, s = 0; do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0); const m = Math.sqrt(-2 * Math.log(s) / s); spare = v * m; return u * m; }; }
function erf(x) { const s = x < 0 ? -1 : 1; x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }
function normalCdf(x, mu, sigma) { if (sigma <= 0) return x >= mu ? 1 : 0; return 0.5 * (1 + erf((x - mu) / (sigma * Math.SQRT2))); }
function probInSpec(mu, sigma, lo, hi) { return normalCdf(hi, mu, sigma) - normalCdf(lo, mu, sigma); }
// 部品: {name, nominal, tol, sigma, sensitivity} ケースは sensitivity +1、内部部品 -1
function worstCase(parts, lo, hi) {
  let gapMin = 0, gapMax = 0, nominal = 0;
  for (const p of parts) { nominal += p.sensitivity * p.nominal; if (p.sensitivity >= 0) { gapMin += p.sensitivity * (p.nominal - p.tol); gapMax += p.sensitivity * (p.nominal + p.tol); } else { gapMin += p.sensitivity * (p.nominal + p.tol); gapMax += p.sensitivity * (p.nominal - p.tol); } }
  return { nominal, min: Math.min(gapMin, gapMax), max: Math.max(gapMin, gapMax), guaranteed: gapMin >= lo && gapMax <= hi };
}
function rss(parts, cov) { // cov: n×n または null（独立）
  const n = parts.length; const sv = parts.map(p => p.sensitivity);
  let mean = 0; for (const p of parts) mean += p.sensitivity * (p.mean ?? p.nominal);
  let variance = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const c = cov ? cov[i][j] : (i === j ? parts[i].sigma ** 2 : 0); variance += sv[i] * sv[j] * c; }
  return { mean, variance, sigma: Math.sqrt(Math.max(0, variance)) };
}
function buildCov(parts, rho) { const n = parts.length; const cov = []; for (let i = 0; i < n; i++) { cov.push([]); for (let j = 0; j < n; j++) cov[i].push(i === j ? parts[i].sigma ** 2 : rho * parts[i].sigma * parts[j].sigma); } return cov; }
function capability(mu, sigma, lo, hi) { if (sigma <= 0) return { cp: Infinity, cpk: Infinity }; const cp = (hi - lo) / (6 * sigma); const cpk = Math.min((hi - mu) / (3 * sigma), (mu - lo) / (3 * sigma)); return { cp, cpk }; }
function cholesky(a) { const n = a.length; const L = Array.from({ length: n }, () => Array(n).fill(0)); for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) { let s = a[i][j]; for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k]; L[i][j] = i === j ? Math.sqrt(Math.max(0, s)) : s / L[j][j]; } return L; }
// 分布: normal|uniform|biased|lot|correlated|wear 。parts に meanShift, lotSigma 等
function sampleModelA(cfg) {
  const { parts, gapLo, gapHi, n = 10000, seed = 42, distribution = "normal", screen = true, rho = 0, lotShift = 0.03, wearPer1000 = 0.01 } = cfg;
  const rng = mulberry32(seed); const gauss = makeNormal(rng);
  const sigmas = parts.map(p => p.sigma);
  const cov = buildCov(parts, distribution === "correlated" ? rho : 0); const L = cholesky(cov);
  const lots = parts.map(() => (rng() * 2 - 1) * lotShift);
  const gaps = []; let manufactured = 0, partPassUnits = 0, assembled = 0, finalPass = 0, scrappedParts = 0;
  for (let t = 0; t < n; t++) {
    manufactured++;
    let dims;
    if (distribution === "correlated") { const z = parts.map(() => gauss()); dims = parts.map((p, i) => p.nominal + L[i].reduce((s, v, k) => s + v * z[k], 0)); }
    else dims = parts.map((p, i) => {
      if (distribution === "uniform") { const half = p.sigma * Math.sqrt(3); return p.nominal + (rng() * 2 - 1) * half; }
      let mu = p.nominal;
      if (distribution === "biased") mu += p.bias ?? 0.03;
      if (distribution === "lot") mu += lots[i];
      if (distribution === "wear") mu += (t / 1000) * wearPer1000 * (i === 0 ? 1 : 0.2);
      return mu + gauss() * p.sigma;
    });
    const partOk = dims.every((d, i) => Math.abs(d - parts[i].nominal) <= parts[i].tol);
    if (!partOk) scrappedParts++;
    if (screen && !partOk) continue;
    // 打切り: 選別後は規格内のみ組立（ただし完成品不良は起こり得る）
    partPassUnits++; assembled++;
    const gap = dims.reduce((s, d, i) => s + parts[i].sensitivity * d, 0);
    gaps.push(gap); if (gap >= gapLo && gap <= gapHi) finalPass++;
  }
  const mean = gaps.reduce((a, b) => a + b, 0) / (gaps.length || 1);
  const variance = gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / (gaps.length || 1);
  return { gaps, manufactured, assembled, partYield: manufactured ? 1 - scrappedParts / manufactured : 0, assemblyRate: manufactured ? assembled / manufactured : 0, finalYieldOnAssembled: assembled ? finalPass / assembled : 0, finalYieldOnManufactured: manufactured ? finalPass / manufactured : 0, scrapRate: manufactured ? scrappedParts / manufactured : 0, mean, sigma: Math.sqrt(variance), finalPass };
}
function sensitivity(parts, cov, gapLo, gapHi) {
  const base = rss(parts, cov); const baseYield = probInSpec(base.mean, base.sigma, gapLo, gapHi);
  return parts.map((p, i) => {
    const contrib = cov ? parts.reduce((s, q, j) => s + p.sensitivity * parts[j].sensitivity * cov[i][j], 0) * p.sensitivity / (base.variance || 1) : (p.sigma ** 2) / (base.variance || 1);
    const up = parts.map((q, j) => j === i ? { ...q, sigma: q.sigma * 1.2 } : q); const c2 = cov ? buildCov(up, 0) : null;
    // 相関ありの場合は分散寄与のみ簡易表示し、収量変化は独立近似で出す
    const r2 = rss(up, cov ? buildCov(up, cov[0][1] / (parts[0].sigma * parts[1].sigma || 1)) : null);
    return { name: p.name, varianceShare: contrib, yieldIfSigmaPlus20: probInSpec(r2.mean, r2.sigma, gapLo, gapHi), baseYield };
  }).sort((a, b) => Math.abs(b.varianceShare) - Math.abs(a.varianceShare));
}
// 原価: cost_i = base_i + k_i*(tolRef/tol_i)^2 。全公差を倍率 s で一様に縮小/拡大し要求収量を満たす最小原価を探す
function optimizeTolerances(parts, gapLo, gapHi, targetYield = 0.9973) {
  const rows = [];
  for (let s = 0.3; s <= 2.001; s += 0.05) {
    const scaled = parts.map(p => ({ ...p, tol: p.tol * s, sigma: (p.tol * s) / 3 })); // 仮定: 公差=±3σ（明示）
    const r = rss(scaled, null); const y = probInSpec(r.mean, r.sigma, gapLo, gapHi);
    const cost = scaled.reduce((sum, p) => sum + p.baseCost + p.costK * Math.pow(p.tolRef / p.tol, 2), 0);
    rows.push({ scale: +s.toFixed(2), sigmaGap: r.sigma, yield: y, cost, feasible: y >= targetYield });
  }
  const feasible = rows.filter(r => r.feasible); const best = feasible.length ? feasible.reduce((a, b) => a.cost < b.cost ? a : b) : null;
  return { rows, best, assumption: "公差 = ±3σ と仮定（設計公差と実σは本来独立）" };
}
// モデルB
function generateFitParts(cfg) {
  const { count = 60, seed = 7, shaftNominal = 20.00, holeNominal = 20.10, shaftSigma = 0.03, holeSigma = 0.03, shaftTol = 0.06, holeTol = 0.06 } = cfg;
  const rng = mulberry32(seed); const gauss = makeNormal(rng);
  const machines = ["MC-1", "MC-2", "MC-3"];
  const mk = (kind, nominal, sigma, tol) => Array.from({ length: count }, (_, i) => { const dim = nominal + gauss() * sigma; return { id: `${kind === "shaft" ? "S" : "H"}-${String(i + 1).padStart(3, "0")}`, kind, dim, machine: machines[i % 3], lot: `LOT-${1 + Math.floor(i / 20)}`, pass: Math.abs(dim - nominal) <= tol }; });
  return { shafts: mk("shaft", shaftNominal, shaftSigma, shaftTol), holes: mk("hole", holeNominal, holeSigma, holeTol) };
}
function assemble(shafts, holes, mode, lo = 0.02, hi = 0.20) {
  const S = shafts.filter(p => p.pass), H = holes.filter(p => p.pass);
  let pairs = [];
  if (mode === "selective") { const s = [...S].sort((a, b) => a.dim - b.dim), h = [...H].sort((a, b) => a.dim - b.dim); const m = Math.min(s.length, h.length); for (let i = 0; i < m; i++) pairs.push({ shaft: s[i], hole: h[i] }); }
  else { const m = Math.min(S.length, H.length); for (let i = 0; i < m; i++) pairs.push({ shaft: S[i], hole: H[i] }); }
  const out = pairs.map((p, i) => { const clearance = p.hole.dim - p.shaft.dim; return { no: i + 1, shaftId: p.shaft.id, holeId: p.hole.id, machine: `${p.shaft.machine}/${p.hole.machine}`, lot: `${p.shaft.lot}/${p.hole.lot}`, shaftDim: p.shaft.dim, holeDim: p.hole.dim, clearance, pass: clearance >= lo && clearance <= hi }; });
  const pass = out.filter(p => p.pass).length; const mean = out.reduce((a, p) => a + p.clearance, 0) / (out.length || 1); const sd = Math.sqrt(out.reduce((a, p) => a + (p.clearance - mean) ** 2, 0) / (out.length || 1));
  return { pairs: out, count: out.length, passRate: out.length ? pass / out.length : 0, mean, sigma: sd, unmatched: Math.abs(S.length - H.length) + Math.abs(shafts.length - S.length) + Math.abs(holes.length - H.length) };
}
const api = { mulberry32, makeNormal, normalCdf, probInSpec, worstCase, rss, buildCov, capability, sampleModelA, sensitivity, optimizeTolerances, generateFitParts, assemble };
if (typeof module === "object" && module.exports) module.exports = api; else globalThis.ToleranceEngine = api;
