const polymerRecyclingBlend = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  /**
   * 回収〜粉砕・選別〜フィラメント再製造の物質収支と再加工費用・保管費用を計算する。
   */
  function computeReprocessingChain(scrapG, params = {}) {
    const grossScrapG = schema.assertNonNegative(scrapG, "scrapG");
    const collectionRate = schema.clamp(Number(params.collectionRate ?? 0.8), 0, 1);
    const shredSortLossRate = schema.clamp(Number(params.shredSortLossRate ?? 0.08), 0, 1);
    const filamentYieldRate = schema.clamp(Number(params.filamentYieldRate ?? 0.88), 0, 1);
    const equipmentCapacityG = Math.max(0, Number(params.reprocessorCapacityG ?? 50000));
    const reprocessCostPerKg = Number(params.reprocessCostPerKg ?? 950);
    const storageCostPerKgMonth = Number(params.storageCostPerKgMonth ?? 120);

    const collectedG = grossScrapG * collectionRate;
    const uncollectedG = grossScrapG - collectedG;
    const processedInputG = Math.min(collectedG, equipmentCapacityG);
    const capacityExcessG = Math.max(0, collectedG - equipmentCapacityG);

    const shredLossG = processedInputG * shredSortLossRate;
    const extrusionLossG = (processedInputG - shredLossG) * (1 - filamentYieldRate);
    const usableRecycledG = Math.max(0, processedInputG - shredLossG - extrusionLossG);

    const reprocessingCostYen = (processedInputG / 1000) * reprocessCostPerKg;
    const storageCostYen = ((usableRecycledG + capacityExcessG) / 1000) * storageCostPerKgMonth;
    const effectiveRecycledCostPerKg =
      usableRecycledG > 0 ? ((reprocessingCostYen + storageCostYen) / (usableRecycledG / 1000)) : Infinity;

    return {
      grossScrapG,
      collectedG,
      uncollectedG,
      processedInputG,
      capacityExcessG,
      shredLossG,
      extrusionLossG,
      reprocessingLossG: shredLossG + extrusionLossG,
      usableRecycledG,
      reprocessingCostYen,
      storageCostYen,
      effectiveRecycledCostPerKg,
      overallRecoveryYield: grossScrapG > 0 ? usableRecycledG / grossScrapG : 0,
    };
  }

  /**
   * 再生世代 g に応じた 7 つの材料特性劣化を計算する。
   * 引張強さ・弾性率・衝撃強さ・寸法安定性・色差 ΔE・流動性 MFI・吸湿感受性
   */
  function degradedProperties(resinType, generation, params = {}) {
    const base = schema.RESINS[resinType] || schema.RESINS.PLA;
    const g = Math.max(0, Math.round(generation));
    const maxGen = Math.max(1, Math.round(params.maxRecycleGen ?? base.maxRecycleGen ?? 3));

    const tensileRet = Number(params.tensileRetentionPerGen ?? 0.92);
    const modulusRet = Number(params.modulusRetentionPerGen ?? 0.96);
    const impactRet = Number(params.impactRetentionPerGen ?? 0.78);
    const dimDecay = Number(params.dimStabilityLossPerGen ?? 0.03);
    const mfiGrowth = Number(params.mfiIncreasePerGen ?? 1.18);
    const deltaEPerGen = Number(params.colorShiftPerGen ?? 3.8);
    const moisturePenalty = Number(params.moistureUptakeFactorPerGen ?? 1.15);

    const usable = g <= maxGen;
    return {
      generation: g,
      maxGen,
      usable,
      tensileMPa: schema.round(base.tensileMPa * (tensileRet ** g), 2),
      modulusMPa: schema.round(base.modulusMPa * (modulusRet ** g), 1),
      impactKJm2: schema.round(base.impactKJm2 * (impactRet ** g), 2),
      dimStability: schema.round(Math.max(0.5, base.dimStability - dimDecay * g), 3),
      colorDeltaE: schema.round(deltaEPerGen * g, 2),
      meltFlowIndex: schema.round(base.meltFlowIndex * (mfiGrowth ** g), 2),
      effectiveMoisturePct: schema.round(0.03 * (moisturePenalty ** g), 4),
    };
  }

  /**
   * 配合比率 r ∈ [0, 1] における材料特性を線形混合モデルまたは区分線形実測モデルで評価する。
   * 実材料では非線形劣化（特に衝撃強さの急落）が起き得ることを明示する。
   */
  function evaluateBlendProperties(resinType, blendRatio, generation = 1, params = {}) {
    const r = schema.clamp(Number(blendRatio ?? 0), 0, 1);
    const virgin = degradedProperties(resinType, 0, params);
    const recycled = degradedProperties(resinType, generation, params);
    const model = params.blendPropertyModel ?? "linear"; // "linear" | "piecewise"

    // 区分線形データ（既定は実測に基づく非線形サグを模した区分線形点、または外部実測点）
    const curvePoints = params.measuredCurvePoints || [
      { ratio: 0.0, impactFactor: 1.0, tensileFactor: 1.0, dimFactor: 1.0 },
      { ratio: 0.25, impactFactor: 0.92, tensileFactor: 0.98, dimFactor: 0.99 },
      { ratio: 0.5, impactFactor: 0.78, tensileFactor: 0.93, dimFactor: 0.96 },
      { ratio: 0.75, impactFactor: 0.58, tensileFactor: 0.87, dimFactor: 0.92 },
      { ratio: 1.0, impactFactor: recycled.impactKJm2 / virgin.impactKJm2, tensileFactor: recycled.tensileMPa / virgin.tensileMPa, dimFactor: recycled.dimStability / virgin.dimStability },
    ];

    function interpPiecewise(key) {
      const sorted = [...curvePoints].sort((a, b) => a.ratio - b.ratio);
      if (r <= sorted[0].ratio) return sorted[0][key];
      for (let i = 1; i < sorted.length; i += 1) {
        if (r <= sorted[i].ratio) {
          const t = (r - sorted[i - 1].ratio) / Math.max(1e-9, sorted[i].ratio - sorted[i - 1].ratio);
          return sorted[i - 1][key] + t * (sorted[i][key] - sorted[i - 1][key]);
        }
      }
      return sorted[sorted.length - 1][key];
    }

    let tensileMPa;
    let impactKJm2;
    let dimStability;
    if (model === "piecewise") {
      tensileMPa = virgin.tensileMPa * interpPiecewise("tensileFactor");
      impactKJm2 = virgin.impactKJm2 * interpPiecewise("impactFactor");
      dimStability = virgin.dimStability * interpPiecewise("dimFactor");
    } else {
      tensileMPa = (1 - r) * virgin.tensileMPa + r * recycled.tensileMPa;
      impactKJm2 = (1 - r) * virgin.impactKJm2 + r * recycled.impactKJm2;
      dimStability = (1 - r) * virgin.dimStability + r * recycled.dimStability;
    }

    const modulusMPa = (1 - r) * virgin.modulusMPa + r * recycled.modulusMPa;
    const colorDeltaE = r * recycled.colorDeltaE;
    const meltFlowIndex = (1 - r) * virgin.meltFlowIndex + r * recycled.meltFlowIndex;
    const effectiveMoisturePct = (1 - r) * virgin.effectiveMoisturePct + r * recycled.effectiveMoisturePct;

    return {
      model,
      linearityWarning:
        model === "linear"
          ? "初期近似として線形混合則を使用中（実材料の衝撃強さ等は非線形に低下し得ます）。"
          : "実測点に基づく区分線形モデルを使用中。",
      blendRatio: r,
      generation,
      usableGeneration: recycled.usable,
      tensileMPa: schema.round(tensileMPa, 2),
      modulusMPa: schema.round(modulusMPa, 1),
      impactKJm2: schema.round(impactKJm2, 2),
      dimStability: schema.round(dimStability, 3),
      colorDeltaE: schema.round(colorDeltaE, 2),
      meltFlowIndex: schema.round(meltFlowIndex, 2),
      effectiveMoisturePct: schema.round(effectiveMoisturePct, 4),
    };
  }

  function meetsQualityRequirements(props, req) {
    if (!props.usableGeneration) return { ok: false, failing: "maxRecycleGen" };
    if (req.minTensileMPa != null && props.tensileMPa < req.minTensileMPa) return { ok: false, failing: "引張強さ" };
    if (req.minModulusMPa != null && props.modulusMPa < req.minModulusMPa) return { ok: false, failing: "弾性率" };
    if (req.minImpactKJm2 != null && props.impactKJm2 < req.minImpactKJm2) return { ok: false, failing: "衝撃強さ" };
    if (req.minDimStability != null && props.dimStability < req.minDimStability) return { ok: false, failing: "寸法安定性" };
    if (req.maxColorDeltaE != null && props.colorDeltaE > req.maxColorDeltaE) return { ok: false, failing: "色差ΔE" };
    if (req.maxMeltFlowIndex != null && props.meltFlowIndex > req.maxMeltFlowIndex) return { ok: false, failing: "流動性(MFI)" };
    if (req.maxMoisturePct != null && props.effectiveMoisturePct > req.maxMoisturePct) return { ok: false, failing: "吸湿状態" };
    return { ok: true, failing: null };
  }

  /**
   * 品質要件を満たす範囲で材料費を最小化する再生樹脂配合比率を決定する。
   * - allowRecycled === false の製品は厳密に 0%
   * - generation > maxRecycleGen の再生樹脂は使用禁止
   */
  function optimizeRecycledBlend(products, recycledSupplyG, params = {}) {
    const generation = Math.max(1, Math.round(params.recycledGeneration ?? 1));
    const maxAllowedGen = Math.max(1, Math.round(params.maxRecycleGen ?? 3));
    const virginCostPerKg = Number(params.virginCostPerKg ?? 2800);
    const recycledCostPerKg = Number(params.recycledCostPerKg ?? 1100);
    const supplyLimitG = Math.max(0, Number(recycledSupplyG ?? 0));

    const evaluations = products.map((product) => {
      const resinType = product.resin || "PLA";
      const totalMassG = Math.max(0, Number(product.totalMassG ?? product.demandQty * product.partWeightG));
      const allowRecycled = Boolean(product.allowRecycled) && generation <= maxAllowedGen;
      const req = product.qualityRequirements || {};

      if (!allowRecycled) {
        const props0 = evaluateBlendProperties(resinType, 0, generation, params);
        return {
          product,
          totalMassG,
          maxFeasibleRatio: 0,
          assignedRatio: 0,
          recycledUsedG: 0,
          virginUsedG: totalMassG,
          bindingConstraint: !product.allowRecycled ? "再生材使用禁止製品" : `最大再生世代(${maxAllowedGen})超過`,
          properties: props0,
          virginCostPerKg: schema.RESINS[resinType]?.virginCostPerKg ?? virginCostPerKg,
        };
      }

      // 二分探索 (24回反復で 1e-7 精度) で 7 特性すべてを満たす最大配合率を求める
      let lo = 0;
      let hi = Number(product.maxBlendCap ?? 1.0);
      let binding = "上限100%";

      const checkFull = meetsQualityRequirements(evaluateBlendProperties(resinType, hi, generation, params), req);
      if (checkFull.ok) {
        lo = hi;
      } else {
        binding = checkFull.failing;
        for (let iter = 0; iter < 24; iter += 1) {
          const mid = (lo + hi) / 2;
          const res = meetsQualityRequirements(evaluateBlendProperties(resinType, mid, generation, params), req);
          if (res.ok) lo = mid;
          else {
            hi = mid;
            binding = res.failing;
          }
        }
      }

      const maxRatio = Math.floor(lo * 1000) / 1000;
      return {
        product,
        totalMassG,
        maxFeasibleRatio: maxRatio,
        assignedRatio: 0,
        recycledUsedG: 0,
        virginUsedG: totalMassG,
        bindingConstraint: maxRatio < 0.999 ? binding : "配合上限なし",
        properties: evaluateBlendProperties(resinType, maxRatio, generation, params),
        virginCostPerKg: schema.RESINS[resinType]?.virginCostPerKg ?? virginCostPerKg,
      };
    });

    // 新品単価が高くコスト削減幅が大きい製品から再生材を配分する（連続ナップサック厳密最適）
    const ranked = [...evaluations].sort((a, b) => b.virginCostPerKg - a.virginCostPerKg);
    let remainingSupplyG = supplyLimitG;
    let totalVirginCostYen = 0;
    let totalBlendedCostYen = 0;
    let totalRecycledUsedG = 0;
    let totalVirginUsedG = 0;

    for (const item of ranked) {
      const vCost = item.virginCostPerKg;
      const netSavingPerKg = vCost - recycledCostPerKg;
      if (netSavingPerKg > 0 && item.maxFeasibleRatio > 0 && remainingSupplyG > 0 && item.totalMassG > 0) {
        const maxTakeG = item.totalMassG * item.maxFeasibleRatio;
        const takeG = Math.min(maxTakeG, remainingSupplyG);
        item.assignedRatio = schema.round(takeG / item.totalMassG, 4);
        item.recycledUsedG = schema.round(takeG, 2);
        item.virginUsedG = schema.round(item.totalMassG - takeG, 2);
        item.properties = evaluateBlendProperties(item.product.resin || "PLA", item.assignedRatio, generation, params);
        remainingSupplyG -= takeG;
      }
      totalVirginCostYen += (item.totalMassG / 1000) * vCost;
      totalBlendedCostYen += (item.virginUsedG / 1000) * vCost + (item.recycledUsedG / 1000) * recycledCostPerKg;
      totalRecycledUsedG += item.recycledUsedG;
      totalVirginUsedG += item.virginUsedG;
    }

    const generationCurve = [];
    for (let g = 0; g <= maxAllowedGen + 1; g += 1) {
      generationCurve.push(degradedProperties(products[0]?.resin || "PLA", g, params));
    }

    return {
      generation,
      maxAllowedGen,
      supplyLimitG,
      remainingRecycledSurplusG: schema.round(remainingSupplyG, 2),
      totalRecycledUsedG: schema.round(totalRecycledUsedG, 2),
      totalVirginUsedG: schema.round(totalVirginUsedG, 2),
      baselineMaterialCostYen: schema.round(totalVirginCostYen, 1),
      optimizedMaterialCostYen: schema.round(totalBlendedCostYen, 1),
      materialCostSavingYen: schema.round(totalVirginCostYen - totalBlendedCostYen, 1),
      generationCurve,
      products: evaluations.map((e) => ({
        id: e.product.id,
        name: e.product.name,
        resin: e.product.resin,
        allowRecycled: Boolean(e.product.allowRecycled),
        totalMassG: e.totalMassG,
        maxFeasibleRatio: e.maxFeasibleRatio,
        assignedRatio: e.assignedRatio,
        recycledUsedG: e.recycledUsedG,
        virginUsedG: e.virginUsedG,
        bindingConstraint: e.bindingConstraint,
        properties: e.properties,
      })),
    };
  }

  return {
    computeReprocessingChain,
    degradedProperties,
    evaluateBlendProperties,
    meetsQualityRequirements,
    optimizeRecycledBlend,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerRecyclingBlend;
else globalThis.polymerRecyclingBlend = polymerRecyclingBlend;
