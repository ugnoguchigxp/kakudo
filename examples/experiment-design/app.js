"use strict";
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    factors: structuredClone(expConfig.defaultFactors),
    candidates: [], process: null, engine: null, strategy: null,
    timer: null, measurements: [], importRevision: 0, confirmResults: [],
  };
  const constraintInputs = ["c-dim", "c-strength", "c-surface"];
  const constraints = () => ({ dimMax: $("c-dim").valueAsNumber, strengthMin: $("c-strength").valueAsNumber, surfaceMin: $("c-surface").valueAsNumber });
  const budget = () => ({ runs: +$("budget-runs").value, materialG: +$("budget-material").value, timeMin: +$("budget-time").value, costYen: +$("budget-cost").value, replicateAllowed: $("replicate").checked });

  function renderFactorTable() {
    const tb = $("factor-table").querySelector("tbody"); tb.innerHTML = "";
    state.factors.forEach((f, i) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${f.label}</td><td>${f.unit}</td>` + f.levels.map((v, j) => `<td><input data-f="${i}" data-l="${j}" type="number" step="any" value="${v}"></td>`).join("") + `<td><input data-f="${i}" data-k="min" type="number" step="any" value="${f.min}"></td><td><input data-f="${i}" data-k="max" type="number" step="any" value="${f.max}"></td>`;
      tb.appendChild(tr);
    });
    const options = state.factors.map((f, i) => `<option value="${i}">${f.label}</option>`).join("");
    for (const [id, defaultValue] of [["heat-x", "0"], ["heat-y", "2"]]) {
      const axis = $(id);
      const value = axis.value || defaultValue;
      axis.innerHTML = options;
      axis.value = value;
    }
  }
  function applyFactors() {
    const factors = structuredClone(state.factors);
    document.querySelectorAll("#factor-table input").forEach((inp) => {
      const factor = factors[+inp.dataset.f];
      if (inp.dataset.l !== undefined) factor.levels[+inp.dataset.l] = inp.valueAsNumber;
      else factor[inp.dataset.k] = inp.valueAsNumber;
    });
    const invalid = factors.find(({ levels, min, max }) =>
      !Number.isFinite(max - min) || min >= max || new Set(levels).size !== 3 ||
      levels.some((level) => !Number.isFinite(level) || level < min || level > max));
    if (invalid) {
      $("factor-error").textContent = `${invalid.label}の上下限と、その範囲内にある異なる3水準を入力してください。`;
      return;
    }
    for (const { levels } of factors) levels.sort((a, b) => a - b);
    state.factors = factors;
    state.importRevision++;
    $("factor-error").textContent = "";
    $("real-note").textContent = "";
    renderFactorTable();
    reset();
  }
  function makeStrategy(history) {
    const ctx = {
      candidates: state.candidates, factors: state.factors, seed: +$("seed").value, constraints: constraints(),
      noiseSd: expConfig.defaults.noiseSd, acquisition: $("acquisition").value, kappa: 2,
      replicateAllowed: $("replicate").checked, constrained: $("constrained").checked,
      costAware: $("cost-aware").checked, history,
    };
    const kind = $("strategy").value;
    if (kind === "random") return globalThis.Kakudo.experiment.strategies.randomStrategy(ctx);
    if (kind === "ofat") return globalThis.Kakudo.experiment.strategies.ofatStrategy(ctx);
    if (kind === "doe") return globalThis.Kakudo.experiment.strategies.doeStrategy(ctx, "L27");
    if (kind === "rsm") return globalThis.Kakudo.experiment.strategies.rsmStrategy(ctx);
    if (kind === "bo") return globalThis.Kakudo.experiment.strategies.boStrategy(ctx);
    return globalThis.Kakudo.experiment.strategies.exhaustiveStrategy(ctx);
  }
  function reset() {
    stopAuto();
    state.candidates = expConfig.generateCandidates(state.factors);
    $("candidate-count").textContent = `候補条件: ${state.candidates.length}通り（6因子×3水準）。モデル化には実数値を許容範囲で正規化したcoded値を使い、不等間隔の水準を等間隔とは扱いません。`;
    const isSim = $("mode").value === "sim";
    $("mode-badge").textContent = isSim ? "シミュレーション" : "実機データ";
    $("real-card").hidden = isSim;
    for (const id of ["step1", "step10", "auto", "pause"]) $(id).disabled = !isSim;
    $("stop-note").hidden = true;
    if (isSim) {
      state.process = expProcess.createProcess({ functionType: $("function-type").value, seed: +$("seed").value, factors: state.factors, noiseSd: expConfig.defaults.noiseSd });
      state.engine = expEngine.createEngine({ candidates: state.candidates, factors: state.factors, constraints: constraints(), budget: budget(), observe: (c) => state.process.observe(c) });
      state.strategy = makeStrategy(() => state.engine.history);
      const planNote = state.strategy.plan ? `初期計画: ${state.strategy.plan.length}回（L27等）。水準出現回数と直交性はテストで検証済み。全交互作用は推定不能な場合があります。` : "初期計画なし（逐次提案）。";
      $("plan-note").textContent = planNote;
    } else {
      $("plan-note").textContent = "現在の因子と水準に一致する測定を探索に使います。";
    }
    state.confirmResults = [];
    render();
  }
  function realHistory() {
    return expMeasurements.evaluate(state.measurements, state.candidates, constraints());
  }
  function history() {
    return $("mode").value === "sim" ? state.engine.history : realHistory();
  }
  function recommended(history) {
    return globalThis.Kakudo.experiment.engine.bestFeasible(history);
  }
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
    const current = hist.filter((entry) => entry.candidate);
    const best = globalThis.Kakudo.experiment.strategies.bestOf(current);
    const recommendation = recommended(current);
    const totals = $("mode").value === "sim" && state.engine ? state.engine.totals : hist.reduce((a, h) => ({ runs: a.runs + 1, materialG: a.materialG + (h.obs.materialG || 0), timeMin: a.timeMin + (h.obs.timeMin || 0), costYen: a.costYen + (h.obs.costYen || 0) }), { runs: 0, materialG: 0, timeMin: 0, costYen: 0 });
    let post = "";
    if ($("mode").value === "sim" && state.process && best) {
      const opt = state.process.trueOptimum(state.candidates, constraints());
      post = `事後評価（探索には未使用）: 真の最適スコア ${opt.best.score.toFixed(1)}、Simple Regret ${Math.max(0, opt.best.score - best.score).toFixed(1)}`;
    }
    $("stats").innerHTML = [
      ["実験回数", `${totals.runs} / ${$("budget-runs").value}`], ["最良スコア（実測）", best ? best.score.toFixed(1) : "—"],
      ["制約充足（実測）", `${current.filter((h) => h.feasible).length}件`], ["樹脂消費", `${totals.materialG.toFixed(0)} g`],
      ["累計時間", `${totals.timeMin.toFixed(0)} 分`], ["累計費用", `${Math.round(totals.costYen)} 円`],
      ["失敗（欠測）", `${hist.filter((h) => !h.obs.success).length}件`], ["再実験", `${hist.filter((h) => h.replicate).length}件`],
    ].map(([k, v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join("") + (post ? `<p class="hint wide">${post}</p>` : "");
    $("confirm").disabled = !recommendation;
    $("next-note").textContent = recommendation
      ? `現在の推奨候補（制約充足） 条件 [${recommendation.candidate.values.join(", ")}]、スコア ${recommendation.score.toFixed(1)}。採用前に確認実験を実施してください。`
      : "制約を満たした測定済みの候補はありません。";
    const tb = $("history-table").querySelector("tbody"); tb.innerHTML = "";
    hist.slice(-60).forEach((h) => {
      const tr = document.createElement("tr");
      const values = h.candidate?.values ?? h.values;
      const inScope = h.candidate && h.obs.success;
      const status = h.candidate ? (h.replicate ? "再実験" : h.obs.success ? "成功" : "失敗") : "現行候補外";
      tr.innerHTML = `<td>${h.run}</td><td>${values.join(" / ")}</td><td>${h.score === null ? "欠測（失敗）" : h.score.toFixed(1)}</td><td>${inScope ? (h.feasible ? "充足" : "未充足") : "—"}</td><td>${status}</td>`;
      tb.appendChild(tr);
    });
    expCharts.drawProgress($("progress-chart"), current);
    expCharts.drawMainEffects($("main-effects"), state.factors, current);
    renderHeatmap(current, recommendation ?? best);
    renderModel(current);
    renderPareto(current);
  }
  function currentModel(hist) {
    const pts = hist.filter((h) => h.score !== null).map((h) => ({ x: expConfig.codedValues(h.candidate, state.factors), y: h.score }));
    if (pts.length < 6) return null;
    if ($("strategy").value === "bo" || pts.length >= 12) return { kind: "gp", model: globalThis.Kakudo.experiment.models.fitGP(pts, { noiseSd: expConfig.defaults.noiseSd }), pts };
    return { kind: "rsm", model: globalThis.Kakudo.experiment.models.fitRSM(pts), pts };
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
      else if (cm.kind === "gp") { const p = cm.model.predict(x); v = $("heat-kind").value === "sd" ? p.sd : $("heat-kind").value === "acq" ? globalThis.Kakudo.experiment.acquisitions.ei(p.mean, p.sd, bestScore) : p.mean; }
      else { const mu = cm.model.predict(x); v = $("heat-kind").value === "mean" ? mu : $("heat-kind").value === "sd" ? Math.abs(mu - bestScore) * 0.1 + 2 : globalThis.Kakudo.experiment.acquisitions.ei(mu, 3, bestScore); }
      row.push(v);
    } grid.push(row); }
    expCharts.drawHeatmap($("heatmap"), grid, { x: state.factors[xi].label, y: state.factors[yi].label });
  }
  function renderModel(hist) {
    const pts = hist.filter((h) => h.score !== null).map((h) => ({ x: expConfig.codedValues(h.candidate, state.factors), y: h.score }));
    const tb = $("coef-table").querySelector("tbody"); tb.innerHTML = "";
    if (pts.length < 8) { $("model-note").textContent = "回帰診断には8件以上の成功観測が必要です。不足する場合は追加実験を提案します。"; return; }
    const m = globalThis.Kakudo.experiment.models.fitRSM(pts);
    $("model-note").textContent = `RSM: R²=${m.r2.toFixed(3)}、RMSE=${m.rmse.toFixed(2)}、交差検証RMSE=${m.cvRmse ? m.cvRmse.toFixed(2) : "—"}、ランク=${m.rank}/${m.nTerms}。${m.note}。予測精度が不十分な場合は追加実験が必要です。`;
    const names = globalThis.Kakudo.experiment.models.rsmTermNames(state.factors.map((f) => f.label));
    m.beta.forEach((b, i) => { const tr = document.createElement("tr"); tr.innerHTML = `<td>${names[i]}</td><td>${b.toFixed(3)}</td><td>${(m.se[i] || 0).toFixed(3)}</td>`; tb.appendChild(tr); });
  }
  function renderPareto(hist) {
    const feas = hist.filter((h) => h.feasible);
    const front = expEngine.paretoFront(feas);
    $("pareto-list").innerHTML = feas.length
      ? `実測で制約充足: ${feas.map((h) => `#${h.run} [${h.candidate.values.join(",")}] ${h.score.toFixed(1)}点`).join("<br>")}<br>パレートフロント（品質↑・材料↓・時間↓）: ${front.map((h) => `#${h.run}(${h.score.toFixed(1)}点, ${h.obs.materialG.toFixed(0)}g, ${h.obs.timeMin.toFixed(0)}分)`).join("、") || "なし"}`
      : "実測で制約を満たした条件はまだありません。モデルが適合と予測した未確認条件はここに含めません。";
    if (state.confirmResults.length) {
      const vals = state.confirmResults.map((r) => r.score).filter((v) => v !== null);
      const robust = vals.length ? `確認実験 ${vals.length}件: 平均 ${(vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1)}、SD ${vals.length > 1 ? Math.sqrt(vals.reduce((s, v) => s + (v - vals.reduce((a, b) => a + b, 0) / vals.length) ** 2, 0) / (vals.length - 1)).toFixed(1) : "0"}、失敗 ${state.confirmResults.filter((r) => !r.success).length}件。平均最良条件と、ばらつきに強いロバスト条件は分けて評価してください。` : "確認実験は全て失敗しました。";
      $("robust-list").textContent = robust;
    } else {
      $("robust-list").textContent = "確認実験後に比較します。";
    }
  }
  // 実機モード
  function realAdd() {
    const candidate = state.candidates[$("real-candidate").valueAsNumber];
    if (!candidate) {
      $("real-note").textContent = "現在の候補にあるIDを入力してください。";
      return;
    }
    const input = {
      success: $("real-success").value === "1", dimError: $("real-dim").value, surface: $("real-surface").value,
      warp: $("real-warp").value, strength: $("real-strength").value, materialG: $("real-material").value,
      timeMin: $("real-time").value, printer: $("real-printer").value, resin: $("real-resin").value,
      date: $("real-date").value, env: $("real-env").value, batch: $("real-batch").value || "B-001",
    };
    let record;
    try {
      record = expMeasurements.normalize(candidate.values, input, state.factors);
    } catch (error) {
      $("real-note").textContent = error.message;
      return;
    }
    const sameBatch = state.measurements.some(({ obs }) => obs.batch === record.obs.batch);
    state.importRevision++;
    state.measurements.push(record);
    const score = expConfig.qualityScore(record.obs);
    const batchNote = sameBatch ? "同一バッチの記録があります。独立した反復は別バッチで行ってください。" : "";
    $("real-note").textContent = `登録しました（#${state.measurements.length}）。${batchNote} スコア ${score === null ? "欠測（失敗）" : score.toFixed(1)}`;
    render();
  }
  let lastFileRevision = 0;
  function bindMeasurementPicker(input) {
    return globalThis.KakudoDom.bindFilePicker(input, {
      onStart() { lastFileRevision = ++state.importRevision; },
      onFile(text, file) {
        if (lastFileRevision !== state.importRevision) return;
        const format = /\.json$/i.test(file.name) ? "json" : "csv";
        const measurements = expMeasurements.importRecords(text, format, state.factors, state.candidates);
        state.measurements = measurements;
        $("real-note").textContent = `${measurements.length}件を取り込みました。`;
        render();
      },
      onError(error) {
        if (lastFileRevision === state.importRevision) {
          $("real-note").textContent = `取り込みに失敗しました。${error.message}`;
        }
      },
    });
  }
  const download = (name, text, type) =>
    globalThis.KakudoDom.download(name, text, { type, revokeMs: 0 });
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
    ["mode", "function-type", "strategy", "acquisition", "seed", "budget-runs", "budget-material", "budget-time", "budget-cost", "replicate", "constrained", "cost-aware"].forEach((id) => $(id).addEventListener("change", reset));
    for (const id of constraintInputs) {
      $(id).addEventListener("change", () => { if ($("mode").value === "sim") reset(); });
      $(id).addEventListener("input", () => {
        if ($("mode").value === "real") {
          $("real-note").textContent = "";
          render();
        }
      });
    }
    $("step1").addEventListener("click", () => step(1));
    $("step10").addEventListener("click", () => step(10));
    $("pause").addEventListener("click", stopAuto);
    $("auto").addEventListener("click", () => { stopAuto(); state.timer = setInterval(() => { const before = history().length; step(1); if (history().length === before) stopAuto(); }, 220); });
    $("reset").addEventListener("click", reset);
    $("confirm").addEventListener("click", () => {
      const choice = recommended(history());
      if (!choice) return;
      if ($("mode").value === "real") {
        $("real-candidate").value = choice.candidate.id;
        $("real-note").textContent = `制約を満たした候補ID ${choice.candidate.id}を設定しました。確認実験の測定値を登録してください。`;
        return;
      }
      state.confirmResults = [];
      for (let i = 0; i < 6; i++) {
        const obs = state.process.observe(choice.candidate);
        state.confirmResults.push({ ...obs, score: expConfig.qualityScore(obs) });
      }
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
      const measured = realHistory().filter((entry) => entry.candidate);
      const strategy = makeStrategy(() => measured);
      const tested = globalThis.Kakudo.experiment.strategies.testedIds(measured);
      const allowReplicates = $("replicate").checked;
      for (let i = 0; i < state.candidates.length; i++) {
        const next = strategy.next(measured);
        if (!next) break;
        if (tested.has(next.id) && !allowReplicates) continue;
        $("real-note").textContent = `次の実験候補（提案段階） 候補ID ${next.id}、条件 [${next.values.join(", ")}]。この提案自体は品質制約の充足を示しません。`;
        return;
      }
      $("real-note").textContent = "提示できる候補がありません。";
    });
    $("export-json").addEventListener("click", () => download("experiment-results.json", expMeasurements.toJSON(realHistory(), state.factors), "application/json"));
    $("export-csv").addEventListener("click", () => download("experiment-results.csv", expMeasurements.toCSV(realHistory(), state.factors), "text/csv"));
    bindMeasurementPicker($("import-file"));
    reset();
  }
  document.addEventListener("DOMContentLoaded", init);
})();
