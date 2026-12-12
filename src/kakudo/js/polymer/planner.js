(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.Kakudo.polymer.schema;
  const materialBalance = local ? require("./material-balance.js") : globalThis.Kakudo.polymer.materialBalance;
  const batchOpt = local ? require("./batch-optimizer.js") : globalThis.Kakudo.polymer.batchOptimizer;
  const seqOpt = local ? require("./sequence-optimizer.js") : globalThis.Kakudo.polymer.sequenceOptimizer;
  const purgeAlloc = local ? require("./purge-allocator.js") : globalThis.Kakudo.polymer.purgeAllocator;
  const recycling = local ? require("./recycling-blend.js") : globalThis.Kakudo.polymer.recyclingBlend;
  const spoolAlloc = local ? require("./spool-allocator.js") : globalThis.Kakudo.polymer.spoolAllocator;

  function batchFactors(params, quantity, capacity) {
    let purge = 0, support = 0, time = 0;
    for (const [count, runs] of [[capacity, Math.floor(quantity / capacity)], [quantity % capacity, Number(quantity % capacity > 0)]]) {
      if (!runs) continue;
      const profile = batchOpt.calibrationFor(params, count);
      purge += runs * (profile?.purge.ratio ?? 1);
      support += count * runs * (profile?.support.ratio ?? 1);
      time += count * runs * (profile?.time.ratio ?? 1);
    }
    return { purge: purge / Math.ceil(quantity / capacity), support: support / quantity, time: time / quantity };
  }

  /**
   * 複数プリンター・全最適化レバーを統合した総合生産計画評価。
   * すべての比較案で「同一の需要数量・品質条件」を維持し、未製造による見せかけの削減を禁止する。
   */
  function evaluateIntegratedPlan(scenario, config = {}) {
    const printers = scenario.printers || [];
    const jobs = scenario.jobs || [];
    const matrices = scenario.matrices || seqOpt.createDefaultChangeoverMatrices(scenario.matrixOverrides);

    const batchSize = Math.max(1, Math.round(config.batchSize ?? scenario.batchParams.batchSize ?? 1));
    const seqStrategy = config.seqStrategy ?? "matrix_optimal";
    const enablePurgeReuse = Boolean(config.enablePurgeReuse ?? true);
    const enableRecycledBlend = Boolean(config.enableRecycledBlend ?? true);
    const spoolStrategy = config.spoolStrategy ?? "remnant_first";

    const infeasibilityReasons = [];

    // 1. 製造順序（切替コストと時間）
    const seqComp = seqOpt.compareSequenceStrategies(jobs, matrices, {
      initialState: scenario.initialResinState,
      endState: scenario.endResinState,
      strictDeadlines: Boolean(config.strictDeadlines ?? false),
      deadlinePenaltyPerMin: Number(config.deadlinePenaltyPerMin ?? 3.5),
    });
    const chosenSeq = seqComp.byId[seqStrategy] || seqComp.byId.fifo;
    if (!chosenSeq.feasible && chosenSeq.infeasibleReason) {
      infeasibilityReasons.push(chosenSeq.infeasibleReason);
    }

    // 2. バッチサイズとモンテカルロ造形失敗シミュレーション（代表ジョブ・または工場集計）
    const batchEval = batchOpt.simulateBatchMonteCarlo(
      {
        ...scenario.batchParams,
        calibrationProfiles: undefined,
        printersCount: printers.length || 1,
        seed: scenario.seed ?? 20261205,
      },
      batchSize,
      { trials: scenario.mcTrials ?? 300 }
    );
    if (!batchEval.feasible) {
      infeasibilityReasons.push("指定された失敗率条件では必要良品数を完了できません。");
    }

    // 多色製品がある場合の層別パージ評価
    const multiColorEval = scenario.multiColorProduct
      ? seqOpt.analyzeMultiColorLayers(scenario.multiColorProduct, batchSize, matrices)
      : null;

    // 3. 複数プリンターへのタイムライン割当（順序維持・最早空き設備へ）
    const printerSchedule = printers.map((p) => ({
      printerId: p.id,
      printerName: p.name,
      printerModel: p.model,
      canMidSwap: p.canMidSwap,
      freeAtMin: 0,
      currentState: scenario.initialResinState || "PLA:white",
      tasks: [],
    }));

    const order = chosenSeq.order;
    let totalGoodQty = 0;
    let totalGoodG = 0;
    let totalSupportG = 0;
    let totalTowerBrimG = 0;
    let totalResidueG = 0;
    let totalJobPurgeG = 0;
    let totalDefectG = 0;
    let totalMachineMin = 0;
    let totalLaborMin = 0;
    let lateJobsCount = 0;
    let batchStopRisk = 0;
    let plannedBatches = 0;
    const purgeEvents = [];
    const { goodG: baselineGoodG, defectG: baselineDefectG } = batchEval.expectedBreakdown;
    const baselineLoss = baselineGoodG > 0 ? baselineDefectG / baselineGoodG : 0;
    const spoolJobs = jobs.map((job) => ({
      id: job.id,
      ...schema.parseStateKey(job.stateKey),
      printerId: printers[0]?.id,
      requiredG: job.demandQty * (Number(job.partWeightG) + Number(job.supportPerPartG ?? 0)) * (1 + baselineLoss),
    }));

    for (const jobIndex of order) {
      const job = jobs[jobIndex];
      const eligiblePrinters = printerSchedule.filter(
        (ps) => !job.allowedPrinters || job.allowedPrinters.includes(ps.printerId)
      );
      const targetPool = eligiblePrinters.length > 0 ? eligiblePrinters : printerSchedule;
      targetPool.sort((a, b) => a.freeAtMin - b.freeAtMin);
      const ps = targetPool[0];

      const tr = seqOpt.transitionCost(ps.currentState, job.stateKey, matrices);
      const qty = Math.max(1, Math.round(job.demandQty));
      const plateCap = Math.max(1, Math.min(batchSize, Math.round(job.maxPlateCapacity ?? scenario.batchParams.maxPlateCapacity ?? 20)));
      const batchesForJob = Math.ceil(qty / plateCap);
      const { resin, color } = schema.parseStateKey(job.stateKey);
      const params = {
        ...scenario.batchParams, printerModel: ps.printerModel, resin, requiredGoodQty: qty,
        printersCount: 1, seed: scenario.seed ?? 20261205,
      };
      const factors = batchFactors(params, qty, plateCap);
      const hasRiskCalibration = params.calibrationProfiles?.some((profile) =>
        profile.printerModel === params.printerModel && profile.resin === params.resin
        && profile.batchSize <= Math.min(plateCap, qty) && (profile.batchStops.trials || profile.partDefects.trials));
      const evaluation = hasRiskCalibration ? batchOpt.simulateBatchMonteCarlo(params, plateCap, { trials: scenario.mcTrials ?? 300 }) : batchEval;
      if (hasRiskCalibration && !evaluation.feasible) {
        infeasibilityReasons.push(`${job.name}は校正後の条件で必要良品数を完了できません。`);
      }
      const { goodG, defectG, batchFailures, batches } = evaluation.expectedBreakdown;
      const failMultiplier = goodG > 0 ? defectG / goodG : 0;
      const stopRate = hasRiskCalibration ? batchFailures / batches : batchEval.nominalBatchFailureProb;
      batchStopRisk += batchesForJob * stopRate;
      plannedBatches += batchesForJob;

      const jobGoodG = qty * Number(job.partWeightG);
      const jobSupportG = qty * Number(job.supportPerPartG ?? 0) * factors.support;
      const jobDefectG = jobGoodG * failMultiplier;
      const jobTowerBrimG = batchesForJob * Number(job.towerBrimPerBatchG ?? 6);
      const jobResidueG = batchesForJob * Number(scenario.batchParams.equipmentResiduePerBatchG ?? 4);
      const jobBatchPurgeG = batchesForJob * Number(job.batchPurgeG ?? 0) * factors.purge;
      const totalSwitchPurgeG = tr.purgeG + jobBatchPurgeG;
      const spoolJob = spoolJobs[jobIndex];
      spoolJob.printerId = ps.printerId;
      spoolJob.requiredG = job.demandQty * (Number(job.partWeightG) + Number(job.supportPerPartG ?? 0) * factors.support) * (1 + failMultiplier);

      // 多色製品の場合、層切替パージをバッチサイズで按分して反映
      const multiColorExtraPurgeG =
        job.isMultiColor && multiColorEval ? batchesForJob * multiColorEval.optimizedPurgeTotalBatchG * 0.25 : 0;

      const startMin = ps.freeAtMin;
      const setupAndSwitchMin = tr.timeMin + batchesForJob * 10;
      const printDurMin = Number(job.durationMin ?? qty * 30) * factors.time * (1 + failMultiplier * 0.5);
      const endMin = startMin + setupAndSwitchMin + printDurMin;

      const isLate = Number.isFinite(job.dueMin) && endMin > job.dueMin;
      if (isLate) lateJobsCount += 1;

      ps.tasks.push({
        jobId: job.id,
        name: job.name,
        stateKey: job.stateKey,
        startMin: schema.round(startMin, 1),
        setupMin: schema.round(setupAndSwitchMin, 1),
        endMin: schema.round(endMin, 1),
        dueMin: job.dueMin,
        late: isLate,
        purgeG: schema.round(totalSwitchPurgeG + multiColorExtraPurgeG, 1),
      });
      ps.freeAtMin = endMin;
      ps.currentState = job.stateKey;

      totalGoodQty += qty;
      totalGoodG += jobGoodG;
      totalSupportG += jobSupportG;
      totalDefectG += jobDefectG;
      totalTowerBrimG += jobTowerBrimG;
      totalResidueG += jobResidueG;
      totalJobPurgeG += totalSwitchPurgeG + multiColorExtraPurgeG;
      totalMachineMin += setupAndSwitchMin + printDurMin;
      totalLaborMin += setupAndSwitchMin * 0.65 + batchesForJob * 5;

      if (totalSwitchPurgeG > 0) {
        purgeEvents.push({
          id: `PE-${job.id}`,
          resin,
          color,
          printerId: ps.printerId,
          availablePurgeG: totalSwitchPurgeG,
          availableAtMin: startMin + tr.timeMin,
          safetyVerified: true,
          expectedRetentionPct: 92,
        });
      }
    }

    // 4. パージ樹脂の有効活用（最小費用最大流）
    let purgeResult = {
      totalAvailablePurgeG: totalJobPurgeG,
      totalRedirectedToInfillG: 0,
      virginReductionG: 0,
      remainingDischargedPurgeG: totalJobPurgeG,
      allocations: [],
      rejectedPairs: [],
      blockedWasteTransferG: 0,
    };
    if (enablePurgeReuse && scenario.purgeTargets?.length) {
      purgeResult = purgeAlloc.allocatePurgeMinCostFlow(purgeEvents, scenario.purgeTargets);
    }

    // 有効活用されたパージ分は排出パージから減じ、製品内部（goodPartsG に含まれる需要充填）で消費される
    const redirectedG = Math.min(totalJobPurgeG, purgeResult.totalRedirectedToInfillG);
    const dischargedPurgeG = Math.max(0, totalJobPurgeG - redirectedG);

    // 5. スプール在庫割当
    const spoolResult = spoolAlloc.allocateSpools(spoolJobs, scenario.spools || [], printers, {
      strategy: spoolStrategy,
      swapPurgeG: scenario.spoolSwapPurgeG ?? 14,
      swapTimeMin: scenario.spoolSwapTimeMin ?? 6,
    });
    if (!spoolResult.feasible) {
      for (const u of spoolResult.unfulfilled) {
        infeasibilityReasons.push(u.reason);
      }
    }

    // 6. 再生樹脂の回収と混合最適化
    const grossScrapBeforeReprocess =
      totalDefectG + totalSupportG + dischargedPurgeG + spoolResult.totalSwapPurgeG + totalTowerBrimG + totalResidueG;
    const reprocessPreview = recycling.computeReprocessingChain(
      Math.max(0, grossScrapBeforeReprocess - totalResidueG),
      scenario.recyclingParams
    );

    const blendSupplyG = enableRecycledBlend
      ? Math.max(scenario.recycledInventoryG ?? 0, reprocessPreview.usableRecycledG * 0.65)
      : 0;

    const blendProducts = jobs.map((j) => ({
      id: j.id,
      name: j.name,
      resin: schema.parseStateKey(j.stateKey).resin,
      totalMassG: j.demandQty * Number(j.partWeightG),
      allowRecycled: Boolean(j.allowRecycled),
      maxBlendCap: j.maxBlendCap ?? 0.6,
      qualityRequirements: j.qualityRequirements || {},
    }));
    const blendResult = recycling.optimizeRecycledBlend(blendProducts, blendSupplyG, scenario.recyclingParams);

    const internalReusedG = enableRecycledBlend
      ? Math.min(reprocessPreview.usableRecycledG, blendResult.totalRecycledUsedG)
      : 0;
    const externalRecycledConsumedG = enableRecycledBlend
      ? Math.max(0, blendResult.totalRecycledUsedG - internalReusedG)
      : 0;

    // 7. 材料収支の統合検証
    const balance = materialBalance.computeMaterialBalance({
      virginAllocatedG: Math.max(spoolResult.totalInitialStockG, totalGoodG + grossScrapBeforeReprocess),
      externalRecycledAllocatedG: scenario.recycledInventoryG ?? 0,
      goodPartsG: totalGoodG,
      goodPartsCount: totalGoodQty,
      defectPartsG: totalDefectG,
      supportG: totalSupportG,
      purgeDischargedG: dischargedPurgeG + spoolResult.totalSwapPurgeG,
      purgeRedirectedToInfillG: redirectedG,
      towerBrimRaftG: totalTowerBrimG,
      equipmentResidueG: totalResidueG,
      nonRecyclablePurgeG: scenario.nonRecyclablePurgeG ?? 0,
      collectionRate: scenario.recyclingParams?.collectionRate ?? 0.8,
      shredSortLossRate: scenario.recyclingParams?.shredSortLossRate ?? 0.08,
      filamentYieldRate: scenario.recyclingParams?.filamentYieldRate ?? 0.88,
      internalRecycledReusedG: internalReusedG,
    });

    // 8. 11個の評価指標を集計
    const makespanMin = Math.max(0, ...printerSchedule.map((p) => p.freeAtMin)) + spoolResult.totalSwapTimeMin;
    const totalMachineHours = (totalMachineMin + spoolResult.totalSwapTimeMin) / 60;
    const totalLaborHours = (totalLaborMin + spoolResult.totalSwapTimeMin) / 60;

    const virginCostPerKg = Number(scenario.batchParams.materialCostPerKg ?? 2800);
    const recycledCostPerKg = Number(scenario.recyclingParams?.recycledCostPerKg ?? 1100);
    const materialCostYen =
      (balance.virginConsumedG / 1000) * virginCostPerKg +
      ((balance.externalRecycledConsumedG + balance.internalRecycledReusedG) / 1000) * recycledCostPerKg;
    const machineCostYen = totalMachineHours * Number(scenario.batchParams.machineRatePerHr ?? 420);
    const powerCostYen =
      totalMachineHours *
      Number(scenario.batchParams.powerKw ?? 0.18) *
      Number(scenario.batchParams.electricityCostPerKwh ?? 32);
    const laborCostYen = totalLaborHours * Number(scenario.batchParams.laborRatePerHr ?? 2400);
    const totalCostYen = materialCostYen + machineCostYen + powerCostYen + laborCostYen;
    const onTimeRate = jobs.length > 0 ? (jobs.length - lateJobsCount) / jobs.length : 1;

    const metrics = {
      virginConsumedG: schema.round(balance.virginConsumedG, 1),
      totalResinConsumedG: schema.round(balance.kpis.totalMaterialInputG.value, 1),
      finalDisposalG: schema.round(balance.finalDisposalG, 1),
      goodPartsCount: totalGoodQty,
      materialCostYen: schema.round(materialCostYen, 0),
      machineCostYen: schema.round(machineCostYen, 0),
      powerCostYen: schema.round(powerCostYen, 0),
      laborCostYen: schema.round(laborCostYen, 0),
      totalCostYen: schema.round(totalCostYen, 0),
      makespanMin: schema.round(makespanMin, 1),
      onTimeRate: schema.round(onTimeRate, 4),
      failureRisk: schema.round(
        Math.min(0.99, (plannedBatches ? batchStopRisk / plannedBatches : batchEval.nominalBatchFailureProb) + spoolResult.maxAddedSwapRisk),
        4
      ),
      materialYield: schema.round(balance.kpis.materialYield.value, 4),
      goodPartsPerKgVirgin: schema.round(balance.kpis.goodPartsPerKgVirgin.value, 2),
      wasteRate: schema.round(balance.kpis.wasteRate.value, 4),
      recycledContentRate: schema.round(balance.kpis.recycledContentRate.value, 4),
    };

    return {
      config: { batchSize, seqStrategy, enablePurgeReuse, enableRecycledBlend, spoolStrategy },
      feasible: infeasibilityReasons.length === 0,
      infeasibilityReasons,
      metrics,
      balance,
      sankey: materialBalance.buildSankeyGraph(balance),
      sequenceComparison: seqComp,
      selectedSequence: chosenSeq,
      batchEval,
      multiColorEval,
      printerSchedule,
      purgeResult,
      spoolResult,
      blendResult,
      reprocessPreview,
    };
  }

  /**
   * 複数の最適化候補を生成し、パレートフロント（材料費 vs 生産時間 / 新品消費 vs 失敗リスク）を抽出する。
   */
  function runMultiObjectiveComparison(scenario, priority = "balanced") {
    const maxCap = Math.min(20, Math.max(1, Math.round(scenario.batchParams.maxPlateCapacity ?? 20)));
    const batchCandidates = [...new Set([1, 2, 4, 5, 8, 10, 15, maxCap].filter((b) => b <= maxCap))];

    // ベースライン案: 1個ずつ・受注順・パージ転用なし・再生なし
    const baseline = evaluateIntegratedPlan(scenario, {
      batchSize: 1,
      seqStrategy: "fifo",
      enablePurgeReuse: false,
      enableRecycledBlend: false,
      spoolStrategy: "fresh_first",
    });

    // 段階的改善施策（ウォーターフォール比較用）
    const optBatch = batchOpt.evaluateBatchCurve(
      { ...scenario.batchParams, seed: scenario.seed ?? 20261205 },
      { trials: 200 }
    );
    const bestBatchForMaterial = optBatch.optima.byResinPerGood;

    const afterBatch = evaluateIntegratedPlan(scenario, {
      batchSize: bestBatchForMaterial,
      seqStrategy: "fifo",
      enablePurgeReuse: false,
      enableRecycledBlend: false,
    });
    const afterSequence = evaluateIntegratedPlan(scenario, {
      batchSize: bestBatchForMaterial,
      seqStrategy: "matrix_optimal",
      enablePurgeReuse: false,
      enableRecycledBlend: false,
    });
    const afterPurge = evaluateIntegratedPlan(scenario, {
      batchSize: bestBatchForMaterial,
      seqStrategy: "matrix_optimal",
      enablePurgeReuse: true,
      enableRecycledBlend: false,
    });
    const afterFull = evaluateIntegratedPlan(scenario, {
      batchSize: bestBatchForMaterial,
      seqStrategy: "matrix_optimal",
      enablePurgeReuse: true,
      enableRecycledBlend: true,
    });

    // パレート候補探索（バッチサイズ × 順序戦略）
    const candidates = [];
    for (const b of batchCandidates) {
      for (const seq of ["fifo", "group_color", "matrix_optimal", "constrained_optimal"]) {
        const res = evaluateIntegratedPlan(scenario, {
          batchSize: b,
          seqStrategy: seq,
          enablePurgeReuse: true,
          enableRecycledBlend: true,
        });
        candidates.push({
          id: `b${b}-${seq}`,
          label: `バッチ${b}・${res.selectedSequence.label}`,
          ...res,
        });
      }
    }

    // 非劣解（パレート最適解）抽出: (materialCostYen, makespanMin, failureRisk, virginConsumedG)
    const feasiblePool = candidates.filter((c) => c.feasible);
    const pool = feasiblePool.length > 0 ? feasiblePool : candidates;
    const pareto = pool.filter((a) => {
      return !pool.some(
        (b) =>
          b !== a &&
          b.metrics.materialCostYen <= a.metrics.materialCostYen &&
          b.metrics.makespanMin <= a.metrics.makespanMin &&
          b.metrics.failureRisk <= a.metrics.failureRisk &&
          (b.metrics.materialCostYen < a.metrics.materialCostYen ||
            b.metrics.makespanMin < a.metrics.makespanMin ||
            b.metrics.failureRisk < a.metrics.failureRisk)
      );
    });

    const pickBy = (fn) => pool.reduce((best, c) => (fn(c) < fn(best) ? c : best), pool[0]);
    const plansByObjective = {
      material: pickBy((c) => c.metrics.virginConsumedG),
      deadline: pickBy((c) => (1 - c.metrics.onTimeRate) * 1e6 + c.metrics.makespanMin),
      risk: pickBy((c) => c.metrics.failureRisk * 1e6 + c.metrics.virginConsumedG),
      balanced: pickBy(
        (c) =>
          c.metrics.totalCostYen / Math.max(1, baseline.metrics.totalCostYen) +
          c.metrics.makespanMin / Math.max(1, baseline.metrics.makespanMin) +
          c.metrics.failureRisk * 2.5
      ),
    };

    const selected = plansByObjective[priority] || plansByObjective.balanced;

    const waterfall = [
      { step: "ベースライン (1個・受注順)", virginG: baseline.metrics.virginConsumedG, savingG: 0 },
      {
        step: "バッチサイズ最適化",
        virginG: afterBatch.metrics.virginConsumedG,
        savingG: schema.round(baseline.metrics.virginConsumedG - afterBatch.metrics.virginConsumedG, 1),
      },
      {
        step: "非対称色順序最適化",
        virginG: afterSequence.metrics.virginConsumedG,
        savingG: schema.round(afterBatch.metrics.virginConsumedG - afterSequence.metrics.virginConsumedG, 1),
      },
      {
        step: "パージ充填転用",
        virginG: afterPurge.metrics.virginConsumedG,
        savingG: schema.round(afterSequence.metrics.virginConsumedG - afterPurge.metrics.virginConsumedG, 1),
      },
      {
        step: "再生樹脂配合最適化",
        virginG: afterFull.metrics.virginConsumedG,
        savingG: schema.round(afterPurge.metrics.virginConsumedG - afterFull.metrics.virginConsumedG, 1),
      },
    ];

    return {
      priority,
      baseline,
      selected,
      plansByObjective,
      candidates,
      pareto,
      waterfall,
      batchCurve: optBatch,
    };
  }

  const api = {
    evaluateIntegratedPlan,
    runMultiObjectiveComparison,
  };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).polymer ??= {}).planner = api;
})();
