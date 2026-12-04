(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const presets = window.classroomCoolingPresets;
  if (!presets?.length || !window.classroomCoolingCharts) {
    const error = byId("startup-error");
    error.textContent = "試算データを読み込めませんでした。デモのファイル一式が揃っているか確認してください。";
    error.hidden = false;
    return;
  }
  const charts = window.classroomCoolingCharts;
  const model = presets[0].model;
  const steps = presets[0].normal.power_kw.length;
  const formatClock = (step) => charts.clock(step, model.step_minutes);
  const valueKey = (value) => value === null ? "none" : String(value);
  const controls = {
    outdoor_max_c: byId("weather"), class_start: byId("class-start"),
    class_end: byId("class-end"), afternoon_limit_kw: byId("limit"),
  };
  const fields = Object.keys(controls);
  const choices = Object.fromEntries(fields.map((field) => [field, [...new Set(presets.map(({ scenario }) => scenario[field]))]]));
  const scenarioKey = (scenario) => fields.map((field) => valueKey(scenario[field])).join("/");
  const byScenario = new Map(presets.map((result) => [scenarioKey(result.scenario), result]));
  const featured = {
    peak: "31/36/68/none",
    energy: "34/36/60/2",
    limit: "34/36/68/0.7",
  };
  const metricCards = Object.fromEntries([...document.querySelectorAll("[data-metric]")]
    .map((card) => [card.dataset.metric, card]));
  const caseButtons = [...document.querySelectorAll("[data-case]")];
  const resultLabels = document.querySelectorAll("[data-result-label]");
  const canvases = [[byId("room-chart"), "room"], [byId("power-chart"), "power"]];
  const timeSlider = byId("read-step");
  const fileInput = byId("custom-file");
  const importMessage = byId("import-message");
  let activePreset = byScenario.get(featured.peak) ?? presets[0];
  let result = activePreset;
  let custom = false;

  const fixed = (value) => value.toFixed(2);
  const kw = (value) => `${fixed(value)} kW`;
  const kwh = (value) => `${fixed(value)} kWh`;
  const roomRange = ({ class_min_c: low, class_max_c: high }) => `${low.toFixed(1)}〜${high.toFixed(1)}`;
  const outside = (minutes) => minutes === 0 ? "全区間が範囲内" : `範囲外 ${minutes}分`;

  function optionLabel(field, value) {
    if (field === "outdoor_max_c") return `${value} ℃`;
    if (field === "afternoon_limit_kw") return value === null ? "上限なし" : `${value} kW`;
    return formatClock(value);
  }

  function renderControls() {
    for (const field of fields) {
      const select = controls[field];
      const selected = result.scenario[field];
      const values = custom ? [selected] : choices[field];
      select.replaceChildren(...values.map((value) => new Option(optionLabel(field, value), valueKey(value))));
      select.value = valueKey(selected);
      select.disabled = custom;
    }
    for (const button of caseButtons) {
      button.setAttribute("aria-pressed", String(!custom && featured[button.dataset.case] === scenarioKey(result.scenario)));
    }
    byId("back-to-presets").hidden = !custom;
  }

  function renderComparison(name, normal, optimized) {
    const card = metricCards[name];
    card.querySelector('[data-value="normal"]').textContent = fixed(normal);
    card.querySelector('[data-value="optimized"]').textContent = fixed(optimized);
  }

  function renderResults() {
    const normal = result.normal.metrics;
    const { metrics: optimized, feasible } = result.optimized;
    const peakDifference = optimized.afternoon_peak_kw - normal.afternoon_peak_kw;
    const energyDifference = optimized.energy_kwh - normal.energy_kwh;
    const shift = peakDifference < -0.005;
    const usesPrecool = optimized.precool_start !== null;
    let title = "午後の最大電力はほぼ同じです";
    let detail = "両方の運転で授業中の室温は設定範囲内です。";
    let tone = "neutral";
    if (!feasible) {
      title = "設定した条件で室温範囲を保てません";
      detail = "冷房の上限内で、室温が設定範囲を外れる最大幅を最小にした参考案です。";
      tone = "warning";
    } else if (normal.outside_minutes > 0) {
      title = usesPrecool ? "予冷を使って授業中の室温範囲を確保" : "最適化運転で授業中の室温範囲を確保";
      detail = `通常運転では授業中に${normal.outside_minutes}分、室温が設定範囲を外れます。`;
      tone = "positive";
    } else if (shift && energyDifference > 0.005) {
      title = "午後ピークは下がり、1日の電力量は増加";
      tone = "warning";
    } else if (shift) {
      title = "午後の最大電力を抑えられます";
      tone = "positive";
    }
    byId("insight").dataset.tone = tone;
    byId("insight-title").textContent = title;
    byId("insight-detail").textContent = detail;
    byId("precool-label").textContent = feasible ? "予冷開始" : "参考案の予冷開始";
    byId("precool-start").textContent = usesPrecool ? formatClock(optimized.precool_start) : "なし";
    byId("precool-energy").textContent = `授業前 ${kwh(optimized.precool_kwh)}`;
    for (const label of resultLabels) label.textContent = feasible ? "最適化運転" : "参考案";
    byId("cap-legend").hidden = result.scenario.afternoon_limit_kw === null;

    byId("day-peak-label").textContent = feasible ? "1日の最大電力" : "参考案の1日最大電力";
    byId("day-peak-value").textContent = fixed(optimized.day_peak_kw);
    const peakTime = byId("day-peak-time");
    const optimizedPeakClock = optimized.day_peak_step === null ? "" : formatClock(optimized.day_peak_step);
    peakTime.hidden = !optimizedPeakClock;
    if (optimizedPeakClock) {
      peakTime.dateTime = optimizedPeakClock;
      peakTime.textContent = `（${optimizedPeakClock}）`;
    }
    const normalPeakTime = normal.day_peak_step === null ? "" : `（${formatClock(normal.day_peak_step)}）`;
    byId("normal-day-peak").textContent = `通常運転 ${kw(normal.day_peak_kw)}${normalPeakTime}`;

    renderComparison("peak", normal.afternoon_peak_kw, optimized.afternoon_peak_kw);
    renderComparison("energy", normal.energy_kwh, optimized.energy_kwh);
    const energyNote = metricCards.energy.querySelector(".metric-note");
    energyNote.textContent = Math.abs(energyDifference) < 0.005 ? "通常とほぼ同じ"
      : `通常より ${kwh(Math.abs(energyDifference))} ${energyDifference > 0 ? "増加" : "減少"}`;
    energyNote.dataset.tone = energyDifference >= 0.005 ? "warning" : energyDifference <= -0.005 ? "positive" : "";
    byId("class-room-range").textContent = roomRange(optimized);
    byId("normal-class-room").textContent = `通常運転 ${roomRange(normal)} ℃ · ${outside(normal.outside_minutes)}`;
    const roomStatus = byId("room-status");
    roomStatus.textContent = optimized.outside_minutes ? outside(optimized.outside_minutes) : "範囲内";
    roomStatus.dataset.tone = optimized.outside_minutes ? "warning" : "positive";

    const reference = result.without_precool;
    let referenceText = "授業前の冷房をゼロにした最適化でも、授業中の室温条件を満たせません。";
    if (feasible) {
      referenceText = reference.feasible
        ? `同じ最適化で授業前の冷房をゼロにすると、午後ピークは ${kw(reference.afternoon_peak_kw)} です。予冷を許可すると ${kw(optimized.afternoon_peak_kw)} になります。`
        : "同じ最適化で授業前の冷房をゼロにすると、授業中の室温が設定範囲を外れます。";
    }
    byId("reference-detail").textContent = referenceText;
  }

  function draw() {
    for (const [canvas, kind] of canvases) charts.draw(canvas, result, Number(timeSlider.value), kind);
  }

  function renderReading() {
    const step = Number(timeSlider.value);
    const interval = `${formatClock(step)}〜${formatClock(step + 1)}`;
    byId("read-time").textContent = interval;
    timeSlider.setAttribute("aria-valuetext", interval);
    for (const mode of ["normal", "optimized"]) {
      byId(`${mode}-room`).textContent = `${result[mode].room_c[step].toFixed(1)} ℃`;
      byId(`${mode}-power`).textContent = kw(result[mode].power_kw[step]);
    }
    draw();
  }

  function render() {
    renderControls();
    renderResults();
    renderReading();
  }

  function showPreset(next) {
    if (!next) return;
    activePreset = next;
    result = next;
    custom = false;
    fileInput.value = "";
    importMessage.textContent = "";
    render();
  }

  function validImport(data) {
    const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
    const stepIn = (value, min, max) => Number.isInteger(value) && inRange(value, min, max);
    const list = (values, length, min, max) => Array.isArray(values) && values.length === length
      && values.every((value) => inRange(value, min, max));
    const validPeak = (peak) => inRange(peak, 0, model.rated_kw);
    const scenario = data?.scenario;
    if (data?.version !== 1 || !scenario || !data.model
        || !Object.keys(model).every((key) => data.model[key] === model[key])
        || !inRange(scenario.outdoor_max_c, -20, 60)
        || !stepIn(scenario.class_start, 0, steps - 1)
        || !stepIn(scenario.class_end, scenario.class_start + 1, steps)
        || !(scenario.afternoon_limit_kw === null || validPeak(scenario.afternoon_limit_kw))) return false;

    const validSeries = (series) => {
      const m = series?.metrics;
      return list(series?.room_c, steps + 1, -80, 100) && list(series?.power_kw, steps, 0, model.rated_kw)
        && m && inRange(m.class_min_c, -80, 100) && inRange(m.class_max_c, m.class_min_c, 100)
        && stepIn(m.outside_minutes, 0, (scenario.class_end - scenario.class_start) * model.step_minutes)
        && validPeak(m.afternoon_peak_kw) && validPeak(m.day_peak_kw)
        && (m.day_peak_step === null || stepIn(m.day_peak_step, 0, steps - 1))
        && (m.precool_start === null || stepIn(m.precool_start, Math.max(0, scenario.class_start - model.precool_steps), scenario.class_start - 1))
        && inRange(m.energy_kwh, 0, 24 * model.rated_kw) && inRange(m.precool_kwh, 0, 2 * model.rated_kw);
    };
    return list(data.outdoor_c, steps + 1, -80, 100) && validSeries(data.normal) && validSeries(data.optimized)
      && typeof data.optimized.feasible === "boolean" && typeof data.without_precool?.feasible === "boolean"
      && validPeak(data.without_precool.afternoon_peak_kw);
  }

  for (const select of Object.values(controls)) {
    select.addEventListener("change", () => {
      const key = fields.map((field) => controls[field].value).join("/");
      showPreset(byScenario.get(key));
    });
  }
  for (const button of caseButtons) {
    button.addEventListener("click", () => showPreset(byScenario.get(featured[button.dataset.case])));
  }
  byId("back-to-presets").addEventListener("click", () => {
    showPreset(activePreset);
    controls.outdoor_max_c.focus();
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (fileInput.files[0] !== file) return;
      if (!validImport(parsed)) throw new Error("Invalid simulation result");
      result = parsed;
      custom = true;
      importMessage.dataset.tone = "";
      importMessage.textContent = `${file.name} の条件を表示しています。`;
      render();
    } catch {
      if (fileInput.files[0] !== file) return;
      importMessage.dataset.tone = "warning";
      importMessage.textContent = "結果を読み込めませんでした。このデモのCLIで出力したJSONを選んでください。";
      fileInput.value = "";
    }
  });

  timeSlider.addEventListener("input", renderReading);
  for (const [canvas] of canvases) {
    const pickTime = (event) => {
      const step = charts.stepAt(canvas, event.clientX, steps);
      if (Number(timeSlider.value) === step) return;
      timeSlider.value = step;
      renderReading();
    };
    canvas.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "touch") pickTime(event);
    });
    canvas.addEventListener("pointerdown", pickTime);
  }
  const observer = new ResizeObserver(draw);
  for (const [canvas] of canvases) observer.observe(canvas);

  const afternoon = `${formatClock(model.afternoon_start)}〜${formatClock(model.afternoon_end)}`;
  byId("afternoon-window").textContent = afternoon;
  byId("afternoon-key").textContent = `午後 ${afternoon}`;
  timeSlider.value = result.optimized.metrics.precool_start ?? model.afternoon_start;
  byId("workspace").hidden = false;
  render();
})();
