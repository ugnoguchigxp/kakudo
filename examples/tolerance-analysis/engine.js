"use strict";
// 公差解析エンジン（合成データ専用）。ブラウザと Node の両方で動く。
function mulberry32(seed) { let a = seed >>> 0; return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function makeNormal(rng) { let spare = null; return function () { if (spare !== null) { const v = spare; spare = null; return v; } let u = 0, v = 0, s = 0; do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0); const m = Math.sqrt(-2 * Math.log(s) / s); spare = v * m; return u * m; }; }
function erf(x) { const s = x < 0 ? -1 : 1; x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }
function normalCdf(x, mu, sigma) { if (sigma <= 0) return x >= mu ? 1 : 0; return 0.5 * (1 + erf((x - mu) / (sigma * Math.SQRT2))); }
function roundoff(scale) {
  return 8 * Number.EPSILON * Math.max(1, scale);
}

function inSpec(value, lo, hi, margin) {
  return lo - value <= margin && value - hi <= margin;
}

function probInSpec(mu, sigma, lo, hi) {
  if (sigma === 0) return Number(inSpec(mu, lo, hi, roundoff(Math.abs(mu))));
  return normalCdf(hi, mu, sigma) - normalCdf(lo, mu, sigma);
}

function validateSigmas(parts) {
  for (const { name, sigma } of parts) {
    if (!Number.isFinite(sigma) || sigma < 0 || !Number.isFinite(sigma ** 2)) {
      throw new RangeError(`${name ? name + "の" : ""}標準偏差には、分散を計算できる0以上の値を入力してください。`);
    }
  }
}
// 部品: {name, nominal, tol, sigma, sensitivity} ケースは sensitivity +1、内部部品 -1
function worstCase(parts, lo, hi) {
  let gapMin = 0, gapMax = 0, nominal = 0;
  for (const p of parts) { nominal += p.sensitivity * p.nominal; if (p.sensitivity >= 0) { gapMin += p.sensitivity * (p.nominal - p.tol); gapMax += p.sensitivity * (p.nominal + p.tol); } else { gapMin += p.sensitivity * (p.nominal + p.tol); gapMax += p.sensitivity * (p.nominal - p.tol); } }
  return { nominal, min: Math.min(gapMin, gapMax), max: Math.max(gapMin, gapMax), guaranteed: gapMin >= lo && gapMax <= hi };
}
function rss(parts, cov) {
  validateSigmas(parts);
  const mean = parts.reduce((total, part) => total + part.sensitivity * (part.mean ?? part.nominal), 0);
  let variance = 0;
  let magnitude = 0;
  for (const [i, part] of parts.entries()) {
    for (const [j, other] of parts.entries()) {
      const term = part.sensitivity * other.sensitivity * (cov ? cov[i][j] : (i === j ? part.sigma ** 2 : 0));
      variance += term;
      magnitude += Math.abs(term);
    }
  }
  if (!Number.isFinite(variance) || !Number.isFinite(magnitude)) {
    throw new RangeError("分散を計算できる値を入力してください。");
  }
  if (cov && Math.abs(variance) <= parts.length * Number.EPSILON * magnitude) variance = 0;
  if (variance < 0) throw new RangeError("共分散から非負の分散を求められません。");
  return { mean, variance, sigma: Math.sqrt(variance) };
}

function minCorrelation(count) {
  return count > 1 ? -1 / (count - 1) : -1;
}

function correlationMatrix(count, rho) {
  if (!Number.isFinite(rho) || rho < minCorrelation(count) || rho > 1) {
    const lower = count > 2 ? `-1/${count - 1}` : "-1";
    throw new RangeError(`相関係数 ρ は ${lower}〜1 の範囲で入力してください。`);
  }
  return Array.from({ length: count }, (_, i) => Array.from({ length: count }, (_, j) => i === j ? 1 : rho));
}

function buildCov(parts, rho) {
  validateSigmas(parts);
  return correlationMatrix(parts.length, rho).map((row, i) => row.map((value, j) =>
    value * parts[i].sigma * parts[j].sigma));
}

function capability(mu, sigma, lo, hi) {
  if (sigma === 0) return { cp: null, cpk: null };
  return { cp: (hi - lo) / (6 * sigma), cpk: Math.min(hi - mu, mu - lo) / (3 * sigma) };
}

function cholesky(correlation) {
  // 単位対角の相関行列を先に分解し、寸法ごとのσはサンプリング時に掛ける。
  const lower = correlation.map((row) => row.map(() => 0));
  const tolerance = roundoff(correlation.length);
  for (let i = 0; i < lower.length; i++) {
    for (let j = 0; j <= i; j++) {
      let residual = correlation[i][j];
      for (let k = 0; k < j; k++) residual -= lower[i][k] * lower[j][k];
      if (i === j) {
        if (residual < -tolerance) throw new RangeError("相関行列を分解できません。");
        lower[i][j] = residual > tolerance ? Math.sqrt(residual) : 0;
      } else if (lower[j][j] > 0) {
        lower[i][j] = residual / lower[j][j];
      } else if (Math.abs(residual) > tolerance) {
        throw new RangeError("相関行列を分解できません。");
      }
    }
  }
  return lower;
}

function summarize(values) {
  if (!values.length) return { mean: null, sigma: null };
  const reference = values[0];
  const offset = values.reduce((sum, value) => sum + (value - reference), 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - reference - offset) ** 2, 0) / values.length;
  return { mean: reference + offset, sigma: Math.sqrt(variance) };
}

function rate(numerator, denominator) {
  return denominator ? numerator / denominator : null;
}
// 分布: normal|uniform|biased|lot|correlated|wear 。parts に meanShift, lotSigma 等
function sampleModelA(cfg) {
  const { parts, gapLo, gapHi, n = 10000, seed = 42, distribution = "normal", screen = true, rho = 0, lotShift = 0.03, wearPer1000 = 0.01 } = cfg;
  validateSigmas(parts);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("試行数は0以上の整数を入力してください。");
  const lower = distribution === "correlated" ? cholesky(correlationMatrix(parts.length, rho)) : null;
  const rng = mulberry32(seed);
  const gauss = makeNormal(rng);
  const lots = parts.map(() => (rng() * 2 - 1) * lotShift);
  const gaps = [];
  let finalPass = 0;
  let rejectedSets = 0;
  for (let t = 0; t < n; t++) {
    let dims;
    if (lower) {
      const draws = parts.map(() => gauss());
      dims = parts.map((part, i) => (part.mean ?? part.nominal)
        + part.sigma * lower[i].reduce((sum, value, j) => sum + value * draws[j], 0));
    } else {
      dims = parts.map((part, i) => {
        if (distribution === "uniform") return (part.mean ?? part.nominal) + (rng() * 2 - 1) * part.sigma * Math.sqrt(3);
        let mu = part.mean ?? part.nominal;
        if (distribution === "biased") mu += part.bias ?? 0.03;
        if (distribution === "lot") mu += lots[i];
        if (distribution === "wear") mu += (t / 1000) * wearPer1000 * (i === 0 ? 1 : 0.2);
        return mu + gauss() * part.sigma;
      });
    }
    const partOk = dims.every((dim, i) => {
      const { nominal, tol } = parts[i];
      return inSpec(dim - nominal, -tol, tol, roundoff(Math.abs(nominal)));
    });
    if (!partOk) rejectedSets++;
    if (screen && !partOk) continue;
    let gap = 0;
    let magnitude = 0;
    for (const [i, dim] of dims.entries()) {
      const term = parts[i].sensitivity * dim;
      gap += term;
      magnitude += Math.abs(term);
    }
    gaps.push(gap);
    if (inSpec(gap, gapLo, gapHi, roundoff(magnitude))) finalPass++;
  }
  const assembled = gaps.length;
  return {
    gaps, manufactured: n, assembled, finalPass, ...summarize(gaps),
    partYield: rate(n - rejectedSets, n), assemblyRate: rate(assembled, n),
    finalYieldOnAssembled: rate(finalPass, assembled), finalYieldOnManufactured: rate(finalPass, n),
    scrapRate: rate(rejectedSets, n),
  };
}
function sensitivity(parts, cov, gapLo, gapHi) {
  const base = rss(parts, cov); const baseYield = probInSpec(base.mean, base.sigma, gapLo, gapHi);
  return parts.map((p, i) => {
    const contribution = cov
      ? parts.reduce((total, other, j) => total + p.sensitivity * other.sensitivity * cov[i][j], 0)
      : (p.sensitivity * p.sigma) ** 2;
    const up = parts.map((part, j) => j === i ? { ...part, sigma: part.sigma * 1.2 } : part);
    const scaled = cov?.map((row, j) => row.map((value, k) => value * (j === i ? 1.2 : 1) * (k === i ? 1.2 : 1)));
    const result = rss(up, scaled);
    return {
      name: p.name, varianceShare: rate(contribution, base.variance), baseYield,
      yieldIfSigmaPlus20: probInSpec(result.mean, result.sigma, gapLo, gapHi),
    };
  }).sort((a, b) => Math.abs(b.varianceShare) - Math.abs(a.varianceShare));
}
// 原価: cost_i = base_i + k_i*(tolRef/tol_i)^2 。全公差を倍率 s で一様に縮小/拡大し要求収量を満たす最小原価を探す
function optimizeTolerances(parts, gapLo, gapHi, targetYield = 0.9973) {
  const assumption = "原価の試算では公差を ±3σ と仮定します。";
  if (parts.some(({ tol }) => tol <= 0)) {
    return { rows: [], best: null, assumption, reason: "原価の試算には0より大きい設計公差が必要です。" };
  }
  const rows = [];
  for (let s = 0.3; s <= 2.001; s += 0.05) {
    const scaled = parts.map(p => ({ ...p, tol: p.tol * s, sigma: (p.tol * s) / 3 })); // 仮定: 公差=±3σ（明示）
    const r = rss(scaled, null); const y = probInSpec(r.mean, r.sigma, gapLo, gapHi);
    const cost = scaled.reduce((sum, p) => sum + p.baseCost + p.costK * Math.pow(p.tolRef / p.tol, 2), 0);
    rows.push({ scale: +s.toFixed(2), sigmaGap: r.sigma, yield: y, cost, feasible: y >= targetYield });
  }
  const feasible = rows.filter(r => r.feasible); const best = feasible.length ? feasible.reduce((a, b) => a.cost < b.cost ? a : b) : null;
  return { rows, best, assumption };
}
// モデルB
function generateFitParts(cfg) {
  const { count = 60, seed = 7, shaftNominal = 20.00, holeNominal = 20.10, shaftSigma = 0.03, holeSigma = 0.03, shaftTol = 0.06, holeTol = 0.06 } = cfg;
  validateSigmas([{ name: "シャフト", sigma: shaftSigma }, { name: "穴", sigma: holeSigma }]);
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("個数は0以上の整数を入力してください。");
  const rng = mulberry32(seed); const gauss = makeNormal(rng);
  const machines = ["MC-1", "MC-2", "MC-3"];
  const mk = (kind, nominal, sigma, tol) => Array.from({ length: count }, (_, i) => { const dim = nominal + gauss() * sigma; return { id: `${kind === "shaft" ? "S" : "H"}-${String(i + 1).padStart(3, "0")}`, kind, dim, machine: machines[i % 3], lot: `LOT-${1 + Math.floor(i / 20)}`, pass: Math.abs(dim - nominal) <= tol }; });
  return { shafts: mk("shaft", shaftNominal, shaftSigma, shaftTol), holes: mk("hole", holeNominal, holeSigma, holeTol) };
}

function validateFitParts(parts) {
  const ids = new Set();
  for (const { id, dim } of parts) {
    const key = String(id);
    if ((typeof id !== "string" && !Number.isSafeInteger(id)) || !key || ids.has(key)) {
      throw new RangeError("組立部品ごとに固有のIDが必要です。");
    }
    if (!Number.isFinite(dim)) throw new RangeError(`部品 ${id} の寸法を確認してください。`);
    ids.add(key);
  }
}

function assemble(shafts, holes, mode, lo = 0.02, hi = 0.20) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
    throw new RangeError("クリアランス規格の下限と上限を確認してください。");
  }
  const eligibleShafts = shafts.filter(({ pass }) => pass);
  const eligibleHoles = holes.filter(({ pass }) => pass);
  const eligiblePairs = Math.min(eligibleShafts.length, eligibleHoles.length);
  validateFitParts(eligibleShafts);
  validateFitParts(eligibleHoles);
  const clearanceMargin = (shaft, hole) => roundoff(Math.max(Math.abs(shaft.dim), Math.abs(hole.dim), Math.abs(lo), Math.abs(hi)));
  const pairs = [];

  function addPair(shaft, hole, pass) {
    const clearance = hole.dim - shaft.dim;
    pairs.push({
      no: pairs.length + 1, shaftId: shaft.id, holeId: hole.id,
      machine: `${shaft.machine}/${hole.machine}`, lot: `${shaft.lot}/${hole.lot}`,
      shaftDim: shaft.dim, holeDim: hole.dim, clearance, pass,
    });
  }

  if (mode === "selective") {
    const byDimension = (a, b) => a.dim - b.dim || String(a.id).localeCompare(String(b.id), "en");
    eligibleShafts.sort(byDimension);
    eligibleHoles.sort(byDimension);
    let shaftIndex = 0;
    let holeIndex = 0;
    while (shaftIndex < eligibleShafts.length && holeIndex < eligibleHoles.length) {
      const shaft = eligibleShafts[shaftIndex];
      const hole = eligibleHoles[holeIndex];
      const clearance = hole.dim - shaft.dim;
      const margin = clearanceMargin(shaft, hole);
      // 最小の穴が小さすぎれば、残りのシャフトにも合わない。大きすぎる場合はその逆。
      if (lo - clearance > margin) {
        holeIndex++;
      } else if (clearance - hi > margin) {
        shaftIndex++;
      } else {
        addPair(shaft, hole, true);
        shaftIndex++;
        holeIndex++;
      }
    }
  } else {
    for (let i = 0; i < eligiblePairs; i++) {
      const shaft = eligibleShafts[i];
      const hole = eligibleHoles[i];
      addPair(shaft, hole, inSpec(hole.dim - shaft.dim, lo, hi, clearanceMargin(shaft, hole)));
    }
  }
  const passed = pairs.filter(({ pass }) => pass).length;
  const rejectedParts = shafts.length + holes.length - eligibleShafts.length - eligibleHoles.length;
  const unpairedParts = eligibleShafts.length + eligibleHoles.length - 2 * pairs.length;
  return {
    pairs, count: pairs.length, passed, eligiblePairs, passRate: rate(passed, eligiblePairs),
    ...summarize(pairs.map(({ clearance }) => clearance)),
    rejectedParts, unpairedParts, unmatched: rejectedParts + unpairedParts,
  };
}
const api = { mulberry32, makeNormal, normalCdf, probInSpec, worstCase, rss, minCorrelation, buildCov, capability, sampleModelA, sensitivity, optimizeTolerances, generateFitParts, assemble };
if (typeof module === "object" && module.exports) module.exports = api; else globalThis.ToleranceEngine = api;
