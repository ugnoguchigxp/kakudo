const polymerMaterialBalance = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  /**
   * 樹脂製造の材料収支（Material Balance）を計算し、質量保存・非負性・二重計上防止を検証する。
   *
   * システム境界定義:
   * - 外部境界投入 (Total External Allocated) = 新品樹脂在庫投入 + 外部調達再生樹脂在庫投入
   * - 工程投入押出量 (Gross Process Extruded) = 外部消費分 (新品消費 + 外部再生消費) + 工場内循環再利用分
   *   ※ 工場内循環再利用分 (internalRecycledReusedG) は「外部新規投入」に二重計上しない。
   * - 外部境界出口 = 良品製品重量 + 使用可能余剰在庫 (スプール残量 + 未使用再生在庫) + 最終廃棄量
   *   ※ 使用可能余剰在庫は廃棄量に含めない。
   */
  function computeMaterialBalance(input) {
    const virginAllocatedG = schema.assertNonNegative(input.virginAllocatedG ?? 0, "virginAllocatedG");
    const externalRecycledAllocatedG = schema.assertNonNegative(
      input.externalRecycledAllocatedG ?? 0,
      "externalRecycledAllocatedG"
    );

    const goodPartsG = schema.assertNonNegative(input.goodPartsG ?? 0, "goodPartsG");
    const goodPartsCount = schema.assertNonNegative(input.goodPartsCount ?? 0, "goodPartsCount");
    const defectPartsG = schema.assertNonNegative(input.defectPartsG ?? 0, "defectPartsG");
    const supportG = schema.assertNonNegative(input.supportG ?? 0, "supportG");
    const purgeDischargedG = schema.assertNonNegative(input.purgeDischargedG ?? 0, "purgeDischargedG");
    const purgeRedirectedToInfillG = schema.assertNonNegative(
      input.purgeRedirectedToInfillG ?? 0,
      "purgeRedirectedToInfillG"
    );
    const towerBrimRaftG = schema.assertNonNegative(input.towerBrimRaftG ?? 0, "towerBrimRaftG");
    const equipmentResidueG = schema.assertNonNegative(input.equipmentResidueG ?? 0, "equipmentResidueG");
    const nonRecyclablePurgeG = schema.assertNonNegative(
      input.nonRecyclablePurgeG ?? 0,
      "nonRecyclablePurgeG"
    );

    const collectionRate = schema.clamp(schema.assertNonNegative(input.collectionRate ?? 0.8, "collectionRate"), 0, 1);
    const shredSortLossRate = schema.clamp(
      schema.assertNonNegative(input.shredSortLossRate ?? 0.08, "shredSortLossRate"),
      0,
      1
    );
    const filamentYieldRate = schema.clamp(
      schema.assertNonNegative(input.filamentYieldRate ?? 0.88, "filamentYieldRate"),
      0,
      1
    );

    // 工程総排出・成形質量 (製品 + 不良 + サポート + 外部排出パージ + タワー/ブリム/ラフト + 機器残留)
    // ※ 製品充填領域へ有効転用されたパージ樹脂 (purgeRedirectedToInfillG) はすでに goodPartsG 等に含まれる製品質量の一部
    const grossScrapG = defectPartsG + supportG + purgeDischargedG + towerBrimRaftG + equipmentResidueG;
    const grossProcessExtrudedG = goodPartsG + grossScrapG;

    // 回収可能なスクラップ（機器内部残留および異種混合等による回収不可パージを除く）
    const nonRecyclablePurgeClampedG = Math.min(purgeDischargedG, nonRecyclablePurgeG);
    const recyclableCandidateG = Math.max(
      0,
      defectPartsG + supportG + (purgeDischargedG - nonRecyclablePurgeClampedG) + towerBrimRaftG
    );
    const nonRecoverableProcessG = equipmentResidueG + nonRecyclablePurgeClampedG;

    const collectedScrapG = recyclableCandidateG * collectionRate;
    const uncollectedScrapG = (recyclableCandidateG - collectedScrapG) + nonRecoverableProcessG;

    const shredSortLossG = collectedScrapG * shredSortLossRate;
    const afterShredG = collectedScrapG - shredSortLossG;
    const filamentExtrusionLossG = afterShredG * (1 - filamentYieldRate);
    const reprocessingLossG = shredSortLossG + filamentExtrusionLossG;
    const recoveredUsableRecycledG = afterShredG - filamentExtrusionLossG;

    // 工場内循環で次の工程に再投入された再生樹脂（回収可能再生量および工程需要の小さい方を超えない）
    const requestedInternalReuseG = schema.assertNonNegative(
      input.internalRecycledReusedG ?? 0,
      "internalRecycledReusedG"
    );
    const internalRecycledReusedG = Math.min(requestedInternalReuseG, recoveredUsableRecycledG, grossProcessExtrudedG);

    // 外部由来樹脂の消費内訳（内部循環を差し引いた正味外部消費）
    const externalNeededForProcessG = Math.max(0, grossProcessExtrudedG - internalRecycledReusedG);
    const externalRecycledConsumedG = Math.min(externalRecycledAllocatedG, externalNeededForProcessG);
    const virginConsumedG = Math.max(0, externalNeededForProcessG - externalRecycledConsumedG);

    // もし新品割当量が与えられていれば、未使用分はスプール余剰在庫となる（自動補完も許可）
    const effectiveVirginAllocatedG = Math.max(virginAllocatedG, virginConsumedG);
    const spoolVirginSurplusG = effectiveVirginAllocatedG - virginConsumedG;
    const spoolExternalRecycledSurplusG = externalRecycledAllocatedG - externalRecycledConsumedG;
    const recycledBufferSurplusG = recoveredUsableRecycledG - internalRecycledReusedG;

    // 使用可能余剰樹脂（在庫として保持され、廃棄量ではない）
    const usableSurplusG = spoolVirginSurplusG + spoolExternalRecycledSurplusG + recycledBufferSurplusG;

    // 最終廃棄量 = 回収されなかった廃棄物 + 再加工損失
    const finalDisposalG = uncollectedScrapG + reprocessingLossG;

    // 外部境界総投入量（内部循環の二重計上なし）
    const totalExternalAllocatedG = effectiveVirginAllocatedG + externalRecycledAllocatedG;
    const totalExternalConsumedG = virginConsumedG + externalRecycledConsumedG;

    // 質量保存検証:
    // 1. 工程レベル: 新品消費 + 外部再生消費 + 内部再生消費 === 工程総押出量
    const processBalanceErrorG = Math.abs(
      (virginConsumedG + externalRecycledConsumedG + internalRecycledReusedG) - grossProcessExtrudedG
    );
    // 2. スクラップ再加工レベル: 回収可能・不可総スクラップ === 未回収 + 再加工損失 + 再生在庫化 + 内部循環
    const scrapBalanceErrorG = Math.abs(
      grossScrapG - (finalDisposalG + recycledBufferSurplusG + internalRecycledReusedG)
    );
    // 3. システム境界全体: 外部総配分投入 === 良品 + 使用可能余剰在庫 + 最終廃棄
    const systemOutputsG = goodPartsG + usableSurplusG + finalDisposalG;
    const conservationErrorG = Math.abs(totalExternalAllocatedG - systemOutputsG);

    // 評価指標（分子・分母・システム境界を明示）
    const systemNetDenominatorG = goodPartsG + finalDisposalG; // = totalExternalConsumedG - recycledBufferSurplusG
    const materialYield = systemNetDenominatorG > 0 ? goodPartsG / systemNetDenominatorG : 0;
    const grossProcessYield = grossProcessExtrudedG > 0 ? goodPartsG / grossProcessExtrudedG : 0;
    const wasteRate = systemNetDenominatorG > 0 ? finalDisposalG / systemNetDenominatorG : 0;
    const resinPerGoodPartG = goodPartsCount > 0 ? totalExternalConsumedG / goodPartsCount : Infinity;
    const virginPerGoodPartG = goodPartsCount > 0 ? virginConsumedG / goodPartsCount : Infinity;
    const goodPartsPerKgVirgin = virginConsumedG > 0 ? (goodPartsCount * 1000) / virginConsumedG : 0;
    const recycledContentRate =
      grossProcessExtrudedG > 0
        ? (externalRecycledConsumedG + internalRecycledReusedG) / grossProcessExtrudedG
        : 0;

    const kpis = {
      totalMaterialInputG: {
        value: totalExternalConsumedG,
        unit: "g",
        label: "総材料投入量（外部正味消費）",
        formula: "新品消費量 + 外部再生樹脂消費量（工場内循環は非二重計上）",
        numeratorLabel: "外部由来消費樹脂量",
        denominatorLabel: "—",
        boundary: "工場ゲート境界（スプール余剰在庫は控除、内部循環の二重計上なし）",
      },
      virginConsumedG: {
        value: virginConsumedG,
        unit: "g",
        label: "新品樹脂消費量",
        formula: "工程押出総量 - 内部循環再生量 - 外部再生消費量",
        numeratorLabel: "新品樹脂実消費量",
        denominatorLabel: "—",
        boundary: "工場ゲート境界（未使用スプール残量は除外）",
      },
      materialYield: {
        value: materialYield,
        unit: "ratio",
        label: "材料歩留まり（正味システム歩留まり）",
        formula: "良品重量 / (良品重量 + 最終廃棄量)",
        numeratorLabel: "良品に使用された樹脂重量 (g)",
        denominatorLabel: "良品重量 + 最終廃棄量 (g) ※余剰在庫は分母から除外",
        boundary: "工場＋社内リサイクル境界（余剰在庫を廃棄とみなさない）",
        grossProcessYield,
      },
      resinPerGoodPartG: {
        value: resinPerGoodPartG,
        unit: "g/個",
        label: "良品1個あたりの樹脂消費量",
        formula: "総材料投入量（外部正味消費） / 良品生産数",
        numeratorLabel: "外部正味消費樹脂量 (g)",
        denominatorLabel: "良品生産数 (個)",
        boundary: "工場ゲート境界",
        virginPerGoodPartG,
      },
      goodPartsPerKgVirgin: {
        value: goodPartsPerKgVirgin,
        unit: "個/kg",
        label: "新品樹脂1kgあたりの良品生産数",
        formula: "1000 × 良品生産数 / 新品樹脂消費量(g)",
        numeratorLabel: "良品生産数 × 1000 (個·g/kg)",
        denominatorLabel: "新品樹脂消費量 (g)",
        boundary: "工場ゲート境界（中心的な問い指標）",
      },
      wasteRate: {
        value: wasteRate,
        unit: "ratio",
        label: "最終廃棄率",
        formula: "最終廃棄量 / (良品重量 + 最終廃棄量)",
        numeratorLabel: "最終廃棄量 (未回収屑 + 粉砕/再押出損失 + 機器残留) (g)",
        denominatorLabel: "良品重量 + 最終廃棄量 (g) ※使用可能余剰在庫を除外",
        boundary: "工場＋社内リサイクル境界",
      },
      recycledContentRate: {
        value: recycledContentRate,
        unit: "ratio",
        label: "再生材利用率",
        formula: "(外部再生消費量 + 内部循環再生量) / 工程総押出量",
        numeratorLabel: "再生由来投入量（外部再生 + 内部循環）(g)",
        denominatorLabel: "工程総押出量 (g)",
        boundary: "造形工程内部境界",
      },
    };

    return {
      // 投入側
      virginAllocatedG: effectiveVirginAllocatedG,
      externalRecycledAllocatedG,
      totalExternalAllocatedG,
      virginConsumedG,
      externalRecycledConsumedG,
      internalRecycledReusedG,
      totalExternalConsumedG,
      grossProcessExtrudedG,

      // 工程内行き先
      goodPartsG,
      goodPartsCount,
      defectPartsG,
      supportG,
      purgeDischargedG,
      purgeRedirectedToInfillG,
      towerBrimRaftG,
      equipmentResidueG,
      nonRecyclablePurgeG: nonRecyclablePurgeClampedG,

      // 回収・再加工・余剰・廃棄
      grossScrapG,
      recyclableCandidateG,
      collectedScrapG,
      uncollectedScrapG,
      shredSortLossG,
      filamentExtrusionLossG,
      reprocessingLossG,
      recoveredUsableRecycledG,
      recycledBufferSurplusG,
      spoolVirginSurplusG,
      spoolExternalRecycledSurplusG,
      usableSurplusG,
      finalDisposalG,

      // 保存則検証
      processBalanceErrorG,
      scrapBalanceErrorG,
      conservationErrorG,
      massConserved: conservationErrorG < 1e-6 && processBalanceErrorG < 1e-6 && scrapBalanceErrorG < 1e-6,

      // KPIs
      kpis,
    };
  }

  function buildSankeyGraph(balance) {
    const nodes = [
      { id: "virgin_stock", label: "新品樹脂在庫", col: 0, color: "#1d5e4c" },
      { id: "ext_recycled_stock", label: "外部再生在庫", col: 0, color: "#3b8272" },
      { id: "process", label: "造形工程", col: 1, color: "#2c6b8e" },
      { id: "good", label: "良品製品", col: 2, color: "#1f7a53" },
      { id: "scrap_pool", label: "回収対象スクラップ", col: 2, color: "#b57d2f" },
      { id: "nonrecyclable", label: "機器残留・回収不可", col: 2, color: "#8f3f49" },
      { id: "spool_surplus", label: "スプール余剰在庫", col: 3, color: "#52796f" },
      { id: "reprocess", label: "回収・再加工", col: 3, color: "#3d8578" },
      { id: "reused", label: "工程内循環再利用", col: 4, color: "#2d8a68" },
      { id: "recycled_surplus", label: "再生余剰在庫", col: 4, color: "#68988c" },
      { id: "disposal", label: "最終廃棄量", col: 4, color: "#a63a45" },
    ];

    const rawLinks = [
      { source: "virgin_stock", target: "process", value: balance.virginConsumedG, label: "新品消費" },
      { source: "virgin_stock", target: "spool_surplus", value: balance.spoolVirginSurplusG, label: "スプール残" },
      { source: "ext_recycled_stock", target: "process", value: balance.externalRecycledConsumedG, label: "外部再生消費" },
      { source: "ext_recycled_stock", target: "spool_surplus", value: balance.spoolExternalRecycledSurplusG, label: "再生残" },
      { source: "process", target: "good", value: balance.goodPartsG, label: "良品" },
      { source: "process", target: "scrap_pool", value: balance.recyclableCandidateG, label: "不良・サポート・パージ・タワー" },
      {
        source: "process",
        target: "nonrecyclable",
        value: balance.equipmentResidueG + balance.nonRecyclablePurgeG,
        label: "機器残留・混入不可",
      },
      { source: "scrap_pool", target: "reprocess", value: balance.collectedScrapG, label: "回収分" },
      {
        source: "scrap_pool",
        target: "disposal",
        value: Math.max(0, balance.recyclableCandidateG - balance.collectedScrapG),
        label: "未回収損失",
      },
      {
        source: "nonrecyclable",
        target: "disposal",
        value: balance.equipmentResidueG + balance.nonRecyclablePurgeG,
        label: "回収不可廃棄",
      },
      { source: "reprocess", target: "reused", value: balance.internalRecycledReusedG, label: "内部循環再投入" },
      { source: "reprocess", target: "recycled_surplus", value: balance.recycledBufferSurplusG, label: "再生可能余剰" },
      { source: "reprocess", target: "disposal", value: balance.reprocessingLossG, label: "粉砕・再押出損失" },
    ];

    const links = rawLinks.filter((link) => link.value > 1e-6);
    return { nodes, links };
  }

  return {
    computeMaterialBalance,
    buildSankeyGraph,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerMaterialBalance;
else globalThis.polymerMaterialBalance = polymerMaterialBalance;
