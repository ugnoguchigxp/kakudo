const polymerCalibration = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;
  const { csvRows } = local ? require("../shared/csv.js") : globalThis.KakudoCsv;
  const measurementFields = [
    "partWeightG", "supportWeightG", "purgeWeightG", "slicerSupportG", "slicerPurgeG",
    "estimatedTimeMin", "actualTimeMin", "beforeWeightG", "afterWeightG", "stopTimeMin",
  ];
  const metadataFields = ["printerModel", "slicerVersion", "resin", "color", "printSettings", "measurementConditions"];
  const priorStrength = 50;

  function text(value) {
    return value == null ? "" : String(value).trim();
  }

  function number(raw, field, integer = false) {
    const value = raw[field];
    if (value == null || (typeof value === "string" && !value.trim())) return null;
    const parsed = typeof value === "string" ? Number(value) : value;
    if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isSafeInteger(parsed))) {
      throw new RangeError(`${field} は 0 以上の${integer ? "整数" : "数値"}で入力してください。`);
    }
    return parsed;
  }

  function normalizeRecord(raw, index = 0) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError("測定記録を指定してください。");
    const batchId = text(Object.hasOwn(raw, "batchId") ? raw.batchId : raw.id) || null;
    const batchStatus = text(raw.batchStatus) || "unknown";
    if (!["completed", "stopped", "unknown"].includes(batchStatus)) {
      throw new RangeError("batchStatus は completed、stopped、unknown のいずれかを指定してください。");
    }
    const plannedCount = number(raw, "plannedCount", true) ?? number(raw, "totalCount", true);
    const inspectedCount = number(raw, "inspectedCount", true);
    const defectCount = number(raw, "defectCount", true);
    const suppliedGoodCount = number(raw, "goodCount", true);
    const goodCount = suppliedGoodCount ?? (inspectedCount !== null && defectCount !== null ? inspectedCount - defectCount : null);
    if (batchStatus !== "unknown" && (!batchId || !plannedCount)) {
      throw new RangeError("完走・途中停止の記録にはバッチIDと1個以上の投入予定数が必要です。");
    }
    if (plannedCount === 0 || (plannedCount !== null && inspectedCount > plannedCount)) {
      throw new RangeError("投入予定数と検査個数を確認してください。");
    }
    const limit = inspectedCount ?? (batchStatus === "unknown" ? null : plannedCount);
    if ((limit !== null && (goodCount > limit || defectCount > limit || (goodCount ?? 0) + (defectCount ?? 0) > limit))
      || (inspectedCount !== null && goodCount !== null && defectCount !== null && goodCount + defectCount !== inspectedCount)) {
      throw new RangeError("検査個数・良品数・不良数が一致しません。");
    }

    const record = {
      id: text(raw.id) || batchId || `MEAS-${index + 1}`,
      batchId, batchStatus, plannedCount, inspectedCount, goodCount, defectCount,
      measuredOn: text(raw.measuredOn ?? raw.date), sourceType: raw.sourceType === "synthetic" ? "synthetic" : "measured",
    };
    for (const field of metadataFields) record[field] = text(raw[field]);
    for (const field of measurementFields) record[field] = number(raw, field);
    const { beforeWeightG, afterWeightG } = record;
    if (beforeWeightG !== null && afterWeightG !== null && afterWeightG > beforeWeightG) {
      throw new RangeError("造形後の重量が造形前の重量を超えています。");
    }
    record.actualScaleConsumedG = beforeWeightG !== null && afterWeightG !== null ? beforeWeightG - afterWeightG : null;
    return record;
  }

  function normalizeRecords(records, locations = []) {
    const batches = new Map();
    return records.flatMap((raw, index) => {
      try {
        const record = normalizeRecord(raw, index);
        if (record.batchId) {
          const key = JSON.stringify([record.printerModel, record.batchId]);
          const contents = JSON.stringify(Object.entries(record).filter(([field]) => field !== "id"));
          if (batches.has(key)) {
            if (batches.get(key) !== contents) throw new Error(`バッチ ${record.batchId} の記録が重複し、測定内容が一致しません。`);
            return [];
          }
          batches.set(key, contents);
        }
        return [record];
      } catch (error) {
        throw new Error(`${locations[index] ?? `記録 ${index + 1} 件目`} ${error.message}`, { cause: error });
      }
    });
  }

  function parseMeasurementsCSV(csvText) {
    const [header, ...rows] = csvRows(String(csvText ?? "").replace(/^\uFEFF/, ""));
    if (!header) return [];
    const columns = header.fields.map((field) => field.trim());
    if (columns.some((field) => !field) || new Set(columns).size !== columns.length) {
      throw new Error("CSVの列名は重複のない見出しを指定してください。");
    }
    if (!columns.some((field) => measurementFields.includes(field) || ["batchStatus", "totalCount", "plannedCount"].includes(field))) {
      throw new Error("CSVに造形結果または測定値の列が必要です。");
    }
    return normalizeRecords(rows.map(({ fields, line }) => {
      if (fields.length !== columns.length) throw new Error(`CSV ${line}行目の列数が見出しと一致しません。`);
      return Object.fromEntries(columns.map((field, index) => [field, fields[index]]));
    }), rows.map(({ line }) => `CSV ${line}行目`));
  }

  function parseMeasurementsJSON(jsonText) {
    const data = JSON.parse(jsonText.replace(/^\uFEFF/, ""));
    const records = Array.isArray(data) ? data : data?.records;
    if (!Array.isArray(records)) throw new Error("JSONは記録の配列か records 配列を指定してください。");
    return normalizeRecords(records);
  }

  function ratio(records, estimatedKey, actualKey) {
    let estimated = 0, actual = 0, count = 0;
    for (const record of records) {
      if (record.batchStatus === "stopped" || !(record[estimatedKey] > 0) || record[actualKey] === null) continue;
      estimated += record[estimatedKey];
      actual += record[actualKey];
      count++;
    }
    return { ratio: count ? actual / estimated : 1, count };
  }

  function posterior(events, trials, prior) {
    return {
      events, trials, prior, observed: trials ? events / trials : null,
      posterior: trials ? (prior * priorStrength + events) / (priorStrength + trials) : null,
    };
  }

  function profileFor(records, batchPrior, partPrior) {
    const { printerModel, resin, plannedCount: batchSize } = records[0];
    const completed = records.filter(({ batchStatus }) => batchStatus === "completed");
    const stopped = records.filter(({ batchStatus }) => batchStatus === "stopped");
    const inspected = completed.filter(({ inspectedCount, defectCount }) => inspectedCount !== null && defectCount !== null);
    return {
      printerModel, resin, batchSize, recordCount: records.length, unknownCount: records.length - completed.length - stopped.length,
      batchStops: posterior(stopped.length, stopped.length + completed.length, batchPrior),
      partDefects: posterior(inspected.reduce((sum, row) => sum + row.defectCount, 0),
        inspected.reduce((sum, row) => sum + row.inspectedCount, 0), partPrior),
      purge: ratio(records, "slicerPurgeG", "purgeWeightG"),
      support: ratio(records, "slicerSupportG", "supportWeightG"),
      time: ratio(records, "estimatedTimeMin", "actualTimeMin"),
    };
  }

  function comparisonFor(record) {
    const { id, resin, color, plannedCount, partWeightG, slicerSupportG, slicerPurgeG, actualScaleConsumedG } = record;
    const canCompare = [plannedCount, partWeightG, slicerSupportG, slicerPurgeG, actualScaleConsumedG].every(Number.isFinite);
    if (!canCompare || record.batchStatus === "stopped") return null;
    return {
      id, label: `${resin || "樹脂不明"} (${color || "色不明"}) ×${plannedCount}`,
      estimatedG: schema.round((partWeightG + slicerSupportG) * plannedCount + slicerPurgeG, 1),
      actualG: schema.round(actualScaleConsumedG, 1),
    };
  }

  function reassess(profiles) {
    const reasons = [];
    for (const profile of profiles) {
      const scope = `${profile.printerModel}・${profile.resin}・${profile.batchSize}個`;
      for (const [kind, estimateId, label] of [["purge", "E-003", "パージ"], ["support", "E-002", "サポート"], ["time", "E-005", "造形時間"]]) {
        const { ratio, count } = profile[kind];
        if (count && Math.abs(ratio - 1) > 0.05) {
          reasons.push({ estimateId, decisions: ["D-001", "D-004"], reason: `${scope}の${label}実測比 ${ratio.toFixed(2)}倍` });
        }
      }
      for (const [kind, estimateId, label] of [["batchStops", "E-004", "バッチ停止率"], ["partDefects", "E-023", "個別不良率"]]) {
        const { posterior, prior } = profile[kind];
        if (posterior !== null && Math.abs(posterior - prior) > 0.01) {
          reasons.push({ estimateId, decisions: ["D-001", "D-004"], reason: `${scope}の${label} ${(prior * 100).toFixed(1)}% → ${(posterior * 100).toFixed(1)}%` });
        }
      }
    }
    return reasons;
  }

  function calibrateFromMeasurements(scenario, input) {
    const records = normalizeRecords(input ?? []);
    const groups = new Map();
    for (const record of records) {
      const { printerModel, resin, plannedCount } = record;
      if (!printerModel || !resin || !plannedCount) continue;
      const key = JSON.stringify([printerModel, resin, plannedCount]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    const { batchParams } = scenario;
    const profiles = [...groups.values()].map((group) =>
      profileFor(group, batchParams.baseBatchFailProb ?? 0.03, batchParams.basePartFailProb ?? 0.015));
    const applicable = profiles.filter(({ batchStops, partDefects, purge, support, time }) =>
      batchStops.trials || partDefects.trials || purge.count || support.count || time.count);
    const calibratedScenario = applicable.length && (scenario.processType ?? "fdm") === "fdm"
      ? { ...scenario, batchParams: { ...batchParams, calibrationProfiles: applicable } }
      : scenario;
    return {
      records, recordCount: records.length, profiles, calibratedScenario,
      purgeBiasRatio: schema.round(ratio(records, "slicerPurgeG", "purgeWeightG").ratio, 3),
      supportBiasRatio: schema.round(ratio(records, "slicerSupportG", "supportWeightG").ratio, 3),
      timeBiasRatio: schema.round(ratio(records, "estimatedTimeMin", "actualTimeMin").ratio, 3),
      comparisons: records.map(comparisonFor).filter(Boolean),
      reassessmentTargets: reassess(profiles),
    };
  }

  return { normalizeRecord, parseMeasurementsCSV, parseMeasurementsJSON, calibrateFromMeasurements };
})();

if (typeof module === "object" && module.exports) module.exports = polymerCalibration;
else globalThis.polymerCalibration = polymerCalibration;
