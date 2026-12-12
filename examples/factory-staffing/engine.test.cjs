"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");

const ledgerData = require("./ledger-data.js");
const dataLib = require("./data.js");
const modelLib = require("../../src/kakudo/js/staffing/model.js");
const optLib = require("./optimizer.js");

test("180日×3シフトの生成データが同梱サンプルCSVと一致する", () => {
  const ds = dataLib.generateDataset("standard");
  assert.equal(ds.rows.length, 540);
  const sampleCsv = readFileSync(join(__dirname, "sample-staffing-history.csv"), "utf8");
  assert.equal(dataLib.rowsToCsv(ds.rows), sampleCsv);
});

test("CSV往復変換と欠損required_hours復元・不正CSVの行番号エラーを検証する", () => {
  const ds = dataLib.generateDataset("standard");
  const csvText = dataLib.rowsToCsv(ds.rows);
  const parsed = dataLib.parseCsvText(csvText);
  assert.equal(parsed.rows.length, 540);
  assert.equal(parsed.requiredHoursReconstructed, false);
  assert.deepEqual(parsed.rows[0], ds.rows[0]);

  // Drop required_hours column and ensure reconstruction works
  const lines = csvText.trimEnd().split("\n");
  const header = lines[0].split(",");
  const reqIdx = header.indexOf("required_hours");
  const withoutReq = lines
    .map((line) => line.split(",").filter((_, i) => i !== reqIdx).join(","))
    .join("\n");
  const reconstructed = dataLib.parseCsvText(withoutReq);
  assert.equal(reconstructed.rows.length, 540);
  assert.equal(reconstructed.requiredHoursReconstructed, true);

  // Malformed rows produce row-numbered Japanese errors
  const badShiftLines = [...lines];
  badShiftLines[2] = badShiftLines[2].replace(",late,", ",midnight,");
  assert.throws(
    () => dataLib.parseCsvText(badShiftLines.join("\n")),
    /CSV 3行目: shiftは early \/ late \/ night/,
  );

  const badAbsentLines = [...lines];
  const cols = badAbsentLines[1].split(",");
  cols[header.indexOf("absent_count")] = "99";
  badAbsentLines[1] = cols.join(",");
  assert.throws(
    () => dataLib.parseCsvText(badAbsentLines.join("\n")),
    /CSV 2行目: absent_count（99）が scheduled_headcount/,
  );

  assert.throws(
    () => dataLib.parseCsvText(lines.slice(0, 60).join("\n")),
    /35日以上のデータが必要です/,
  );
});

test("厳密な時系列分離：検証期間の目的変数改変が学習係数・最適配置に影響しない", () => {
  const ds = dataLib.generateDataset("standard");
  const mutatedRows = ds.rows.map((r) => ({ ...r }));
  const sortedDates = Array.from(new Set(mutatedRows.map((r) => r.date))).sort();
  const valDateSet = new Set(sortedDates.slice(-30));
  for (const row of mutatedRows) {
    if (valDateSet.has(row.date)) {
      row.required_hours = row.required_hours * 1.9 + 40;
      row.completed_hours = row.completed_hours * 0.5;
      row.absent_count = row.scheduled_headcount;
    }
  }

  const baseModel = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
  const mutatedModel = modelLib.evaluateModels(mutatedRows, { validationDays: 30 });

  assert.deepEqual(mutatedModel.betaDemand, baseModel.betaDemand);
  assert.deepEqual(mutatedModel.betaUncensored, baseModel.betaUncensored);
  assert.deepEqual(mutatedModel.residualStatsByShift, baseModel.residualStatsByShift);
  assert.deepEqual(mutatedModel.absenteeism.ratesByKey, baseModel.absenteeism.ratesByKey);

  const params = optLib.defaultParams();
  const baseSched = optLib.optimizeSchedule(baseModel, params);
  const mutatedSched = optLib.optimizeSchedule(mutatedModel, params);
  assert.deepEqual(
    mutatedSched.scheduleRows.map((r) => [r.key, r.optimal.regularPerLine, r.optimal.reservePoolTotal]),
    baseSched.scheduleRows.map((r) => [r.key, r.optimal.regularPerLine, r.optimal.reservePoolTotal]),
  );
});

test("要因回帰モデルが同曜日平均より高精度で、未補正モデルの打ち切り過小バイアスを回避する", () => {
  for (const presetId of ["standard", "peak_surge"]) {
    const ds = dataLib.generateDataset(presetId);
    const res = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
    const naive = res.modelMetrics.find((m) => m.id === "seasonal_naive");
    const uncensored = res.modelMetrics.find((m) => m.id === "uncensored_completed");
    const demand = res.modelMetrics.find((m) => m.id === "demand_risk");

    assert.ok(demand.wape < naive.wape, `${presetId}: demand WAPE ${demand.wape} < naive ${naive.wape}`);
    assert.ok(demand.mae < naive.mae, `${presetId}: demand MAE ${demand.mae} < naive ${naive.mae}`);
    assert.ok(uncensored.peakBias < -10, `${presetId}: uncensored peakBias ${uncensored.peakBias} < -10`);
    assert.ok(
      Math.abs(demand.peakBias) < Math.abs(uncensored.peakBias),
      `${presetId}: demand |peakBias| < uncensored |peakBias|`,
    );
    assert.ok(demand.p90Coverage >= 0.78 && demand.p90Coverage <= 0.99);
  }
});

test("最適化エンジンが整数探索格子上の厳密最適解を返す", () => {
  const ds = dataLib.generateDataset("standard");
  const res = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
  const params = optLib.defaultParams({ lineCount: 3 });

  for (const key of ["early|normal", "late|rush", "night|holiday"]) {
    const profile = res.bucketProfiles[key];
    const solved = optLib.optimizeBucket(profile, params);

    // Independent wider brute-force enumeration
    let bruteBest = null;
    for (let reg = 1; reg <= 28; reg++) {
      for (let reserve = 0; reserve <= 14; reserve++) {
        const cand = optLib.evaluatePlanBucket(profile, reg, reserve, params);
        const bestFeas = bruteBest && bruteBest.serviceLevel >= params.targetServiceLevel - 1e-9;
        const candFeas = cand.serviceLevel >= params.targetServiceLevel - 1e-9;
        if (!bruteBest || (candFeas && !bestFeas) || (candFeas === bestFeas && cand.totalCost < bruteBest.totalCost - 1e-6)) {
          bruteBest = cand;
        }
      }
    }
    assert.equal(solved.optimal.regularPerLine, bruteBest.regularPerLine);
    assert.equal(solved.optimal.reservePoolTotal, bruteBest.reservePoolTotal);
    assert.ok(Math.abs(solved.optimal.totalCost - bruteBest.totalCost) < 1e-6);
  }
});

test("複数ラインの予備人員プールにより単独ライン運用より総人数と総コストを削減できる", () => {
  for (const presetId of ["standard", "summer_heat", "overtime_strict"]) {
    const ds = dataLib.generateDataset(presetId);
    const res = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
    const params = optLib.defaultParams({ lineCount: 3, maxOvertimeHours: ds.preset.defaultMaxOvertime });
    const sched = optLib.optimizeSchedule(res, params);
    const bt = optLib.backtestPolicies(res, sched, params);

    assert.ok(bt.poolingSummary.reserveSavedPerDay > 0, `${presetId}: reserveSavedPerDay > 0`);
    assert.ok(bt.poolingSummary.costSavedPerDay > 0, `${presetId}: costSavedPerDay > 0`);
  }
});

test("非対称コスト感度分析と台帳範囲の整合性を検証する", () => {
  const ds = dataLib.generateDataset("summer_heat");
  const res = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
  const lowPenalty = optLib.defaultParams({ lineCount: 3, lineStopPenalty: 2000 });
  const highPenalty = optLib.defaultParams({ lineCount: 3, lineStopPenalty: 30000 });

  const solvedLow = optLib.optimizeBucket(res.bucketProfiles["late|normal"], lowPenalty);
  const solvedHigh = optLib.optimizeBucket(res.bucketProfiles["late|normal"], highPenalty);
  assert.ok(solvedHigh.optimal.totalHeadcount >= solvedLow.optimal.totalHeadcount);
  assert.ok(solvedHigh.optimal.serviceLevel >= solvedLow.optimal.serviceLevel - 1e-9);

  const sens = optLib.computeSensitivity(res, optLib.defaultParams(), ledgerData.estimates);
  assert.equal(sens.length, 3);
  for (const item of sens) {
    assert.ok(item.minReserve <= item.currentReserve && item.currentReserve <= item.maxReserve);
    assert.equal(item.low, ledgerData.estimates[item.id].low);
    assert.equal(item.high, ledgerData.estimates[item.id].high);
  }
});

test("検証期間バックテストで最適シフト＋予備人員計画が現行慣行・固定増員より低コストかつ高信頼である", () => {
  for (const presetId of ["standard", "summer_heat", "overtime_strict"]) {
    const ds = dataLib.generateDataset(presetId);
    const res = modelLib.evaluateModels(ds.rows, { validationDays: 30 });
    const params = optLib.defaultParams({ lineCount: 3, maxOvertimeHours: ds.preset.defaultMaxOvertime });
    const sched = optLib.optimizeSchedule(res, params);
    const bt = optLib.backtestPolicies(res, sched, params);

    const legacy = bt.policies.find((p) => p.id === "legacy_baseline");
    const point = bt.policies.find((p) => p.id === "point_forecast_only");
    const fixed = bt.policies.find((p) => p.id === "fixed_overstaff");
    const optimal = bt.policies.find((p) => p.id === "optimal_with_reserve");

    assert.ok(optimal.totalCost < legacy.totalCost, `${presetId}: optimal < legacy`);
    assert.ok(optimal.totalCost <= fixed.totalCost, `${presetId}: optimal <= fixed`);
    assert.ok(optimal.lineStopShifts <= point.lineStopShifts, `${presetId}: optimal stops <= point stops`);
    assert.ok(optimal.overtimeHours < point.overtimeHours, `${presetId}: optimal OT < point OT`);
  }
});
