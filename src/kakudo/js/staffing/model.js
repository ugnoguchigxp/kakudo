(() => {
  "use strict";

  const dataLib = typeof module === "object" && module.exports
    ? require("./data.js")
    : globalThis.Kakudo.staffing.data;
  const probLib = typeof module === "object" && module.exports
    ? require("../statistics/probability.js")
    : globalThis.Kakudo.statistics.probability;

  const FEATURE_NAMES = [
    "intercept", "is_late", "is_night", "planned_units_100", "changeovers",
    "rush_flag", "is_holiday", "is_monday", "is_friday", "is_saturday",
    "heat_excess", "lag7_mean_100",
  ];

  function splitByDate(rows, validationDays = 30) {
    const dates = Array.from(new Set(rows.map((r) => r.date))).sort();
    if (dates.length < 35) {
      throw new Error(`学習（最低28日）と検証（最低7日）を分けるため、35日以上のデータが必要です（現在 ${dates.length}日）。`);
    }
    const maxVal = dates.length - 28;
    const clampedValDays = Math.max(7, Math.min(validationDays, maxVal));
    const cutoffIndex = dates.length - clampedValDays;
    const trainDates = dates.slice(0, cutoffIndex);
    const valDates = dates.slice(cutoffIndex);
    const valSet = new Set(valDates);
    const train = [];
    const validation = [];
    for (const row of rows) {
      if (valSet.has(row.date)) validation.push(row);
      else train.push(row);
    }
    return {
      train,
      validation,
      trainDates,
      valDates,
      validationDays: clampedValDays,
    };
  }

  function fitRidgeOls(X, y, lambda = 0.05) {
    const n = X.length;
    const p = X[0].length;
    const A = Array.from({ length: p }, () => new Array(p).fill(0));
    const b = new Array(p).fill(0);

    for (let i = 0; i < n; i++) {
      const xi = X[i];
      const yi = y[i];
      for (let j = 0; j < p; j++) {
        b[j] += xi[j] * yi;
        for (let k = j; k < p; k++) {
          A[j][k] += xi[j] * xi[k];
        }
      }
    }
    for (let j = 0; j < p; j++) {
      for (let k = 0; k < j; k++) A[j][k] = A[k][j];
      if (j > 0) A[j][j] += lambda; // Keep intercept unpenalized
    }

    // Gaussian elimination with partial pivoting
    const M = A.map((row, idx) => [...row, b[idx]]);
    for (let col = 0; col < p; col++) {
      let pivotRow = col;
      let maxVal = Math.abs(M[col][col]);
      for (let r = col + 1; r < p; r++) {
        const v = Math.abs(M[r][col]);
        if (v > maxVal) {
          maxVal = v;
          pivotRow = r;
        }
      }
      if (pivotRow !== col) {
        const tmp = M[col];
        M[col] = M[pivotRow];
        M[pivotRow] = tmp;
      }
      const diag = M[col][col];
      if (Math.abs(diag) < 1e-12) continue;
      for (let r = col + 1; r < p; r++) {
        const factor = M[r][col] / diag;
        for (let c = col; c <= p; c++) {
          M[r][c] -= factor * M[col][c];
        }
      }
    }

    const beta = new Array(p).fill(0);
    for (let r = p - 1; r >= 0; r--) {
      let sum = M[r][p];
      for (let c = r + 1; c < p; c++) sum -= M[r][c] * beta[c];
      beta[r] = Math.abs(M[r][r]) < 1e-12 ? 0 : sum / M[r][r];
    }
    return beta;
  }

  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function buildFeatureMatrix(allRows, trainRows, targetField) {
    const trainMeans = {};
    for (const shift of dataLib.SHIFTS) {
      const subset = trainRows.filter((r) => r.shift === shift);
      trainMeans[shift] = subset.length
        ? probLib.mean(subset.map((r) => r[targetField]))
        : 80;
    }

    const historyByShift = { early: [], late: [], night: [] };
    const featuresByKey = new Map();
    const sorted = [...allRows].sort((a, b) => a.date.localeCompare(b.date));

    // Group by date to ensure lag7 only includes strictly earlier dates (date < row.date)
    let cursor = 0;
    while (cursor < sorted.length) {
      const date = sorted[cursor].date;
      const dayBatch = [];
      while (cursor < sorted.length && sorted[cursor].date === date) {
        dayBatch.push(sorted[cursor]);
        cursor++;
      }
      for (const row of dayBatch) {
        const hist = historyByShift[row.shift];
        const recent = hist.slice(-7);
        const lag7 = recent.length ? probLib.mean(recent) : trainMeans[row.shift];
        const dow = dataLib.dayOfWeek(row.date);
        const vec = [
          1,
          row.shift === "late" ? 1 : 0,
          row.shift === "night" ? 1 : 0,
          row.planned_units / 100,
          row.changeovers,
          row.rush_flag,
          row.is_holiday,
          dow === 1 ? 1 : 0,
          dow === 5 ? 1 : 0,
          dow === 6 ? 1 : 0,
          Math.max(0, row.temp_c - 28),
          lag7 / 100,
        ];
        featuresByKey.set(`${row.date}|${row.shift}`, vec);
      }
      for (const row of dayBatch) {
        historyByShift[row.shift].push(row[targetField]);
      }
    }

    return { featuresByKey, trainMeans };
  }

  function buildSeasonalNaiveMap(allRows, trainRows) {
    const trainMeans = {};
    for (const shift of dataLib.SHIFTS) {
      const subset = trainRows.filter((r) => r.shift === shift);
      trainMeans[shift] = subset.length ? probLib.mean(subset.map((r) => r.required_hours)) : 80;
    }

    const byDowShift = new Map();
    const preds = new Map();
    const sorted = [...allRows].sort((a, b) => a.date.localeCompare(b.date));

    let cursor = 0;
    while (cursor < sorted.length) {
      const date = sorted[cursor].date;
      const dayBatch = [];
      while (cursor < sorted.length && sorted[cursor].date === date) {
        dayBatch.push(sorted[cursor]);
        cursor++;
      }
      for (const row of dayBatch) {
        const key = `${dataLib.dayOfWeek(row.date)}|${row.shift}`;
        const hist = byDowShift.get(key) ?? [];
        const recent4 = hist.slice(-4);
        preds.set(`${row.date}|${row.shift}`, recent4.length ? probLib.mean(recent4) : trainMeans[row.shift]);
      }
      for (const row of dayBatch) {
        const key = `${dataLib.dayOfWeek(row.date)}|${row.shift}`;
        if (!byDowShift.has(key)) byDowShift.set(key, []);
        byDowShift.get(key).push(row.required_hours);
      }
    }
    return preds;
  }

  function riskBucketForRow(row) {
    const dow = dataLib.dayOfWeek(row.date);
    return dow === 1 || row.is_holiday === 1 || row.temp_c >= 30 ? "high" : "normal";
  }

  function regimeForRow(row) {
    if (row.is_holiday === 1) return "holiday";
    if (row.rush_flag === 1) return "rush";
    return "normal";
  }

  function fitAbsenteeismModel(trainRows, priorStrength = 20) {
    let totalAbsent = 0;
    let totalScheduled = 0;
    for (const r of trainRows) {
      totalAbsent += r.absent_count;
      totalScheduled += r.scheduled_headcount;
    }
    const overallRate = totalScheduled > 0 ? totalAbsent / totalScheduled : 0.045;
    const table = [];
    const ratesByKey = {};

    for (const shift of dataLib.SHIFTS) {
      for (const bucket of ["normal", "high"]) {
        const subset = trainRows.filter((r) => r.shift === shift && riskBucketForRow(r) === bucket);
        const absSum = subset.reduce((s, r) => s + r.absent_count, 0);
        const schedSum = subset.reduce((s, r) => s + r.scheduled_headcount, 0);
        const observedRate = schedSum > 0 ? absSum / schedSum : overallRate;
        const shrunkRate = (absSum + priorStrength * overallRate) / (schedSum + priorStrength);
        const key = `${shift}|${bucket}`;
        ratesByKey[key] = shrunkRate;
        table.push({
          key,
          shift,
          shiftLabel: dataLib.SHIFT_META[shift].shortLabel,
          bucket,
          bucketLabel: bucket === "high" ? "高リスク（月・祝・猛暑）" : "通常日",
          sampleShifts: subset.length,
          observedRate,
          estimatedRate: shrunkRate,
        });
      }
    }

    return { overallRate, priorStrength, ratesByKey, table };
  }

  function computeMetrics(actuals, preds, peakFlags, intervalUpper = null) {
    const n = actuals.length;
    let absErrSum = 0;
    let actualSum = 0;
    let errSum = 0;
    let sqErrSum = 0;
    let peakErrSum = 0;
    let peakCount = 0;
    let p90Hits = 0;

    for (let i = 0; i < n; i++) {
      const actual = actuals[i];
      const pred = preds[i];
      const diff = pred - actual; // positive = over-forecast, negative = under-forecast
      absErrSum += Math.abs(actual - pred);
      actualSum += actual;
      errSum += diff;
      sqErrSum += diff * diff;
      if (peakFlags[i]) {
        peakErrSum += diff;
        peakCount++;
      }
      if (intervalUpper && actual <= intervalUpper[i]) {
        p90Hits++;
      }
    }

    return {
      wape: actualSum > 0 ? absErrSum / actualSum : 0,
      mae: n > 0 ? absErrSum / n : 0,
      rmse: n > 0 ? Math.sqrt(sqErrSum / n) : 0,
      bias: n > 0 ? errSum / n : 0,
      peakBias: peakCount > 0 ? peakErrSum / peakCount : 0,
      p90Coverage: intervalUpper && n > 0 ? p90Hits / n : null,
    };
  }

  function evaluateModels(rows, options = {}) {
    const validationDays = options.validationDays ?? 30;
    const split = splitByDate(rows, validationDays);
    const { train, validation } = split;

    // 1. Seasonal Naive (strictly causal)
    const naiveMap = buildSeasonalNaiveMap(rows, train);

    // 2. Uncensored Regression (trained ONLY on train completed_hours)
    const uncensoredFeatures = buildFeatureMatrix(rows, train, "completed_hours");
    const XTrainUnc = train.map((r) => uncensoredFeatures.featuresByKey.get(`${r.date}|${r.shift}`));
    const yTrainUnc = train.map((r) => r.completed_hours);
    const betaUncensored = fitRidgeOls(XTrainUnc, yTrainUnc, 0.05);

    // 3. Demand & Risk Regression (trained ONLY on train required_hours)
    const reqFeatures = buildFeatureMatrix(rows, train, "required_hours");
    const XTrainReq = train.map((r) => reqFeatures.featuresByKey.get(`${r.date}|${r.shift}`));
    const yTrainReq = train.map((r) => r.required_hours);
    const betaDemand = fitRidgeOls(XTrainReq, yTrainReq, 0.05);

    // Empirical residual distributions per shift from TRAIN set only
    const residualGridProbs = Array.from({ length: 21 }, (_, idx) => (idx + 0.5) / 21);
    const residualStatsByShift = {};
    const trainPredByKey = new Map();

    for (const shift of dataLib.SHIFTS) {
      const residuals = [];
      for (let i = 0; i < train.length; i++) {
        const row = train[i];
        const pred = Math.max(10, dot(betaDemand, XTrainReq[i]));
        trainPredByKey.set(`${row.date}|${row.shift}`, pred);
        if (row.shift === shift) residuals.push(row.required_hours - pred);
      }
      residuals.sort((a, b) => a - b);
      residualStatsByShift[shift] = {
        q10: probLib.quantile(residuals, 0.1),
        q50: probLib.quantile(residuals, 0.5),
        q80: probLib.quantile(residuals, 0.8),
        q90: probLib.quantile(residuals, 0.9),
        q95: probLib.quantile(residuals, 0.95),
        grid: residualGridProbs.map((p) => probLib.quantile(residuals, p)),
      };
    }

    // Absenteeism model from TRAIN set only
    const absenteeism = fitAbsenteeismModel(train, 20);

    // Build training-only (shift, regime) demand profiles for staffing optimizer
    const bucketProfiles = {};
    for (const shift of dataLib.SHIFTS) {
      for (const regime of ["normal", "rush", "holiday"]) {
        const key = `${shift}|${regime}`;
        const subset = train.filter((r) => r.shift === shift && regimeForRow(r) === regime);
        const fallback = train.filter((r) => r.shift === shift);
        const source = subset.length > 0 ? subset : fallback;
        const meanPred = probLib.mean(source.map((r) => trainPredByKey.get(`${r.date}|${r.shift}`)));
        const highRiskShare = source.filter((r) => riskBucketForRow(r) === "high").length / source.length;
        const pAbsNormal = absenteeism.ratesByKey[`${shift}|normal`];
        const pAbsHigh = absenteeism.ratesByKey[`${shift}|high`];
        const weightedAbsRate = (1 - highRiskShare) * pAbsNormal + highRiskShare * pAbsHigh;

        bucketProfiles[key] = {
          key,
          shift,
          regime,
          trainCount: subset.length,
          meanPred,
          residualGrid: residualStatsByShift[shift].grid,
          weightedAbsRate,
          pAbsNormal,
          pAbsHigh,
        };
      }
    }

    // Evaluate on held-out VALIDATION rows
    const valActualReq = [];
    const valNaive = [];
    const valUncensored = [];
    const valDemandP50 = [];
    const valDemandP90 = [];
    const validationRows = [];

    for (const row of validation) {
      const key = `${row.date}|${row.shift}`;
      const naivePred = naiveMap.get(key);
      const uncensoredPred = Math.max(10, dot(betaUncensored, uncensoredFeatures.featuresByKey.get(key)));
      const regMean = Math.max(10, dot(betaDemand, reqFeatures.featuresByKey.get(key)));
      const res = residualStatsByShift[row.shift];
      const predP50 = Math.max(10, regMean + res.q50);
      const predP10 = Math.max(8, regMean + res.q10);
      const predP90 = Math.max(predP50, regMean + res.q90);
      const bucket = riskBucketForRow(row);
      const predAbsentRate = absenteeism.ratesByKey[`${row.shift}|${bucket}`];

      valActualReq.push(row.required_hours);
      valNaive.push(naivePred);
      valUncensored.push(uncensoredPred);
      valDemandP50.push(predP50);
      valDemandP90.push(predP90);

      validationRows.push({
        ...row,
        dow: dataLib.dayOfWeek(row.date),
        regime: regimeForRow(row),
        riskBucket: bucket,
        naivePred,
        uncensoredPred,
        regMean,
        predP10,
        predP50,
        predP90,
        predAbsentRate,
      });
    }

    const sortedReq = [...valActualReq].sort((a, b) => a - b);
    const top20Cutoff = probLib.quantile(sortedReq, 0.8);
    const peakFlags = validationRows.map((r) => r.rush_flag === 1 || r.required_hours >= top20Cutoff);

    const modelMetrics = [
      {
        id: "seasonal_naive",
        label: "同曜日4週平均（基準）",
        ...computeMetrics(valActualReq, valNaive, peakFlags),
      },
      {
        id: "uncensored_completed",
        label: "処理実績学習（打ち切り未補正）",
        ...computeMetrics(valActualReq, valUncensored, peakFlags),
      },
      {
        id: "demand_risk",
        label: "要因回帰＋残差・欠勤モデル（推奨）",
        ...computeMetrics(valActualReq, valDemandP50, peakFlags, valDemandP90),
      },
    ];

    let valObsAbsSum = 0;
    let valSchedSum = 0;
    let valPredAbsSum = 0;
    let absentAbsErr = 0;
    for (const r of validationRows) {
      valObsAbsSum += r.absent_count;
      valSchedSum += r.scheduled_headcount;
      const predAbs = r.scheduled_headcount * r.predAbsentRate;
      valPredAbsSum += predAbs;
      absentAbsErr += Math.abs(r.absent_count - predAbs);
    }

    const trainShortages = train.filter((r) => r.shortage_flag === 1).length;
    const valShortages = validation.filter((r) => r.shortage_flag === 1).length;

    return {
      split,
      featureNames: FEATURE_NAMES,
      betaUncensored,
      betaDemand,
      residualStatsByShift,
      absenteeism,
      bucketProfiles,
      validationRows,
      modelMetrics,
      absentValidation: {
        observedRate: valSchedSum > 0 ? valObsAbsSum / valSchedSum : 0,
        predictedRate: valSchedSum > 0 ? valPredAbsSum / valSchedSum : 0,
        maeWorkersPerShift: validationRows.length > 0 ? absentAbsErr / validationRows.length : 0,
      },
      censoringSummary: {
        trainShortages,
        trainShortageRate: train.length > 0 ? trainShortages / train.length : 0,
        valShortages,
        valShortageRate: validation.length > 0 ? valShortages / validation.length : 0,
      },
    };
  }

  const api = {
    FEATURE_NAMES,
    splitByDate,
    fitRidgeOls,
    riskBucketForRow,
    regimeForRow,
    evaluateModels,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).staffing ??= {}).model = api;
})();
