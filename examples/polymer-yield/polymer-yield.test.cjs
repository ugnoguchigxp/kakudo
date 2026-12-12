"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const schema = require("../../src/kakudo/js/polymer/schema.js");
const materialBalance = require("../../src/kakudo/js/polymer/material-balance.js");
const batchOpt = require("../../src/kakudo/js/polymer/batch-optimizer.js");
const seqOpt = require("../../src/kakudo/js/polymer/sequence-optimizer.js");
const purgeAlloc = require("../../src/kakudo/js/polymer/purge-allocator.js");
const recycling = require("../../src/kakudo/js/polymer/recycling-blend.js");
const spoolAlloc = require("../../src/kakudo/js/polymer/spool-allocator.js");
const planner = require("../../src/kakudo/js/polymer/planner.js");
const calibration = require("../../src/kakudo/js/polymer/calibration.js");
const scenarios = require("./scenarios.js");

test("1 & 2 & 3 & 4. 材料収支: 質量保存・非負・内部循環非二重計上・余剰在庫非廃棄", () => {
  const res = materialBalance.computeMaterialBalance({
    virginAllocatedG: 2000,
    externalRecycledAllocatedG: 300,
    goodPartsG: 600,
    goodPartsCount: 20,
    defectPartsG: 40,
    supportG: 100,
    purgeDischargedG: 120,
    purgeRedirectedToInfillG: 30,
    towerBrimRaftG: 25,
    equipmentResidueG: 15,
    nonRecyclablePurgeG: 20,
    collectionRate: 0.8,
    shredSortLossRate: 0.08,
    filamentYieldRate: 0.88,
    internalRecycledReusedG: 120,
  });

  // 質量保存誤差ゼロ
  assert.ok(res.massConserved);
  assert.ok(res.conservationErrorG < 1e-6);
  assert.ok(res.processBalanceErrorG < 1e-6);
  assert.ok(res.scrapBalanceErrorG < 1e-6);

  // 負値なし
  for (const val of [
    res.virginConsumedG,
    res.externalRecycledConsumedG,
    res.internalRecycledReusedG,
    res.usableSurplusG,
    res.finalDisposalG,
    res.reprocessingLossG,
  ]) {
    assert.ok(val >= 0);
  }

  // 内部循環の非二重計上: totalExternalConsumedG = virginConsumedG + externalRecycledConsumedG (internalRecycledReusedGを含まない)
  assert.ok(Math.abs(res.kpis.totalMaterialInputG.value - (res.virginConsumedG + res.externalRecycledConsumedG)) < 1e-6);
  assert.ok(res.grossProcessExtrudedG > res.kpis.totalMaterialInputG.value);

  // 余剰在庫の増加だけで最終廃棄量・廃棄率が増えないこと
  const extraStock = materialBalance.computeMaterialBalance({
    virginAllocatedG: 10000,
    externalRecycledAllocatedG: 300,
    goodPartsG: 600,
    goodPartsCount: 20,
    defectPartsG: 40,
    supportG: 100,
    purgeDischargedG: 120,
    towerBrimRaftG: 25,
    equipmentResidueG: 15,
    nonRecyclablePurgeG: 20,
    collectionRate: 0.8,
    shredSortLossRate: 0.08,
    filamentYieldRate: 0.88,
    internalRecycledReusedG: 120,
  });
  assert.ok(Math.abs(extraStock.finalDisposalG - res.finalDisposalG) < 1e-6);
  assert.ok(Math.abs(extraStock.kpis.wasteRate.value - res.kpis.wasteRate.value) < 1e-9);
  assert.ok(extraStock.usableSurplusG > res.usableSurplusG + 7900);
});

test("5. バッチサイズ初期条件: 1/5/10/20個で 1900/940/820/760g が厳密一致する", () => {
  const params = {
    modelMode: "simple",
    partWeightG: 30,
    supportPerPartG: 5,
    purgePerBatchG: 60,
    requiredGoodQty: 20,
    maxPlateCapacity: 20,
  };
  assert.equal(batchOpt.deterministicBatchResin(params, 1).totalResinG, 1900);
  assert.equal(batchOpt.deterministicBatchResin(params, 5).totalResinG, 940);
  assert.equal(batchOpt.deterministicBatchResin(params, 10).totalResinG, 820);
  assert.equal(batchOpt.deterministicBatchResin(params, 20).totalResinG, 760);
});

test("6 & 7. 小規模順序問題: 全探索とHeld-Karpが一致し、非対称切替コスト・開始終了状態が適用される", () => {
  const matrices = seqOpt.createDefaultChangeoverMatrices({ blackToWhiteG: 105, whiteToBlackG: 18 });
  // 非対称性の確認
  assert.ok(matrices.purgeG["PLA:black"]["PLA:white"] > matrices.purgeG["PLA:white"]["PLA:black"] * 3);

  const jobs = [
    { id: "A", stateKey: "PLA:black", durationMin: 60 },
    { id: "B", stateKey: "PLA:white", durationMin: 60 },
    { id: "C", stateKey: "PLA:red", durationMin: 60 },
    { id: "D", stateKey: "PLA:blue", durationMin: 60 },
    { id: "E", stateKey: "PLA:yellow", durationMin: 60 },
  ];

  const bf = seqOpt.solveBruteForce(jobs, matrices, { initialState: "PLA:white", endState: "PLA:black" });
  const hk = seqOpt.solveHeldKarp(jobs, matrices, { initialState: "PLA:white", endState: "PLA:black" });

  assert.equal(bf.feasible, true);
  assert.equal(hk.feasible, true);
  assert.ok(Math.abs(bf.totalPurgeG - hk.totalPurgeG) < 1e-6);

  // 開始が白、終了が黒のため、明→暗の順に並べて終了切替コストを最小化できていること
  const comp = seqOpt.compareSequenceStrategies(jobs, matrices, { initialState: "PLA:white", endState: "PLA:black" });
  assert.ok(comp.byId.matrix_optimal.totalPurgeG <= comp.byId.fifo.totalPurgeG);
});

test("8. 多色製品内の層別切替: Z積層順序を崩さず実行可能な順序のみ提案する", () => {
  const matrices = seqOpt.createDefaultChangeoverMatrices();
  const sc = scenarios.buildScenario("batch-multicolor");
  const res = seqOpt.analyzeMultiColorLayers(sc.multiColorProduct, 10, matrices);

  assert.equal(res.validZOrder, true);
  res.optimizedLayerPlan.forEach((lp, idx) => {
    assert.equal(lp.layerIndex, sc.multiColorProduct.layerSequence[idx].z);
    assert.deepEqual([...lp.optimizedOrder].sort(), [...lp.originalOrder].sort());
  });
  assert.ok(res.optimizedPurgePerPartG < res.naivePurgePerPartG);
});

test("9 & 10. パージ転用: 受入容量超過・異種混合・不要品削減計上を禁止する", () => {
  const purgeEvents = [
    { id: "P1", resin: "PLA", color: "black", availablePurgeG: 250, safetyVerified: true, expectedRetentionPct: 92 },
    { id: "P2", resin: "ABS", color: "red", availablePurgeG: 100, safetyVerified: true, expectedRetentionPct: 92 },
  ];
  const targets = [
    {
      id: "T_PLA",
      name: "既存PLA部品",
      resin: "PLA",
      color: "black",
      demandQty: 10,
      infillCapacityPerPartG: 12, // 最大 120g
      supportsFlushIntoInfill: true,
      allowDarkInfill: true,
    },
    {
      id: "T_PETG",
      name: "異種PETG部品",
      resin: "PETG",
      color: "white",
      demandQty: 20,
      infillCapacityPerPartG: 20,
      supportsFlushIntoInfill: true,
    },
    {
      id: "T_DUMMY",
      name: "ダミーブロック",
      resin: "PLA",
      color: "black",
      demandQty: 0,
      isDummyPurgeObject: true,
      requestedDummyG: 150,
      infillCapacityPerPartG: 50,
      supportsFlushIntoInfill: true,
    },
  ];

  const out = purgeAlloc.allocatePurgeMinCostFlow(purgeEvents, targets);
  // T_PLA の容量 120g を超えない
  assert.ok(out.virginReductionG <= 120 + 1e-6);
  assert.equal(out.virginReductionG, 120);
  // 異種PETG と ダミーブロックには 0g
  const petgSummary = out.targetSummary.find((t) => t.id === "T_PETG");
  const dummySummary = out.targetSummary.find((t) => t.id === "T_DUMMY");
  assert.equal(petgSummary.assignedG, 0);
  assert.equal(dummySummary.assignedG, 0);
  assert.ok(out.blockedWasteTransferG > 0);
});

test("11 & 12 & 14. 確率的バッチ失敗: 交換可能モデル・停止時刻消費・シード再現性・品質整合", () => {
  const baseParams = {
    modelMode: "advanced",
    partWeightG: 30,
    supportPerPartG: 5,
    purgePerBatchG: 60,
    requiredGoodQty: 20,
    maxPlateCapacity: 20,
    baseBatchFailProb: 0.05,
    basePartFailProb: 0.015,
    couplingRiskPerPart: 0.035,
    mcTrials: 120,
    seed: 98765,
  };

  // 同一シード再現性
  const r1 = batchOpt.simulateBatchMonteCarlo(baseParams, 10, { failureModelId: "part_coupled" });
  const r2 = batchOpt.simulateBatchMonteCarlo(baseParams, 10, { failureModelId: "part_coupled" });
  assert.equal(r1.expectedTotalResinG, r2.expectedTotalResinG);
  assert.equal(r1.catastrophicLossG, r2.catastrophicLossG);

  // 一定失敗率モデルではバッチが増えても名目失敗率が上昇しない
  const c1 = batchOpt.simulateBatchMonteCarlo(baseParams, 1, { failureModelId: "constant" });
  const c20 = batchOpt.simulateBatchMonteCarlo(baseParams, 20, { failureModelId: "constant" });
  assert.equal(c1.nominalBatchFailureProb, c20.nominalBatchFailureProb);

  // 失敗が発生した試行では不良樹脂消費 > 0 かつ全成功決定論より期待消費が多い
  assert.ok(r1.expectedTotalResinG >= r1.deterministic.totalResinG);
  assert.ok(r1.expectedBreakdown.defectG > 0);
});

test("13. フィラメントスプール制約: 残量不足および途中交換不可機種の制約を遵守する", () => {
  const printers = [
    { id: "P_NO_SWAP", name: "単色機", canMidSwap: false },
    { id: "P_SWAP", name: "AMS機", canMidSwap: true },
  ];
  const spools = [
    { id: "S1", resin: "PLA", color: "white", remainingG: 120, costPerKg: 2800 },
    { id: "S2", resin: "PLA", color: "white", remainingG: 120, costPerKg: 2800 },
  ];

  // 単一スプール 120g しかないのに 180g ジョブを途中交換不可機へ割当 → 不可
  const failRes = spoolAlloc.allocateSpools(
    [{ id: "J1", resin: "PLA", color: "white", printerId: "P_NO_SWAP", requiredG: 180 }],
    spools,
    printers
  );
  assert.equal(failRes.feasible, false);
  assert.equal(failRes.unfulfilled.length, 1);

  // 途中交換可機へ割当 → パージ追加 (14g) 込みで 180 + 14 = 194g <= 240g のため成功
  const okRes = spoolAlloc.allocateSpools(
    [{ id: "J1", resin: "PLA", color: "white", printerId: "P_SWAP", requiredG: 180 }],
    spools,
    printers,
    { swapPurgeG: 14 }
  );
  assert.equal(okRes.feasible, true);
  assert.equal(okRes.totalSwapCount, 1);
  assert.equal(okRes.totalSwapPurgeG, 14);
});

test("14 & 15. 再生材品質制約と無限再利用禁止・納期実行不能判定", () => {
  // 最大再生世代超過時は再生不可
  const degOver = recycling.degradedProperties("PLA", 4, { maxRecycleGen: 3 });
  assert.equal(degOver.usable, false);

  const products = [
    { id: "MED", name: "医療部品", resin: "PLA", totalMassG: 300, allowRecycled: false, qualityRequirements: {} },
    { id: "BOX", name: "一般筐体", resin: "PLA", totalMassG: 400, allowRecycled: true, qualityRequirements: { minImpactKJm2: 14.5 } },
  ];
  const opt = recycling.optimizeRecycledBlend(products, 500, { blendPropertyModel: "piecewise", recycledGeneration: 2 });
  const med = opt.products.find((p) => p.id === "MED");
  const box = opt.products.find((p) => p.id === "BOX");
  assert.equal(med.assignedRatio, 0);
  assert.ok(box.assignedRatio < 1.0);
  assert.ok(box.properties.impactKJm2 >= 14.49);

  // 厳しすぎる納期制約の拒否検出
  const matrices = seqOpt.createDefaultChangeoverMatrices();
  const tightJobs = [
    { id: "J1", stateKey: "PLA:white", durationMin: 200, dueMin: 50 },
    { id: "J2", stateKey: "PLA:black", durationMin: 200, dueMin: 100 },
  ];
  const infeasibleSeq = seqOpt.solveHeldKarp(tightJobs, matrices, { enforceDeadlines: true });
  assert.equal(infeasibleSeq.feasible, false);
  assert.ok(infeasibleSeq.infeasibleReason.length > 0);
});

test("15 & 16. 実測データCSV/JSON校正および8プリセットすべての数理検証", () => {
  const csv = [
    "printerModel,slicerVersion,resin,color,partWeightG,supportWeightG,slicerSupportG,purgeWeightG,slicerPurgeG,estimatedTimeMin,actualTimeMin,beforeWeightG,afterWeightG,totalCount,goodCount,defectCount",
    "CoreXY-A,Orca 2.2,PLA,white,30,6.5,5.0,90,60,200,240,1000,720,4,3,1",
  ].join("\n");
  const parsed = calibration.parseMeasurementsCSV(csv);
  assert.equal(parsed.length, 1);

  const sc = scenarios.buildScenario("batch-multicolor");
  const cal = calibration.calibrateFromMeasurements(sc, parsed);
  assert.ok(cal.purgeBiasRatio > 1.4);
  assert.ok(cal.reassessmentTargets.some((t) => t.estimateId === "E-003"));

  // 8プリセットすべての質量保存・公平需要数量維持・意図挙動確認
  const results = {};
  for (const preset of scenarios.PRESETS) {
    const pSc = scenarios.buildScenario(preset.id);
    const activeSc = pSc.autoApplyCalibration
      ? calibration.calibrateFromMeasurements(pSc, pSc.sampleMeasurements).calibratedScenario
      : pSc;
    const comp = planner.runMultiObjectiveComparison(activeSc, "balanced");
    assert.ok(comp.selected.balance.massConserved, `${preset.id} 質量保存エラー`);
    assert.equal(
      comp.selected.metrics.goodPartsCount,
      comp.baseline.metrics.goodPartsCount,
      `${preset.id} 同一需要数量比較違反`
    );
    results[preset.id] = comp;
  }

  // Preset 2: 高失敗率時は最適バッチが最大収容(20)より小さくなる
  assert.ok(results["failure-risk-batch"].batchCurve.optima.byCost < 20);
  // Preset 3: 色順序最適化でパージ削減
  assert.ok(
    results["color-sequence"].selected.sequenceComparison.byId.matrix_optimal.totalPurgeG <
      results["color-sequence"].selected.sequenceComparison.byId.fifo.totalPurgeG
  );
  // Preset 4: パージ充填転用による新品削減
  assert.ok(results["purge-infill"].selected.purgeResult.virginReductionG > 0);
  // Preset 5: 残存スプール消化
  assert.ok(results["spool-remnants"].selected.spoolResult.lowRemnantSpoolsCleared > 0);
});

test("バッチ停止と完走後の個別不良を別の分母・事前率で校正する", () => {
  const scenario = scenarios.buildScenario("batch-multicolor");
  const sample = { printerModel: "CoreXY-A", resin: "PLA", plannedCount: 10 };
  const completed = { ...sample, batchId: "B-2", batchStatus: "completed", inspectedCount: 10, defectCount: 0 };
  const stopped = { ...sample, batchId: "B-1", batchStatus: "stopped", inspectedCount: 4, defectCount: 4 };
  const uneven = calibration.calibrateFromMeasurements(scenario, [stopped, completed, { ...completed }]);
  const defectsOnly = calibration.calibrateFromMeasurements(scenario, [
    { ...completed, defectCount: 5 }, { ...completed, batchId: "B-1", defectCount: 5 },
  ]);
  const [stopProfile] = uneven.profiles;
  const [defectProfile] = defectsOnly.profiles;
  assert.equal(uneven.recordCount, 2);
  assert.deepEqual([stopProfile.batchStops.events, stopProfile.batchStops.trials], [1, 2]);
  assert.deepEqual([stopProfile.partDefects.events, stopProfile.partDefects.trials], [0, 10]);
  assert.deepEqual([defectProfile.batchStops.events, defectProfile.batchStops.trials], [0, 2]);
  assert.deepEqual([defectProfile.partDefects.events, defectProfile.partDefects.trials], [10, 20]);
  assert.ok(stopProfile.batchStops.posterior > defectProfile.batchStops.posterior);
  assert.ok(stopProfile.partDefects.posterior < defectProfile.partDefects.posterior);
  assert.equal(stopProfile.batchStops.prior, scenario.batchParams.baseBatchFailProb);
  assert.equal(stopProfile.partDefects.prior, scenario.batchParams.basePartFailProb);
  assert.equal(stopProfile.batchStops.posterior, (50 * stopProfile.batchStops.prior + 1) / 52);
  assert.equal(stopProfile.partDefects.posterior, 50 * stopProfile.partDefects.prior / 60);
  assert.equal(defectProfile.batchStops.posterior, 50 * defectProfile.batchStops.prior / 52);
  assert.equal(defectProfile.partDefects.posterior, (50 * defectProfile.partDefects.prior + 10) / 70);
  assert.ok(uneven.reassessmentTargets.some((target) => target.estimateId === "E-004" && target.reason.includes("バッチ停止率")));
  assert.ok(defectsOnly.reassessmentTargets.some((target) => target.estimateId === "E-023" && target.reason.includes("個別不良率")));
  const params = { ...uneven.calibratedScenario.batchParams, printerModel: "CoreXY-A", resin: "PLA" };
  const evaluate = (p, n) => batchOpt.simulateBatchMonteCarlo(p, n, { trials: 20 });
  const calibrated = evaluate(params, 10);
  assert.equal(calibrated.nominalBatchFailureProb, stopProfile.batchStops.posterior);
  assert.equal(calibrated.nominalPartFailureProb, stopProfile.partDefects.posterior);
  for (const [context, count] of [[{ ...params, printerModel: "CoreXY-B" }, 10], [{ ...params, resin: "PETG" }, 10], [params, 8]]) {
    const base = { ...context, calibrationProfiles: undefined };
    assert.deepEqual(evaluate(context, count), evaluate(base, count));
  }
});

test("旧ログの重量と時間を保持し、結果不明・欠測から失敗率や測定値を補わない", () => {
  const scenario = scenarios.buildScenario("batch-multicolor");
  const csv = [
    "\uFEFFid,printerModel,resin,totalCount,goodCount,defectCount,stopTimeMin,slicerPurgeG,purgeWeightG,estimatedTimeMin,actualTimeMin,date,measurementConditions",
    'LEGACY,CoreXY-A,PLA,10,10,2,45,20,30,100,120,2026-12-06,"23C, 校正済天秤"',
  ].join("\r\n");
  const [log] = calibration.parseMeasurementsCSV(csv);
  assert.equal(log.batchStatus, "unknown");
  assert.equal(log.plannedCount, 10);
  assert.equal(log.inspectedCount, null);
  assert.equal(log.measuredOn, "2026-12-06");
  assert.equal(log.measurementConditions, "23C, 校正済天秤");
  const { profiles: [profile], comparisons } = calibration.calibrateFromMeasurements(scenario, [log, {
    printerModel: "CoreXY-A", resin: "PLA", plannedCount: 10, purgeWeightG: 60,
  }]);
  assert.equal(profile.batchStops.posterior, null);
  assert.equal(profile.partDefects.posterior, null);
  assert.deepEqual(profile.purge, { ratio: 1.5, count: 1 });
  assert.deepEqual(profile.time, { ratio: 1.2, count: 1 });
  assert.deepEqual(profile.support, { ratio: 1, count: 0 });
  assert.deepEqual(comparisons, []);

  const partial = { batchId: "NO-INSPECTION", printerModel: "CoreXY-A", resin: "PLA", plannedCount: 10, batchStatus: "completed" };
  const parsed = calibration.parseMeasurementsJSON(JSON.stringify({ records: [partial] }));
  const [withoutInspection] = calibration.calibrateFromMeasurements(scenario, parsed).profiles;
  assert.equal(withoutInspection.batchStops.trials, 1);
  assert.equal(withoutInspection.partDefects.trials, 0);
  assert.throws(() => calibration.parseMeasurementsJSON(JSON.stringify([partial, { ...partial, batchStatus: "stopped" }])), /記録 2 件目.*重複/);
  assert.throws(() => calibration.parseMeasurementsJSON(JSON.stringify([{ ...partial, inspectedCount: 3, defectCount: 4 }])), /検査個数・良品数・不良数/);
});

test("統合計画は割当先の機種・樹脂・実際のバッチ個数で重量と造形時間を校正する", () => {
  const scenario = scenarios.buildScenario("batch-multicolor");
  const measurement = {
    batchId: "M-1", printerModel: "CoreXY-A", resin: "PLA", plannedCount: 10,
    supportWeightG: 10, slicerSupportG: 5, purgeWeightG: 30, slicerPurgeG: 20, estimatedTimeMin: 100, actualTimeMin: 200,
  };
  function evaluate(printerId, calibrated) {
    const job = {
      ...scenario.jobs[0], demandQty: 18, supportPerPartG: 5, batchPurgeG: 20, allowedPrinters: [printerId],
    };
    const input = { ...scenario, jobs: [job] };
    const working = calibrated ? calibration.calibrateFromMeasurements(input, [measurement]).calibratedScenario : input;
    return planner.evaluateIntegratedPlan(working, { batchSize: 10, enablePurgeReuse: false });
  }
  const before = evaluate("P1", false);
  const after = evaluate("P1", true);
  assert.ok(after.balance.massConserved);
  assert.equal(after.balance.supportG - before.balance.supportG, 50);
  const [beforeTask] = before.printerSchedule.find(({ printerId }) => printerId === "P1").tasks;
  const [afterTask] = after.printerSchedule.find(({ printerId }) => printerId === "P1").tasks;
  assert.equal(afterTask.purgeG - beforeTask.purgeG, 10);
  assert.ok(Math.abs((afterTask.endMin - afterTask.setupMin) / (beforeTask.endMin - beforeTask.setupMin) - 28 / 18) < 0.001);
  assert.ok(after.spoolResult.assignments[0].requiredG > before.spoolResult.assignments[0].requiredG);
  assert.deepEqual(evaluate("P2", true).metrics, evaluate("P2", false).metrics);
});
