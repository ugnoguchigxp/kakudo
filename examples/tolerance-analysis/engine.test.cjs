"use strict"; const assert=require("node:assert/strict"); const test=require("node:test"); const E=require("../../src/kakudo/js/tolerance/engine.js");
// 最悪値: 初期条件で隙間 -0.20〜0.50
const parts=[{name:"ケース",nominal:30.15,tol:0.05,sigma:0.05/3,sensitivity:1},{name:"部品A",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1},{name:"部品B",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1},{name:"部品C",nominal:10,tol:0.10,sigma:0.10/3,sensitivity:-1}];
const w=E.worstCase(parts,0,0.30); assert.ok(Math.abs(w.min-(-0.20))<1e-9 && Math.abs(w.max-0.50)<1e-9); assert.equal(w.guaranteed,false);
// RSS独立: σ_gap=sqrt((0.05/3)^2+3*(0.1/3)^2)
const r=E.rss(parts,null); assert.ok(Math.abs(r.mean-0.15)<1e-9); assert.ok(Math.abs(r.sigma-Math.sqrt((0.05/3)**2+3*(0.1/3)**2))<1e-9);
// 正の相関は内部部品同士では隙間の分散を拡大（感度同符号）、ケースとの正相関は縮小
const covPos=E.buildCov(parts,0.5); assert.ok(E.rss(parts,covPos).sigma!==r.sigma);
// 解析収量
assert.ok(E.probInSpec(0.15,r.sigma,0,0.30)>0.98);
// MC再現性と分母
const mc=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:4000,seed:42,distribution:"normal",screen:true}); assert.equal(mc.assembled+ (4000-mc.assembled),4000); assert.ok(mc.finalYieldOnAssembled>=0 && mc.finalYieldOnAssembled<=1); assert.ok(mc.mean>0.05&&mc.mean<0.25);
const mc2=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:4000,seed:42,distribution:"normal",screen:true}); assert.equal(mc.mean,mc2.mean); // 固定シード再現
// 選別なしは組立率100%
const mc3=E.sampleModelA({parts,gapLo:0,gapHi:0.30,n:2000,seed:1,distribution:"normal",screen:false}); assert.equal(mc3.assemblyRate,1);
// 感度・最適化
const sens=E.sensitivity(parts,null,0,0.30); assert.equal(sens.length,4);
const partsCost=parts.map((p,i)=>({...p,baseCost:100,costK:50,tolRef:p.tol})); const opt=E.optimizeTolerances(partsCost,0,0.30,0.99); assert.ok(opt.rows.length>10);
// モデルB: 選択組立は無作為以上
const {shafts,holes}=E.generateFitParts({count:80,seed:7}); const rnd=E.assemble(shafts,holes,"random"); const sel=E.assemble(shafts,holes,"selective"); assert.ok(sel.sigma<=rnd.sigma+1e-12); assert.ok(sel.passRate>=rnd.passRate-1e-12); assert.ok(sel.pairs[0].shaftId.startsWith("S-"));
console.log("tolerance-analysis engine: all ok", {worst:[w.min,w.max], rssSigma:r.sigma.toFixed(4), mcYield:mc.finalYieldOnAssembled.toFixed(3), random: rnd.passRate.toFixed(3), selective: sel.passRate.toFixed(3)});

test("等相関の有効範囲を検査し、特異な共分散とゼロの標準偏差を扱う", () => {
  const options = { parts, gapLo: 0, gapHi: 0.30, n: 16000, seed: 42, distribution: "correlated", screen: false };
  assert.throws(() => E.buildCov(parts, -0.6), /相関/);
  assert.throws(() => E.sampleModelA({ ...options, rho: -0.6 }), /相関/);
  const mixed = parts.map((part, index) => ({ ...part, sigma: index === 0 ? 0 : part.sigma }));
  assert.throws(() => E.sampleModelA({ ...options, parts: [{ ...parts[0], sigma: -1 }] }), /標準偏差/);
  for (const rho of [-1 / 3, 0.5, 1]) {
    for (const sampleParts of [parts, mixed]) {
      const analytic = E.rss(sampleParts, E.buildCov(sampleParts, rho));
      const { sigma, finalYieldOnManufactured } = E.sampleModelA({ ...options, parts: sampleParts, rho });
      assert.ok(Math.abs(sigma - analytic.sigma) < 0.002, String(rho));
      const probability = E.probInSpec(analytic.mean, analytic.sigma, options.gapLo, options.gapHi);
      const sampleError = Math.sqrt(probability * (1 - probability) / options.n);
      assert.ok(Math.abs(finalYieldOnManufactured - probability) <= 4 * sampleError + 1 / options.n);
    }
  }
});

test("分散ゼロの規格境界は適合し、組立なしの率は未定義になる", () => {
  const fixed = [{ nominal: 0.3, tol: 0, sigma: 0, sensitivity: 1 }];
  const options = { parts: fixed, gapLo: 0, gapHi: 0.3, n: 13, distribution: "correlated", rho: 1 };
  const exact = E.sampleModelA(options);
  assert.equal(exact.sigma, 0);
  assert.equal(exact.finalYieldOnAssembled, 1);
  assert.equal(E.probInSpec(0, 0, 0, 0.3), 1);
  assert.equal(E.probInSpec(0.3, 0, 0, 0.3), 1);
  assert.equal(E.probInSpec(0.301, 0, 0, 0.3), 0);
  const empty = E.sampleModelA({ ...options, parts: [{ ...fixed[0], sigma: 0.03 }] });
  assert.equal(empty.assembled, 0);
  assert.equal(empty.finalYieldOnAssembled, null);
  assert.equal(empty.finalYieldOnManufactured, 0);
});

function pieces(dimensions, prefix) {
  return dimensions.map((dim, index) => ({ id: `${prefix}-${index + 1}`, dim, pass: true, machine: "MC-1", lot: "LOT-1" }));
}

test("選択組立は適合する組だけを作り、無作為組立と同じ分母を使う", () => {
  const shafts = pieces([20.032, 20.058], "S");
  const holes = pieces([20.042, 20.068], "H");
  const random = E.assemble(shafts, holes, "random", 0.020, 0.080);
  const selective = E.assemble(shafts, holes, "selective", 0.020, 0.080);
  assert.equal(random.passRate, 0);
  assert.equal(selective.passRate, 0.5);
  assert.deepEqual(selective.pairs.map(({ shaftId, holeId, pass }) => [shaftId, holeId, pass]), [["S-1", "H-2", true]]);
  assert.equal(E.assemble(pieces([20], "S"), pieces([20.02], "H"), "selective", 0.02, 0.02).count, 1);
  const noHoles = E.assemble(shafts, [], "selective");
  assert.equal(noHoles.passRate, null);
  const tied = pieces([20, 20], "S").reverse();
  assert.equal(E.assemble(tied, pieces([20.02], "H"), "selective").pairs[0].shaftId, "S-1");
  assert.throws(() => E.assemble([shafts[0], shafts[0]], holes, "selective"), /固有のID/);
});

test("選択組立の組数は小規模の全列挙と一致し、部品を二重に割り当てない", () => {
  function maximum(shafts, holes, lo, hi) {
    if (!shafts.length) return 0;
    const [shaft, ...rest] = shafts;
    let best = maximum(rest, holes, lo, hi);
    for (const [index, hole] of holes.entries()) {
      const clearance = hole.dim - shaft.dim;
      if (lo <= clearance && clearance <= hi) {
        best = Math.max(best, 1 + maximum(rest, holes.filter((_, i) => i !== index), lo, hi));
      }
    }
    return best;
  }

  const sizes = [[], [0], [1, 1], [1, 0, 2], [4, 3, 2, 1], [5, 3, 3, 0]];
  for (const shaftSizes of sizes) for (const holeSizes of sizes) {
    const shafts = pieces(shaftSizes, "S");
    const holes = pieces(holeSizes, "H");
    for (const [lo, hi] of [[0, 0], [0, 2], [1, 3], [-2, -1]]) {
      const { pairs, count } = E.assemble(shafts, holes, "selective", lo, hi);
      assert.equal(count, maximum(shafts, holes, lo, hi));
      assert.ok(pairs.every(({ pass }) => pass));
      assert.equal(new Set(pairs.map(({ shaftId }) => shaftId)).size, count);
      assert.equal(new Set(pairs.map(({ holeId }) => holeId)).size, count);
    }
  }
});
