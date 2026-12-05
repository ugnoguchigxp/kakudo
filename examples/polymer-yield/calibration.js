const polymerCalibration = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  const REQUIRED_FIELDS = [
    "printerModel",
    "slicerVersion",
    "resin",
    "color",
    "partWeightG",
    "supportWeightG",
    "purgeWeightG",
    "estimatedTimeMin",
    "actualTimeMin",
    "beforeWeightG",
    "afterWeightG",
    "totalCount",
    "goodCount",
    "defectCount",
  ];

  function normalizeRecord(raw, idx = 0) {
    const partWeightG = Number(raw.partWeightG ?? 30);
    const supportWeightG = Number(raw.supportWeightG ?? 5);
    const purgeWeightG = Number(raw.purgeWeightG ?? 60);
    const estPurgeG = Number(raw.slicerPurgeG ?? purgeWeightG);
    const estSupportG = Number(raw.slicerSupportG ?? supportWeightG);
    const estimatedTimeMin = Number(raw.estimatedTimeMin ?? 60);
    const actualTimeMin = Number(raw.actualTimeMin ?? estimatedTimeMin);
    const beforeWeightG = Number(raw.beforeWeightG ?? 1000);
    const afterWeightG = Number(raw.afterWeightG ?? beforeWeightG - (partWeightG + supportWeightG + purgeWeightG));
    const totalCount = Math.max(1, Math.round(Number(raw.totalCount ?? 1)));
    const goodCount = Math.max(0, Math.min(totalCount, Math.round(Number(raw.goodCount ?? totalCount))));
    const defectCount = Math.max(0, Math.round(Number(raw.defectCount ?? totalCount - goodCount)));

    return {
      id: raw.id || `MEAS-${idx + 1}`,
      printerModel: String(raw.printerModel || "CoreXY-250"),
      slicerVersion: String(raw.slicerVersion || "OrcaSlicer 2.2"),
      resin: String(raw.resin || "PLA"),
      color: String(raw.color || "white"),
      partWeightG,
      supportWeightG,
      purgeWeightG,
      slicerSupportG: estSupportG,
      slicerPurgeG: estPurgeG,
      estimatedTimeMin,
      actualTimeMin,
      beforeWeightG,
      afterWeightG,
      actualScaleConsumedG: Math.max(0, beforeWeightG - afterWeightG),
      totalCount,
      goodCount,
      defectCount,
      stopTimeMin: raw.stopTimeMin != null && raw.stopTimeMin !== "" ? Number(raw.stopTimeMin) : null,
      printSettings: String(raw.printSettings || "0.2mm / 210C / 15% gyroid"),
      measurementConditions: String(raw.measurementConditions || "23C 45%RH 校正済電子天秤"),
      sourceType: "measured",
    };
  }

  function parseMeasurementsCSV(csvText) {
    const lines = String(csvText || "")
      .trim()
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    if (lines.length < 2) return [];
    const headers = lines[0].split(",").map((h) => h.trim());
    return lines.slice(1).map((line, idx) => {
      const cells = line.split(",").map((c) => c.trim());
      const obj = {};
      headers.forEach((h, i) => {
        if (cells[i] !== undefined) obj[h] = cells[i];
      });
      return normalizeRecord(obj, idx);
    });
  }

  function parseMeasurementsJSON(jsonText) {
    const data = JSON.parse(jsonText);
    const arr = Array.isArray(data) ? data : data.records || [];
    return arr.map((item, idx) => normalizeRecord(item, idx));
  }

  /**
   * スライサー推定値と実測値の乖離を集計し、モデルパラメータを校正する。
   */
  function calibrateFromMeasurements(baseScenario, records) {
    if (!records || records.length === 0) {
      return {
        recordCount: 0,
        purgeBiasRatio: 1,
        supportBiasRatio: 1,
        timeBiasRatio: 1,
        observedFailureRate: baseScenario.batchParams.baseBatchFailProb ?? 0.03,
        posteriorFailureRate: baseScenario.batchParams.baseBatchFailProb ?? 0.03,
        calibratedScenario: baseScenario,
        comparisons: [],
        reassessmentTargets: [],
      };
    }

    let sumEstPurge = 0;
    let sumActPurge = 0;
    let sumEstSupport = 0;
    let sumActSupport = 0;
    let sumEstTime = 0;
    let sumActTime = 0;
    let totalUnits = 0;
    let totalDefects = 0;
    let sumEstConsumed = 0;
    let sumActScaleConsumed = 0;

    const comparisons = records.map((r) => {
      const estPurge = Math.max(1, r.slicerPurgeG);
      const estSupport = Math.max(0.1, r.slicerSupportG * r.totalCount);
      const actSupport = r.supportWeightG * r.totalCount;
      const estTotalG = r.partWeightG * r.totalCount + estSupport + estPurge;
      const actTotalG = r.actualScaleConsumedG > 0 ? r.actualScaleConsumedG : r.partWeightG * r.totalCount + actSupport + r.purgeWeightG;

      sumEstPurge += estPurge;
      sumActPurge += r.purgeWeightG;
      sumEstSupport += estSupport;
      sumActSupport += actSupport;
      sumEstTime += r.estimatedTimeMin;
      sumActTime += r.actualTimeMin;
      sumEstConsumed += estTotalG;
      sumActScaleConsumed += actTotalG;
      totalUnits += r.totalCount;
      totalDefects += r.defectCount;

      return {
        id: r.id,
        label: `${r.resin} (${r.color}) ×${r.totalCount}`,
        estimatedG: schema.round(estTotalG, 1),
        actualG: schema.round(actTotalG, 1),
        estimatedTimeMin: r.estimatedTimeMin,
        actualTimeMin: r.actualTimeMin,
        defectRate: schema.round(r.defectCount / r.totalCount, 4),
      };
    });

    const purgeBiasRatio = sumEstPurge > 0 ? sumActPurge / sumEstPurge : 1;
    const supportBiasRatio = sumEstSupport > 0 ? sumActSupport / sumEstSupport : 1;
    const timeBiasRatio = sumEstTime > 0 ? sumActTime / sumEstTime : 1;
    const consumptionBiasRatio = sumEstConsumed > 0 ? sumActScaleConsumed / sumEstConsumed : 1;

    // Beta(alpha0, beta0) 共役事前分布によるベイズ更新
    const priorAlpha = 1.5;
    const priorBeta = 48.5; // 事前平均 3%
    const observedFailureRate = totalUnits > 0 ? totalDefects / totalUnits : 0.03;
    const posteriorFailureRate = (priorAlpha + totalDefects) / (priorAlpha + priorBeta + totalUnits);

    const calibratedScenario = {
      ...baseScenario,
      batchParams: {
        ...baseScenario.batchParams,
        purgePerBatchG: schema.round((baseScenario.batchParams.purgePerBatchG ?? 60) * purgeBiasRatio, 1),
        supportPerPartG: schema.round((baseScenario.batchParams.supportPerPartG ?? 5) * supportBiasRatio, 2),
        timePerPartMin: schema.round((baseScenario.batchParams.timePerPartMin ?? 45) * timeBiasRatio, 1),
        baseBatchFailProb: schema.round(posteriorFailureRate, 4),
        calibratedBatchFailProb: schema.round(posteriorFailureRate, 4),
        calibratedPartFailProb: schema.round(posteriorFailureRate * 0.5, 4),
        failureModelId: "calibrated",
      },
      jobs: (baseScenario.jobs || []).map((j) => ({
        ...j,
        supportPerPartG: schema.round((j.supportPerPartG ?? 5) * supportBiasRatio, 2),
        batchPurgeG: schema.round((j.batchPurgeG ?? 0) * purgeBiasRatio, 1),
        durationMin: schema.round((j.durationMin ?? 60) * timeBiasRatio, 1),
      })),
      calibrationApplied: true,
    };

    const reassessmentTargets = [];
    if (Math.abs(purgeBiasRatio - 1) > 0.05) {
      reassessmentTargets.push({ estimateId: "E-003", decisions: ["D-001", "D-004"], reason: "パージ実測比 " + schema.round(purgeBiasRatio, 2) + "倍" });
    }
    if (Math.abs(supportBiasRatio - 1) > 0.05) {
      reassessmentTargets.push({ estimateId: "E-002", decisions: ["D-001", "D-004"], reason: "サポート実測比 " + schema.round(supportBiasRatio, 2) + "倍" });
    }
    if (Math.abs(timeBiasRatio - 1) > 0.05) {
      reassessmentTargets.push({ estimateId: "E-005", decisions: ["D-001", "D-004"], reason: "造形時間実測比 " + schema.round(timeBiasRatio, 2) + "倍" });
    }
    if (Math.abs(posteriorFailureRate - (baseScenario.batchParams.baseBatchFailProb ?? 0.03)) > 0.01) {
      reassessmentTargets.push({ estimateId: "E-004", decisions: ["D-001", "D-004"], reason: `失敗率更新 ${(posteriorFailureRate * 100).toFixed(1)}%` });
    }

    return {
      recordCount: records.length,
      purgeBiasRatio: schema.round(purgeBiasRatio, 3),
      supportBiasRatio: schema.round(supportBiasRatio, 3),
      timeBiasRatio: schema.round(timeBiasRatio, 3),
      consumptionBiasRatio: schema.round(consumptionBiasRatio, 3),
      observedFailureRate: schema.round(observedFailureRate, 4),
      posteriorFailureRate: schema.round(posteriorFailureRate, 4),
      calibratedScenario,
      comparisons,
      reassessmentTargets,
    };
  }

  return {
    REQUIRED_FIELDS,
    normalizeRecord,
    parseMeasurementsCSV,
    parseMeasurementsJSON,
    calibrateFromMeasurements,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerCalibration;
else globalThis.polymerCalibration = polymerCalibration;
