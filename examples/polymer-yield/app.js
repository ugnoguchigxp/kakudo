(() => {
  "use strict";

  const schema = globalThis.polymerSchema;
  const batchOpt = globalThis.polymerBatchOptimizer;
  const planner = globalThis.polymerPlanner;
  const calibration = globalThis.polymerCalibration;
  const scenarios = globalThis.polymerScenarios;
  const charts = globalThis.polymerCharts;
  const ledger = globalThis.polymerYieldLedger;

  const state = {
    presetId: "batch-multicolor",
    priority: "balanced",
    activeTab: "balance",
    scenario: null,
    calibrationActive: false,
    calibrationResult: null,
    importRevision: 0,
    comparison: null,
  };

  const $ = (id) => document.getElementById(id);

  function populateSelectors() {
    const presetsEl = $("presets");
    presetsEl.replaceChildren();
    for (const preset of scenarios.PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-btn";
      btn.dataset.preset = preset.id;
      btn.textContent = preset.label;
      btn.setAttribute("aria-pressed", String(preset.id === state.presetId));
      btn.addEventListener("click", () => loadPreset(preset.id));
      presetsEl.append(btn);
    }

    const failSelect = $("inp-fail-model");
    failSelect.replaceChildren();
    for (const model of Object.values(batchOpt.FAILURE_MODELS)) {
      const opt = document.createElement("option");
      opt.value = model.id;
      opt.textContent = model.label;
      failSelect.append(opt);
    }
  }

  function syncFormFromScenario() {
    const bp = state.scenario.batchParams;
    $("inp-part-weight").value = bp.partWeightG;
    $("inp-support").value = bp.supportPerPartG;
    $("inp-purge").value = bp.purgePerBatchG;
    $("inp-qty").value = bp.requiredGoodQty;
    $("inp-batch").value = bp.batchSize;
    $("inp-fail-model").value = bp.failureModelId;
    $("inp-fail-rate").value = schema.round(bp.baseBatchFailProb * 100, 2);
    $("inp-collection").value = Math.round((state.scenario.recyclingParams.collectionRate ?? 0.8) * 100);
    $("inp-blend-model").value = state.scenario.recyclingParams.blendPropertyModel ?? "linear";
    $("inp-process-type").value = state.scenario.processType ?? "fdm";
    $("inp-seed").value = state.scenario.seed ?? 20261205;
    $("inp-advanced-batch").checked = bp.modelMode === "advanced";
    $("priority-select").value = state.priority;
  }

  function applyFormToScenario() {
    const bp = state.scenario.batchParams;
    bp.partWeightG = Math.max(1, Number($("inp-part-weight").value) || 30);
    bp.supportPerPartG = Math.max(0, Number($("inp-support").value) || 0);
    bp.purgePerBatchG = Math.max(0, Number($("inp-purge").value) || 0);
    bp.requiredGoodQty = Math.max(1, Math.round(Number($("inp-qty").value) || 20));
    bp.batchSize = Math.max(1, Math.min(bp.maxPlateCapacity || 20, Math.round(Number($("inp-batch").value) || 1)));
    bp.failureModelId = $("inp-fail-model").value;
    bp.baseBatchFailProb = schema.clamp((Number($("inp-fail-rate").value) || 0) / 100, 0, 0.9);
    bp.modelMode = $("inp-advanced-batch").checked ? "advanced" : "simple";
    state.scenario.recyclingParams.collectionRate = schema.clamp((Number($("inp-collection").value) || 0) / 100, 0, 1);
    state.scenario.recyclingParams.blendPropertyModel = $("inp-blend-model").value;
    state.scenario.processType = $("inp-process-type").value;
    state.scenario.seed = Math.max(1, Math.round(Number($("inp-seed").value) || 20261205));
  }

  function loadPreset(presetId) {
    state.importRevision++;
    $("measurement-import-status").textContent = "";
    state.presetId = presetId;
    const sc = scenarios.buildScenario(presetId);
    state.scenario = sc;
    state.calibrationActive = Boolean(sc.autoApplyCalibration);
    document.querySelectorAll(".preset-btn").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === presetId));
    });
    $("preset-description").textContent = sc.preset.description;
    syncFormFromScenario();
    recomputeAndRender();
  }

  function recomputeAndRender(scenario = state.scenario, applyCalibration = state.calibrationActive) {
    const cal = calibration.calibrateFromMeasurements(scenario, scenario.sampleMeasurements);
    const workingScenario = applyCalibration ? cal.calibratedScenario : scenario;
    const comp = planner.runMultiObjectiveComparison(workingScenario, state.priority);

    // ユーザーが明示したバッチサイズ用の評価も算出（バッチ可視化用）
    const userBatchEval = planner.evaluateIntegratedPlan(workingScenario, {
      batchSize: workingScenario.batchParams.batchSize,
      seqStrategy: "matrix_optimal",
      enablePurgeReuse: true,
      enableRecycledBlend: true,
    });

    state.scenario = scenario;
    state.calibrationActive = applyCalibration;
    state.calibrationResult = cal;
    state.comparison = comp;
    renderAll(workingScenario, comp, userBatchEval);
  }

  function renderAll(workingScenario, comp, userBatchEval) {
    const sel = comp.selected;
    const base = comp.baseline;

    // 警告・実行不能理由
    const alertEl = $("plan-alert");
    if (!sel.feasible && sel.infeasibilityReasons.length) {
      alertEl.hidden = false;
      alertEl.textContent = `制約未達: ${sel.infeasibilityReasons.join(" / ")}`;
    } else {
      alertEl.hidden = true;
      alertEl.textContent = "";
    }

    // 工程方式拡張情報
    const proc = schema.PROCESS_TYPES[workingScenario.processType] || schema.PROCESS_TYPES.fdm;
    $("process-info").textContent = `${proc.label}: ${proc.description} (パラメータ例: ${JSON.stringify(proc.extensionParams)})`;

    // KPI Cards
    const pctDiff =
      base.metrics.goodPartsPerKgVirgin > 0
        ? ((sel.metrics.goodPartsPerKgVirgin / base.metrics.goodPartsPerKgVirgin - 1) * 100).toFixed(1)
        : "0.0";
    $("kpi-parts-per-kg").textContent = `${sel.metrics.goodPartsPerKgVirgin.toFixed(1)} 個/kg`;
    $("kpi-parts-per-kg-base").textContent = `従来 ${base.metrics.goodPartsPerKgVirgin.toFixed(1)} 個/kg (${Number(pctDiff) >= 0 ? "+" : ""}${pctDiff}%)`;

    $("kpi-yield").textContent = `${(sel.metrics.materialYield * 100).toFixed(1)}%`;
    $("kpi-virgin").textContent = `${Math.round(sel.metrics.virginConsumedG)} g`;
    const savingG = Math.round(base.metrics.virginConsumedG - sel.metrics.virginConsumedG);
    $("kpi-virgin-saving").textContent = `従来比 ${savingG >= 0 ? "-" : "+"}${Math.abs(savingG)} g`;

    $("kpi-waste").textContent = `${(sel.metrics.wasteRate * 100).toFixed(1)}%`;
    $("kpi-waste-g").textContent = `最終廃棄 ${Math.round(sel.metrics.finalDisposalG)}g (余剰在庫 ${Math.round(sel.balance.usableSurplusG)}g除外)`;

    $("kpi-cost").textContent = `¥${Math.round(sel.metrics.totalCostYen).toLocaleString()}`;
    $("kpi-cost-sub").textContent = `材料 ¥${sel.metrics.materialCostYen} / 設備 ¥${sel.metrics.machineCostYen}`;

    $("kpi-time").textContent = `${Math.round(sel.metrics.makespanMin)} 分`;
    $("kpi-ontime").textContent = `納期遵守 ${(sel.metrics.onTimeRate * 100).toFixed(0)}% / バッチ停止等のリスク ${(sel.metrics.failureRisk * 100).toFixed(1)}%`;

    $("kpi-recycled").textContent = `${(sel.metrics.recycledContentRate * 100).toFixed(1)}%`;
    $("kpi-conservation").textContent = `質量保存誤差 ${sel.balance.conservationErrorG.toFixed(4)} g`;

    // Tab 1: Material Balance
    $("sankey-badge").textContent = sel.balance.massConserved
      ? `質量保存 OK (誤差 ${sel.balance.conservationErrorG.toExponential(1)}g)`
      : "質量保存エラー";
    charts.drawSankey($("chart-sankey"), sel.sankey);
    charts.drawBreakdown($("chart-breakdown"), base, sel);
    charts.drawWaterfall($("chart-waterfall"), comp.waterfall);

    const boundaryTbody = $("kpi-boundary-rows");
    boundaryTbody.replaceChildren();
    for (const kpi of Object.values(sel.balance.kpis)) {
      const tr = document.createElement("tr");
      const valText =
        kpi.unit === "ratio" ? `${(kpi.value * 100).toFixed(1)}%` : `${kpi.value.toFixed(1)} ${kpi.unit}`;
      tr.innerHTML = `<td>${kpi.label}</td><td class="num"><strong>${valText}</strong></td><td>${kpi.numeratorLabel} / ${kpi.denominatorLabel}</td><td>${kpi.boundary}</td>`;
      boundaryTbody.append(tr);
    }

    // Tab 2: Batch Optimization
    const det1 = batchOpt.deterministicBatchResin(workingScenario.batchParams, 1).totalResinG;
    const det5 = batchOpt.deterministicBatchResin(workingScenario.batchParams, 5).totalResinG;
    const det10 = batchOpt.deterministicBatchResin(workingScenario.batchParams, 10).totalResinG;
    const det20 = batchOpt.deterministicBatchResin(workingScenario.batchParams, 20).totalResinG;
    $("batch-exact-note").textContent = `全成功理論消費量: 1個=${Math.round(det1)}g / 5個=${Math.round(det5)}g / 10個=${Math.round(det10)}g / 20個=${Math.round(det20)}g`;

    const optima = comp.batchCurve.optima;
    const { printerModel, resin } = workingScenario.batchParams;
    $("batch-optima-note").textContent = `${printerModel}・${resin}の試算。材料最小 ${optima.byResinPerGood}個、費用最小 ${optima.byCost}個、損失最小 ${optima.byCatastrophicLoss}個。`;

    charts.drawBatchCurves($("chart-batch-material"), $("chart-batch-risk"), comp.batchCurve, workingScenario.batchParams.batchSize);
    charts.drawPlate2D($("chart-plate"), workingScenario.batchParams.batchSize, workingScenario.batchParams.maxPlateCapacity);

    const batchRows = $("batch-compare-rows");
    batchRows.replaceChildren();
    for (const b of [1, 5, 10, 20].filter((v) => v <= workingScenario.batchParams.maxPlateCapacity)) {
      const pt = comp.batchCurve.points.find((p) => p.batchSize === b);
      if (!pt) continue;
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${b}個/バッチ</td><td class="num">${Math.round(pt.deterministic.totalResinG)}g</td><td class="num">${Math.round(pt.expectedTotalResinG)}g</td><td class="num">¥${Math.round(pt.expectedTotalCostYen).toLocaleString()}</td><td class="num">${(pt.lateDeliveryProb * 100).toFixed(1)}%</td><td class="num">${Math.round(pt.catastrophicLossG)}g</td>`;
      batchRows.append(tr);
    }

    // Tab 3: Sequence & Purge
    const activeStates = [...new Set(workingScenario.jobs.map((j) => j.stateKey))];
    charts.drawChangeoverHeatmap($("chart-heatmap"), sel.sequenceComparison.byId.fifo.steps.length ? workingScenario.matrices || globalThis.polymerSequenceOptimizer.createDefaultChangeoverMatrices(workingScenario.matrixOverrides) : globalThis.polymerSequenceOptimizer.createDefaultChangeoverMatrices(workingScenario.matrixOverrides), activeStates);

    const seqList = $("sequence-compare-list");
    seqList.replaceChildren();
    for (const st of sel.sequenceComparison.strategies) {
      const row = document.createElement("div");
      row.className = "seq-row";
      const head = document.createElement("div");
      head.innerHTML = `<strong>${st.label}</strong> — パージ <strong>${st.totalPurgeG}g</strong> / 切替 ${st.totalChangeoverMin}分 / 遅延 ${st.lateJobsCount}件 (${st.feasible ? "実行可能" : "制約超過"})`;
      const pills = document.createElement("div");
      pills.className = "seq-pills";
      st.steps.forEach((step, idx) => {
        if (idx > 0) pills.append("→");
        const pill = document.createElement("span");
        pill.className = "job-pill";
        const c = schema.COLORS[schema.parseStateKey(step.toState).color];
        const sw = document.createElement("span");
        sw.className = "swatch";
        sw.style.background = c ? c.hex : "#ccc";
        pill.append(sw, `${step.jobId} (${c ? c.label : ""})`);
        pills.append(pill);
      });
      row.append(head, pills);
      seqList.append(row);
    }

    if (userBatchEval.multiColorEval) {
      const mc = userBatchEval.multiColorEval;
      $("multicolor-summary").textContent = `Z層順序を厳守しつつ層内色順とバッチ(${mc.batchSize}個)集約で1個あたりパージを ${mc.naivePurgePerPartG}g → ${mc.optimizedPurgePerPartG}g へ削減。`;
      const mcRows = $("multicolor-rows");
      mcRows.replaceChildren();
      for (const lp of mc.optimizedLayerPlan) {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>Z=${lp.layerIndex}</td><td>${lp.originalOrder.map(schema.formatStateLabel).join(" → ")}</td><td>${lp.optimizedOrder.map(schema.formatStateLabel).join(" → ")}</td>`;
        mcRows.append(tr);
      }
    }

    const pr = sel.purgeResult;
    $("purge-summary").textContent = `排出予定 ${pr.totalAvailablePurgeG}g 中 ${pr.virginReductionG}g を既存需要製品の充填へ転用（不要品ブロックによる ${pr.blockedWasteTransferG}g 移転は削減計上せず）。`;
    const pRows = $("purge-alloc-rows");
    pRows.replaceChildren();
    if (pr.allocations.length === 0) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="3">条件を満たす充填転用割当なし（異種材料・安全対象は除外）</td>`;
      pRows.append(tr);
    } else {
      for (const al of pr.allocations) {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${al.purgeId} (${al.resin}:${al.fromColor})</td><td>${al.targetId}</td><td class="num">${al.amountG} g</td>`;
        pRows.append(tr);
      }
    }

    // Tab 4: Spools & Recycling
    const sp = sel.spoolResult;
    $("spool-summary").textContent = `端材スプール消化 ${sp.lowRemnantSpoolsCleared}本 / 途中交換 ${sp.totalSwapCount}回 (追加パージ ${sp.totalSwapPurgeG}g) / 余剰在庫 ${sp.totalSurplusStockG}g`;
    charts.drawSpools($("chart-spools"), sp);

    const bl = sel.blendResult;
    $("blend-summary").textContent = `${bl.products[0]?.properties.linearityWarning || ""} 再生材供給上限 ${Math.round(bl.supplyLimitG)}g → 材料費削減 ¥${bl.materialCostSavingYen}`;
    charts.drawRecyclingCharts($("chart-blend"), $("chart-degrade"), bl);

    const bRows = $("blend-detail-rows");
    bRows.replaceChildren();
    for (const p of bl.products) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${p.name}</td><td>${p.allowRecycled ? "可" : "禁止"}</td><td class="num">${(p.assignedRatio * 100).toFixed(1)}%</td><td class="num">${p.properties.impactKJm2} kJ/m²</td><td>${p.bindingConstraint}</td>`;
      bRows.append(tr);
    }

    // Tab 5: Schedule & Pareto
    charts.drawTimeline($("chart-timeline"), sel.printerSchedule);
    charts.drawPareto($("chart-pareto"), comp);
    const objRows = $("objective-compare-rows");
    objRows.replaceChildren();
    const labels = [
      ["baseline", "ベースライン (1個・受注順)"],
      ["material", "新品樹脂最小優先"],
      ["deadline", "納期遵守優先"],
      ["risk", "造形失敗リスク最小優先"],
      ["balanced", "総合バランス案"],
    ];
    for (const [key, name] of labels) {
      const p = key === "baseline" ? base : comp.plansByObjective[key];
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${name}</td><td class="num">${Math.round(p.metrics.virginConsumedG)}g</td><td class="num">¥${Math.round(p.metrics.totalCostYen).toLocaleString()}</td><td class="num">${Math.round(p.metrics.makespanMin)}分</td><td class="num">${(p.metrics.onTimeRate * 100).toFixed(0)}%</td>`;
      objRows.append(tr);
    }

    renderCalibration(workingScenario);
    renderLedgerTable();
  }

  function setRows(id, rows, columns, empty) {
    const table = $(id);
    table.replaceChildren();
    if (!rows.length) {
      table.insertRow().insertCell().textContent = empty;
      table.rows[0].cells[0].colSpan = columns;
      return;
    }
    for (const values of rows) {
      const tr = table.insertRow();
      for (const value of values) tr.insertCell().textContent = value;
    }
  }

  function formatRate({ events, trials, prior, posterior }) {
    const percent = (value) => `${(value * 100).toFixed(1)}%`;
    return trials
      ? `${events} / ${trials}。事前 ${percent(prior)}、校正後 ${percent(posterior)}`
      : `観測なし。事前 ${percent(prior)}`;
  }

  function renderCalibration(workingScenario) {
    const cal = state.calibrationResult;
    const applied = Boolean(workingScenario.batchParams.calibrationProfiles?.length);
    $("calibration-summary").textContent = applied
      ? "校正適用中。機種・樹脂・バッチ個数が一致する試算に反映します。"
      : state.calibrationActive ? "適用できる測定がないため、シナリオの仮定値で試算しています。" : "校正未適用。シナリオの仮定値で試算しています。";
    charts.drawCalibrationComparison($("chart-calibration"), cal);

    const reEl = $("reassessment-summary");
    if (cal.reassessmentTargets.length) {
      reEl.textContent = `再評価が必要な台帳項目: ${cal.reassessmentTargets.map((r) => `${r.estimateId}→${r.decisions.join(",")} (${r.reason})`).join(" / ")}`;
    } else {
      reEl.textContent = cal.profiles.length ? "再評価の目安を超えた項目はありません。" : "照合できる条件の記録がありません。";
    }

    setRows("calibration-profile-rows", cal.profiles.map((profile) => [
      `${profile.printerModel}・${profile.resin}・${profile.batchSize}個（${profile.recordCount}バッチ／結果不明${profile.unknownCount}）`,
      formatRate(profile.batchStops),
      formatRate(profile.partDefects),
      [["パージ", profile.purge], ["サポート", profile.support], ["時間", profile.time]]
        .map(([label, item]) => `${label} ${item.count ? `${item.ratio.toFixed(2)}倍（${item.count}件）` : "観測なし"}`).join("、"),
    ]), 4, "機種・樹脂・投入予定数がそろった記録がありません。");
    const outcomes = { completed: "完走", stopped: "途中停止", unknown: "結果不明" };
    const shown = (value) => value ?? "—";
    setRows("measurement-rows", cal.records.map((record) => [
      `${record.batchId ?? record.id}（${record.sourceType === "synthetic" ? "合成" : "実測"}）`,
      `${record.printerModel || "—"} / ${record.slicerVersion || "—"}`,
      `${record.resin || "—"} / ${record.color || "—"}`,
      `${shown(record.plannedCount)}個・${outcomes[record.batchStatus]}`,
      `${shown(record.inspectedCount)} / ${shown(record.defectCount)}`,
      `${shown(record.slicerPurgeG)} / ${shown(record.purgeWeightG)}`,
      `${shown(record.estimatedTimeMin)} / ${shown(record.actualTimeMin)}`,
      [record.measuredOn, record.measurementConditions].filter(Boolean).join("・") || "—",
    ]), 8, "測定ログがありません。");
  }

  function renderLedgerTable() {
    const tbody = $("ledger-rows");
    if (!ledger || tbody.children.length > 0) return;
    for (const entry of ledger.entries) {
      const est = ledger.estimates[entry.id];
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${entry.id}</td><td>${entry.kind}</td><td class="num">${est ? est.typical : "—"}</td><td>${est ? est.unit : "—"}</td><td>${entry.statement}</td>`;
      tbody.append(tr);
    }
  }

  function setupTabs() {
    const tabBtns = [...document.querySelectorAll('[role="tab"]')];
    const activate = (id) => {
      state.activeTab = id;
      for (const btn of tabBtns) {
        const match = btn.id === `tab-${id}`;
        btn.setAttribute("aria-selected", String(match));
        const panel = document.getElementById(btn.getAttribute("aria-controls"));
        if (panel) panel.hidden = !match;
      }
    };
    tabBtns.forEach((btn, idx) => {
      btn.addEventListener("click", () => activate(btn.id.replace("tab-", "")));
      btn.addEventListener("keydown", (event) => {
        let next = null;
        if (event.key === "ArrowRight") next = (idx + 1) % tabBtns.length;
        else if (event.key === "ArrowLeft") next = (idx - 1 + tabBtns.length) % tabBtns.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = tabBtns.length - 1;
        if (next === null) return;
        event.preventDefault();
        tabBtns[next].focus();
        activate(tabBtns[next].id.replace("tab-", ""));
      });
    });
  }

  function setupListeners() {
    $("priority-select").addEventListener("change", (e) => {
      state.priority = e.target.value;
      recomputeAndRender();
    });

    $("param-form").addEventListener("input", () => {
      applyFormToScenario();
      recomputeAndRender();
    });

    $("btn-apply-cal").addEventListener("click", () => {
      state.calibrationActive = true;
      recomputeAndRender();
    });

    $("btn-clear-cal").addEventListener("click", () => {
      state.calibrationActive = false;
      recomputeAndRender();
    });

    const importText = $("import-text");
    const importStatus = $("measurement-import-status");
    function applyMeasurements(input) {
      const text = input.trim();
      const parsed = text.startsWith("[") || text.startsWith("{")
        ? calibration.parseMeasurementsJSON(text)
        : calibration.parseMeasurementsCSV(text);
      if (!parsed.length) throw new Error("取り込む測定記録がありません。");
      recomputeAndRender({ ...state.scenario, sampleMeasurements: parsed }, true);
      importStatus.textContent = `${parsed.length}件の測定ログを取り込みました。`;
    }
    function importError(error) {
      importStatus.textContent = `測定ログを取り込めませんでした。${error.message}`;
    }
    importText.addEventListener("input", () => { state.importRevision++; });
    $("btn-parse-text").addEventListener("click", () => {
      state.importRevision++;
      try {
        applyMeasurements(importText.value);
      } catch (error) {
        importError(error);
      }
    });
    $("file-import").addEventListener("change", async (event) => {
      const field = event.currentTarget;
      const file = field.files[0];
      if (!file) return;
      field.value = "";
      const revision = ++state.importRevision;
      try {
        const text = await file.text();
        if (revision !== state.importRevision) return;
        importText.value = text;
        applyMeasurements(text);
      } catch (error) {
        if (revision === state.importRevision) importError(error);
      }
    });

    $("export-json").addEventListener("click", () => {
      const payload = {
        presetId: state.presetId,
        priority: state.priority,
        selectedMetrics: state.comparison?.selected?.metrics,
        massConservationErrorG: state.comparison?.selected?.balance?.conservationErrorG,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `polymer-yield-${state.presetId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    populateSelectors();
    setupTabs();
    setupListeners();
    loadPreset("batch-multicolor");
  });
})();
