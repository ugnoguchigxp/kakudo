(function (configModule, factory, assays, algorithms, simulation, optimization, playbackModule, replayView, studyView) {
  "use strict";

  const $ = globalThis.KakudoFormat.byId;
  const { presets, settings, fields, ledger, assumptions, defectModels } = configModule;
  const integer = globalThis.KakudoFormat.numberFormat();
  const percent = globalThis.KakudoFormat.numberFormat({ maximumFractionDigits: 2, style: "percent" });
  const state = { revision: 0, animation: 0, plan: null, result: null, replay: null, studyResult: null };
  const choiceFields = ["defectModel", "ideal", "defectiveCountMode", "dilutionModel", "repeats", "objective"];
  const checkboxFields = ["verify", "budgetEnabled"];

  function buildFields(container, keys) {
    for (const key of keys) {
      const [id, label, step] = fields[key];
      const { low, high } = ledger.estimates[id];
      const wrapper = document.createElement("label");
      const input = document.createElement("input");
      wrapper.textContent = label;
      input.id = key;
      input.type = "number";
      input.min = low;
      input.max = high;
      input.step = step;
      input.inputMode = step === 1 ? "numeric" : "decimal";
      wrapper.append(input);
      $(container).append(wrapper);
    }
  }

  function initialize() {
    buildFields("basic-fields", ["count", "rate", "maxPool", "groupSize", "machineCount", "seed"]);
    buildFields("equipment-fields", ["individualMinutes", "poolMinutes", "individualCost", "poolCost", "budget"]);
    buildFields("probability-fields", ["individualSensitivity", "individualSpecificity", "poolSensitivity", "poolSpecificity", "dilution"]);
    buildFields("study-fields", ["riskLimit", "holdLimit", "trials", "validationTrials", "lines", "lotsPerLine", "faultChance"]);
    $("defectModel").replaceChildren(...Object.entries(defectModels).map(([value, name]) => new Option(name, value)));
    const units = {
      rate: "%", maxPool: "個", groupSize: "個", machineCount: "台", individualMinutes: "分/回",
      poolMinutes: "分/回", individualCost: "円/回", poolCost: "円/回", budget: "円",
      individualSensitivity: "%", individualSpecificity: "%", poolSensitivity: "%", poolSpecificity: "%",
      riskLimit: "%", holdLimit: "%", trials: "日", validationTrials: "日", lines: "本", lotsPerLine: "ロット", faultChance: "%",
    };
    for (const [key, unit] of Object.entries(units)) $(key).previousSibling.textContent += `（${unit}）`;
    $("presets").replaceChildren(...presets.map(({ id, label }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "demo-button";
      button.dataset.preset = id;
      button.textContent = label;
      return button;
    }));
    const list = document.createElement("ul");
    for (const note of ledger.notes) {
      const item = document.createElement("li");
      const type = { fact: "出典付き", question: "未確認", decision: "デモの判断" }[note.kind] ?? "台帳項目";
      item.textContent = `${note.id}［${type}］${note.statement}`;
      list.append(item);
    }
    $("ledger-notes").append(list);
    replayView.initializeLegend();
  }

  function writeForm(config) {
    for (const key of [...Object.keys(fields), ...choiceFields]) $(key).value = config[key];
    for (const key of checkboxFields) $(key).checked = config[key];
    $("knownDefectives").value = config.knownDefectives ?? "";
    updateEnabledInputs();
  }

  function updateEnabledInputs() {
    const ideal = $("ideal").value === "true";
    for (const input of $("accuracy-fields").querySelectorAll("input, select")) input.disabled = ideal;
    $("budget").disabled = !$("budgetEnabled").checked;
    const known = $("defectiveCountMode").value === "known";
    $("known-defectives-field").hidden = !known;
    $("knownDefectives").max = $("count").value;
    let hint = known
      ? "全方式で試行ごとの不良品数を固定します。"
      : "試行ごとに不良品数を抽選します。";
    if (!ideal) hint += "Hwang法とHwang型は理想検査で比較できます。";
    else if (known) hint += "判定にこの個数を使うのはHwang法（既知数）です。";
    else hint += "Hwang型（未知数）は基準不良率をプール選びに使います。";
    $("defective-count-hint").textContent = hint;
  }

  function readForm() {
    const input = Object.fromEntries(Object.keys(fields).map((key) => [key, $(key).valueAsNumber]));
    for (const key of choiceFields) input[key] = $(key).value;
    for (const key of checkboxFields) input[key] = $(key).checked;
    input.ideal = input.ideal === "true";
    input.repeats = Number(input.repeats);
    input.knownDefectives = $("knownDefectives").valueAsNumber;
    return settings(input);
  }

  function renderSettings(config, preset) {
    $("preset-description").textContent = preset?.description ?? "入力した条件で合成日を再生成し、各方式を比べます。";
    for (const button of $("presets").children) button.setAttribute("aria-pressed", String(button.dataset.preset === preset?.id));
    const groupSize = Math.min(config.count, config.groupSize);
    const repeats = config.ideal ? 1 : config.repeats;
    const sensitivity = assays.majorityProbability(assays.positiveProbability(config, 1, 1), repeats);
    const specificity = 1 - assays.majorityProbability(assays.positiveProbability(config, 1, 0), repeats);
    const poolOne = assays.majorityProbability(assays.positiveProbability(config, groupSize, 1), repeats);
    const poolTwo = assays.majorityProbability(assays.positiveProbability(config, groupSize, Math.min(2, groupSize)), repeats);
    const groupInfo = groupSize > 1 ? ` ${groupSize}個プールの感度は不良1個で ${percent.format(poolOne)}、2個で ${percent.format(poolTwo)}。` : "";
    $("accuracy-profile").textContent = `現在の判定は${repeats}回測定。個別の感度 ${percent.format(sensitivity)}・特異度 ${percent.format(specificity)}。${groupInfo}`;
    const equipment = state.prepared.equipment;
    const large = equipment.filter((device) => !device.fast).length;
    const fast = equipment.length - large;
    const fastInfo = fast ? `、高速 ${fast} 台（容量 ${equipment.at(-1).capacity} 個・装置時間 ${percent.format(assumptions.fastTime)}・装置費用 ${percent.format(assumptions.fastCost)}）` : "";
    $("equipment-profile").textContent = `標準 ${large} 台（容量 ${config.maxPool} 個）${fastInfo}。採取は ${assumptions.collectionCrew} 人で分担します。`;
    const knownCount = config.defectiveCountMode === "known" ? ` ／ 既知不良数 ${integer.format(config.knownDefectives)} 個` : "";
    $("factory-description").textContent = `製品 ${integer.format(config.count)} 個 ／ ${state.prepared.layout.lines.length} ライン・${state.prepared.layout.lots.length} ロット ／ シード ${integer.format(config.seed)}${knownCount}`;
  }

  function showPlayStatus(message) {
    $("play-announcement").textContent = message;
  }

  function pause(message = "") {
    if (state.animation) cancelAnimationFrame(state.animation);
    state.animation = 0;
    $("play").textContent = "再生";
    if (message) showPlayStatus(message);
  }

  function refreshReplay() {
    replayView.render(state);
    if (state.wasFinished !== state.replay.finished) {
      state.wasFinished = state.replay.finished;
      studyView.renderDistributions(state);
      if (state.wasFinished) showPlayStatus("再生が終了しました。実際の不良品と判定を確認できます。");
    }
  }

  function setPlan(plan) {
    pause();
    state.plan = plan;
    state.result = simulation.runDay(state.config, state.prepared, plan, state.config.seed, state.sampleDay, true);
    state.replay = playbackModule.createPlayback(state.result);
    state.testById = new Map(state.result.timeline.tests.map((entry) => [entry.id, entry]));
    state.matrixRow = 0;
    state.matrixColumn = Math.floor(state.product / replayView.columnPage) * replayView.columnPage;
    state.matrixFocus = null;
    state.tableStamp = null;
    state.wasFinished = false;
    $("plan-select").value = plan.id;
    showPlayStatus(`${studyView.planLabel(plan)}の再生を準備しました。`);
    refreshReplay();
    studyView.renderTables(state);
    studyView.renderDistributions(state);
  }

  function studyInBatches(config, token) {
    const study = optimization.createStudy(config, state.prepared);
    const progress = $("study-progress");
    progress.value = 0;
    progress.hidden = false;
    const status = $("study-status");
    status.textContent = "選定用の合成日を試算中";
    $("comparison-caption").textContent = "同じ合成日を使って方式とプールサイズを比較します。";
    function chunk() {
      if (token !== state.revision) return;
      const until = performance.now() + 12;
      let pending;
      do {
        pending = study.step();
      } while (pending && performance.now() < until);
      progress.value = study.progress();
      if (pending) {
        const phase = study.phase() === "validation" ? "固定した1案を別の合成日で評価中" : "選定用の合成日を試算中";
        if (status.textContent !== phase) status.textContent = phase;
        setTimeout(chunk, 0);
        return;
      }
      state.studyResult = study.result();
      progress.hidden = true;
      const { validation } = state.studyResult;
      status.textContent = `${config.trials} 日 × ${study.totalPlans} 案で選定${validation ? `、別の ${validation.trials} 日で評価` : ""}`;
      studyView.renderTables(state);
      studyView.renderTradeoff(state);
      studyView.renderDistributions(state);
    }
    setTimeout(chunk, 0);
  }

  function recalculate(config, preset = null) {
    const token = ++state.revision;
    const selectedMethod = state.plan?.method ?? "dorfman";
    state.config = config;
    state.prepared = simulation.prepare(config);
    state.sampleDay = factory.drawDay(config, state.prepared.layout, config.seed);
    state.studyResult = null;
    state.line = -1;
    state.product = 0;
    const { comparison, plans } = optimization.makePlans(config);
    state.plans = new Map(plans.map((plan) => [plan.id, plan]));
    const base = document.createElement("optgroup");
    base.label = "比較する検査方式";
    base.append(...comparison.map((plan) => new Option(studyView.planLabel(plan), plan.id)));
    const alternative = document.createElement("optgroup");
    alternative.label = "別のプールサイズ";
    const initial = new Set(comparison.map(({ id }) => id));
    alternative.append(...plans.filter(({ id }) => !initial.has(id)).map((plan) => new Option(studyView.planLabel(plan), plan.id)));
    $("plan-select").replaceChildren(base);
    if (alternative.children.length) $("plan-select").append(alternative);
    $("line-select").replaceChildren(new Option("全ライン", "-1"),
      ...state.prepared.layout.lines.map((line, index) => new Option(line.label, index)));
    $("product-id").value = 1;
    $("product-id").max = config.count;
    $("known-count").max = config.count;
    $("known-count").readOnly = config.defectiveCountMode === "known";
    $("known-count").value = config.knownDefectives ?? Math.round(config.count * config.rate / 100);
    $("settings-message").classList.remove("error");
    $("settings-message").textContent = "入力した条件を適用しました。";
    writeForm(config);
    renderSettings(config, preset);
    const fallback = selectedMethod === "hwang-known" ? "hwang-unknown" : "binary";
    setPlan(comparison.find((plan) => plan.method === selectedMethod)
      ?? comparison.find((plan) => plan.method === fallback)
      ?? comparison.find((plan) => plan.method === "binary"));
    studyView.renderTradeoff(state);
    studyInBatches(config, token);
  }

  function selectProduct(id) {
    if (!Number.isInteger(id) || id < 0 || id >= state.config.count) return;
    state.product = id;
    $("product-id").value = id + 1;
    state.matrixColumn = Math.floor(id / replayView.columnPage) * replayView.columnPage;
    refreshReplay();
  }

  function play() {
    if (state.animation) {
      pause("一時停止しました。");
      return;
    }
    $("play").textContent = "一時停止";
    showPlayStatus("再生中です。");
    let previous;
    function frame(now) {
      if (previous !== undefined && now - previous < 35) {
        state.animation = requestAnimationFrame(frame);
        return;
      }
      const delta = previous === undefined ? 0 : now - previous;
      previous = now;
      const speed = Number($("speed").value);
      const duration = state.result.schedule.time;
      state.replay.advance(state.replay.time + duration * delta * speed / 15000);
      refreshReplay();
      if (state.replay.finished) pause();
      else state.animation = requestAnimationFrame(frame);
    }
    state.animation = requestAnimationFrame(frame);
  }

  function wireEvents() {
    $("presets").addEventListener("click", (event) => {
      const preset = presets.find(({ id }) => id === event.target.dataset.preset);
      if (preset) recalculate(settings(preset.overrides), preset);
    });
    $("settings").noValidate = true;
    $("settings").addEventListener("submit", (event) => {
      event.preventDefault();
      try {
        const requestedSize = $("groupSize").valueAsNumber;
        const config = readForm();
        recalculate(config);
        if (requestedSize > config.groupSize) {
          $("settings-message").textContent = `設備の容量に合わせ、プールサイズを ${config.groupSize} 個に調整しました。`;
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        $("settings-message").classList.add("error");
        $("settings-message").textContent = error.message;
      }
    });
    $("settings").addEventListener("input", () => {
      updateEnabledInputs();
      $("settings-message").classList.remove("error");
      $("settings-message").textContent = "入力を変更しました。再計算すると反映します。";
    });
    $("plan-select").addEventListener("change", (event) => setPlan(state.plans.get(event.target.value)));
    $("line-select").addEventListener("change", (event) => {
      state.line = Number(event.target.value);
      refreshReplay();
    });
    $("product-id").addEventListener("change", (event) => {
      selectProduct(event.target.valueAsNumber - 1);
      event.target.value = state.product + 1;
    });
    $("show-truth").addEventListener("change", refreshReplay);
    $("play").addEventListener("click", play);
    $("step").addEventListener("click", () => {
      pause();
      state.replay.step();
      refreshReplay();
    });
    $("reset").addEventListener("click", () => {
      pause("再生位置を最初に戻しました。");
      state.replay.reset();
      refreshReplay();
    });
    $("seek").addEventListener("input", (event) => {
      pause();
      const position = Number(event.target.value);
      if (position === 0) state.replay.reset();
      else state.replay.advance(state.result.schedule.time * position / 1000);
      refreshReplay();
    });
    $("equipment-chart").addEventListener("click", (event) => {
      const scale = state.timelineScale;
      pause();
      state.replay.advance(state.result.schedule.time * ((event.offsetX - scale.left) / scale.span));
      refreshReplay();
    });
    $("factory-map").addEventListener("click", (event) => {
      for (const box of state.boxes) {
        const column = Math.floor((event.offsetX - box.left) / box.cellWidth);
        const row = Math.floor((event.offsetY - box.top) / box.cellHeight);
        if (column < 0 || column >= box.columns || row < 0 || row >= box.rows) continue;
        const id = box.lot.start + row * box.columns + column;
        if (id < box.lot.end) selectProduct(id);
        break;
      }
    });
    for (const [id, key, offset] of [
      ["prev-matrix-rows", "matrixRow", -replayView.rowPage], ["next-matrix-rows", "matrixRow", replayView.rowPage],
      ["prev-matrix-columns", "matrixColumn", -replayView.columnPage], ["next-matrix-columns", "matrixColumn", replayView.columnPage],
    ]) {
      $(id).addEventListener("click", () => {
        state[key] += offset;
        if (key === "matrixRow") state.matrixFocus = null;
        refreshReplay();
      });
    }
    $("matrix-jump").addEventListener("change", (event) => {
      const row = event.target.valueAsNumber - 1;
      const matrix = state.result.timeline.matrix;
      if (Number.isInteger(row) && row >= 0 && row < matrix.rows.length) {
        state.matrixRow = Math.floor(row / replayView.rowPage) * replayView.rowPage;
        state.matrixFocus = row;
        state.line = -1;
        $("line-select").value = "-1";
        refreshReplay();
      }
      event.target.value = (state.matrixFocus ?? state.matrixRow) + 1;
    });
    $("matrix-table").addEventListener("click", (event) => {
      const { matrixRow, productId } = event.target.dataset;
      if (productId !== undefined) selectProduct(Number(productId));
      if (matrixRow !== undefined) {
        const row = Number(matrixRow);
        state.matrixFocus = state.matrixFocus === row ? null : row;
        if (state.matrixFocus !== null && state.line >= 0) {
          state.line = -1;
          $("line-select").value = "-1";
        }
        refreshReplay();
      }
    });
    $("add-verification").addEventListener("click", () => {
      recalculate(settings({ ...state.config, verify: true }));
      $("play").focus();
    });
    for (const id of ["comparison-rows", "candidate-rows"]) {
      $(id).addEventListener("click", (event) => {
        if (event.target.dataset.plan) setPlan(state.plans.get(event.target.dataset.plan));
      });
    }
    $("choose-best").addEventListener("click", () => {
      const best = state.studyResult?.best;
      if (!best) return;
      setPlan(best.plan);
      $("factory-title").scrollIntoView();
      $("plan-select").focus({ preventScroll: true });
    });
    $("known-count").addEventListener("input", () => studyView.renderDistributions(state));
    for (const link of document.querySelectorAll('a[href="#assumptions"]')) {
      link.addEventListener("click", () => { $("assumptions").open = true; });
    }
    window.addEventListener("resize", () => {
      refreshReplay();
      studyView.renderTradeoff(state);
      studyView.renderDistributions(state);
    });
  }

  initialize();
  wireEvents();
  recalculate(settings(presets[0].overrides), presets[0]);
})(
  globalThis.GroupTestingConfig, globalThis.Kakudo.groupTesting.factory, globalThis.Kakudo.groupTesting.assay,
  globalThis.Kakudo.groupTesting.algorithms, globalThis.Kakudo.groupTesting.simulation, globalThis.Kakudo.groupTesting.optimization,
  globalThis.GroupTestingPlayback, globalThis.GroupTestingReplayView, globalThis.GroupTestingStudyView,
);
