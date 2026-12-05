"use strict";
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    factors: structuredClone(expConfig.defaultFactors),
    candidates: [], process: null, engine: null, strategy: null,
    timer: null, realHistory: [], confirmResults: [],
  };
  const constraints = () => ({ dimMax: +$("c-dim").value, strengthMin: +$("c-strength").value, surfaceMin: +$("c-surface").value });
  const budget = () => ({ runs: +$("budget-runs").value, materialG: +$("budget-material").value, timeMin: +$("budget-time").value, costYen: +$("budget-cost").value, replicateAllowed: $("replicate").checked });

  function renderFactorTable() {
    const tb = $("factor-table").querySelector("tbody"); tb.innerHTML = "";
    state.factors.forEach((f, i) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${f.label}</td><td>${f.unit}</td>` + f.levels.map((v, j) => `<td><input data-f="${i}" data-l="${j}" type="number" step="any" value="${v}"></td>`).join("") + `<td><input data-f="${i}" data-k="min" type="number" step="any" value="${f.min}"></td><td><input data-f="${i}" data-k="max" type="number" step="any" value="${f.max}"></td>`;
      tb.appendChild(tr);
    });
    $("heat-x").innerHTML = state.factors.map((f, i) => `<option value="${i}">${f.label}</option>`).join("");
    $("heat-y").innerHTML = state.factors.map((f, i) => `<option value="${i}" ${i === 2 ? "selected" : ""}>${f.label}</option>`).join("");
  }
  function applyFactors() {
    document.querySelectorAll("#factor-table input").forEach((inp) => {
      const f = state.factors[+inp.dataset.f];
      if (inp.dataset.l !== undefined) f.levels[+inp.dataset.l] = +inp.value;
      else f[inp.dataset.k] = +inp.value;
    });
    state.factors.forEach((f) => { f.levels = [...new Set(f.levels)].sort((a, b) => a - b); if (f.levels.length !== 3) f.levels = f.levels.slice(0, 3); });
    reset();
  }
  function makeStrategy(ctx) {
    const kind = $("strategy").value;
    if (kind === "random") return expStrategies.randomStrategy(ctx);
    if (kind === "ofat") return expStrategies.ofatStrategy(ctx);
    if (kind === "doe") return expStrategies.doeStrategy(ctx, "L27");
    if (kind === "rsm") return expStrategies.rsmStrategy(ctx);
    if (kind === "bo") return expStrategies.boStrategy(ctx);
    return expStrategies.exhaustiveStrategy(ctx);
  }
  function reset() {
    stopAuto();
    state.candidates = expConfig.generateCandidates(state.factors);
    $("candidate-count").textContent = `候補条件: ${state.candidates.length}通り（6因子×3水準）。モデル化には実数値を許容範囲で正規化したcoded値を使い、不等間隔の水準を等間隔とは扱いません。`;
    const isSim = $("mode").value === "sim";
    $("mode-badge").textContent = isSim ? "シミュレーション" : "実機データ";
    $("real-card").hidden = isSim;
    if (isSim) {
      state.process = expProcess.createProcess({ functionType: $("function-type").value, seed: +$("seed").value, factors: state.factors, noiseSd: expConfig.defaults.noiseSd });
      state.engine = expEngine.createEngine({ candidates: state.candidates, factors: state.factors, constraints: constraints(), budget: budget(), observe: (c) => state.process.observe(c) });
      const ctx = { candidates: state.candidates, factors: state.factors, seed: +$("seed").value, constraints: constraints(), noiseSd: expConfig.defaults.noiseSd, acquisition: $("acquisition").value, kappa: 2, replicateAllowed: $("replicate").checked, constrained: $("constrained").checked, costAware: $("cost-aware").checked, history: () => state.engine.history };
      state.strategy = makeStrategy(ctx);
      const planNote = state.strategy.plan ? `初期計画: ${state.strategy.plan.length}回（L27等）。水準出現回数と直交性はテストで検証済み。全交互作用は推定不能な場合があります。` : "初期計画なし（逐次提案）。";
      $("plan-note").textContent = planNote;
    }
    state.confirmResults = [];
    render();
  }
  function history() { return $("mode").value === "sim" ? (state.engine ? state.engine.history : []) : state.realHistory; }
  function step(n) {
    if ($("mode").value !== "sim") return;
    for (let i = 0; i < n; i++) {
      const r = state.engine.runOne(state.strategy);
      if (r.done) { $("stop-note").hidden = false; $("stop-note").textContent = "停止: " + r.reason; break; }
    }
    const s = state.engine.stopSuggestion(state.strategy);
    if (s.shouldStop) { $("stop-note").hidden = false; $("stop-note").textContent = `停止提案: ${s.reason}。未解消の不確実性: ${s.uncertainty}`; }
    render();
  }
  function stopAuto() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }
  function render() {
    const hist = history();
    const scored = hist.filter((h) => h.score !== null);
    const best = scored.reduce((b, h) => (!b || h.score > b.score ? h : b), null);
    const feas = hist.filter((h) => h.feasible);
    const totals = $("mode").value === "sim" && state.engine ? state.engine.totals : hist.reduce((a, h) => ({ runs: a.runs + 1, materialG: a.materialG + (h.obs.materialG || 0), timeMin: a.timeMin + (h.obs.timeMin || 0), costYen: a.costYen + (h.obs.costYen || 0) }), { runs: 0, materialG: 0, timeMin: 0, costYen: 0 });
    let post = "";
    if ($("mode").value === "sim" && state.process && best) {
      const opt = state.process.trueOptimum(state.candidates, constraints());
      post = `事後評価（探索には未使用）: 真の最適スコア ${opt.best.score.toFixed(1)}、Simple Regret ${Math.max(0, opt.best.score - best.score).toFixed(1)}`;
    }
    $("stats").innerHTML = [
      ["実験回数", `${totals.runs} / ${$("budget-runs").value}`], ["最良スコア（実測）", best ? best.score.toFixed(1) : "—"],
      ["制約充足（実測）", `${feas.length}件`], ["樹脂消費", `${totals.materialG.toFixed(0)} g`],
      ["累計時間", `${totals.timeMin.toFixed(0)} 分`], ["累計費用", `${Math.round(totals.costYen)} 円`],
      ["失敗（欠測）", `${hist.filter((h) => !h.obs.success).length}件`], ["再実験", `${hist.filter((h) => h.replicate).length}件`],
    ].map(([k, v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join("") + (post ? `<p class="hint wide">${post}</p>` : "");
    // 次の推奨
    if (best) $("next-note").textContent = `現在の推奨候補（実測最良）: 条件 [${best.candidate.values.join(", ")}] スコア ${best.score.toFixed(1)}。採用前に確認実験を実施してください。予測のみで適合とみなした未確認条件とは区別しています。`;
    const tb = $("history-table").querySelector("tbody"); tb.innerHTML = "";
    hist.slice(-60).forEach((h) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${h.run}</td><td>${h.candidate.values.join(" / ")}</td><td>${h.score === null ? "欠測（失敗）" : h.score.toFixed(1)}</td><td>${h.obs.success ? (h.feasible ? "充足" : "未充足") : "—"}</td><td>${h.replicate ? "再実験" : h.obs.success ? "成功" : "失敗"}</td>`;
      tb.appendChild(tr);
    });
    expCharts.drawProgress($("progress-chart"), hist);
    expCharts.drawMainEffects($("main-effects"), state.factors, hist);
    renderHeatmap(hist, best);
    renderModel(hist);
    renderPareto(hist);
  }
  function currentModel(hist) {
    const pts = hist.filter((h) => h.score !== null).map((h) => ({ x: expConfig.codedValues(h.candidate, state.factors), y: h.score }));
    if (pts.length < 6) return null;
    if ($("strategy").value === "bo" || pts.length >= 12) return { kind: "gp", model: expModels.fitGP(pts, { noiseSd: expConfig.defaults.noiseSd }), pts };
    return { kind: "rsm", model: expModels.fitRSM(pts), pts };
  }
  function renderHeatmap(hist, best) {
    const xi = +$("heat-x").value, yi = +$("heat-y").value;
    const fixed = best ? [...best.candidate.values] : state.factors.map((f) => f.levels[1]);
    $("heat-fixed").textContent = `断面の固定条件: ${state.factors.map((f, i) => i === xi || i === yi ? null : `${f.label}=${fixed[i]}${f.unit}`).filter(Boolean).join("、")}。横軸=${state.factors[xi].label}、縦軸=${state.factors[yi].label}。6次元全体の表示ではありません。`;
    const cm = currentModel(hist);
    const N = 18, grid = [];
    const bestScore = best ? best.score : 50;
    for (let i = 0; i < N; i++) { const row = []; for (let j = 0; j < N; j++) {
      const vals = [...fixed];
      vals[xi] = state.factors[xi].min + (j / (N - 1)) * (state.factors[xi].max - state.factors[xi].min);
      vals[yi] = state.factors[yi].max - (i / (N - 1)) * (state.factors[yi].max - state.factors[yi].min);
      const x = vals.map((v, k) => (v - (state.factors[k].min + state.factors[k].max) / 2) / ((state.factors[k].max - state.factors[k].min) / 2));
      let v = 0;
      if (!cm) v = 50;
      else if (cm.kind === "gp") { const p = cm.model.predict(x); v = $("heat-kind").value === "sd" ? p.sd : $("heat-kind").value === "acq" ? expAcq.ei(p.mean, p.sd, bestScore) : p.mean; }
      else { const mu = cm.model.predict(x); v = $("heat-kind").value === "mean" ? mu : $("heat-kind").value === "sd" ? Math.abs(mu - bestScore) * 0.1 + 2 : expAcq.ei(mu, 3, bestScore); }
      row.push(v);
    } grid.push(row); }
    expCharts.drawHeatmap($("heatmap"), grid, { x: state.factors[xi].label, y: state.factors[yi].label });
  }
  function renderModel(hist) {
    const pts = hist.filter((h) => h.score !== null).map((h) => ({ x: expConfig.codedValues(h.candidate, state.factors), y: h.score }));
    const tb = $("coef-table").querySelector("tbody"); tb.innerHTML = "";
    if (pts.length < 8) { $("model-note").textContent = "回帰診断には8件以上の成功観測が必要です。不足する場合は追加実験を提案します。"; return; }
    const m = expModels.fitRSM(pts);
    $("model-note").textContent = `RSM: R²=${m.r2.toFixed(3)}、RMSE=${m.rmse.toFixed(2)}、交差検証RMSE=${m.cvRmse ? m.cvRmse.toFixed(2) : "—"}、ランク=${m.rank}/${m.nTerms}。${m.note}。予測精度が不十分な場合は追加実験が必要です。`;
    const names = expModels.rsmTermNames(state.factors.map((f) => f.label));
    m.beta.forEach((b, i) => { const tr = document.createElement("tr"); tr.innerHTML = `<td>${names[i]}</td><td>${b.toFixed(3)}</td><td>${(m.se[i] || 0).toFixed(3)}</td>`; tb.appendChild(tr); });
  }
  function renderPareto(hist) {
    const front = expEngine.paretoFront(hist);
    const feas = hist.filter((h) => h.feasible);
    $("pareto-list").innerHTML = feas.length
      ? `実測で制約充足: ${feas.map((h) => `#${h.run} [${h.candidate.values.join(",")}] ${h.score.toFixed(1)}点`).join("<br>")}<br>パレートフロント（品質↑・材料↓・時間↓）: ${front.map((h) => `#${h.run}(${h.score.toFixed(1)}点, ${h.obs.materialG.toFixed(0)}g, ${h.obs.timeMin.toFixed(0)}分)`).join("、") || "なし"}`
      : "実測で制約を満たした条件はまだありません。モデルが適合と予測した未確認条件はここに含めません。";
    if (state.confirmResults.length) {
      const vals = state.confirmResults.map((r) => r.score).filter((v) => v !== null);
      const robust = vals.length ? `確認実験 ${vals.length}件: 平均 ${(vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1)}、SD ${vals.length > 1 ? Math.sqrt(vals.reduce((s, v) => s + (v - vals.reduce((a, b) => a + b, 0) / vals.length) ** 2, 0) / (vals.length - 1)).toFixed(1) : "0"}、失敗 ${state.confirmResults.filter((r) => !r.success).length}件。平均最良条件と、ばらつきに強いロバスト条件は分けて評価してください。` : "確認実験は全て失敗しました。";
      $("robust-list").textContent = robust;
    }
  }
  // 実機モード
  function realAdd() {
    const cand = state.candidates[+$("real-candidate").value];
    if (!cand) return;
    const success = $("real-success").value === "1";
    const batch = $("real-batch").value || "B-001";
    // 同一バッチは独立実験として数えない旨を保持
    const obs = success ? {
      candidateId: cand.id, success: true, dimError: +$("real-dim").value, surface: +$("real-surface").value, warp: +$("real-warp").value, strength: +$("real-strength").value,
      materialG: +$("real-material").value, timeMin: +$("real-time").value, powerWh: null, costYen: 0, printer: $("real-printer").value, resin: $("real-resin").value, date: $("real-date").value, env: $("real-env").value, batch,
    } : { candidateId: cand.id, success: false, dimError: null, surface: null, warp: null, strength: null, materialG: +$("real-material").value, timeMin: +$("real-time").value, powerWh: null, costYen: 0, printer: $("real-printer").value, resin: $("real-resin").value, date: $("real-date").value, env: $("real-env").value, batch };
    const sameBatch = state.realHistory.some((h) => h.obs.batch === batch && h.run !== undefined);
    const entry = { run: state.realHistory.length + 1, candidate: cand, obs, score: expConfig.qualityScore(obs), feasible: expConfig.meetsConstraints(obs, constraints()), replicate: state.realHistory.some((h) => h.candidate.id === cand.id) };
    state.realHistory.push(entry);
    $("real-note").textContent = `登録しました（#${entry.run}）。${sameBatch ? "同一バッチの記録があります。独立した反復として数える場合は別バッチで造形してください。" : ""} スコア: ${entry.score === null ? "欠測（失敗）" : entry.score.toFixed(1)}`;
    render();
  }
  function download(name, text, type) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); }
  function init() {
    $("function-type").innerHTML = Object.entries(expConfig.functionTypes).map(([k, v]) => `<option value="${k}" ${k === "interaction" ? "selected" : ""}>${v}</option>`).join("");
    renderFactorTable();
    // 仮定台帳
    const tb = $("ledger-table").querySelector("tbody");
    const kinds = { fact: "事実", estimate: "推定", constraint: "制約", objective: "目的", hypothesis: "仮説", question: "未確認", decision: "判断" };
    const add = (id, kind, st) => { const tr = document.createElement("tr"); tr.innerHTML = `<td>${id}</td><td>${kinds[kind] || kind}</td><td>${st}</td>`; tb.appendChild(tr); };
    (globalThis.experimentDesignLedger.notes || []).forEach((n) => add(n.id, n.kind, n.statement));
    Object.values(globalThis.experimentDesignLedger.estimates || {}).forEach((e) => add(e.sourceId, "estimate", `${e.statement}（標準 ${e.typical} ${e.unit}）`));
    $("apply-factors").addEventListener("click", applyFactors);
    ["mode", "function-type", "strategy", "acquisition", "seed", "budget-runs", "budget-material", "budget-time", "budget-cost", "c-dim", "c-strength", "c-surface", "replicate", "constrained", "cost-aware"].forEach((id) => $(id).addEventListener("change", reset));
    $("step1").addEventListener("click", () => step(1));
    $("step10").addEventListener("click", () => step(10));
    $("pause").addEventListener("click", stopAuto);
    $("auto").addEventListener("click", () => { stopAuto(); state.timer = setInterval(() => { const before = history().length; step(1); if (history().length === before) stopAuto(); }, 220); });
    $("reset").addEventListener("click", reset);
    $("confirm").addEventListener("click", () => {
      if ($("mode").value !== "sim") { $("real-note").textContent = "実機モードでは、最良条件を実際に6回造形して結果を登録してください。"; return; }
      const best = history().filter((h) => h.score !== null).reduce((b, h) => (!b || h.score > b.score ? h : b), null);
      if (!best) return;
      state.confirmResults = [];
      for (let i = 0; i < 6; i++) { const obs = state.process.observe(best.candidate); state.confirmResults.push({ ...obs, score: expConfig.qualityScore(obs), success: obs.success }); }
      render();
    });
    ["heat-x", "heat-y", "heat-kind"].forEach((id) => $(id).addEventListener("change", render));
    $("run-bench").addEventListener("click", () => {
      const rows = expBenchmark.runBenchmark({ factors: state.factors, candidates: state.candidates, constraints: constraints(), functionType: $("function-type").value });
      const names = { random: "ランダム", ofat: "OFAT", doe: "L27", rsm: "RSM", bo: "ベイズ最適化" };
      const tb = $("bench-table").querySelector("tbody"); tb.innerHTML = "";
      rows.forEach((r) => { const tr = document.createElement("tr"); tr.innerHTML = `<td>${names[r.strategy]}</td><td>${r.budget}</td><td>${r.bestMean.toFixed(1)} ± ${r.bestSd.toFixed(1)}</td><td>${r.regretMean.toFixed(1)}</td><td>${(r.feasRate * 100).toFixed(0)}%</td><td>${r.failures}/${r.trials}試行</td>`; tb.appendChild(tr); });
    });
    $("real-add").addEventListener("click", realAdd);
    $("real-next").addEventListener("click", () => {
      const ctx = { candidates: state.candidates, factors: state.factors, seed: +$("seed").value, constraints: constraints(), noiseSd: 2.5, acquisition: $("acquisition").value, replicateAllowed: $("replicate").checked, history: () => state.realHistory };
      const strat = makeStrategy(ctx);
      const next = strat.next(state.realHistory);
      $("real-note").textContent = next ? `次の推奨実験: 候補ID ${next.id}、条件 [${next.values.join(", ")}]。メーカー仕様と許容範囲内であることを確認してから造形してください。` : "提示できる候補がありません。";
    });
    $("export-json").addEventListener("click", () => download("experiment-results.json", JSON.stringify(state.realHistory.map((h) => ({ run: h.run, candidate: h.candidate.values, obs: h.obs, score: h.score, feasible: h.feasible })), null, 2), "application/json"));
    $("export-csv").addEventListener("click", () => {
      const head = "run,nozzleTemp,bedTemp,speed,fan,layer,infill,success,dimError,surface,warp,strength,materialG,timeMin,score,feasible,batch,printer,resin,date\n";
      const body = state.realHistory.map((h) => [h.run, ...h.candidate.values, h.obs.success, h.obs.dimError ?? "", h.obs.surface ?? "", h.obs.warp ?? "", h.obs.strength ?? "", h.obs.materialG, h.obs.timeMin, h.score ?? "", h.feasible, h.obs.batch || "", h.obs.printer || "", h.obs.resin || "", h.obs.date || ""].join(",")).join("\n");
      download("experiment-results.csv", head + body, "text/csv");
    });
    $("import-file").addEventListener("change", (ev) => {
      const file = ev.target.files[0]; if (!file) return;
      file.text().then((text) => {
        try {
          if (file.name.endsWith(".json")) {
            const data = JSON.parse(text);
            state.realHistory = data.map((d, i) => ({ run: i + 1, candidate: state.candidates.find((c) => c.values.join() === (d.candidate || []).join()) || state.candidates[0], obs: d.obs, score: d.score, feasible: d.feasible, replicate: false }));
          } else {
            const lines = text.trim().split("\n").slice(1);
            state.realHistory = lines.map((line, i) => { const p = line.split(","); const vals = p.slice(1, 7).map(Number); const cand = state.candidates.find((c) => c.values.join() === vals.join()) || state.candidates[0]; const obs = { candidateId: cand.id, success: p[7] === "true", dimError: p[8] ? +p[8] : null, surface: p[9] ? +p[9] : null, warp: p[10] ? +p[10] : null, strength: p[11] ? +p[11] : null, materialG: +p[12], timeMin: +p[13], costYen: 0, batch: p[16] || "" }; return { run: i + 1, candidate: cand, obs, score: expConfig.qualityScore(obs), feasible: expConfig.meetsConstraints(obs, constraints()), replicate: false }; });
          }
          $("real-note").textContent = `${state.realHistory.length}件を取り込みました。モデルは実測追加で更新されます。`;
          render();
        } catch (e) { $("real-note").textContent = "取り込みに失敗しました: " + e.message; }
      });
    });
    reset();
  }
  document.addEventListener("DOMContentLoaded", init);
})();
