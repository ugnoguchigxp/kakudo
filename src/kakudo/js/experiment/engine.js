"use strict";
// 実験実行エンジン：予算管理・重複/再実験の区別・停止提案。戦略へは履歴のみ渡す。
(function () {

  function createEngine({ candidates, constraints, budget, observe, qualityScore, meetsConstraints }) {
    if (![observe, qualityScore, meetsConstraints].every(fn => typeof fn === "function")) {
      throw new TypeError("観測、品質評価、制約の判定を指定してください。");
    }
    const history = [];
    const totals = { runs: 0, materialG: 0, timeMin: 0, costYen: 0 };
    let skippedDuplicates = 0;
    function budgetExceeded(nextObs) {
      if (totals.runs + 1 > budget.runs) return "実験回数の上限に到達";
      if (nextObs) {
        if (totals.materialG + nextObs.materialG > budget.materialG) return "樹脂重量の上限に到達";
        if (totals.timeMin + nextObs.timeMin > budget.timeMin) return "実験時間の上限に到達";
        if (totals.costYen + nextObs.costYen > budget.costYen) return "費用の上限に到達";
      }
      return null;
    }
    function runOne(strategy) {
      if (totals.runs >= budget.runs) return { done: true, reason: "実験回数の上限に到達" };
      let candidate = null, guard = 0;
      const tested = new Set(history.map((h) => h.candidate.id));
      while (guard++ < 800) {
        candidate = strategy.next(history);
        if (!candidate) return { done: true, reason: "戦略が次の候補を提示しなかった" };
        if (!candidates.includes(candidate)) return { done: true, reason: "許容範囲外または候補外の条件が提案されたため停止" };
        if (tested.has(candidate.id) && !budget.replicateAllowed) { skippedDuplicates++; continue; }
        break;
      }
      if (!candidate) return { done: true, reason: "候補が枯渇" };
      const isReplicate = tested.has(candidate.id);
      const obs = observe(candidate);
      if (budgetExceeded(obs) && totals.runs > 0 && (totals.materialG + obs.materialG > budget.materialG || totals.timeMin + obs.timeMin > budget.timeMin || totals.costYen + obs.costYen > budget.costYen)) {
        return { done: true, reason: budgetExceeded(obs), rejected: obs };
      }
      const score = qualityScore(obs);
      const entry = { run: history.length + 1, candidate, obs, score, feasible: meetsConstraints(obs, constraints), replicate: isReplicate };
      history.push(entry);
      totals.runs++; totals.materialG += obs.materialG; totals.timeMin += obs.timeMin; totals.costYen += obs.costYen || 0;
      return { done: false, entry };
    }
    function runUntil(strategy, n) {
      const out = [];
      for (let i = 0; i < n; i++) { const r = runOne(strategy); if (r.done) { out.push(r); break; } out.push(r); }
      return out;
    }
    function stopSuggestion(strategy) {
      // BO: 最大獲得値が小さい場合は停止を提案（断定はしない）
      if (strategy && typeof strategy.lastBestValue === "number") {
        if (strategy.lastBestValue < 0.05) return { shouldStop: true, reason: "獲得関数の最大値が小さく、十分な改善が期待できない可能性があります", uncertainty: "未実験領域の予測不確実性は残ります。停止前に最良候補の確認実験を推奨します。" };
      }
      if (totals.runs >= budget.runs) return { shouldStop: true, reason: "予算上限に到達", uncertainty: "未実験条件の真値は未知のままです。" };
      return { shouldStop: false, reason: "", uncertainty: "" };
    }
    return { runOne, runUntil, history, totals, budgetExceeded, stopSuggestion, get skippedDuplicates() { return skippedDuplicates; } };
  }
  // パレートフロント（実測済み成功条件：品質を最大化し材料・時間を最小化）
  function paretoFront(history) {
    const pts = history.filter((h) => h.score !== null);
    return pts.filter((a) => !pts.some((b) => b !== a && b.score >= a.score && b.obs.materialG <= a.obs.materialG && b.obs.timeMin <= a.obs.timeMin && (b.score > a.score || b.obs.materialG < a.obs.materialG || b.obs.timeMin < a.obs.timeMin)));
  }
  function bestFeasible(history) {
    return history.reduce((best, entry) => entry.feasible && entry.score !== null &&
      (best === null || entry.score > best.score) ? entry : best, null);
  }

  const api = { createEngine, paretoFront, bestFeasible };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).experiment ??= {}).engine = api;
})();
