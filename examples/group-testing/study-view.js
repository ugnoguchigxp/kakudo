(function (configModule, algorithms, math, charts) {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const { methodById } = algorithms;
  const number = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const integer = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 0 });
  const small = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
  const money = new Intl.NumberFormat("ja-JP", { notation: "compact", maximumFractionDigits: 1 });
  const percent = (value) => value === null ? "—" : small.format(value * 100) + "%";
  function planLabel(plan) {
    const method = methodById[plan.method];
    if (plan.method === "individual") return method.label;
    return method.label + (method.hwang ? ` · 上限${plan.size}個` : ` · ${plan.size}個`);
  }

  function planButton(plan) {
    return `<button type="button" data-plan="${plan.id}">${planLabel(plan)}</button>`;
  }

  function renderTables(state) {
    const { config, studyResult, plan } = state;
    $("recommendation").hidden = !studyResult;
    if (!studyResult) {
      $("comparison-rows").innerHTML = '<tr><td colspan="18">試行結果を集計しています。</td></tr>';
      $("candidate-rows").replaceChildren();
      $("comparison-note").textContent = "";
      return;
    }
    const { best, candidate, validation, requiredDays, comparison, byPlan, entries, trials } = studyResult;
    const confidence = percent(configModule.assumptions.confidence);
    const decision = best ? "推奨" : validation?.status === "insufficient" ? "推奨保留（試行数不足）" : "推奨保留（評価条件未達）";
    $("best-plan").textContent = candidate ? `${decision}　${planLabel(candidate.plan)}` : "選定条件を満たす案なし";
    $("choose-best").hidden = !best;
    const stats = validation ? `評価 ${validation.trials} 日中 ${validation.escapedDays} 日で見逃し。片側${confidence}上限 ${percent(validation.upper)}（目標 ${small.format(config.riskLimit)}%以下）。予算停止 ${validation.stoppedDays} 日、最大未確定割合 ${percent(validation.worstHold)}（上限 ${small.format(config.holdLimit)}%）。平均 ${integer.format(validation.mean.cost)} 円・${number.format(validation.mean.time)} 分。` : "";
    const days = config.riskLimit === 0 ? "有限の試行では見逃し上限を0%にできません。"
      : !Number.isFinite(requiredDays) ? "設定できる評価日数では、この目標の上限を確認できません。"
      : requiredDays > config.validationTrials ? `見逃しゼロでも評価用の合成日が最低 ${integer.format(requiredDays)} 日必要です。` : "";
    const objective = config.objective === "cost" ? "平均費用" : "平均完了時間";
    $("best-summary").textContent = `${stats}${days}探索では、観測した見逃し率・未確定割合・予算の条件内で${objective}を比較しました。`;
    const fixed = config.defectiveCountMode === "known" ? `各日の不良数を ${integer.format(config.knownDefectives)} 個に固定しました。` : "";
    const hwang = config.ideal ? "Hwang法とHwang型は検査の進行に応じてプールサイズを選び直します。"
      : "Hwang法とHwang型は理想検査を選ぶと比較できます。";
    $("comparison-caption").textContent = `探索は全案で同じ ${trials} 日の合成ロットを使っています。${fixed}${hwang}`;
    const comparisonPlans = comparison.some(({ id }) => id === plan.id) ? comparison : [...comparison, plan];
    const comparisonBody = comparisonPlans.map((current) => {
      const { mean, upper, escapedDays, stoppedDays, detectionRate } = byPlan.get(current.id);
      const columns = [
        number.format(mean.tests), number.format(mean.stages), number.format(mean.time), percent(mean.utilization),
        number.format(mean.averageWait), number.format(mean.sampleVisits),
        [mean.collection, mean.mixing, mean.retest].map(number.format).join(" / "), integer.format(mean.cost), percent(detectionRate),
        small.format(mean.missed), small.format(mean.falseRejected), small.format(mean.unresolved),
        percent(mean.allFound), percent(mean.exact), `${escapedDays} / ${trials}`, percent(upper), stoppedDays,
      ];
      return `<tr${current.id === plan.id ? " data-current" : ""}${current.id === best?.plan.id ? " data-best" : ""}><th scope="row">${planButton(current)}</th>${columns.map((value) => `<td>${value}</td>`).join("")}</tr>`;
    }).join("");
    const candidateBody = entries.map((entry) => {
      const current = entry.plan;
      let constraint = "選定条件内";
      if (entry.stoppedDays) constraint = "予算で停止";
      else if (entry.worstHold > config.holdLimit / 100) constraint = "未確定割合";
      else if (!entry.eligible) constraint = "見逃し観測率";
      return `<tr${current.id === plan.id ? " data-current" : ""}${current.id === best?.plan.id ? " data-best" : ""}><th scope="row">${planButton(current)}</th><td>${integer.format(entry.mean.cost)} 円</td><td>${number.format(entry.mean.time)} 分</td><td>${percent(entry.upper)}</td><td>${percent(entry.worstHold)}</td><td>${constraint}</td></tr>`;
    }).join("");
    for (const [id, html] of [["comparison-rows", comparisonBody], ["candidate-rows", candidateBody]]) {
      const table = $(id);
      const focused = table.contains(document.activeElement) ? document.activeElement.dataset.plan : null;
      table.innerHTML = html;
      if (focused) table.querySelector(`[data-plan="${focused}"]`)?.focus({ preventScroll: true });
    }
    $("comparison-note").textContent =
      "見逃しは陰性判定した不良品、未確定は保留品です。全不良検出はすべての不良品を検出した日、全品一致は誤排除・未確定もない日です。表の片側上限は探索日の値です。推奨判定には、固定した1案を評価した別の日の上限を使います。";
  }

  function renderTradeoff(state) {
    const { config, studyResult } = state;
    const size = Math.min(config.maxPool, config.count);
    const best = math.bestDorfman(config.count, config.rate / 100, size);
    const maxRate = Math.max(5, Math.ceil(config.rate / 5) * 5);
    const points = Array.from({ length: 121 }, (_, index) => {
      const rate = maxRate * index / 120;
      return [rate, math.bestDorfman(config.count, rate / 100, size).size];
    });
    charts.optimum($("optimum-chart"), points, [config.rate, best.size], size);
    const comparable = config.ideal && config.defectModel === "independent" && config.defectiveCountMode === "unknown" && !config.budgetEnabled;
    const group = Math.min(config.groupSize, size);
    const moments = math.dorfmanMoments(config.count, config.rate / 100, group);
    let expected = `理想・独立のとき最適は ${best.size} 個（期待 ${number.format(best.mean)} 回）。サイズ ${group} の期待値は ${number.format(moments.mean)} 回。`;
    if (!comparable) expected += "現在の条件とは前提が異なります。";
    else if (studyResult) {
      const plan = studyResult.comparison.find(({ method }) => method === "dorfman");
      const observed = studyResult.byPlan.get(plan.id).mean.tests;
      const se = Math.sqrt(moments.variance / studyResult.trials);
      expected += ` 試行平均は ${number.format(observed)} 回（理論標準誤差 ${number.format(se)} 回）。`;
    }
    $("optimum-note").textContent = expected;
    const entries = studyResult?.entries ?? [];
    const sizes = new Map();
    for (const entry of entries) {
      if (entry.plan.method === "dorfman" || entry.plan.method === "individual") sizes.set(entry.plan.size, entry.mean.cost);
    }
    const costs = [...sizes].sort((a, b) => a[0] - b[0]);
    charts.cost($("cost-chart"), costs, size);
    charts.pareto($("pareto-chart"), entries, studyResult?.frontier ?? [], config.riskLimit);
    $("cost-note").textContent = config.budgetEnabled
      ? "探索したサイズの平均。予算停止時の費用は停止までに使った金額です。"
      : "探索したサイズの平均費用。サイズ1は個別検査です。";
    $("pareto-note").textContent = "縦軸は見逃し確率の片側上限。緑は予算・未確定の制約内のパレート案、破線は見逃し上限です。";
  }

  function renderDistributions(state) {
    const { config, studyResult, plan, replay, result } = state;
    const entry = studyResult?.byPlan.get(plan.id);
    const { tests, cost } = entry?.distributions ?? {};
    $("distribution-plan").textContent = `${planLabel(plan)} のシミュレーション。`;
    charts.histogram($("tests-chart"), tests?.values ?? [], "検査回数（回）", integer.format);
    charts.histogram($("distribution-cost-chart"), cost?.values ?? [], "総費用（円）", money.format);
    $("tests-note").textContent = tests
      ? `中央値 ${number.format(tests.median)} 回 ／ 5〜95%点 ${number.format(tests.low)}〜${number.format(tests.high)} 回` : "試行を集計中です。";
    $("distribution-cost-note").textContent = cost
      ? `中央値 ${integer.format(cost.median)} 円 ／ 5〜95%点 ${integer.format(cost.low)}〜${integer.format(cost.high)} 円` : "試行を集計中です。";
    const fixed = config.defectiveCountMode === "known";
    const value = $("known-count").valueAsNumber;
    const known = Number.isInteger(value) && value >= 0 && value <= config.count;
    const bars = [];
    if (known) bars.push({ label: `既知数 ${integer.format(value)} の理論下限`, value: math.countingBound(config.count, value) });
    if (tests) bars.push({ label: "試行の検査回数（中央値）", value: tests.median });
    if (replay.finished) {
      const actual = result.evaluation.defectives;
      if (!fixed) bars.push({ label: `この日の不良数 ${integer.format(actual)} に対する下限`, value: math.countingBound(config.count, actual) });
      bars.push({ label: "この日の検査回数", value: result.schedule.tests });
    }
    charts.bound($("bound-chart"), bars);
    const trialBasis = fixed ? "試行の不良数は検査条件で設定した固定値です。" : "この欄の数値は下限の計算専用です。";
    const basis = "下限は理想・既知数の全配置を区別する最悪時の値です。容量制約下での達成回数は別に検討が必要です。" + trialBasis;
    $("bound-note").textContent = known ? basis : `既知不良数を0〜${integer.format(config.count)}で指定してください。 ${basis}`;
  }

  globalThis.GroupTestingStudyView = { planLabel, renderTables, renderTradeoff, renderDistributions };
})(globalThis.GroupTestingConfig, globalThis.GroupTestingAlgorithms, globalThis.GroupTestingMath, globalThis.GroupTestingCharts);
