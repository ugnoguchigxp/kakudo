const polymerScenarios = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const ledger = local ? require("./ledger-data.js") : globalThis.polymerYieldLedger;
  const schema = local ? require("../../src/kakudo/js/polymer/schema.js") : globalThis.Kakudo.polymer.schema;

  function est(id, fallback) {
    const entry = ledger?.estimates?.[id];
    return entry ? Number(entry.typical) : fallback;
  }

  function createBaseFactory() {
    const partWeightG = est("E-001", 30);
    const supportPerPartG = est("E-002", 5);
    const purgePerBatchG = est("E-003", 60);
    const baseBatchFailProb = est("E-004", 3) / 100;
    const timePerPartMin = est("E-005", 45);
    const virginCostPerKg = est("E-006", 2800);
    const reprocessCostPerKg = est("E-007", 950);
    const collectionRate = est("E-008", 80) / 100;
    const shredSortLossRate = est("E-009", 8) / 100;
    const filamentYieldRate = est("E-010", 88) / 100;
    const impactRetentionPerGen = est("E-011", 78) / 100;
    const tensileRetentionPerGen = est("E-012", 92) / 100;
    const equipmentResiduePerBatchG = est("E-013", 4);
    const blackToWhiteG = est("E-014", 105);
    const whiteToBlackG = est("E-015", 18);
    const crossResinBaseG = est("E-016", 135);
    const maxPlateCapacity = Math.round(est("E-017", 20));
    const machineRatePerHr = est("E-018", 420);
    const electricityCostPerKwh = est("E-019", 32);
    const laborRatePerHr = est("E-020", 2400);
    const maxRecycleGen = Math.round(est("E-021", 3));
    const minImpactGeneral = est("E-022", 12);

    const printers = [
      {
        id: "P1",
        model: "CoreXY-A",
        name: "1号機 CoreXY-A (AMS対応・途中交換可)",
        plateWidthMm: 250,
        plateDepthMm: 250,
        canMidSwap: true,
        supportsFlushIntoInfill: true,
        maxTempC: 300,
      },
      {
        id: "P2",
        model: "CoreXY-B",
        name: "2号機 CoreXY-B (AMS対応・途中交換可)",
        plateWidthMm: 250,
        plateDepthMm: 250,
        canMidSwap: true,
        supportsFlushIntoInfill: true,
        maxTempC: 300,
      },
      {
        id: "P3",
        model: "Single-C",
        name: "3号機 Single-C (単色機・途中交換不可)",
        plateWidthMm: 220,
        plateDepthMm: 220,
        canMidSwap: false,
        supportsFlushIntoInfill: false,
        maxTempC: 260,
      },
    ];

    const jobs = [
      {
        id: "J1",
        name: "センサー外装カバー (白)",
        stateKey: "PLA:white",
        demandQty: 12,
        partWeightG,
        supportPerPartG,
        batchPurgeG: 0,
        towerBrimPerBatchG: 5,
        durationMin: 180,
        dueMin: 720,
        maxPlateCapacity,
        footprintMm: { w: 48, h: 42 },
        allowRecycled: true,
        maxBlendCap: 0.65,
        qualityRequirements: { minImpactKJm2: minImpactGeneral, minTensileMPa: 48 },
      },
      {
        id: "J2",
        name: "配電ボックス蓋 (黒)",
        stateKey: "PLA:black",
        demandQty: 15,
        partWeightG: 28,
        supportPerPartG: 3,
        batchPurgeG: 0,
        towerBrimPerBatchG: 5,
        durationMin: 195,
        dueMin: 840,
        maxPlateCapacity,
        footprintMm: { w: 46, h: 46 },
        allowRecycled: true,
        maxBlendCap: 0.85,
        qualityRequirements: { minImpactKJm2: 11, minTensileMPa: 45 },
      },
      {
        id: "J3",
        name: "識別タグプレート (赤)",
        stateKey: "PLA:red",
        demandQty: 10,
        partWeightG: 22,
        supportPerPartG: 2,
        batchPurgeG: 0,
        towerBrimPerBatchG: 4,
        durationMin: 140,
        dueMin: 680,
        maxPlateCapacity,
        footprintMm: { w: 40, h: 35 },
        allowRecycled: true,
        maxBlendCap: 0.5,
        qualityRequirements: { minImpactKJm2: 13, maxColorDeltaE: 3.0 },
      },
      {
        id: "J4",
        name: "ロゴ入り操作パネル (多色)",
        stateKey: "PLA:white",
        isMultiColor: true,
        demandQty: 8,
        partWeightG: 34,
        supportPerPartG: 4,
        batchPurgeG: purgePerBatchG,
        towerBrimPerBatchG: 14,
        durationMin: 260,
        dueMin: 980,
        maxPlateCapacity: 12,
        footprintMm: { w: 58, h: 52 },
        allowRecycled: false, // 外観・精度基準のため再生材不可
        qualityRequirements: { minImpactKJm2: 17, maxColorDeltaE: 1.0 },
      },
      {
        id: "J5",
        name: "医療器具トレイ (白・衛生用途)",
        stateKey: "PETG:white",
        demandQty: 6,
        partWeightG: 42,
        supportPerPartG: 6,
        batchPurgeG: 0,
        towerBrimPerBatchG: 6,
        durationMin: 220,
        dueMin: 1080,
        maxPlateCapacity: 10,
        footprintMm: { w: 62, h: 50 },
        allowRecycled: false, // 衛生用途で再生材禁止
        qualityRequirements: { minImpactKJm2: 28, minTensileMPa: 48 },
      },
      {
        id: "J6",
        name: "治具スペーサー (青)",
        stateKey: "PLA:blue",
        demandQty: 14,
        partWeightG: 25,
        supportPerPartG: 2,
        batchPurgeG: 0,
        towerBrimPerBatchG: 4,
        durationMin: 170,
        dueMin: 960,
        maxPlateCapacity,
        footprintMm: { w: 42, h: 42 },
        allowRecycled: true,
        maxBlendCap: 0.8,
        qualityRequirements: { minImpactKJm2: 12, minDimStability: 0.85 },
      },
    ];

    const spools = [
      { id: "SP-01", resin: "PLA", color: "white", remainingG: 185, costPerKg: 2800, expiresOn: "2027-06-01", moisturePct: 0.04, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-02", resin: "PLA", color: "white", remainingG: 850, costPerKg: 2800, expiresOn: "2027-08-01", moisturePct: 0.03, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-03", resin: "PLA", color: "black", remainingG: 140, costPerKg: 2800, expiresOn: "2027-05-01", moisturePct: 0.04, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-04", resin: "PLA", color: "black", remainingG: 900, costPerKg: 2800, expiresOn: "2027-09-01", moisturePct: 0.03, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-05", resin: "PLA", color: "red", remainingG: 620, costPerKg: 2950, expiresOn: "2027-07-01", moisturePct: 0.04, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-06", resin: "PLA", color: "blue", remainingG: 160, costPerKg: 2900, expiresOn: "2027-04-01", moisturePct: 0.05, isDried: true, compatiblePrinters: ["P1", "P2"] },
      { id: "SP-07", resin: "PLA", color: "blue", remainingG: 750, costPerKg: 2900, expiresOn: "2027-09-01", moisturePct: 0.03, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-08", resin: "PETG", color: "white", remainingG: 950, costPerKg: 3400, expiresOn: "2027-08-01", moisturePct: 0.03, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
      { id: "SP-09", resin: "PLA", color: "white", remainingG: 400, costPerKg: 2800, expiresOn: "2025-11-01", moisturePct: 0.14, isDried: false, compatiblePrinters: ["P1", "P2"] }, // 期限切れ・吸湿
    ];

    const purgeTargets = [
      {
        id: "PT-J2",
        name: "配電ボックス蓋 (黒・内部充填)",
        resin: "PLA",
        color: "black",
        demandQty: 15,
        infillCapacityPerPartG: 9,
        supportsFlushIntoInfill: true,
        lightColorShellOnly: false,
        allowDarkInfill: true,
        wallLoops: 3,
        safetyCritical: false,
        minMechanicalRetentionPct: 85,
        printerId: "P1",
        latestWindowEndMin: 2000,
      },
      {
        id: "PT-J6",
        name: "治具スペーサー (青・厚壁充填)",
        resin: "PLA",
        color: "blue",
        demandQty: 14,
        infillCapacityPerPartG: 8,
        supportsFlushIntoInfill: true,
        lightColorShellOnly: false,
        allowDarkInfill: true,
        wallLoops: 4,
        safetyCritical: false,
        minMechanicalRetentionPct: 85,
        printerId: "P2",
        latestWindowEndMin: 2000,
      },
      {
        id: "PT-J5-PETG",
        name: "医療器具トレイ (PETG・混合禁止)",
        resin: "PETG",
        color: "white",
        demandQty: 6,
        infillCapacityPerPartG: 12,
        supportsFlushIntoInfill: true,
        safetyCritical: true,
      },
      {
        id: "PT-DUMMY",
        name: "ダミーパージブロック (不要品・削減計上禁止)",
        resin: "PLA",
        color: "black",
        demandQty: 0,
        isDummyPurgeObject: true,
        requestedDummyG: 120,
        infillCapacityPerPartG: 40,
        supportsFlushIntoInfill: true,
      },
    ];

    const multiColorProduct = {
      id: "MC-01",
      name: "ロゴ入り操作パネル (多色)",
      singleSwitchFlushG: 14,
      towerPerLayerG: 0.45,
      layerSequence: [
        { z: 1, materials: ["PLA:white", "PLA:black"] },
        { z: 2, materials: ["PLA:white", "PLA:black", "PLA:red"] },
        { z: 3, materials: ["PLA:red", "PLA:white"] },
        { z: 4, materials: ["PLA:white", "PLA:blue"] },
        { z: 5, materials: ["PLA:blue", "PLA:black", "PLA:white"] },
        { z: 6, materials: ["PLA:white", "PLA:black"] },
      ],
    };

    return {
      processType: "fdm",
      seed: 20261205,
      mcTrials: 350,
      initialResinState: "PLA:black",
      endResinState: "PLA:white",
      recycledInventoryG: 240,
      nonRecyclablePurgeG: 22,
      spoolSwapPurgeG: 14,
      spoolSwapTimeMin: 6,
      matrixOverrides: { blackToWhiteG, whiteToBlackG, crossResinBaseG },
      batchParams: {
        printerModel: printers[0].model,
        resin: "PLA",
        modelMode: "simple",
        partWeightG,
        supportPerPartG,
        purgePerBatchG,
        requiredGoodQty: 20,
        maxPlateCapacity,
        batchSize: 10,
        timePerPartMin,
        purgeTimeMin: 8,
        setupTimeMin: 12,
        baseBatchFailProb,
        basePartFailProb: est("E-023", 1.2) / 100,
        couplingRiskPerPart: 0.012,
        failureModelId: "part_coupled",
        canSkipFailedObject: true,
        equipmentResiduePerBatchG,
        materialCostPerKg: virginCostPerKg,
        machineRatePerHr,
        powerKw: 0.18,
        electricityCostPerKwh,
        laborRatePerHr,
        deadlineMin: 1600,
      },
      recyclingParams: {
        collectionRate,
        shredSortLossRate,
        filamentYieldRate,
        reprocessCostPerKg,
        recycledCostPerKg: reprocessCostPerKg + 150,
        storageCostPerKgMonth: 120,
        reprocessorCapacityG: 10000,
        recycledGeneration: 1,
        maxRecycleGen,
        impactRetentionPerGen,
        tensileRetentionPerGen,
        blendPropertyModel: "linear",
      },
      printers,
      jobs,
      spools,
      purgeTargets,
      multiColorProduct,
      sampleMeasurements: [
        {
          id: "LOG-01",
          sourceType: "synthetic",
          printerModel: "CoreXY-A",
          slicerVersion: "OrcaSlicer 2.2",
          resin: "PLA",
          color: "white",
          partWeightG: 30,
          supportWeightG: 6.2,
          slicerSupportG: 5.0,
          purgeWeightG: 74,
          slicerPurgeG: 60,
          estimatedTimeMin: 240,
          actualTimeMin: 268,
          beforeWeightG: 1000,
          afterWeightG: 768,
          totalCount: 5,
          goodCount: 4,
          defectCount: 1,
          stopTimeMin: 190,
          printSettings: "0.2mm / 210C / gyroid 15%",
          measurementConditions: "23C 48%RH 校正済電子天秤",
        },
        {
          id: "LOG-02",
          sourceType: "synthetic",
          printerModel: "CoreXY-B",
          slicerVersion: "PrusaSlicer 2.8",
          resin: "PLA",
          color: "black",
          partWeightG: 28,
          supportWeightG: 3.4,
          slicerSupportG: 3.0,
          purgeWeightG: 69,
          slicerPurgeG: 60,
          estimatedTimeMin: 210,
          actualTimeMin: 229,
          beforeWeightG: 850,
          afterWeightG: 545,
          totalCount: 8,
          goodCount: 7,
          defectCount: 1,
          stopTimeMin: 165,
          printSettings: "0.2mm / 205C / grid 20%",
          measurementConditions: "23C 48%RH 校正済電子天秤",
        },
      ],
    };
  }

  const PRESETS = [
    {
      id: "batch-multicolor",
      label: "1. 多色バッチ集約",
      description: "同一の多色製品（30g・サポート5g・パージ60g・20個）をまとめて造形することで1個あたりパージ量とタワー消費を削減します。",
      build(base) {
        return {
          ...base,
          batchParams: {
            ...base.batchParams,
            modelMode: "simple",
            partWeightG: 30,
            supportPerPartG: 5,
            purgePerBatchG: 60,
            requiredGoodQty: 20,
            baseBatchFailProb: 0.02,
            basePartFailProb: 0.005,
            couplingRiskPerPart: 0.002,
            failureModelId: "constant",
            batchSize: 20,
          },
        };
      },
    },
    {
      id: "failure-risk-batch",
      label: "2. 失敗リスクと最適バッチ",
      description: "大規模プレートでの定着不良・連鎖失敗リスクが高い条件では、20個同時より中〜小規模バッチの方が期待材料費・単発損失が小さくなります。",
      build(base) {
        return {
          ...base,
          batchParams: {
            ...base.batchParams,
            modelMode: "advanced",
            partWeightG: 30,
            supportPerPartG: 5,
            purgePerBatchG: 60,
            requiredGoodQty: 20,
            baseBatchFailProb: 0.06,
            basePartFailProb: 0.02,
            couplingRiskPerPart: 0.042,
            failureModelId: "part_coupled",
            batchSize: 5,
          },
        };
      },
    },
    {
      id: "color-sequence",
      label: "3. 非対称色切替順序",
      description: "黒→白(105g) と 白→黒(18g) の非対称パージ行列に基づき、投入順序を変えるだけでパージ廃棄量を大幅に削減します。",
      build(base) {
        return {
          ...base,
          initialResinState: "PLA:white",
          endResinState: "PLA:black",
          jobs: [
            { ...base.jobs[1], id: "J-B1", name: "ハウジング (黒)", stateKey: "PLA:black", demandQty: 8 },
            { ...base.jobs[0], id: "J-W1", name: "カバー (白)", stateKey: "PLA:white", demandQty: 8 },
            { ...base.jobs[2], id: "J-R1", name: "警告タグ (赤)", stateKey: "PLA:red", demandQty: 8 },
            { ...base.jobs[5], id: "J-BL1", name: "治具 (青)", stateKey: "PLA:blue", demandQty: 8 },
            { ...base.jobs[0], id: "J-W2", name: "カバー小 (白)", stateKey: "PLA:white", demandQty: 6 },
            { ...base.jobs[1], id: "J-B2", name: "キャップ (黒)", stateKey: "PLA:black", demandQty: 6 },
          ],
        };
      },
    },
    {
      id: "purge-infill",
      label: "4. パージの充填転用",
      description: "排出予定の同種PLAパージを既存需要製品（配電蓋・治具スペーサー）の内部充填へ最小費用流で転用し、新品投入を削減します（異種PETGやダミー品は除外）。",
      build(base) {
        return {
          ...base,
          jobs: base.jobs.map((j) => ({ ...j, batchPurgeG: j.batchPurgeG || 45 })),
          purgeTargets: base.purgeTargets.map((t) =>
            t.id === "PT-J2" ? { ...t, infillCapacityPerPartG: 18 } : t
          ),
        };
      },
    },
    {
      id: "spool-remnants",
      label: "5. 残存スプール消化",
      description: "残量が少ない端材スプール（140g〜185g）を途中交換可/不可の機種制約と交換時追加パージを踏まえて最適割当します。",
      build(base) {
        return {
          ...base,
          spools: [
            { id: "SP-REM1", resin: "PLA", color: "white", remainingG: 155, costPerKg: 2800, expiresOn: "2027-06-01", moisturePct: 0.04, isDried: true, compatiblePrinters: ["P1", "P2"] },
            { id: "SP-REM2", resin: "PLA", color: "white", remainingG: 175, costPerKg: 2800, expiresOn: "2027-06-01", moisturePct: 0.04, isDried: true, compatiblePrinters: ["P1", "P2"] },
            { id: "SP-NEW1", resin: "PLA", color: "white", remainingG: 900, costPerKg: 2800, expiresOn: "2027-09-01", moisturePct: 0.03, isDried: true, compatiblePrinters: ["P1", "P2", "P3"] },
            ...base.spools.slice(2),
          ],
        };
      },
    },
    {
      id: "recycled-quality-limit",
      label: "6. 再生材と品質制約",
      description: "区分線形劣化モデルと製品ごとの衝撃強さ・色差要件・再生使用禁止区分により、安全な再生配合率上限が自動的に決定されます。",
      build(base) {
        return {
          ...base,
          recycledInventoryG: 950,
          recyclingParams: {
            ...base.recyclingParams,
            blendPropertyModel: "piecewise",
            recycledGeneration: 2,
          },
        };
      },
    },
    {
      id: "cost-vs-deadline",
      label: "7. 材料費 vs 納期競合",
      description: "パージ最小の色まとめ順序・大型バッチと、急ぎの納期遵守を優先する順序・分割バッチが競合し、パレートフロント上でトレードオフが現れます。",
      build(base) {
        return {
          ...base,
          jobs: [
            { ...base.jobs[0], id: "J-URG1", name: "特急部品 (白)", stateKey: "PLA:white", dueMin: 340, durationMin: 180 },
            { ...base.jobs[1], id: "J-BLK1", name: "ベース (黒)", stateKey: "PLA:black", dueMin: 1200, durationMin: 210 },
            { ...base.jobs[0], id: "J-WHT2", name: "通常カバー (白)", stateKey: "PLA:white", dueMin: 1250, durationMin: 170 },
            { ...base.jobs[4], id: "J-URG2", name: "特急医療 (PETG)", stateKey: "PETG:white", dueMin: 460, durationMin: 200 },
            { ...base.jobs[5], id: "J-BLU1", name: "治具 (青)", stateKey: "PLA:blue", dueMin: 900, durationMin: 160 },
          ],
        };
      },
    },
    {
      id: "measured-calibration",
      label: "8. 実測値による計画更新",
      description: "機種・材料・8個バッチが一致する合成ログで、停止率・個別不良率・パージ量を校正します。",
      build(base) {
        return {
          ...base,
          autoApplyCalibration: true,
          sampleMeasurements: [
            {
              id: "LOG-A1",
              sourceType: "synthetic",
              batchStatus: "completed",
              inspectedCount: 8,
              printerModel: "CoreXY-A",
              slicerVersion: "OrcaSlicer 2.2",
              resin: "PLA",
              color: "white",
              partWeightG: 30,
              supportWeightG: 6.4,
              slicerSupportG: 5.0,
              purgeWeightG: 78,
              slicerPurgeG: 60,
              estimatedTimeMin: 240,
              actualTimeMin: 285,
              beforeWeightG: 1000,
              afterWeightG: 688,
              totalCount: 8,
              goodCount: 6,
              defectCount: 2,
              printSettings: "0.2mm / 215C",
              measurementConditions: "24C 55%RH 電子天秤",
            },
            {
              id: "LOG-A2",
              sourceType: "synthetic",
              batchStatus: "stopped",
              printerModel: "CoreXY-B",
              slicerVersion: "OrcaSlicer 2.2",
              resin: "PLA",
              color: "black",
              partWeightG: 30,
              supportWeightG: 6.1,
              slicerSupportG: 5.0,
              purgeWeightG: 74,
              slicerPurgeG: 60,
              estimatedTimeMin: 230,
              actualTimeMin: 265,
              beforeWeightG: 900,
              afterWeightG: 602,
              totalCount: 8,
              stopTimeMin: 140,
              printSettings: "0.2mm / 215C",
              measurementConditions: "24C 55%RH 電子天秤",
            },
          ],
        };
      },
    },
  ];

  function buildScenario(presetId = "batch-multicolor") {
    const base = createBaseFactory();
    const preset = PRESETS.find((p) => p.id === presetId) || PRESETS[0];
    return { presetId: preset.id, preset, ...preset.build(base) };
  }

  return {
    PRESETS,
    createBaseFactory,
    buildScenario,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerScenarios;
else globalThis.polymerScenarios = polymerScenarios;
