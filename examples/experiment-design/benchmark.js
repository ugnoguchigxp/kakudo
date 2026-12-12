"use strict";
// ベンチマーク：同一工程・同一初期情報・同一予算で比較する（シミュレーション専用評価）
(function () {
  const MC = typeof module === "object" && module.exports ? require("../../src/kakudo/js/experiment/math.js") : globalThis.Kakudo.experiment.math;
  const CP = typeof module === "object" && module.exports ? require("./config.js") : globalThis.expConfig;
  const PP = typeof module === "object" && module.exports ? require("./process.js") : globalThis.expProcess;
  const SS = typeof module === "object" && module.exports ? require("../../src/kakudo/js/experiment/strategies.js") : globalThis.Kakudo.experiment.strategies;
  const EE = typeof module === "object" && module.exports ? require("./engine.js") : globalThis.expEngine;

  function makeStrategy(name, ctx) {
    if (name === "random") return SS.randomStrategy(ctx);
    if (name === "ofat") return SS.ofatStrategy(ctx);
    if (name === "doe") return SS.doeStrategy(ctx, "L27");
    if (name === "rsm") return SS.rsmStrategy(ctx);
    if (name === "bo") return SS.boStrategy(ctx);
    return SS.exhaustiveStrategy(ctx);
  }
  function runBenchmark({ factors, candidates, constraints, functionType, budgets = [10, 20, 30, 48, 100], seeds = [1, 2, 3], strategies = ["random", "ofat", "doe", "rsm", "bo"] }) {
    const rows = [];
    for (const name of strategies) for (const budget of budgets) {
      const bests = [], regrets = [], feasRates = [], costs = [];
      let failures = 0;
      for (const seed of seeds) {
        const proc = PP.createProcess({ functionType, seed, factors, noiseSd: 2.5 });
        const opt = proc.trueOptimum(candidates, constraints).best.score;
        const ctx = { candidates, factors, seed, constraints, noiseSd: 2.5, acquisition: "ei" };
        const eng = EE.createEngine({ candidates, factors, constraints, budget: { runs: budget, materialG: 1e12, timeMin: 1e12, costYen: 1e12, replicateAllowed: false }, observe: (c) => proc.observe(c) });
        ctx.history = () => eng.history;
        const strat = makeStrategy(name, ctx);
        let r; do { r = eng.runOne(strat); } while (!r.done);
        const scores = eng.history.filter((h) => h.score !== null).map((h) => h.score);
        const best = scores.length ? Math.max(...scores) : 0;
        bests.push(best); regrets.push(Math.max(0, opt - best));
        feasRates.push(eng.history.filter((h) => h.feasible).length / Math.max(1, eng.history.length));
        costs.push(eng.totals.costYen);
        if (best < opt - 5) failures++;
      }
      rows.push({ strategy: name, budget, bestMean: MC.mean(bests), bestSd: MC.sd(bests), regretMean: MC.mean(regrets), feasRate: MC.mean(feasRates), costMean: MC.mean(costs), failures, trials: seeds.length });
    }
    return rows;
  }
  const api = { runBenchmark, makeStrategy };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.expBenchmark = api;
})();
