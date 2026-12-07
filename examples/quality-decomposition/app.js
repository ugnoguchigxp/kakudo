(() => {
  "use strict";

  const data = globalThis.qualityData;
  const planning = globalThis.qualityPlanning;
  const optimizer = globalThis.qualityOptimizer;
  const dashboard = globalThis.qualityDashboard;
  const decision = globalThis.qualityDecisionView;
  const { get, set, node, options, catalog, pct, row, quantity, yen } = globalThis.qualityView;
  const scope = [];
  let assumptions = { ...data.defaults };
  let initialSeed = data.seed;
  let dataset, name, period, monthlyPlan, adjustedPlan, alternatives, selectedAction, optimization, running;
  const read = (id) => get(id).value;
  const numeric = (id) => Number(read(id));

  function updateAxes(preferred = read("group-axis")) {
    const fixed = new Set(scope.map(({ axis }) => axis));
    if (fixed.has("line")) fixed.add("factory");
    if (fixed.size) fixed.add("joint");
    const select = get("group-axis");
    const available = [...select.options].filter(({ value }) => !fixed.has(value)).map(({ value }) => value);
    if (!available.length) available.push("line");
    for (const option of select.options) option.disabled = !available.includes(option.value);
    select.value = available.includes(preferred) ? preferred : available[0];
  }

  function renderAnalysis() {
    dashboard.renderAnalysis({ dataset, period, scope, axis: read("group-axis"), name,
      reference: read("reference"), commonOnly: get("common-only").checked });
  }

  function choosePlants() {
    const item = read("plan-product");
    const compatible = monthlyPlan.factories.filter(({ id }) =>
      monthlyPlan.routes.some(({ factory, product }) => factory === id && product === item))
      .map(({ id, name: label }) => [id, label]);
    options("plan-source", compatible, read("plan-source") || "F01");
    options("plan-destination", compatible.filter(([id]) => id !== read("plan-source")), read("plan-destination") || "F06");
  }

  function refreshPlan() {
    const month = period.after[1];
    monthlyPlan = planning.monthPlan(dataset, month, assumptions, read("risk-mode"));
    const slider = get("demand-change");
    const current = Number(slider.value);
    const [minimum, maximum] = planning.demandChangeLimits(monthlyPlan);
    slider.min = minimum;
    slider.max = maximum;
    slider.value = data.clamp(current, minimum, maximum);
    set("plan-basis", `${data.months[month]}の生産を基にした月間試算。需要 ${quantity(monthlyPlan.total)}個、全社の品質目標 ${pct(assumptions.target / 100)}。`);
    options("plan-product", monthlyPlan.products.map(({ id, name: label }) => [id, label]), read("plan-product") || "P09");
    choosePlants();
    refreshSimulation();
    get("catalog-factories").replaceChildren(...monthlyPlan.factories.map((plant) => row([
      plant.name, pct(plant.quality * assumptions.qualityScale / 100), `${quantity(plant.limit)}個`,
      `${yen(Math.round(plant.cost * assumptions.costScale / 100))}/個`, yen(plant.investment),
    ])));
    get("catalog-products").replaceChildren(...dataset.products.map((product) => row([
      product.name, `${(product.difficulty ** (assumptions.difficultyScale / 100)).toFixed(2)}倍`,
      product.launch ? data.months[product.launch] : "開始時から",
      dataset.factories.filter((plant) => !plant.unavailable.includes(product.id)).map((plant) => plant.name).join("、"),
    ])));
  }

  function refreshSimulation() {
    adjustedPlan = planning.shiftDemand(monthlyPlan, numeric("demand-change"));
    alternatives = decision.renderSimulation(monthlyPlan, adjustedPlan, {
      source: read("plan-source"), destination: read("plan-destination"), product: read("plan-product"),
      transfer: numeric("transfer"), improvement: numeric("improvement"),
    }, name);
    selectedAction = decision.renderActionChoice(alternatives, selectedAction);
  }

  function refresh() {
    const preset = read("preset");
    period = data.periods[read("period")];
    dataset = data.generate({ model: read("model"), preset, assumptions, initialSeed });
    name = catalog(dataset);
    set("dataset-label", `${dataset.factories.length}工場 · ${dataset.products.length}製品 · ${data.months.length}か月`);
    set("preset-description", data.presets[preset].description);
    renderAnalysis();
    dashboard.renderRanking(dataset, period, preset === "ranking", name);
    dashboard.renderCausal(data.periodRows(dataset.rows, period.after), assumptions, initialSeed);
    refreshPlan();
  }

  function resetOptimization(message) {
    running?.abort();
    running = undefined;
    optimization = undefined;
    get("optimization-results").hidden = true;
    set("optimize", "配分案を計算");
    set("optimization-status", message);
  }

  async function runOptimization() {
    const controller = new AbortController();
    const { signal } = controller;
    const inputs = adjustedPlan;
    running = controller;
    optimization = undefined;
    get("optimization-results").hidden = true;
    set("optimize", "計算を中止");
    set("optimization-status", "品質と費用の異なる配分案を計算しています。");
    try {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const result = await optimizer.optimize(inputs, { signal });
      if (signal.aborted) return;
      optimization = result;
      decision.renderOptimization(result, inputs, name);
    } catch (error) {
      if (signal.aborted) return;
      set("optimization-status", "求解器を実行できませんでした。対応ブラウザでファイル一式を開き、計算し直してください。");
      console.error(error);
    } finally {
      if (running === controller) {
        running = undefined;
        set("optimize", "配分案を計算");
      }
    }
  }

  function renderLedger() {
    const fields = data.settings.map(({ id, key, label, statement, basis, unit, low, high, typical, revision }) => {
      const input = node("input");
      input.type = "number";
      input.id = `ledger-${key}`;
      input.value = typical;
      input.min = low;
      input.max = high;
      input.step = "any";
      input.required = true;
      input.setAttribute("aria-describedby", `${input.id}-note`);
      const wrapped = node("div", input, "assumption-input");
      wrapped.append(node("span", unit));
      const title = node("span", label);
      title.append(node("small", id === revision ? id : `${id} → ${revision}`, "field-entry"));
      const fieldLabel = node("label", title);
      fieldLabel.append(wrapped);
      const note = node("p", `${statement} ${basis} 台帳値 ${typical} ${unit}（範囲 ${low}〜${high}）。`, "muted");
      note.id = `${input.id}-note`;
      const field = node("div", fieldLabel, "assumption-field");
      field.append(note);
      return field;
    });
    get("assumption-fields").replaceChildren(...fields);
    get("assumption-rules").replaceChildren(...Object.entries(data.ledger.rules).flatMap(([id, rule]) =>
      [node("dt", id), node("dd", rule)]));
    get("seed").value = initialSeed;
  }

  function applyAssumptions(message) {
    const recalculate = Boolean(optimization || running);
    resetOptimization("条件を反映しました。配分案を計算できます。");
    assumptions = Object.fromEntries(data.settings.map(({ key }) => [key, numeric(`ledger-${key}`)]));
    initialSeed = numeric("seed");
    refresh();
    set("assumption-status", `${message} シード ${initialSeed}。`);
    if (recalculate) runOptimization();
  }

  options("model", [["network", "6工場・10製品"], ["simple", "2工場・2製品"]], "network");
  options("preset", Object.entries(data.presets).map(([key, { label }]) => [key, label]), "improve");
  options("period", Object.entries(data.periods).map(([key, { label }]) => [key, label]), "annual");
  get("improvement").value = data.defaults.projectEffect;

  for (const id of ["model", "preset", "period"]) {
    get(id).addEventListener("change", () => {
      if (id !== "period") {
        scope.length = 0;
        updateAxes("factory");
      }
      resetOptimization("比較条件が変わりました。変更後の条件で配分案を計算できます。");
      selectedAction = null;
      refresh();
    });
  }

  for (const id of ["group-axis", "reference", "common-only", "trend-metric"]) {
    get(id).addEventListener("change", renderAnalysis);
  }

  get("group-rows").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-values]");
    if (!button) return;
    const chosen = read("group-axis");
    const axes = chosen === "joint" ? ["factory", "product"] : [chosen];
    const values = JSON.parse(button.dataset.values);
    for (const [index, axis] of axes.entries()) {
      if (!scope.some((filter) => filter.axis === axis)) scope.push({ axis, id: values[index] });
    }
    updateAxes(chosen === "factory" ? "product" : "factory");
    renderAnalysis();
    get("group-title").focus();
  });

  get("scope-path").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-depth]");
    if (!button) return;
    scope.length = Number(button.dataset.depth);
    updateAxes(scope.length ? "product" : "factory");
    renderAnalysis();
    get("group-axis").focus();
  });

  for (const id of ["plan-product", "plan-source"]) {
    get(id).addEventListener("change", () => {
      selectedAction = null;
      choosePlants();
      refreshSimulation();
    });
  }
  get("plan-destination").addEventListener("change", () => {
    selectedAction = null;
    refreshSimulation();
  });
  get("risk-mode").addEventListener("change", () => {
    selectedAction = null;
    resetOptimization("不良リスクの計算条件を変更しました。");
    refreshPlan();
  });
  get("action-rows").addEventListener("change", ({ target }) => {
    if (target.name === "action-candidate") selectedAction = decision.renderActionChoice(alternatives, target.value);
  });
  get("fit-transfer").addEventListener("click", () => {
    get("transfer").value = get("fit-transfer").dataset.share;
    refreshSimulation();
    get("transfer").focus();
  });
  for (const id of ["transfer", "improvement", "demand-change"]) {
    get(id).addEventListener("input", () => {
      if (id === "demand-change" && (running || optimization)) {
        resetOptimization("需要が変わりました。変更後の条件で配分案を計算できます。");
      }
      refreshSimulation();
    });
  }
  get("optimize").addEventListener("click", () => {
    if (running) resetOptimization("配分の計算を中止しました。");
    else runOptimization();
  });
  get("allocation").addEventListener("change", () => decision.renderAllocation(optimization, adjustedPlan, name));

  get("assumption-form").addEventListener("submit", (event) => {
    event.preventDefault();
    applyAssumptions("仮定を反映しました。");
  });
  get("reset-assumptions").addEventListener("click", () => {
    for (const { key, typical } of data.settings) get(`ledger-${key}`).value = typical;
    get("seed").value = data.seed;
    applyAssumptions("台帳の値に戻しました。");
  });

  renderLedger();
  dashboard.renderDag();
  refresh();
})();
