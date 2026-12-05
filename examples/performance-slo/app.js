(() => {
  "use strict";

  const { PROFILE_VERSION, readProfile, evaluate, responseCurve } = globalThis.PerformanceSlo;
  const $ = (id) => document.getElementById(id);
  const fields = {
    arrivalRps: $("arrival-rps"), workers: $("workers"), serviceMs: $("service-ms"), targetMs: $("target-ms"),
  };
  const sample = {
    schema_version: PROFILE_VERSION,
    name: "注文参照 API（合成サンプル）",
    peakRps: 80,
    elapsedSecondsPerRequest: { type: "triangular", low: 0.008, base: 0.010, high: 0.012 },
  };
  const verdicts = {
    within: ["within", "想定負荷は目標内"],
    exceeds: ["warning", "p95 が目標を超過"],
    saturated: ["warning", "想定負荷でワーカーが飽和"],
    unattainable: ["warning", "低負荷でも p95 の目標に届きません"],
  };
  const chart = $("response-chart");
  const numberFormat = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
  const format = (value) => {
    if (!Number.isFinite(value)) return "—";
    if (value !== 0 && (Math.abs(value) < 0.01 || Math.abs(value) >= 1e7)) return value.toExponential(2);
    return numberFormat.format(value);
  };
  let profile;
  let chartData;
  let importVersion = 0;

  function setVerdict(state, title, detail) {
    $("verdict").dataset.state = state;
    $("verdict-title").textContent = title;
    $("verdict-detail").textContent = detail;
  }

  function drawChart() {
    if (chartData) globalThis.drawSloChart(chart, chartData.result, chartData.curve, format);
  }

  function renderRange(result) {
    const range = profile.service;
    const options = range && range.high > range.low ? [
      ["短め", range.low], ["代表", range.base], ["長め", range.high],
    ].filter(([, duration]) => duration > 0) : [];
    $("service-range").hidden = options.length < 2;
    $("range-rows").replaceChildren(...options.map(([label, serviceMs]) => {
      const scenario = evaluate({ ...result, serviceMs });
      const row = document.createElement("tr");
      const title = document.createElement("th");
      title.scope = "row";
      title.textContent = label;
      row.append(title);
      for (const value of [
        `${format(serviceMs)} ms`,
        scenario.p95Ms === null ? "飽和" : `${format(scenario.p95Ms)} ms`,
        scenario.sloLimitRps === null ? "達成条件なし" : `${format(scenario.sloLimitRps)} 件/秒`,
      ]) row.insertCell().textContent = value;
      return row;
    }));
  }

  function render() {
    const inputs = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.valueAsNumber]));
    let result;
    try {
      result = evaluate(inputs);
    } catch (error) {
      chartData = null;
      $("result-body").hidden = true;
      setVerdict("pending", "入力を確認してください", error.message);
      return;
    }
    const [state, title] = verdicts[result.status];
    let detail = `目標時間内に応答する割合の推定は ${format(result.onTimeRatio * 100)}% です。`;
    if (result.status === "saturated") {
      detail = `想定負荷が ${format(result.capacityRps)} 件/秒の飽和境界に達し、待ち時間の定常値を求められません。`;
    } else if (result.status === "unattainable") {
      detail = `待ち時間がない条件でも、p95 は ${format(result.unloadedP95Ms)} ms です。`;
    }
    setVerdict(state, title, detail);
    $("p95").textContent = format(result.p95Ms);
    $("p95-unit").hidden = !Number.isFinite(result.p95Ms);
    $("slo-limit").textContent = format(result.sloLimitRps);
    $("slo-limit-unit").hidden = result.sloLimitRps === null;
    $("utilization").textContent = format(result.utilization * 100);
    $("service-limit").textContent = format(result.serviceLimitMs);
    $("model-description").textContent = `1つの待ち行列と ${result.workers} 個の同等なワーカーを仮定します。到着はポアソン過程、処理時間は指数分布で、到着順に処理します。`;
    const p95 = result.p95Ms === null ? "飽和" : `p95 ${format(result.p95Ms)} ms`;
    $("chart-caption").textContent = `想定負荷 ${format(result.arrivalRps)} 件/秒で ${p95}。目標は ${format(result.targetMs)} ms、飽和境界は ${format(result.capacityRps)} 件/秒です。`;
    $("result-body").hidden = false;
    chartData = { result, curve: responseCurve(result) };
    drawChart();
    renderRange(result);
  }

  function showProfileError(message) {
    $("profile-error").textContent = message;
    $("profile-error").hidden = !message;
  }

  function applyProfile(parsed, reference) {
    profile = parsed;
    $("profile-name").textContent = parsed.name || reference;
    const peak = parsed.peakRps === null ? "ピーク負荷は未確認" : `${format(parsed.peakRps)} 件/秒`;
    const time = parsed.service === null ? "処理時間は未確認" : `平均処理時間 ${format(parsed.service.base)} ms`;
    $("profile-values").textContent = `${peak} ／ ${time}`;
    fields.arrivalRps.value = parsed.peakRps ?? "";
    fields.serviceMs.value = parsed.service?.base ?? "";
    showProfileError("");
    render();
  }

  const fileInput = $("profile-file");
  $("open-profile").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const [file] = fileInput.files;
    if (!file) return;
    fileInput.value = "";
    const version = ++importVersion;
    try {
      if (file.size > 64 * 1024 * 1024) throw new RangeError("64 MiB 以下の Workload Profile を選んでください。");
      const text = await file.text();
      if (version === importVersion) applyProfile(readProfile(JSON.parse(text)), file.name);
    } catch (error) {
      if (version === importVersion) {
        showProfileError(error instanceof SyntaxError ? "選んだファイルを JSON として読み取れませんでした。" : error.message);
      }
    }
  });
  $("load-sample").addEventListener("click", () => {
    importVersion++;
    fields.workers.value = fields.workers.defaultValue;
    fields.targetMs.value = fields.targetMs.defaultValue;
    applyProfile(readProfile(sample), "合成サンプル");
  });
  $("condition-fields").addEventListener("input", render);
  new ResizeObserver(drawChart).observe(chart);
  applyProfile(readProfile(sample), "合成サンプル");
})();
