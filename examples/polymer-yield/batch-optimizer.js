const polymerBatchOptimizer = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  /**
   * 交換可能な確率的造形失敗モデル群。
   * 「個数が増えると必ず失敗率が上昇する」という固定前提を置かず、
   * 一定型・時間ハザード型・隣接干渉型・プレート外周反り型・実測校正型を選択可能にする。
   */
  const FAILURE_MODELS = {
    constant: {
      id: "constant",
      label: "一定バッチ失敗率（個数非依存）",
      description: "プレート上の個数が増えてもバッチ全体失敗率は一定の p0 と仮定します。",
      batchFailureProb(b, ctx) {
        return schema.clamp(ctx.baseBatchFailProb, 0, 0.99);
      },
      partFailureProb(_b, ctx) {
        return schema.clamp(ctx.basePartFailProb, 0, 0.99);
      },
    },
    time_hazard: {
      id: "time_hazard",
      label: "時間ハザードモデル (1 - exp(-λT))",
      description: "造形時間の延長に比例してノズル詰まり・停電・剥がれの累積確率が上昇します。",
      batchFailureProb(b, ctx) {
        const refHours = Math.max(0.25, ctx.singleBatchTimeMin / 60);
        const batchHours = Math.max(0.05, ctx.batchTimeMin / 60);
        const p0 = schema.clamp(ctx.baseBatchFailProb, 0, 0.98);
        const lambda = -Math.log(1 - p0) / refHours;
        const exponent = lambda * batchHours * (ctx.hazardScale ?? 1.0);
        return schema.clamp(1 - Math.exp(-exponent), 0, 0.99);
      },
      partFailureProb(_b, ctx) {
        return schema.clamp(ctx.basePartFailProb, 0, 0.99);
      },
    },
    part_coupled: {
      id: "part_coupled",
      label: "隣接干渉・連鎖モデル",
      description: "1個の剥がれや糸引きが近傍部品へ連鎖し、同時造形数 b に応じてバッチ失敗率が上昇します。",
      batchFailureProb(b, ctx) {
        const p0 = schema.clamp(ctx.baseBatchFailProb, 0, 0.98);
        const coupling = schema.clamp(ctx.couplingRiskPerPart ?? 0.014, 0, 0.25);
        return schema.clamp(1 - (1 - p0) * ((1 - coupling) ** Math.max(0, b - 1)), 0, 0.99);
      },
      partFailureProb(b, ctx) {
        const pPart = schema.clamp(ctx.basePartFailProb, 0, 0.98);
        return schema.clamp(pPart + (ctx.partCoupling ?? 0.002) * Math.max(0, b - 1), 0, 0.99);
      },
    },
    plate_edge: {
      id: "plate_edge",
      label: "外周反り・温度分布モデル",
      description: "プレート収容率 60% 超から外周部のベッド温度低下による反り失敗が増大します。",
      batchFailureProb(b, ctx) {
        const p0 = schema.clamp(ctx.baseBatchFailProb, 0, 0.98);
        const loadFrac = b / Math.max(1, ctx.maxPlateCapacity);
        const edgePenalty = (ctx.edgePenaltyCoeff ?? 0.35) * Math.max(0, loadFrac - 0.6) ** 2;
        return schema.clamp(p0 + edgePenalty, 0, 0.99);
      },
      partFailureProb(b, ctx) {
        const loadFrac = b / Math.max(1, ctx.maxPlateCapacity);
        return schema.clamp(ctx.basePartFailProb + 0.04 * Math.max(0, loadFrac - 0.65), 0, 0.99);
      },
    },
    calibrated: {
      id: "calibrated",
      label: "実測校正ベータ二項モデル",
      description: "取り込んだ実測ログの事後平均失敗率とバッチ依存傾きを用います。",
      batchFailureProb(b, ctx) {
        const base = schema.clamp(ctx.calibratedBatchFailProb ?? ctx.baseBatchFailProb, 0, 0.98);
        const slope = ctx.calibratedSlopePerPart ?? 0.005;
        return schema.clamp(base + slope * Math.max(0, b - 1), 0, 0.99);
      },
      partFailureProb(_b, ctx) {
        return schema.clamp(ctx.calibratedPartFailProb ?? ctx.basePartFailProb, 0, 0.99);
      },
    },
  };

  /**
   * すべて成功する場合の決定論的バッチ造形結果。
   * modelMode === "simple" のとき、指定の初期シナリオ:
   *   partWeightG=30, supportPerPartG=5, purgePerBatchG=60, requiredGoodQty=20
   * で 1個=1900g, 5個=940g, 10個=820g, 20個=760g を厳密に出力する。
   */
  function deterministicBatchResin(params, batchSize) {
    const qty = Math.max(1, Math.round(params.requiredGoodQty ?? 20));
    const b = Math.max(1, Math.min(Math.round(batchSize), Math.round(params.maxPlateCapacity ?? 20)));
    const wPart = Number(params.partWeightG ?? 30);
    const wSupport = Number(params.supportPerPartG ?? 5);
    const wPurge = Number(params.purgePerBatchG ?? 60);
    const timePerPart = Number(params.timePerPartMin ?? 45);
    const purgeTimeMin = Number(params.purgeTimeMin ?? 8);
    const setupTimeMin = Number(params.setupTimeMin ?? 12);
    const modelMode = params.modelMode ?? "simple";

    const batches = Math.ceil(qty / b);
    let totalPartG = 0;
    let totalSupportG = 0;
    let totalPurgeG = 0;
    let totalTowerBrimG = 0;
    let totalResidueG = 0;
    let totalTimeMin = 0;

    let remaining = qty;
    for (let i = 0; i < batches; i += 1) {
      const n = Math.min(b, remaining);
      remaining -= n;

      if (modelMode === "simple") {
        totalPartG += n * wPart;
        totalSupportG += n * wSupport;
        totalPurgeG += wPurge;
        totalTimeMin += setupTimeMin + purgeTimeMin + n * timePerPart;
      } else {
        // 発展モデル: バッチ構成によりパージ・サポート・タワー・移動時間・残留が変化
        const purgeScale = 1 + (params.purgeScalePerPart ?? 0.015) * (n - 1);
        const supportScale = Math.max(0.85, 1 - (params.supportSharingGain ?? 0.01) * Math.min(n - 1, 10));
        const sharedBrimG = (params.brimBaseG ?? 3) + (params.brimPerPartG ?? 1.2) * n;
        const towerG = (params.wipeTowerPerBatchG ?? 0) * (1 + 0.04 * (n - 1));
        const residueG = params.equipmentResiduePerBatchG ?? 4;
        const travelPenaltyMin = n > 1 ? 0.6 * n : 0;

        totalPartG += n * wPart;
        totalSupportG += n * wSupport * supportScale;
        totalPurgeG += wPurge * purgeScale;
        totalTowerBrimG += sharedBrimG + towerG;
        totalResidueG += residueG;
        totalTimeMin += setupTimeMin + purgeTimeMin * purgeScale + n * timePerPart + travelPenaltyMin;
      }
    }

    const totalResinG = totalPartG + totalSupportG + totalPurgeG + totalTowerBrimG + totalResidueG;
    return {
      batchSize: b,
      batches,
      requiredGoodQty: qty,
      totalPartG,
      totalSupportG,
      totalPurgeG,
      totalTowerBrimG,
      totalResidueG,
      totalResinG,
      resinPerGoodPartG: totalResinG / qty,
      totalTimeMin,
    };
  }

  function singleBatchSpec(params, countInBatch) {
    const wPart = Number(params.partWeightG ?? 30);
    const wSupport = Number(params.supportPerPartG ?? 5);
    const wPurge = Number(params.purgePerBatchG ?? 60);
    const timePerPart = Number(params.timePerPartMin ?? 45);
    const purgeTimeMin = Number(params.purgeTimeMin ?? 8);
    const setupTimeMin = Number(params.setupTimeMin ?? 12);
    const modelMode = params.modelMode ?? "simple";

    if (modelMode === "simple") {
      return {
        n: countInBatch,
        partPerUnitG: wPart,
        supportPerUnitG: wSupport,
        purgeG: wPurge,
        brimG: 0,
        towerG: 0,
        residueG: 0,
        printTimeMin: purgeTimeMin + countInBatch * timePerPart,
        setupTimeMin,
      };
    }

    const purgeScale = 1 + (params.purgeScalePerPart ?? 0.015) * (countInBatch - 1);
    const supportScale = Math.max(0.85, 1 - (params.supportSharingGain ?? 0.01) * Math.min(countInBatch - 1, 10));
    const brimG = (params.brimBaseG ?? 3) + (params.brimPerPartG ?? 1.2) * countInBatch;
    const towerG = (params.wipeTowerPerBatchG ?? 0) * (1 + 0.04 * (countInBatch - 1));
    const residueG = params.equipmentResiduePerBatchG ?? 4;
    const travelPenaltyMin = countInBatch > 1 ? 0.6 * countInBatch : 0;

    return {
      n: countInBatch,
      partPerUnitG: wPart,
      supportPerUnitG: wSupport * supportScale,
      purgeG: wPurge * purgeScale,
      brimG,
      towerG,
      residueG,
      printTimeMin: purgeTimeMin * purgeScale + countInBatch * timePerPart + travelPenaltyMin,
      setupTimeMin,
    };
  }

  /**
   * モンテカルロシミュレーションによりバッチサイズ b の期待性能とリスク指標を算出。
   * バッチ全体の失敗（停止時刻 u に応じた樹脂消費）と個別製品の失敗を区別する。
   */
  function simulateBatchMonteCarlo(params, batchSize, options = {}) {
    const qty = Math.max(1, Math.round(params.requiredGoodQty ?? 20));
    const maxCap = Math.max(1, Math.round(params.maxPlateCapacity ?? 20));
    const b = Math.max(1, Math.min(Math.round(batchSize), maxCap));
    const trials = Math.max(20, Math.round(options.trials ?? params.mcTrials ?? 400));
    const seed = options.seed ?? params.seed ?? 20261205;
    const rng = schema.createRng(seed + b * 7919);

    const modelId = options.failureModelId ?? params.failureModelId ?? "part_coupled";
    const failureModel = FAILURE_MODELS[modelId] || FAILURE_MODELS.part_coupled;

    const materialCostPerKg = Number(params.materialCostPerKg ?? 2800);
    const machineRatePerHr = Number(params.machineRatePerHr ?? 420);
    const powerKw = Number(params.powerKw ?? 0.18);
    const electricityCostPerKwh = Number(params.electricityCostPerKwh ?? 32);
    const laborRatePerHr = Number(params.laborRatePerHr ?? 2400);
    const deadlineMin = Number(params.deadlineMin ?? 2880);
    const printersCount = Math.max(1, Math.round(params.printersCount ?? 1));
    const canSkipObject = Boolean(params.canSkipFailedObject ?? true);

    const singleSpec = singleBatchSpec(params, 1);

    const resinSamples = [];
    const costSamples = [];
    const makespanSamples = [];
    const maxSingleLossSamples = [];
    const failedResinSamples = [];
    let lateCount = 0;
    let infeasibleTrials = 0;

    let sumGoodG = 0;
    let sumDefectG = 0;
    let sumSupportG = 0;
    let sumPurgeG = 0;
    let sumTowerBrimG = 0;
    let sumResidueG = 0;
    let sumBatches = 0;
    let sumBatchFailCount = 0;
    let sumPartFailCount = 0;

    for (let t = 0; t < trials; t += 1) {
      let goodRemaining = qty;
      let trialResinG = 0;
      let trialGoodG = 0;
      let trialDefectG = 0;
      let trialSupportG = 0;
      let trialPurgeG = 0;
      let trialTowerBrimG = 0;
      let trialResidueG = 0;
      let trialFailedResinG = 0;
      let trialMaxSingleLossG = 0;
      let trialBatches = 0;
      let trialBatchFails = 0;
      let trialPartFails = 0;
      let trialLaborMin = 0;

      // 複数プリンター並列稼働（最早空きプリンターにバッチを投入）
      const printerFreeAt = new Array(printersCount).fill(0);
      const maxBatchesGuard = Math.max(60, qty * 10);

      while (goodRemaining > 0 && trialBatches < maxBatchesGuard) {
        trialBatches += 1;
        // 最も早く空くプリンターを選択
        let pIdx = 0;
        for (let p = 1; p < printersCount; p += 1) {
          if (printerFreeAt[p] < printerFreeAt[pIdx]) pIdx = p;
        }

        const n = Math.min(b, goodRemaining);
        const spec = singleBatchSpec(params, n);
        const ctx = {
          baseBatchFailProb: Number(params.baseBatchFailProb ?? 0.03),
          basePartFailProb: Number(params.basePartFailProb ?? 0.015),
          couplingRiskPerPart: Number(params.couplingRiskPerPart ?? 0.014),
          partCoupling: Number(params.partCoupling ?? 0.002),
          edgePenaltyCoeff: Number(params.edgePenaltyCoeff ?? 0.35),
          hazardScale: Number(params.hazardScale ?? 1.0),
          calibratedBatchFailProb: params.calibratedBatchFailProb,
          calibratedPartFailProb: params.calibratedPartFailProb,
          calibratedSlopePerPart: params.calibratedSlopePerPart,
          singleBatchTimeMin: singleSpec.printTimeMin,
          batchTimeMin: spec.printTimeMin,
          maxPlateCapacity: maxCap,
        };

        const pBatchFail = failureModel.batchFailureProb(n, ctx);
        const pPartFail = failureModel.partFailureProb(n, ctx);

        trialLaborMin += spec.setupTimeMin;
        const startMin = printerFreeAt[pIdx] + spec.setupTimeMin;

        if (rng() < pBatchFail) {
          // バッチ全体失敗: 停止時刻進捗 u ∈ [0.1, 0.95] に応じて樹脂を消費
          trialBatchFails += 1;
          const stopFraction = 0.1 + 0.85 * rng();
          const consumedPartsAndSupportG = n * (spec.partPerUnitG + spec.supportPerUnitG) * stopFraction;
          const consumedPurgeG = spec.purgeG * Math.min(1, 0.4 + 0.6 * stopFraction);
          const consumedTowerBrimG = spec.brimG + spec.towerG * stopFraction;
          const consumedResidueG = spec.residueG;
          const lossG = consumedPartsAndSupportG + consumedPurgeG + consumedTowerBrimG + consumedResidueG;

          trialDefectG += consumedPartsAndSupportG;
          trialPurgeG += consumedPurgeG;
          trialTowerBrimG += consumedTowerBrimG;
          trialResidueG += consumedResidueG;
          trialResinG += lossG;
          trialFailedResinG += lossG;
          if (lossG > trialMaxSingleLossG) trialMaxSingleLossG = lossG;

          printerFreeAt[pIdx] = startMin + spec.printTimeMin * stopFraction;
          trialLaborMin += 6; // 失敗プレート清掃時間
        } else {
          // 個別製品の失敗判定
          let batchGood = 0;
          let batchPartFail = 0;
          let batchFailResin = 0;

          for (let k = 0; k < n; k += 1) {
            if (rng() < pPartFail) {
              batchPartFail += 1;
              // 個別不良発生時の停止進捗（Object Skip機能があれば平均 0.55 で停止、なければ 1.0 押出）
              const partFrac = canSkipObject ? 0.3 + 0.5 * rng() : 1.0;
              const failPartG = spec.partPerUnitG * partFrac;
              const failSuppG = spec.supportPerUnitG * partFrac;
              trialDefectG += failPartG;
              trialSupportG += failSuppG;
              batchFailResin += failPartG + failSuppG;
            } else {
              batchGood += 1;
              trialGoodG += spec.partPerUnitG;
              trialSupportG += spec.supportPerUnitG;
            }
          }

          trialPartFails += batchPartFail;
          trialPurgeG += spec.purgeG;
          trialTowerBrimG += spec.brimG + spec.towerG;
          trialResidueG += spec.residueG;

          const batchTotalG =
            batchGood * (spec.partPerUnitG + spec.supportPerUnitG) +
            batchFailResin +
            spec.purgeG +
            spec.brimG +
            spec.towerG +
            spec.residueG;

          trialResinG += batchTotalG;
          trialFailedResinG += batchFailResin;
          if (batchFailResin > trialMaxSingleLossG) trialMaxSingleLossG = batchFailResin;

          goodRemaining -= batchGood;
          printerFreeAt[pIdx] = startMin + spec.printTimeMin;
          trialLaborMin += 2 + 0.4 * n; // 取り出し・検品
        }
      }

      if (goodRemaining > 0) infeasibleTrials += 1;

      const makespanMin = Math.max(...printerFreeAt);
      if (makespanMin > deadlineMin || goodRemaining > 0) lateCount += 1;

      const totalMachineHours = printerFreeAt.reduce((acc, v) => acc + v, 0) / 60;
      const materialCost = (trialResinG / 1000) * materialCostPerKg;
      const machineCost = totalMachineHours * machineRatePerHr;
      const powerCost = totalMachineHours * powerKw * electricityCostPerKwh;
      const laborCost = (trialLaborMin / 60) * laborRatePerHr;
      const totalCost = materialCost + machineCost + powerCost + laborCost;

      resinSamples.push(trialResinG);
      costSamples.push(totalCost);
      makespanSamples.push(makespanMin);
      maxSingleLossSamples.push(trialMaxSingleLossG);
      failedResinSamples.push(trialFailedResinG);

      sumGoodG += trialGoodG;
      sumDefectG += trialDefectG;
      sumSupportG += trialSupportG;
      sumPurgeG += trialPurgeG;
      sumTowerBrimG += trialTowerBrimG;
      sumResidueG += trialResidueG;
      sumBatches += trialBatches;
      sumBatchFailCount += trialBatchFails;
      sumPartFailCount += trialPartFails;
    }

    const sortedResin = [...resinSamples].sort((a, c) => a - c);
    const sortedTime = [...makespanSamples].sort((a, c) => a - c);
    const sortedLoss = [...failedResinSamples].sort((a, c) => a - c);
    const p95Idx = Math.min(trials - 1, Math.floor(trials * 0.95));
    const p50Idx = Math.floor(trials * 0.5);

    const mean = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const expectedTotalResinG = mean(resinSamples);
    const expectedTotalCostYen = mean(costSamples);
    const expectedMakespanMin = mean(makespanSamples);
    const cvar95LossG = mean(sortedLoss.slice(p95Idx));
    const expectedMaxSingleLossG = mean(maxSingleLossSamples);

    const det = deterministicBatchResin(params, b);
    const refSpec = singleBatchSpec(params, b);
    const refCtx = {
      baseBatchFailProb: Number(params.baseBatchFailProb ?? 0.03),
      basePartFailProb: Number(params.basePartFailProb ?? 0.015),
      couplingRiskPerPart: Number(params.couplingRiskPerPart ?? 0.014),
      partCoupling: Number(params.partCoupling ?? 0.002),
      edgePenaltyCoeff: Number(params.edgePenaltyCoeff ?? 0.35),
      hazardScale: Number(params.hazardScale ?? 1.0),
      calibratedBatchFailProb: params.calibratedBatchFailProb,
      calibratedPartFailProb: params.calibratedPartFailProb,
      calibratedSlopePerPart: params.calibratedSlopePerPart,
      singleBatchTimeMin: singleSpec.printTimeMin,
      batchTimeMin: refSpec.printTimeMin,
      maxPlateCapacity: maxCap,
    };

    return {
      batchSize: b,
      trials,
      seed,
      failureModelId: failureModel.id,
      feasible: infeasibleTrials === 0,
      infeasibleTrials,
      deterministic: det,
      nominalBatchFailureProb: failureModel.batchFailureProb(b, refCtx),
      nominalPartFailureProb: failureModel.partFailureProb(b, refCtx),
      expectedTotalResinG,
      expectedResinPerGoodPartG: expectedTotalResinG / qty,
      expectedTotalCostYen,
      expectedMakespanMin,
      p50MakespanMin: sortedTime[p50Idx],
      p95ResinG: sortedResin[p95Idx],
      lateDeliveryProb: lateCount / trials,
      catastrophicLossG: expectedMaxSingleLossG,
      cvar95FailedResinG: cvar95LossG,
      expectedBreakdown: {
        goodG: sumGoodG / trials,
        defectG: sumDefectG / trials,
        supportG: sumSupportG / trials,
        purgeG: sumPurgeG / trials,
        towerBrimG: sumTowerBrimG / trials,
        residueG: sumResidueG / trials,
        batches: sumBatches / trials,
        batchFailures: sumBatchFailCount / trials,
        partFailures: sumPartFailCount / trials,
      },
    };
  }

  function evaluateBatchCurve(params, options = {}) {
    const maxCap = Math.max(1, Math.min(36, Math.round(params.maxPlateCapacity ?? 20)));
    const qty = Math.max(1, Math.round(params.requiredGoodQty ?? 20));
    const maxB = Math.min(maxCap, qty);
    const points = [];
    for (let b = 1; b <= maxB; b += 1) {
      points.push(simulateBatchMonteCarlo(params, b, options));
    }

    const pickMin = (key) => {
      const valid = points.filter((p) => p.feasible);
      const pool = valid.length ? valid : points;
      return pool.reduce((best, cur) => (cur[key] < best[key] ? cur : best), pool[0]);
    };

    return {
      points,
      optima: {
        byResinPerGood: pickMin("expectedResinPerGoodPartG").batchSize,
        byCost: pickMin("expectedTotalCostYen").batchSize,
        byTime: pickMin("expectedMakespanMin").batchSize,
        byDeadlineRisk: pickMin("lateDeliveryProb").batchSize,
        byCatastrophicLoss: pickMin("catastrophicLossG").batchSize,
      },
    };
  }

  return {
    FAILURE_MODELS,
    deterministicBatchResin,
    simulateBatchMonteCarlo,
    evaluateBatchCurve,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerBatchOptimizer;
else globalThis.polymerBatchOptimizer = polymerBatchOptimizer;
