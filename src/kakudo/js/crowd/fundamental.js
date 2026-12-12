const crowdFundamental = (() => {
  "use strict";

  const criticalCache = new Map();

  function normalizeParams(params = {}) {
    const v0 = Math.max(0.2, Number(params.v0 ?? 1.34));
    const rhoMax = Math.max(1.5, Number(params.rhoMax ?? 5.4));
    const gamma = Math.max(0.2, Number(params.gamma ?? 1.913));
    const alphaDrop = Math.min(0.85, Math.max(0, Number(params.alphaDrop ?? 0.25)));
    const crossFriction = Math.min(1.5, Math.max(0, Number(params.crossFriction ?? 0.35)));
    return { v0, rhoMax, gamma, alphaDrop, crossFriction };
  }

  function weidmannSpeed(rho, params) {
    const { v0, rhoMax, gamma } = normalizeParams(params);
    if (rho <= 1e-12) return v0;
    if (rho >= rhoMax) return 0;
    const exponent = -gamma * (1 / rho - 1 / rhoMax);
    if (exponent < -60) return v0;
    return v0 * (1 - Math.exp(exponent));
  }

  function weidmannFlow(rho, params) {
    if (rho <= 0) return 0;
    return rho * weidmannSpeed(rho, params);
  }

  function criticalPoint(params) {
    const p = normalizeParams(params);
    const key = `${p.v0.toFixed(6)}|${p.rhoMax.toFixed(6)}|${p.gamma.toFixed(6)}`;
    const cached = criticalCache.get(key);
    if (cached) return cached;

    let low = 0.05;
    let high = p.rhoMax - 0.05;
    const phi = (Math.sqrt(5) - 1) / 2;
    let c = high - phi * (high - low);
    let d = low + phi * (high - low);
    let fc = weidmannFlow(c, p);
    let fd = weidmannFlow(d, p);
    for (let i = 0; i < 48; i += 1) {
      if (fc < fd) {
        low = c;
        c = d;
        fc = fd;
        d = low + phi * (high - low);
        fd = weidmannFlow(d, p);
      } else {
        high = d;
        d = c;
        fd = fc;
        c = high - phi * (high - low);
        fc = weidmannFlow(c, p);
      }
    }
    const rhoC = (low + high) / 2;
    const qMax = weidmannFlow(rhoC, p);
    const vC = weidmannSpeed(rhoC, p);
    const result = { rhoC, qMax, vC };
    criticalCache.set(key, result);
    return result;
  }

  function sendingFlux(rho, params) {
    const p = normalizeParams(params);
    if (rho <= 0) return 0;
    const { rhoC, qMax } = criticalPoint(p);
    if (rho <= rhoC) return weidmannFlow(rho, p);
    const frac = Math.min(1, (rho - rhoC) / Math.max(1e-6, p.rhoMax - rhoC));
    return qMax * (1 - p.alphaDrop * frac);
  }

  function receivingFlux(rho, params) {
    const p = normalizeParams(params);
    const { rhoC, qMax } = criticalPoint(p);
    if (rho <= rhoC) return qMax;
    if (rho >= p.rhoMax) return 0;
    return weidmannFlow(rho, p);
  }

  function effectiveCrossFlowDensity(rho, streamShares, params) {
    const p = normalizeParams(params);
    if (rho <= 0 || !streamShares || streamShares.length <= 1) return Math.min(p.rhoMax, Math.max(0, rho));
    let total = 0;
    let sumSq = 0;
    for (let i = 0; i < streamShares.length; i += 1) {
      const val = Math.max(0, streamShares[i]);
      total += val;
    }
    if (total <= 1e-12) return Math.min(p.rhoMax, Math.max(0, rho));
    for (let i = 0; i < streamShares.length; i += 1) {
      const share = Math.max(0, streamShares[i]) / total;
      sumSq += share * share;
    }
    const mixing = Math.max(0, 1 - sumSq);
    return Math.min(p.rhoMax, rho * (1 + p.crossFriction * mixing));
  }

  function sampleDiagram(params, steps = 72) {
    const p = normalizeParams(params);
    const crit = criticalPoint(p);
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const rho = (p.rhoMax * i) / steps;
      points.push({
        rho,
        v: weidmannSpeed(rho, p),
        q: weidmannFlow(rho, p),
        s: sendingFlux(rho, p),
        r: receivingFlux(rho, p),
      });
    }
    return { ...crit, params: p, points };
  }

  const COLOR_STOPS = [
    [0.0, [76, 154, 151]],
    [0.24, [117, 178, 134]],
    [0.42, [228, 196, 105]],
    [0.62, [212, 110, 59]],
    [0.82, [158, 43, 52]],
    [1.0, [110, 22, 41]],
  ];

  function densityColor(rho, rhoMax = 5.4) {
    const t = Math.min(1, Math.max(0, rho / Math.max(0.5, rhoMax)));
    for (let i = 1; i < COLOR_STOPS.length; i += 1) {
      const [t1, c1] = COLOR_STOPS[i];
      if (t <= t1 || i === COLOR_STOPS.length - 1) {
        const [t0, c0] = COLOR_STOPS[i - 1];
        const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
        const r = Math.round(c0[0] + (c1[0] - c0[0]) * u);
        const g = Math.round(c0[1] + (c1[1] - c0[1]) * u);
        const b = Math.round(c0[2] + (c1[2] - c0[2]) * u);
        return `rgb(${r}, ${g}, ${b})`;
      }
    }
    return "rgb(110, 22, 41)";
  }

  return {
    normalizeParams,
    weidmannSpeed,
    weidmannFlow,
    criticalPoint,
    sendingFlux,
    receivingFlux,
    effectiveCrossFlowDensity,
    sampleDiagram,
    densityColor,
  };
})();

if (typeof module === "object" && module.exports) module.exports = crowdFundamental;
else ((globalThis.Kakudo ??= {}).crowd ??= {}).fundamental = crowdFundamental;
