"use strict";
// 探索戦略。履歴（実験済み結果）だけを見て次点を決める。正解関数への参照は禁止。
(function () {
  const M = typeof module === "object" && module.exports ? require("./math.js") : globalThis.Kakudo.experiment.math;
  const D = typeof module === "object" && module.exports ? require("./designs.js") : globalThis.Kakudo.experiment.designs;
  const Mo = typeof module === "object" && module.exports ? require("./models.js") : globalThis.Kakudo.experiment.models;
  const Ac = typeof module === "object" && module.exports ? require("./acquisitions.js") : globalThis.Kakudo.experiment.acquisitions;
  const C = typeof module === "object" && module.exports ? require("./factors.js") : globalThis.Kakudo.experiment.factors;

  function shuffled(list, seed) {
    const rng = M.mulberry32(seed);
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  function bestOf(history) {
    let b = null;
    for (const h of history) if (h.score !== null && (!b || h.score > b.score)) b = h;
    return b;
  }
  function testedIds(history) { return new Set(history.map((h) => h.candidate.id)); }

  function randomStrategy(ctx) {
    const order = shuffled(ctx.candidates, ctx.seed);
    let i = 0;
    return { id: "random", label: "ランダム探索", next() { while (i < order.length && testedIds(ctx.history()).has(order[i].id)) i++; return order[i++] || null; } };
  }
  function exhaustiveStrategy(ctx) {
    let i = 0;
    return { id: "exhaustive", label: "全組み合わせ探索（基準）", next() { return ctx.candidates[i++] || null; } };
  }
  // OFAT: 中心点から開始し、1因子ずつ水準を振って最良を新たな基準にする。順序依存。
  function ofatStrategy(ctx) {
    const order = ctx.ofatOrder || ctx.factors.map((_, i) => i);
    const byKey = new Map(ctx.candidates.map((c) => [c.key, c]));
    let queue = [];
    let roundBase = null;
    function planRound(baseValues) {
      const q = [];
      for (const fi of order) for (let lv = 0; lv < ctx.factors[fi].levels.length; lv++) {
        if (ctx.factors[fi].levels[lv] === baseValues[fi]) continue;
        const vals = [...baseValues]; vals[fi] = ctx.factors[fi].levels[lv];
        q.push(byKey.get(vals.join("|")));
      }
      return q.filter(Boolean);
    }
    return {
      id: "ofat", label: "OFAT（一因子ずつ）",
      next(history) {
        const tested = testedIds(history);
        if (!history.length) {
          roundBase = ctx.factors.map((f) => f.levels[1]);
          queue = planRound(roundBase);
          return byKey.get(roundBase.join("|"));
        }
        // 基準更新: 直近ラウンドで最良の観測を新基準に
        const b = bestOf(history);
        if (b && queue.length === 0) {
          const newBase = b.candidate.values;
          if (newBase.join() !== roundBase?.join()) { roundBase = newBase; queue = planRound(roundBase).filter((c) => !tested.has(c.id)); }
        }
        while (queue.length && tested.has(queue[0].id)) queue.shift();
        if (queue.length) return queue.shift();
        // 2周目: 最良基準でもう一度
        if (b && !this._second) {
          this._second = true;
          roundBase = b.candidate.values;
          queue = planRound(roundBase).filter((c) => !tested.has(c.id));
          return queue.shift() || null;
        }
        return null;
      },
    };
  }
  function doeStrategy(ctx, kind = "L27") {
    let plan;
    if (kind === "L9") plan = D.designToCandidates(D.expandColumns(D.orthogonalArray(2, ctx.factors.length), ctx.factors.length), ctx.candidates, ctx.factors);
    else if (kind === "LHS") plan = D.latinHypercube(27, ctx.factors, ctx.candidates, ctx.seed);
    else if (kind === "D-optimal") plan = D.dOptimal(27, ctx.factors, ctx.candidates, ctx.seed);
    else plan = D.designToCandidates(D.orthogonalArray(3, ctx.factors.length), ctx.candidates, ctx.factors);
    let i = 0;
    return { id: "doe-" + kind, label: `直交表・実験計画（${kind}）`, plan, next(history) { const t = testedIds(history); while (i < plan.length && t.has(plan[i].id)) i++; return plan[i++] || null; } };
  }
  // RSM逐次: 初期計画の後は二次モデル予測の最良点を提案し確認する
  function rsmStrategy(ctx) {
    const initial = doeStrategy(ctx, "L27");
    return {
      id: "rsm", label: "応答曲面法（L27→RSM）", plan: initial.plan,
      next(history) {
        const first = initial.next(history);
        if (first) return first;
        const pts = history.filter((h) => h.score !== null).map((h) => ({ x: C.codedValues(h.candidate, ctx.factors), y: h.score }));
        if (pts.length < 8) return null;
        const model = Mo.fitRSM(pts);
        this.lastModel = model;
        const tested = testedIds(history);
        let best = null, bv = -Infinity;
        for (const c of ctx.candidates) {
          if (tested.has(c.id) && !ctx.replicateAllowed) continue;
          const v = model.predict(C.codedValues(c, ctx.factors));
          if (v > bv) { bv = v; best = c; }
        }
        return best;
      },
    };
  }
  // ベイズ最適化: 初期L9等の後はGP+獲得関数
  function boStrategy(ctx) {
    const initial = doeStrategy(ctx, ctx.boInitial || "L9");
    const rng = M.mulberry32(ctx.seed + 99);
    const gauss = M.makeGaussian(rng);
    return {
      id: "bo", label: "ベイズ最適化（GP）", plan: initial.plan,
      next(history) {
        const first = initial.next(history);
        if (first) return first;
        const pts = history.filter((h) => h.score !== null).map((h) => ({ x: C.codedValues(h.candidate, ctx.factors), y: h.score }));
        if (pts.length < 4) { // 成功観測が少ない場合はランダム補充
          const t = testedIds(history);
          return ctx.candidates.find((c) => !t.has(c.id)) || null;
        }
        const gp = Mo.fitGP(pts, { noiseSd: ctx.noiseSd ?? 2.5 });
        this.lastGP = gp;
        const b = bestOf(history);
        const tested = testedIds(history);
        let best = null, bv = -Infinity; const details = [];
        for (const c of ctx.candidates) {
          if (tested.has(c.id) && !ctx.replicateAllowed) continue;
          const { mean, sd } = gp.predict(C.codedValues(c, ctx.factors));
          const feasP = feasibilityProb(history, c, ctx);
          let v = Ac.acquisitionValue(ctx.acquisition || "ei", mean, sd, b.score, { kappa: ctx.kappa ?? 2, sample: gauss() });
          if (ctx.constrained) v = v * feasP;
          if (ctx.costAware) v = v / Math.max(1, (c.values[5] + c.values[4]) / 10 + 8); // 費用当たりの粗い近似（材料・時間の代理）
          details.push({ candidate: c, mean, sd, value: v, feasP });
          if (v > bv) { bv = v; best = c; }
        }
        this.lastDetails = details;
        this.lastBestValue = bv;
        return best;
      },
    };
  }
  // 制約充足確率の粗い推定：成功率と制約指標の観測比率から候補近傍で評価
  function feasibilityProb(history, candidate, ctx) {
    const ok = history.filter((h) => h.feasible).length;
    const total = Math.max(1, history.length);
    return M.clamp((ok + 1) / (total + 2), 0.02, 0.98);
  }
  const api = { randomStrategy, exhaustiveStrategy, ofatStrategy, doeStrategy, rsmStrategy, boStrategy, bestOf, testedIds, shuffled };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).strategies = api;
})();
