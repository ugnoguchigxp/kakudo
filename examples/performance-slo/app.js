(() => {
  "use strict";

  const { PROFILE_VERSION, readProfile, reviewProfile, evaluate, responseCurve } = globalThis.PerformanceSlo;
  const { byId: $, numberFormat: makeNumberFormat } = globalThis.KakudoFormat;
  const { observeResize } = globalThis.KakudoChart;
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
  const numberFormat = makeNumberFormat({ maximumFractionDigits: 2 });
  const format = (value) => {
    if (!Number.isFinite(value)) return "—";
    if (value !== 0 && (Math.abs(value) < 0.01 || Math.abs(value) >= 1e7)) return value.toExponential(2);
    return numberFormat.format(value);
  };
  let profile, profileReview, profileName, lastEvaluation, records;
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
    const useMeasuredArrivals = profile.arrivals && $("arrival-mode").value === "measured";
    const selectedModel = useMeasuredArrivals ? profile.arrivals.measuredModel : profile.arrivals?.poissonModel ?? profile.latency?.model;
    let result;
    try {
      result = evaluate({ ...inputs, latencyModel: selectedModel });
    } catch (error) {
      chartData = null;
      lastEvaluation = null;
      records?.sync();
      $("result-body").hidden = true;
      setVerdict("pending", profileReview ? "判定保留" : "入力を確認してください",
        [error.message, ...(profileReview?.pending ?? []), ...(profileReview?.conditions ?? [])].join(" "));
      return;
    }
    const [state, title] = verdicts[result.status];
    let detail = `目標時間内に応答する割合の推定は ${format(result.onTimeRatio * 100)}% です。`;
    if (result.status === "saturated") {
      detail = `想定負荷が ${format(result.capacityRps)} 件/秒の飽和境界に達し、待ち時間の定常値を求められません。`;
    } else if (result.status === "unattainable") {
      detail = `待ち時間がない条件でも、p95 は ${format(result.unloadedP95Ms)} ms です。`;
    }
    const pending = profileReview?.pending ?? [];
    const conditions = [...(profileReview?.conditions ?? [])];
    if (profile.arrivals?.meanProcessingMs && !useMeasuredArrivals) {
      conditions.push("実測した処理の順序に対して、到着間隔をポアソン過程で置き換えています。");
    }
    if (profileReview && (inputs.arrivalRps !== profile.peakRps || inputs.serviceMs !== profile.service?.base)) {
      conditions.push("ピーク負荷または平均処理時間に画面で指定した値を使っています。");
    }
    if (pending.length) setVerdict("pending", "判定保留", [...pending, ...conditions, "待ち行列モデルの参考値を表示しています。"].join(" "));
    else if (conditions.length) setVerdict("conditional", "条件付きのSLO試算", [...conditions, `モデル上の結果は「${title}」です。`, detail].join(" "));
    else setVerdict(state, title, detail);
    lastEvaluation = {
      input: { ...inputs, arrival_mode: useMeasuredArrivals ? "measured" : "poisson" },
      result: { status: result.status, verdict: $("verdict-title").textContent, state: $("verdict").dataset.state,
        p95Ms: result.p95Ms, sloLimitRps: result.sloLimitRps, utilization: result.utilization, capacityRps: result.capacityRps,
        onTimeRatio: result.onTimeRatio, serviceLimitMs: result.serviceLimitMs, unloadedP95Ms: result.unloadedP95Ms },
      pending, conditions,
    };
    records?.sync();
    $("p95").textContent = format(result.p95Ms);
    $("p95-unit").hidden = !Number.isFinite(result.p95Ms);
    $("slo-limit").textContent = format(result.sloLimitRps);
    $("slo-limit-unit").hidden = result.sloLimitRps === null;
    $("utilization").textContent = format(result.utilization * 100);
    $("service-limit").textContent = format(result.serviceLimitMs);
    const arrivalDescription = useMeasuredArrivals ? "実測の到着間隔を記録順に再生し、平均到着率が想定負荷に合うよう間隔を伸縮します。" : "リクエストはポアソン過程で到着すると仮定します。";
    const serviceDescription = profile.arrivals?.meanProcessingMs ? "処理時間を実測時と同じ順序で再生します。" :
      profile.latency?.model ? "API別の実測分布を構成比で混ぜて処理時間を割り当てます。" : "処理時間は指数分布を仮定します。";
    $("model-description").textContent = `1つの待ち行列と ${result.workers} 個の同等なワーカーを仮定し、リクエストを到着順に処理します。` +
      arrivalDescription + serviceDescription;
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

  function applyProfile(parsed, reference, review = null) {
    profile = parsed;
    profileReview = review;
    profileName = parsed.name || reference;
    WorkloadProfileEvidence.render($("workload-evidence"), review);
    $("profile-name").textContent = parsed.name || reference;
    const peak = parsed.peakRps === null ? "ピーク負荷は未確認" : `${format(parsed.peakRps)} 件/秒`;
    const time = parsed.service === null ? "処理時間は未確認" : `平均処理時間 ${format(parsed.service.base)} ms`;
    $("profile-values").textContent = `${peak} ／ ${time}`;
    const arrivals = parsed.arrivals;
    $("arrival-settings").hidden = !arrivals;
    $("arrival-mode").value = arrivals ? "measured" : "poisson";
    $("arrival-summary").textContent = arrivals ? `${format(arrivals.count)}間隔 · 計測時の到着率 ${format(arrivals.measuredRps)} 件/秒` +
      (arrivals.meanProcessingMs ? " · リクエストごとの処理時間あり" : "") : "";
    const routes = parsed.latency?.model ? parsed.latency.routes : [];
    $("latency-mix").hidden = !routes.length;
    $("latency-mix-rows").replaceChildren(...routes.map(({ label, share, samples, interpolated }) => {
      const item = document.createElement("li");
      const sampleText = interpolated ? `補間元の計測${format(samples)}回` : `${format(samples)}回計測`;
      item.textContent = `${label} ${format(share * 100)}%（${sampleText}）`;
      return item;
    }));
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
      if (file.size > WorkloadProfileEvidence.SLO_MAX_FILE_BYTES) throw new RangeError("64 MiB 以下の Workload Profile を選んでください。");
      const text = await file.text();
      if (version === importVersion) {
        const raw = JSON.parse(text);
        const parsed = readProfile(raw);
        applyProfile(parsed, file.name, reviewProfile(raw, parsed));
        records?.clearOpened();
      }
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
    records?.clearOpened();
  });
  $("condition-fields").addEventListener("input", render);
  $("arrival-mode").addEventListener("change", render);
  observeResize(drawChart).observe(chart);
  records = ProjectRecords.mount($("project-records"), {
    producer: "performance-slo",
    open: {
      kinds: ["workload_profile"],
      label: "Profileを読み込む",
      onOpen(artifact) {
        importVersion++;
        const parsed = readProfile(artifact.payload);
        applyProfile(parsed, artifact.label || "保存済みの Workload Profile", reviewProfile(artifact.payload, parsed));
      },
    },
    save: [{
      kind: "slo_evaluation", label: "評価を記録", ready: () => Boolean(lastEvaluation),
      build: ({ opened }) => ({
        payload: { schema_version: "kakudo.slo-evaluation.v1", source: "performance-slo", profile_name: profileName,
          ...structuredClone(lastEvaluation) },
        inputs: opened?.kind === "workload_profile" ? [opened.id] : [],
      }),
    }],
  });
  applyProfile(readProfile(sample), "合成サンプル");
})();
