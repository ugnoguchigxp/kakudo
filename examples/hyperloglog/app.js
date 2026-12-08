(() => {
  "use strict";

  const {
    ID_BYTES, REGISTER_COUNT, REGISTER_INDEX_BITS, SUFFIX_BITS, DURATION_MS, PV_LIMIT,
    AUTO_INTERVENTION_MS, INTERVENTION_VIEWS, ViewPlayback,
  } = globalThis.HyperLogLogEngine;
  const TICK_MS = 250;
  const countFormat = globalThis.KakudoFormat.numberFormat();
  const signedFormat = globalThis.KakudoFormat.numberFormat({ signDisplay: "exceptZero" });
  const percentFormat = globalThis.KakudoFormat.numberFormat({
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const calculationFormat = globalThis.KakudoFormat.numberFormat({ maximumFractionDigits: 6 });
  const formatCount = (value) => countFormat.format(value);
  const formatPercent = (value) => value === null ? "—" : percentFormat.format(value);
  const formatSeconds = (ms) => (Math.floor(ms / 100) / 10).toFixed(1);
  const formatCalculation = (value) => calculationFormat.format(value);

  const playButton = document.getElementById("play");
  const repeatButton = document.getElementById("repeat");
  const resetButton = document.getElementById("reset");
  const errorMessage = document.getElementById("error");
  const status = document.getElementById("status");
  const exactBar = document.getElementById("exact-bar");
  const hllBar = document.getElementById("hll-bar");
  const tracePanel = document.getElementById("register-trace");
  const examplePanel = document.getElementById("register-example");
  const registerReady = document.getElementById("register-ready");
  const registerCells = Array.from({ length: REGISTER_COUNT }, (_, index) => {
    const cell = document.createElement("span");
    cell.className = "register-cell";
    cell.dataset.rank = "0";
    cell.title = `レジスタ ${formatCount(index)}・値 0`;
    return cell;
  });
  document.getElementById("register-map").replaceChildren(...registerCells);
  const interventionLine = document.getElementById("intervention-line");
  const chart = document.getElementById("timeline-chart");
  const [, , chartWidth, chartHeight] = chart.getAttribute("viewBox").split(/\s+/).map(Number);
  const series = [
    [document.getElementById("series-pv"), "pageViews"],
    [document.getElementById("series-exact"), "exact"],
    [document.getElementById("series-estimated"), "estimated"],
  ];
  const canHash = Boolean(globalThis.crypto?.subtle);
  let playback = new ViewPlayback();
  let activeRun = null;
  let displayedExample = null;

  function write(id, text) {
    document.getElementById(id).textContent = text;
  }

  function plotX(elapsedMs) {
    return (chartWidth * elapsedMs / DURATION_MS).toFixed(2);
  }

  function renderChart() {
    for (const [line, key] of series) {
      const points = playback.samples.map((sample) => {
        const y = chartHeight * (1 - sample[key] / PV_LIMIT);
        return `${plotX(sample.elapsedMs)},${y.toFixed(2)}`;
      });
      line.setAttribute("points", points.join(" "));
    }

    const interventionMs = playback.interventionMs;
    if (interventionMs === null) {
      interventionLine.setAttribute("visibility", "hidden");
      write("intervention-note", `${AUTO_INTERVENTION_MS / 1000}秒で自動介入`);
      return;
    }
    const x = plotX(interventionMs);
    interventionLine.setAttribute("x1", x);
    interventionLine.setAttribute("x2", x);
    interventionLine.setAttribute("visibility", "visible");
    write("intervention-note", `${formatSeconds(interventionMs)}秒に再閲覧を${INTERVENTION_VIEWS}回追加`);
  }

  function renderRegisterTrace() {
    const trace = playback.interventionTrace;
    if (!trace) {
      tracePanel.hidden = true;
      return;
    }
    if (!tracePanel.hidden) return;

    const bits = trace.hash.toString(2).padStart(REGISTER_INDEX_BITS + SUFFIX_BITS, "0");
    const address = bits.slice(0, REGISTER_INDEX_BITS);
    const prefix = bits.slice(REGISTER_INDEX_BITS, REGISTER_INDEX_BITS + trace.rank);
    write("trace-id", `ID ${formatCount(trace.id)} のハッシュ先頭${REGISTER_INDEX_BITS}ビット`);
    write("trace-address", address);
    write("trace-register", `→ レジスタ ${formatCount(trace.index)}`);
    write("trace-prefix", prefix.length < SUFFIX_BITS ? `${prefix}…` : prefix);
    write("trace-rank", `→ ランク ${trace.rank}`);
    write("trace-update", `max(${trace.before}, ${trace.rank}) = ${trace.after}`);
    write("trace-estimate", `${formatCount(trace.estimateBefore)} → ${formatCount(trace.estimateAfter)}`);
    tracePanel.hidden = false;
  }

  function describeEstimateInput(details) {
    return details.method === "linear"
      ? { label: "空きレジスタ数", value: formatCount(details.emptyRegisters) }
      : { label: "全レジスタの重みの合計", value: formatCalculation(details.inverseSum) };
  }

  function renderRegisterExample(example) {
    examplePanel.hidden = !example;
    registerReady.hidden = Boolean(example);
    if (!example) return;

    const { estimateBefore, estimateAfter } = example;
    const before = describeEstimateInput(estimateBefore);
    const after = describeEstimateInput(estimateAfter);
    const switchedMethod = estimateBefore.method !== estimateAfter.method;
    write("register-example-time", `${formatSeconds(example.elapsedMs)}秒の集計`);
    write("register-example-id", `ID ${formatCount(example.id)} → レジスタ ${formatCount(example.index)} にランク ${example.rank}`);
    write("register-example-max", `max(${example.before}, ${example.rank}) = ${example.after}`);
    write("register-estimator-label", switchedMethod ? "推定式の切り替え" : after.label);
    write("register-estimator-input", switchedMethod
      ? `${before.label} ${before.value} → ${after.label} ${after.value}`
      : `${before.value} → ${after.value}`);
    write("register-example-estimate", `${formatCalculation(estimateBefore.value)} → ${formatCalculation(estimateAfter.value)}`);

    const count = formatCount(REGISTER_COUNT);
    const linearRule = `値が0のレジスタを空きと数え、${count} × ln(${count} ÷ 空き数) で推定します。`;
    const harmonicRule = `ランク R の重みは 2⁻ᴿ で、このレジスタは ${formatCalculation(2 ** -example.before)} → ${formatCalculation(2 ** -example.after)}。補正係数 × ${count}² を全レジスタの重みの合計で割って推定します。`;
    write("register-estimator-rule", switchedMethod ? `${linearRule} ${harmonicRule}`
      : estimateAfter.method === "linear" ? linearRule : harmonicRule);
  }

  function renderRegisterMonitor() {
    const { newIds, updatedRegisters, example } = playback.registerActivity;
    for (const [index, rank] of playback.registerValues.entries()) {
      const cell = registerCells[index];
      if (Number(cell.dataset.rank) !== rank) {
        cell.dataset.rank = rank;
        cell.style.setProperty("--register-lightness", `${Math.max(30, 94 - 6 * rank)}%`);
        cell.title = `レジスタ ${formatCount(index)}・値 ${rank}`;
      }
      cell.classList.toggle("is-updated", updatedRegisters.has(index));
      cell.classList.toggle("is-example", example?.index === index);
    }
    write("register-activity", `直近の集計　新規ID ${formatCount(newIds)}件・更新 ${formatCount(updatedRegisters.size)}個`);
    if (displayedExample !== example) {
      displayedExample = example;
      renderRegisterExample(example);
    }
  }

  function render() {
    const result = playback.current;
    playButton.disabled = !canHash || activeRun !== null;
    playButton.textContent = activeRun ? "再生中" : result.elapsedMs > 0 ? "もう一度再生" : "再生";
    repeatButton.disabled = !activeRun || result.pageViews === 0 || playback.interventionMs !== null
      || activeRun.requestedInterventionMs !== null;
    write("elapsed", formatSeconds(result.elapsedMs));
    write("page-views", formatCount(result.pageViews));
    write("exact-unique", formatCount(result.exact));
    write("estimated-unique", formatCount(result.estimated));
    write("relative-error", formatPercent(result.relativeError));
    const difference = result.exact ? `${signedFormat.format(result.difference)}件` : "—";
    write("difference", `正確値との差 ${difference}`);
    write("exact-bytes", `${formatCount(result.exactBytes)} B`);
    write("exact-breakdown", `${ID_BYTES} B × ${formatCount(result.exact)} ID`);
    write("hll-bytes", `${formatCount(result.hllBytes)} B`);
    write("hll-breakdown", `1 B × ${formatCount(REGISTER_COUNT)}レジスタ`);
    write("byte-change-label", result.reduction < 0 ? "増加率" : "削減率");
    write("byte-change", result.reduction === null ? "—" : formatPercent(Math.abs(result.reduction)));

    const largest = Math.max(result.exactBytes, result.hllBytes);
    exactBar.style.width = `${100 * result.exactBytes / largest}%`;
    hllBar.style.width = `${100 * result.hllBytes / largest}%`;
    renderChart();
    renderRegisterMonitor();
    renderRegisterTrace();
  }

  function elapsedSince(run) {
    return performance.now() - run.startedAt;
  }

  async function tick(run) {
    if (run !== activeRun || run.updating) return;
    clearTimeout(run.timer);
    run.updating = true;
    const currentPlayback = playback;
    const previousIntervention = currentPlayback.interventionMs;

    try {
      await currentPlayback.advance(elapsedSince(run), run.requestedInterventionMs);
    } catch (error) {
      if (run !== activeRun) return;
      activeRun = null;
      console.error(error);
      errorMessage.textContent = "閲覧を集計できませんでした。再生ボタンからやり直せます。";
      errorMessage.hidden = false;
      render();
      return;
    } finally {
      run.updating = false;
    }

    if (run !== activeRun) return;
    const finished = currentPlayback.current.elapsedMs === DURATION_MS;
    if (finished) activeRun = null;
    render();
    if (finished) {
      status.textContent = `再生終了。総閲覧数 ${formatCount(currentPlayback.current.pageViews)} PV。`;
      return;
    }
    const interventionMs = currentPlayback.interventionMs;
    if (previousIntervention === null && interventionMs !== null) {
      status.textContent = `${formatSeconds(interventionMs)}秒に同じIDの閲覧を${INTERVENTION_VIEWS}回追加しました。`;
    }
    const remaining = Math.max(0, DURATION_MS - elapsedSince(run));
    const interventionPending = run.requestedInterventionMs !== null && interventionMs === null;
    run.timer = setTimeout(() => tick(run), interventionPending ? 0 : Math.min(TICK_MS, remaining));
  }

  function startPlayback() {
    if (!canHash || activeRun) return;
    playback = new ViewPlayback();
    const run = { startedAt: performance.now(), timer: null, updating: false, requestedInterventionMs: null };
    activeRun = run;
    errorMessage.hidden = true;
    render();
    status.textContent = "閲覧数の再生を開始しました。";
    run.timer = setTimeout(() => tick(run), TICK_MS);
  }

  function repeatViews() {
    if (repeatButton.disabled) return;
    const run = activeRun;
    run.requestedInterventionMs = elapsedSince(run);
    repeatButton.disabled = true;
    if (!run.updating) tick(run);
  }

  function resetPlayback() {
    if (activeRun) clearTimeout(activeRun.timer);
    activeRun = null;
    playback = new ViewPlayback();
    errorMessage.hidden = canHash;
    render();
    status.textContent = "0秒に戻しました。";
  }

  playButton.addEventListener("click", startPlayback);
  repeatButton.addEventListener("click", repeatViews);
  resetButton.addEventListener("click", resetPlayback);
  render();
  if (!canHash) {
    errorMessage.textContent = "SHA-256を利用できるブラウザで開いてください。";
    errorMessage.hidden = false;
  }
})();
