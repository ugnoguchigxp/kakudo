(() => {
  "use strict";

  const { el } = KakudoDom;
  const charts = WorkflowPeriodicityCharts;
  const form = document.getElementById("simulation-form");
  const seedInput = document.getElementById("seed");
  const button = form.querySelector("button");
  const status = document.getElementById("analysis-status");
  const error = document.getElementById("analysis-error");
  const results = document.getElementById("analysis-results");
  const summary = document.getElementById("result-summary");
  const comparisonRows = document.getElementById("comparison-rows");
  const cycleRows = document.getElementById("cycle-rows");
  const verdicts = document.getElementById("verdict-rows");
  const labels = {
    stop_60: "60分おきに停止",
    stop_90: "90分おきに停止",
    stop_irregular: "不規則な停止",
    batch_60: "60分おきに一括投入",
    batch_90: "90分おきに一括投入",
  };
  const causes = { stoppage: "処理停止", batch_arrivals: "一括投入", inconclusive: "要確認" };
  const number = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const draws = new WeakMap();
  const observer = KakudoChart.observeResize((canvas) => draws.get(canvas)?.());
  let displayedSeed = null;

  function canvasFor(label, draw) {
    const canvas = el("canvas", { attrs: { role: "img", "aria-label": label }, text: label });
    draws.set(canvas, () => draw(canvas));
    observer.observe(canvas);
    return canvas;
  }

  function periodText(period) {
    return period === null ? "周期未検出" : `${number.format(period)}分`;
  }

  function dailyPeaks(result) {
    return result.daily_peaks.map((peak) => peak === null ? "—" : number.format(peak)).join(" / ");
  }

  function summaryItem(result) {
    const { id, period_minutes: period } = result;
    return el("div", { children: [el("dt", { text: labels[id] }), el("dd", { text: periodText(period) })] });
  }

  function comparisonRow(result, data, waitingDomain) {
    const label = labels[result.id];
    const waiting = canvasFor(`${label}の待ち件数。初日の6時間`, (canvas) => {
      charts.waiting(canvas, result.comparison.waiting, data.display_minutes, waitingDomain);
    });
    const spectrum = canvasFor(`${label}の日別FFT。最大ピークは ${dailyPeaks(result)} 分。${periodText(result.period_minutes)}`, (canvas) => {
      charts.spectrum(canvas, result.comparison, data.power_threshold_percent, result.period_minutes);
    });
    return el("div", {
      className: "comparison-row comparison-columns",
      children: [
        el("div", { className: "case-heading", children: el("h3", { text: label }) }),
        el("figure", { className: "plot", children: [el("figcaption", { text: "待ち件数（件）" }), waiting] }),
        el("figure", { className: "plot", children: [el("figcaption", { text: "日別FFTスペクトル（%）" }), spectrum] }),
      ],
    });
  }

  function cycleCard(result) {
    const label = labels[result.id];
    const profile = result.profile;
    const plot = profile
      ? canvasFor(`${label}の周期内の投入と完了。待ち件数が最も増えるのは ${profile.growth_minute} 分目`,
        (canvas) => charts.cycle(canvas, profile))
      : el("p", { text: "周期未検出" });
    return el("div", { className: "cause-card", children: [el("h3", { text: label }), plot] });
  }

  function verdictRow(result) {
    const profile = result.profile;
    const change = profile ? `${profile.arrival_excess.toFixed(1)} / ${profile.completion_shortfall.toFixed(1)}` : "—";
    return el("tr", { children: [
      el("th", { text: labels[result.id], attrs: { scope: "row" } }),
      el("td", { text: periodText(result.period_minutes) }),
      el("td", { text: dailyPeaks(result) }),
      el("td", { text: change }),
      el("td", { text: profile ? causes[profile.cause] : "—" }),
    ] });
  }

  function render(data) {
    const casesById = new Map(data.cases.map((result) => [result.id, result]));
    const mainCases = data.cases.filter((result) => result.comparison);
    const waitingDomain = charts.countDomain(Math.max(...mainCases.flatMap((result) => result.comparison.waiting)));
    const cycleCases = ["stop_60", "batch_60", "stop_90", "batch_90"].map((id) => casesById.get(id));

    observer.disconnect();
    document.getElementById("observation-days").textContent = data.days;
    document.getElementById("threshold-legend").textContent = `${data.power_threshold_percent}%の判定線`;
    summary.replaceChildren(...mainCases.map(summaryItem));
    comparisonRows.replaceChildren(...mainCases.map((result) => comparisonRow(result, data, waitingDomain)));
    cycleRows.replaceChildren(...cycleCases.map(cycleCard));
    verdicts.replaceChildren(...data.cases.map(verdictRow));
    results.hidden = false;
  }

  async function calculate() {
    if (button.disabled) return;
    button.disabled = true;
    error.hidden = true;
    status.textContent = "模擬ログを計算中…";
    try {
      const data = await KakudoApi.postJson("/api/workflow-periodicity/analyze", { seed: seedInput.valueAsNumber }, { timeoutMs: 12_000 });
      render(data);
      displayedSeed = data.seed;
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      button.disabled = false;
      status.textContent = displayedSeed === null ? "" : `シード ${displayedSeed} を表示中`;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void calculate();
  });
  if (location.protocol === "file:") {
    seedInput.disabled = true;
    button.disabled = true;
    status.textContent = "Kakudoのデモ一覧から開くと、模擬ログを再計算できます。";
  } else {
    void calculate();
  }
})();
