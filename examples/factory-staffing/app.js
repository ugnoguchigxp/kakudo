(() => {
  "use strict";

  const formatLib = globalThis.KakudoFormat;
  const domLib = globalThis.KakudoDom;
  const tableLib = globalThis.KakudoTable;
  const chartLib = globalThis.KakudoChart;
  const ledgerData = globalThis.factoryStaffingLedgerData;
  const dataLib = globalThis.FactoryStaffingData;
  const modelLib = globalThis.Kakudo.staffing.model;
  const optLib = globalThis.FactoryStaffingOptimizer;
  const chartsLib = globalThis.FactoryStaffingCharts;

  const byId = formatLib.byId;
  const yenFmt = formatLib.numberFormat({ maximumFractionDigits: 0 });
  const fmtYen = (v) => `${yenFmt.format(Math.round(v))}円`;

  const state = {
    presetId: "standard",
    dataset: null,
    params: optLib.defaultParams(),
    validationDays: 30,
    shiftFilter: "all",
    lastResult: null,
  };

  function populatePresets() {
    const options = Object.values(dataLib.PRESETS).map((p) => [p.id, p.label]);
    domLib.setOptions(byId("preset-select"), options, { preserveValue: false, preferred: state.presetId });
  }

  function applyParamsToInputs(params, validationDays) {
    byId("line-count").value = String(params.lineCount);
    byId("val-days").value = String(validationDays);
    byId("hourly-wage").value = String(params.hourlyWage);
    byId("stop-penalty").value = String(params.lineStopPenalty);
    byId("reserve-credit").value = String(params.reserveIdleCredit);
    byId("reserve-eff").value = String(params.reserveEfficiency);
    byId("max-overtime").value = String(params.maxOvertimeHours);
    byId("target-sla").value = String(params.targetServiceLevel);
    byId("base-absent").value = String(params.baseAbsentRate);
  }

  function clearInvalidMarks() {
    for (const id of ["val-days", "hourly-wage", "stop-penalty", "reserve-credit", "reserve-eff", "max-overtime", "target-sla", "base-absent"]) {
      byId(id).removeAttribute("aria-invalid");
    }
  }

  function readValidatedInputs() {
    clearInvalidMarks();
    const check = (id, label, min, max, integer = false) => {
      const el = byId(id);
      try {
        const val = formatLib.fieldNumber(el, label, { nonnegative: true, integer });
        if (val < min || val > max) {
          throw new RangeError(`${label}は ${min} 〜 ${max} の範囲で指定してください。`);
        }
        return val;
      } catch (err) {
        el.setAttribute("aria-invalid", "true");
        throw err;
      }
    };

    const lineCount = Number(byId("line-count").value);
    const maxValAllowed = Math.max(7, new Set(state.dataset.rows.map((r) => r.date)).size - 28);
    const validationDays = check("val-days", "検証期間（日）", 7, Math.min(60, maxValAllowed), true);
    const hourlyWage = check("hourly-wage", "通常時給", 800, 10000);
    const lineStopPenalty = check("stop-penalty", "ライン停止損失単価", 0, 100000);
    const reserveIdleCredit = check("reserve-credit", "予備待機活用率", 0, 1);
    const reserveEfficiency = check("reserve-eff", "予備代替効率", 0.1, 1);
    const maxOvertimeHours = check("max-overtime", "最大残業時間", 0, 6);
    const targetServiceLevel = check("target-sla", "目標稼働充足率", 0.5, 0.999);
    const baseAbsentRate = check("base-absent", "基準欠勤率", 0.005, 0.3);

    return {
      validationDays,
      params: optLib.defaultParams({
        lineCount,
        hourlyWage,
        lineStopPenalty,
        reserveIdleCredit,
        reserveEfficiency,
        maxOvertimeHours,
        targetServiceLevel,
        baseAbsentRate,
      }),
    };
  }

  function renderResults(result) {
    const { modelResult, scheduleObj, backtest, sensitivity } = result;
    const optimal = backtest.policies.find((p) => p.id === "optimal_with_reserve");
    const legacy = backtest.policies.find((p) => p.id === "legacy_baseline");
    const demandModel = modelResult.modelMetrics.find((m) => m.id === "demand_risk");
    const uncensoredModel = modelResult.modelMetrics.find((m) => m.id === "uncensored_completed");
    const pool = backtest.poolingSummary;

    // 1. KPI cards
    byId("kpi-headcount").textContent = `固定 ${pool.pooledDailyRegular}人 ＋ 予備 ${pool.pooledDailyReserve}人`;
    byId("kpi-headcount-sub").textContent = pool.lineCount > 1
      ? `ライン単独予備比で日あたり ${pool.reserveSavedPerDay}人削減（総人員 ${pool.headcountSavedPerDay}人差）`
      : "単独ライン運用（ライン数を増やすと共有効果を比較できます）";

    const deltaYen = legacy.totalCost - optimal.totalCost;
    byId("kpi-cost").textContent = fmtYen(optimal.totalCost);
    byId("kpi-cost-sub").textContent = deltaYen >= 0
      ? `現行慣行より ${fmtYen(deltaYen)} 削減（-${formatLib.percentFixed(optimal.costReductionPct, 1)}）`
      : `現行慣行比 +${fmtYen(-deltaYen)}（稼働充足率優先）`;

    byId("kpi-sla").textContent = `${formatLib.percentFixed(optimal.serviceLevel, 1)}（停止 ${optimal.lineStopShifts}/${optimal.totalShifts}）`;
    byId("kpi-sla-sub").textContent = `検証期間総残業 ${formatLib.fixed(optimal.overtimeHours, 1)}h（現行 ${formatLib.fixed(legacy.overtimeHours, 1)}h）`;

    byId("kpi-accuracy").textContent = `WAPE ${formatLib.percentFixed(demandModel.wape, 1)} / P90 ${formatLib.percentFixed(demandModel.p90Coverage, 1)}`;
    byId("kpi-accuracy-sub").textContent = `MAE ${formatLib.fixed(demandModel.mae, 1)}人時 · 繁忙バイアス ${formatLib.fixed(demandModel.peakBias, 1)}h`;

    // 2. Pooling callout
    const poolingEl = byId("pooling-summary");
    if (pool.lineCount > 1) {
      poolingEl.textContent = `${pool.lineCount}ライン間で多能工予備人員を共有すると、各ライン独立で同等の充足率を守る場合（1日計 固定${pool.independentDailyRegular}人＋予備${pool.independentDailyReserve}人）に比べ、予備人員を1日あたり ${pool.reserveSavedPerDay}人、期待コストを約 ${fmtYen(pool.costSavedPerDay)}/日 削減できます。`;
    } else {
      poolingEl.textContent = "現在は1ライン単独で試算しています。稼働ライン数を2以上に増やすと、複数ライン間のリスクプーリング（予備人員共有）効果が表示されます。";
    }

    // 3. Policy backtest table
    const policyRows = backtest.policies.map((p) => [
      p.label,
      fmtYen(p.totalCost),
      `${fmtYen(p.regularCost)} / ${fmtYen(p.reserveNetCost)}`,
      fmtYen(p.overtimeCost),
      fmtYen(p.stopPenaltyCost),
      `${p.lineStopShifts}回 (${formatLib.percentFixed(p.serviceLevel, 1)})`,
      `${formatLib.fixed(p.overtimeHours, 1)}h`,
      `${formatLib.fixed(p.avgRegularTotal, 1)} / ${formatLib.fixed(p.avgReserveTotal, 1)}`,
    ]);
    byId("policy-table").replaceChildren(tableLib.createTable(
      ["配置方針", "検証総コスト", "通常 / 予備純費", "残業費", "停止損失", "停止回数 (充足率)", "総残業", "平均配置 (固定/予備)"],
      policyRows,
      {
        numericColumns: [1, 2, 3, 4, 5, 6, 7],
        highlight: (idx) => backtest.policies[idx].id === "optimal_with_reserve",
      },
    ));

    // 4. Recommended shift schedule table
    const schedRows = scheduleObj.scheduleRows.map((row) => {
      const badge = domLib.el("span", {
        text: row.optimal.slaMet ? "目標達成" : "上限接近",
        className: `fs-badge ${row.optimal.slaMet ? "fs-badge-ok" : "fs-badge-warn"}`,
      });
      return [
        row.shiftLabel,
        row.regimeLabel,
        `${formatLib.fixed(row.meanPredPerLine, 1)}h`,
        formatLib.percentFixed(row.weightedAbsRate, 1),
        `${row.optimal.regularPerLine}人 (${row.optimal.regularTotal}人)`,
        `${row.optimal.reservePoolTotal}人`,
        `${row.fixedOnly.regularTotal}人 (予備0)`,
        formatLib.percentFixed(row.optimal.serviceLevel, 1),
        fmtYen(row.optimal.totalCost),
        badge,
      ];
    });
    byId("schedule-table").replaceChildren(tableLib.createTable(
      ["シフト", "日区分", "1ライン予測", "推定欠勤率", "推奨 固定(合計)", "共有予備プール", "予備なし固定", "期待充足率", "1シフト期待費", "目標判定"],
      schedRows,
      { numericColumns: [2, 3, 4, 5, 6, 7, 8] },
    ));

    // 5. Forecasting & censoring diagnosis table
    const cens = modelResult.censoringSummary;
    byId("censoring-note").textContent =
      `学習期間（${modelResult.split.trainDates.length}日）の人員不足シフトは ${cens.trainShortages}件（${formatLib.percentFixed(cens.trainShortageRate, 1)}）。` +
      `未補正モデル（completed_hours学習）は繁忙シフトで平均 ${formatLib.fixed(uncensoredModel.peakBias, 1)}人時 の過小予測となります。`;

    const modelRows = modelResult.modelMetrics.map((m) => [
      m.label,
      formatLib.percentFixed(m.wape, 2),
      `${formatLib.fixed(m.mae, 2)}h`,
      `${m.bias >= 0 ? "+" : ""}${formatLib.fixed(m.bias, 2)}h`,
      `${m.peakBias >= 0 ? "+" : ""}${formatLib.fixed(m.peakBias, 2)}h`,
      m.p90Coverage === null ? "—" : formatLib.percentFixed(m.p90Coverage, 1),
    ]);
    byId("model-table").replaceChildren(tableLib.createTable(
      ["予測モデル", "WAPE", "MAE", "全体バイアス", "繁忙期バイアス", "P90被覆率"],
      modelRows,
      {
        numericColumns: [1, 2, 3, 4, 5],
        highlight: (idx) => modelResult.modelMetrics[idx].id === "demand_risk",
      },
    ));

    // 6. Absenteeism Empirical Bayes table
    const absVal = modelResult.absentValidation;
    byId("absent-note").textContent =
      `検証期間の全体欠勤率：実績 ${formatLib.percentFixed(absVal.observedRate, 2)} / 予測 ${formatLib.percentFixed(absVal.predictedRate, 2)}（MAE ${formatLib.fixed(absVal.maeWorkersPerShift, 2)}人/シフト）。`;
    const absRows = modelResult.absenteeism.table.map((entry) => [
      entry.shiftLabel,
      entry.bucketLabel,
      `${entry.sampleShifts}シフト`,
      formatLib.percentFixed(entry.observedRate, 2),
      formatLib.percentFixed(entry.estimatedRate, 2),
    ]);
    byId("absent-table").replaceChildren(tableLib.createTable(
      ["シフト", "リスク区分", "学習サンプル", "観測欠勤率", "経験ベイズ推定値"],
      absRows,
      { numericColumns: [2, 3, 4] },
    ));

    // 7. Sensitivity & Ledger table
    const sensRows = sensitivity.map((s) => [
      `${s.id} ${s.label}`,
      `${s.low} 〜 ${s.high} (${s.unit})`,
      String(s.currentValue),
      `${s.currentRegular}人 / ${s.currentReserve}人`,
      `${s.minReserve} 〜 ${s.maxReserve}人`,
      s.breakpoint === null ? "範囲内で方針変化なし" : `${formatLib.fixed(s.breakpoint, s.unit === "ratio" ? 3 : 0)} ${s.unit}`,
    ]);
    byId("sensitivity-table").replaceChildren(tableLib.createTable(
      ["台帳項目", "想定範囲 [少〜多]", "現在値", "通常日合計 (固定/予備)", "予備範囲", "方針が切り替わる境目"],
      sensRows,
      { numericColumns: [2] },
    ));

    const ledgerRows = (ledgerData?.entries ?? []).map((e) => [e.id, e.kind, e.status, e.statement]);
    byId("ledger-table").replaceChildren(tableLib.createTable(
      ["ID", "種別", "状態", "内容"],
      ledgerRows,
    ));

    // 8. CSV preview
    const split = modelResult.split;
    byId("csv-meta-note").textContent =
      `全 ${state.dataset.rows.length}シフト（${split.trainDates[0]} 〜 ${split.valDates[split.valDates.length - 1]}）｜` +
      `学習 ${split.trainDates.length}日（${split.train.length}行） / 検証 ${split.valDates.length}日（${split.validation.length}行）` +
      (state.dataset.requiredHoursReconstructed ? " ※required_hours欠損行をline_stop_minutesから復元" : "");

    const previewRows = modelResult.validationRows.slice(0, 12).map((r) => [
      r.date,
      dataLib.SHIFT_META[r.shift].shortLabel,
      String(r.planned_units),
      String(r.changeovers),
      `${r.temp_c}℃`,
      r.rush_flag ? "繁忙" : r.is_holiday ? "休日" : "通常",
      `${r.scheduled_headcount} (欠${r.absent_count})`,
      `${formatLib.fixed(r.required_hours, 1)}h`,
      `${formatLib.fixed(r.predP50, 1)}h`,
      `${formatLib.fixed(r.predP90, 1)}h`,
      r.shortage_flag ? "不足有" : "充足",
    ]);
    byId("csv-preview-table").replaceChildren(tableLib.createTable(
      ["日付", "シフト", "計画台数", "段替", "気温", "区分", "実績人員", "実績必要", "予測P50", "予測P90", "履歴状態"],
      previewRows,
      { numericColumns: [2, 3, 4, 7, 8, 9] },
    ));

    drawCharts();
  }

  function drawCharts() {
    if (!state.lastResult) return;
    const { modelResult, backtest } = state.lastResult;
    const optimal = backtest.policies.find((p) => p.id === "optimal_with_reserve");
    chartsLib.drawForecastChart(
      byId("forecast-chart"),
      modelResult.validationRows,
      state.shiftFilter,
      optimal.shiftDetails,
      state.params.lineCount,
    );
    chartsLib.drawPolicyCostChart(byId("policy-chart"), backtest.policies);
  }

  function recompute(statusMessage = null) {
    try {
      const { validationDays, params } = readValidatedInputs();
      state.validationDays = validationDays;
      state.params = params;

      const modelResult = modelLib.evaluateModels(state.dataset.rows, { validationDays });
      const scheduleObj = optLib.optimizeSchedule(modelResult, params);
      const backtest = optLib.backtestPolicies(modelResult, scheduleObj, params);
      const sensitivity = optLib.computeSensitivity(modelResult, params, ledgerData?.estimates);

      state.lastResult = { modelResult, scheduleObj, backtest, sensitivity };
      renderResults(state.lastResult);

      formatLib.showError("error-banner", null);
      const status = statusMessage ??
        `${state.dataset.preset.label}：学習 ${modelResult.split.trainDates.length}日・検証 ${modelResult.split.valDates.length}日・${params.lineCount}ラインで最適化しました。`;
      byId("status-banner").textContent = status;
    } catch (error) {
      formatLib.showError("error-banner", error);
    }
  }

  function loadPreset(presetId) {
    state.presetId = presetId;
    state.dataset = dataLib.generateDataset(presetId);
    const preset = state.dataset.preset;
    state.validationDays = preset.validationDays;
    state.params = optLib.defaultParams({
      lineCount: Number(byId("line-count").value) || 3,
      maxOvertimeHours: preset.defaultMaxOvertime,
    });
    applyParamsToInputs(state.params, state.validationDays);
    byId("dataset-subtitle").textContent = preset.description;
    recompute();
  }

  function bindEvents() {
    byId("preset-select").addEventListener("change", (event) => {
      loadPreset(event.target.value);
    });

    byId("shift-filter").addEventListener("change", (event) => {
      state.shiftFilter = event.target.value;
      drawCharts();
    });

    for (const id of ["line-count", "val-days", "hourly-wage", "stop-penalty", "reserve-credit", "reserve-eff", "max-overtime", "target-sla", "base-absent"]) {
      byId(id).addEventListener("change", () => recompute());
    }

    byId("reset-defaults").addEventListener("click", () => {
      state.shiftFilter = "all";
      byId("shift-filter").value = "all";
      byId("line-count").value = "3";
      byId("preset-select").value = "standard";
      loadPreset("standard");
    });

    byId("load-csv").addEventListener("click", () => {
      byId("csv-file").value = "";
      byId("csv-file").click();
    });

    byId("csv-file").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = dataLib.parseCsvText(text);
        state.dataset = parsed;
        state.presetId = "custom";
        byId("dataset-subtitle").textContent = `${file.name}（${parsed.rows.length}シフト行）を読み込みました。`;
        state.validationDays = parsed.preset.validationDays;
        byId("val-days").value = String(state.validationDays);
        recompute(`${file.name}（${parsed.rows.length}行）を読み込み、再学習・検証しました。`);
      } catch (error) {
        formatLib.showError("error-banner", error);
      }
    });

    byId("download-csv").addEventListener("click", () => {
      if (!state.dataset) return;
      domLib.download("factory-staffing-history.csv", dataLib.rowsToCsv(state.dataset.rows), {
        type: "text/csv;charset=utf-8",
      });
    });

    byId("download-json").addEventListener("click", () => {
      if (!state.lastResult) return;
      const { modelResult, scheduleObj, backtest, sensitivity } = state.lastResult;
      domLib.downloadJson("factory-staffing-plan.json", {
        schemaVersion: "kakudo.factory-staffing.v1",
        presetId: state.presetId,
        params: state.params,
        split: {
          trainDays: modelResult.split.trainDates.length,
          validationDays: modelResult.split.valDates.length,
          trainRange: [modelResult.split.trainDates[0], modelResult.split.trainDates[modelResult.split.trainDates.length - 1]],
          validationRange: [modelResult.split.valDates[0], modelResult.split.valDates[modelResult.split.valDates.length - 1]],
        },
        modelMetrics: modelResult.modelMetrics,
        schedule: scheduleObj.scheduleRows.map((row) => ({
          shift: row.shift,
          regime: row.regime,
          regularPerLine: row.optimal.regularPerLine,
          regularTotal: row.optimal.regularTotal,
          reservePoolTotal: row.optimal.reservePoolTotal,
          serviceLevel: row.optimal.serviceLevel,
          expectedTotalCost: row.optimal.totalCost,
        })),
        backtestPolicies: backtest.policies.map(({ shiftDetails, ...summary }) => summary),
        poolingSummary: backtest.poolingSummary,
        sensitivity,
      });
    });

    const observer = chartLib.observeResize(() => drawCharts());
    observer.observe(byId("forecast-chart").parentElement);
    observer.observe(byId("policy-chart").parentElement);
  }

  populatePresets();
  bindEvents();
  loadPreset("standard");
})();
