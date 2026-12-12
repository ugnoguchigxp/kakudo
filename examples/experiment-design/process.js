"use strict";
// 仮想製造工程（合成関数）。正解系はここだけが持ち、探索側へは渡さない。
// observe() が測定を返し、trueExpected() は事後評価専用。
(function () {
  const M = typeof module === "object" && module.exports ? require("../../src/kakudo/js/experiment/math.js") : globalThis.Kakudo.experiment.math;
  const C = typeof module === "object" && module.exports ? require("./config.js") : globalThis.expConfig;

  function createProcess({ functionType = "interaction", seed = 42, factors, noiseSd = 2.5 } = {}) {
    const rng = M.mulberry32(seed * 7919 + 13);
    const gauss = M.makeGaussian(rng);
    const lotShift = gauss() * 1.6; // 樹脂ロット差（工程全体に効く未知のずれ）
    let call = 0;

    // x: coded 実数ベクトル [-1,1] 域
    function latent(x) {
      const [nt, bed, sp, fan, lay, inf] = x;
      let dim, surf, warp, str, failLogit;
      const base = {
        dim: 0.16 + 0.07 * Math.abs(nt - 0.25) + 0.05 * (1 - bed) * 0.5 + 0.04 * sp + 0.05 * Math.abs(lay),
        surf: 76 - 9 * Math.abs(nt - 0.2) - 7 * sp - 5 * Math.abs(fan - 0.1) - 6 * lay,
        warp: 0.32 + 0.22 * Math.max(0, -bed) + 0.14 * Math.max(0, nt) - 0.10 * fan + 0.08 * Math.abs(sp),
        str: 40 + 5 * inf + 3.5 * nt - 4 * lay - 2 * Math.abs(sp - -0.1),
        fail: -3.2 + 1.5 * Math.max(0, -nt - 0.4) + 1.3 * Math.max(0, -bed - 0.3) + 0.9 * Math.max(0, sp - 0.6),
      };
      dim = base.dim; surf = base.surf; warp = base.warp; str = base.str; failLogit = base.fail;
      if (functionType === "main") {
        surf += 4 * nt - 2 * fan; str += 2 * bed;
      } else if (functionType === "interaction") {
        // 温度×速度、ファン×ピッチの強い交互作用（OFAT が見逃しやすい）
        surf += 13 * nt * sp + 9 * fan * lay - 6 * bed * inf;
        str += 7 * nt * inf - 6 * sp * lay;
        dim -= 0.05 * nt * bed;
        failLogit += 1.1 * Math.max(0, nt * sp - 0.35);
      } else if (functionType === "smooth") {
        surf += 8 * Math.sin(2.2 * nt) - 6 * (sp - 0.2) ** 2 * 3 - 5 * (lay + 0.2) ** 2;
        str += 5 * Math.cos(1.8 * bed) - 4 * (inf - 0.3) ** 2;
        dim += 0.03 * Math.sin(3 * fan);
      } else if (functionType === "multimodal") {
        const bump = (c, w) => Math.exp(-x.reduce((s, v, i) => s + ((v - c[i]) / w) ** 2, 0));
        surf += 16 * bump([0.7, 0.4, -0.6, 0.5, -0.4, 0.3], 0.55) + 13 * bump([-0.7, -0.3, 0.6, -0.5, 0.5, -0.6], 0.55);
        str += 8 * bump([0.7, 0.4, -0.6, 0.5, -0.4, 0.3], 0.7);
      } else if (functionType === "boundary") {
        const edge = nt * 0.6 + sp * 0.7 - fan * 0.4;
        surf -= edge > 0.45 ? 26 : 0;
        failLogit += edge > 0.25 ? 4.2 : -0.6;
        warp += edge > 0.45 ? 0.3 : 0;
      } else if (functionType === "noisy") {
        surf += 5 * nt - 3 * sp; // 信号は平凡。ノイズは observe 側で増幅
      }
      return { dim, surf: M.clamp(surf, 5, 99), warp: Math.max(0.02, warp), str: Math.max(8, str), failLogit };
    }

    function expectedOf(candidate) {
      const x = C.codedValues(candidate, factors);
      const L = latent(x);
      const time = 34 + 26 * (1 - (x[2] + 1) / 2) + 18 * ((x[4] + 1) / 2) + 10 * ((x[5] + 1) / 2);
      const material = 11 + 9 * ((x[5] + 1) / 2) + 3 * ((x[4] + 1) / 2);
      const power = 38 + 0.55 * time + 9 * ((x[0] + 1) / 2);
      const pSuccess = 1 / (1 + Math.exp(-(-L.failLogit)));
      const expObs = { success: pSuccess >= 0.5, dimError: L.dim, surface: L.surf, warp: L.warp, strength: L.str, timeMin: time, materialG: material, powerWh: power };
      return { ...expObs, pSuccess, score: C.qualityScore({ ...expObs, success: true }) };
    }

    function observe(candidate) {
      call++;
      const x = C.codedValues(candidate, factors);
      const L = latent(x);
      const ambient = 22 + gauss() * 2.2, humidity = 48 + gauss() * 9; // 環境変動
      const envEffect = (ambient - 22) * 0.18 + (humidity - 48) * 0.03 + lotShift;
      const noiseScale = functionType === "noisy" ? 2.6 : 1;
      const pSuccess = 1 / (1 + Math.exp(-(-(L.failLogit + gauss() * 0.35))));
      const success = rng() < pSuccess;
      const time = Math.max(8, (34 + 26 * (1 - (x[2] + 1) / 2) + 18 * ((x[4] + 1) / 2) + 10 * ((x[5] + 1) / 2)) * (1 + gauss() * 0.03));
      const material = Math.max(3, (11 + 9 * ((x[5] + 1) / 2) + 3 * ((x[4] + 1) / 2)) * (1 + gauss() * 0.02));
      const base = {
        candidateId: candidate.id, success, timeMin: time, materialG: material,
        powerWh: 38 + 0.55 * time + 9 * ((x[0] + 1) / 2) + gauss() * 1.5,
        costYen: Math.round(38 + material * 2.9 + time * 1.6),
        ambient, humidity, lot: "LOT-" + (1 + (seed % 3)),
        // 失敗時は品質指標を欠測にする（ゼロ埋めしない）
        dimError: null, surface: null, warp: null, strength: null,
      };
      if (success) {
        const n = () => gauss() * noiseSd * noiseScale;
        base.dimError = Math.max(0.01, L.dim + gauss() * 0.018 * noiseScale + envEffect * 0.004);
        base.surface = M.clamp(L.surf + n() + envEffect, 0, 100);
        base.warp = Math.max(0.01, L.warp + gauss() * 0.03 * noiseScale);
        base.strength = Math.max(5, L.str + gauss() * 1.1 * noiseScale + envEffect * 0.4);
      }
      return base;
    }

    // 事後評価専用：探索コードから呼んではならない
    function trueOptimum(candidates, constraints) {
      let best = null, bestFeasible = null;
      for (const c of candidates) {
        const e = expectedOf(c);
        if (!best || e.score > best.score) best = { candidate: c, ...e };
        if (e.pSuccess >= 0.7 && e.dimError <= constraints.dimMax && e.strength >= constraints.strengthMin && e.surface >= constraints.surfaceMin) {
          if (!bestFeasible || e.score > bestFeasible.score) bestFeasible = { candidate: c, ...e };
        }
      }
      return { best, bestFeasible };
    }
    return { observe, expectedOf, trueOptimum, get calls() { return call; } };
  }
  const api = { createProcess };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.expProcess = api;
})();
