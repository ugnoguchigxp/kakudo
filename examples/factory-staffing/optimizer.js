(() => {
  "use strict";

  const dataLib = typeof module === "object" && module.exports
    ? require("./data.js")
    : globalThis.FactoryStaffingData;
  const probLib = typeof module === "object" && module.exports
    ? require("../shared/probability.js")
    : globalThis.KakudoProbability;
  const ledgerData = typeof module === "object" && module.exports
    ? require("./ledger-data.js")
    : globalThis.factoryStaffingLedgerData;

  const ESTIMATES = ledgerData?.estimates ?? {};
  const DEFAULT_E005 = ESTIMATES["E-005"]?.typical ?? 0.045;
  const LINE_CORRELATION = 0.35;

  function defaultParams(overrides = {}) {
    return {
      hourlyWage: ESTIMATES["E-001"]?.typical ?? 1850,
      reserveIdleCredit: ESTIMATES["E-002"]?.typical ?? 0.35,
      reserveEfficiency: ESTIMATES["E-003"]?.typical ?? 0.9,
      lineStopPenalty: ESTIMATES["E-004"]?.typical ?? 12000,
      baseAbsentRate: DEFAULT_E005,
      maxOvertimeHours: ESTIMATES["E-006"]?.typical ?? 2.0,
      targetServiceLevel: ESTIMATES["E-007"]?.typical ?? 0.97,
      lineCount: 3,
      shiftHours: 8,
      ...overrides,
    };
  }

  function binomialPmf(n, p) {
    if (n <= 0) return [{ k: 0, p: 1 }];
    const prob = probLib.clamp(p, 0, 1);
    const pmf = new Array(n + 1).fill(0);
    pmf[0] = Math.pow(1 - prob, n);
    if (prob === 0) return [{ k: 0, p: 1 }];
    if (prob === 1) return [{ k: n, p: 1 }];
    const ratio = prob / (1 - prob);
    for (let k = 0; k < n; k++) {
      pmf[k + 1] = pmf[k] * ((n - k) / (k + 1)) * ratio;
    }
    const filtered = [];
    let mass = 0;
    for (let k = 0; k <= n; k++) {
      if (pmf[k] >= 1e-7) {
        filtered.push({ k, p: pmf[k] });
        mass += pmf[k];
      }
    }
    if (filtered.length === 0) return [{ k: Math.round(n * prob), p: 1 }];
    for (const entry of filtered) entry.p /= mass;
    return filtered;
  }

  function scaledDemandScale(lineCount) {
    if (lineCount <= 1) return 1;
    return Math.sqrt(lineCount * (1 + (lineCount - 1) * LINE_CORRELATION));
  }

  function evaluatePlanBucket(bucketProfile, regularPerLine, reservePoolTotal, params) {
    const L = params.lineCount;
    const N = regularPerLine * L;
    const R = reservePoolTotal;
    const shiftMeta = dataLib.SHIFT_META[bucketProfile.shift];
    const absScale = params.baseAbsentRate / DEFAULT_E005;
    const pAbs = probLib.clamp(bucketProfile.weightedAbsRate * absScale, 0.002, 0.4);

    const regPmf = binomialPmf(N, pAbs);
    const resPmf = binomialPmf(R, pAbs);
    const grid = bucketProfile.residualGrid;
    const gridWeight = 1 / grid.length;
    const resScale = scaledDemandScale(L);
    const meanTotal = L * bucketProfile.meanPred;

    let totalCost = 0;
    let regularCostSum = 0;
    let reserveNetCostSum = 0;
    let overtimeCostSum = 0;
    let stopPenaltyCostSum = 0;
    let stopProbSum = 0;
    let overtimeHoursSum = 0;
    let unmetHoursSum = 0;

    for (const { k: absReg, p: pReg } of regPmf) {
      const presentReg = N - absReg;
      const regularCap = presentReg * params.shiftHours;
      const overtimeCap = presentReg * params.maxOvertimeHours;
      const regCost = presentReg * params.shiftHours * params.hourlyWage * shiftMeta.wageMult;

      for (const { k: absRes, p: pRes } of resPmf) {
        const presentRes = R - absRes;
        const reserveCap = presentRes * params.shiftHours * params.reserveEfficiency;
        const resGrossCost = presentRes * params.shiftHours * params.hourlyWage * shiftMeta.wageMult;
        const stateWeight = pReg * pRes * gridWeight;

        for (let g = 0; g < grid.length; g++) {
          const demand = Math.max(10 * L, meanTotal + grid[g] * resScale);
          const shortfall = Math.max(0, demand - regularCap);
          const reserveUsed = Math.min(shortfall, reserveCap);
          const remaining = Math.max(0, shortfall - reserveUsed);
          const overtimeUsed = Math.min(remaining, overtimeCap);
          const unmet = Math.max(0, remaining - overtimeUsed);

          const idleFrac = reserveCap > 0 ? (reserveCap - reserveUsed) / reserveCap : 1;
          const resNetCost = resGrossCost * (1 - idleFrac * params.reserveIdleCredit);
          const otCost = overtimeUsed * params.hourlyWage * shiftMeta.overtimeMult;
          const stopCost = unmet * params.lineStopPenalty;
          const stopped = unmet > 0.05 ? 1 : 0;

          regularCostSum += stateWeight * regCost;
          reserveNetCostSum += stateWeight * resNetCost;
          overtimeCostSum += stateWeight * otCost;
          stopPenaltyCostSum += stateWeight * stopCost;
          totalCost += stateWeight * (regCost + resNetCost + otCost + stopCost);
          stopProbSum += stateWeight * stopped;
          overtimeHoursSum += stateWeight * overtimeUsed;
          unmetHoursSum += stateWeight * unmet;
        }
      }
    }

    return {
      regularPerLine,
      regularTotal: N,
      reservePoolTotal: R,
      totalHeadcount: N + R,
      totalCost,
      regularCost: regularCostSum,
      reserveNetCost: reserveNetCostSum,
      overtimeCost: overtimeCostSum,
      stopPenaltyCost: stopPenaltyCostSum,
      serviceLevel: 1 - stopProbSum,
      expectedOvertime: overtimeHoursSum,
      expectedUnmet: unmetHoursSum,
    };
  }

  function pickBetterCandidate(best, candidate, targetSla) {
    if (!best) return candidate;
    const bestFeasible = best.serviceLevel >= targetSla - 1e-9;
    const candFeasible = candidate.serviceLevel >= targetSla - 1e-9;
    if (candFeasible && !bestFeasible) return candidate;
    if (!candFeasible && bestFeasible) return best;
    if (candFeasible && candFeasible) {
      if (candidate.totalCost < best.totalCost - 1e-6) return candidate;
      if (Math.abs(candidate.totalCost - best.totalCost) <= 1e-6 && candidate.totalHeadcount < best.totalHeadcount) {
        return candidate;
      }
      return best;
    }
    // Neither meets SLA: prioritize higher service level, then lower totalCost
    if (candidate.serviceLevel > best.serviceLevel + 1e-6) return candidate;
    if (Math.abs(candidate.serviceLevel - best.serviceLevel) <= 1e-6 && candidate.totalCost < best.totalCost) {
      return candidate;
    }
    return best;
  }

  function searchBounds(bucketProfile, lineCount, shiftHours) {
    const maxRes = Math.max(...bucketProfile.residualGrid);
    const minRes = Math.min(...bucketProfile.residualGrid);
    const minReg = Math.max(1, Math.floor((bucketProfile.meanPred + minRes) / (shiftHours * 1.45)));
    const maxReg = Math.max(minReg + 6, Math.ceil((bucketProfile.meanPred + maxRes * 1.35) / shiftHours) + 5);
    const maxReservePool = Math.max(4, Math.min(18, lineCount * 4 + 2));
    return { minReg, maxReg, maxReservePool };
  }

  function optimizeBucket(bucketProfile, params, options = {}) {
    const { includeIndependent = true } = options;
    const { minReg, maxReg, maxReservePool } = searchBounds(bucketProfile, params.lineCount, params.shiftHours);

    let bestOptimal = null;
    let bestFixedOnly = null;

    for (let reg = minReg; reg <= maxReg; reg++) {
      const fixedEval = evaluatePlanBucket(bucketProfile, reg, 0, params);
      bestFixedOnly = pickBetterCandidate(bestFixedOnly, fixedEval, params.targetServiceLevel);
      bestOptimal = pickBetterCandidate(bestOptimal, fixedEval, params.targetServiceLevel);
      for (let res = 1; res <= maxReservePool; res++) {
        const candEval = evaluatePlanBucket(bucketProfile, reg, res, params);
        bestOptimal = pickBetterCandidate(bestOptimal, candEval, params.targetServiceLevel);
      }
    }

    let independent = null;
    if (includeIndependent && params.lineCount > 1) {
      const singleParams = { ...params, lineCount: 1 };
      const single = optimizeBucket(bucketProfile, singleParams, { includeIndependent: false });
      independent = {
        regularTotal: single.optimal.regularTotal * params.lineCount,
        reservePoolTotal: single.optimal.reservePoolTotal * params.lineCount,
        totalCost: single.optimal.totalCost * params.lineCount,
        serviceLevel: single.optimal.serviceLevel,
      };
    }

    return {
      key: bucketProfile.key,
      shift: bucketProfile.shift,
      regime: bucketProfile.regime,
      optimal: {
        ...bestOptimal,
        slaMet: bestOptimal.serviceLevel >= params.targetServiceLevel - 1e-9,
      },
      fixedOnly: {
        ...bestFixedOnly,
        slaMet: bestFixedOnly.serviceLevel >= params.targetServiceLevel - 1e-9,
      },
      independent,
    };
  }

  function optimizeSchedule(modelResult, params) {
    const schedule = {};
    const scheduleRows = [];
    const regimeLabels = { normal: "通常日", rush: "繁忙・月末", holiday: "日曜・祝日" };

    for (const shift of dataLib.SHIFTS) {
      for (const regime of ["normal", "rush", "holiday"]) {
        const key = `${shift}|${regime}`;
        const profile = modelResult.bucketProfiles[key];
        const solved = optimizeBucket(profile, params);
        schedule[key] = solved;
        scheduleRows.push({
          key,
          shift,
          shiftLabel: dataLib.SHIFT_META[shift].shortLabel,
          regime,
          regimeLabel: regimeLabels[regime],
          meanPredPerLine: profile.meanPred,
          weightedAbsRate: probLib.clamp(profile.weightedAbsRate * (params.baseAbsentRate / DEFAULT_E005), 0.002, 0.4),
          ...solved,
        });
      }
    }
    return { schedule, scheduleRows };
  }

  function hashString(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function binomialQuantile(n, p, u) {
    if (n <= 0) return 0;
    const pmf = binomialPmf(n, p);
    let cdf = 0;
    for (const entry of pmf) {
      cdf += entry.p;
      if (u <= cdf + 1e-12) return entry.k;
    }
    return pmf[pmf.length - 1].k;
  }

  function validationRowCrnAbsences(row, regularTotal, reservePoolTotal, params) {
    const absScale = params.baseAbsentRate / DEFAULT_E005;
    const pAbs = probLib.clamp(row.predAbsentRate * absScale, 0.002, 0.4);
    if (params.lineCount === 1 && regularTotal === row.scheduled_headcount && absScale === 1) {
      const rngRes = probLib.randomGenerator(hashString(`${row.date}|${row.shift}|res`));
      const absRes = binomialQuantile(reservePoolTotal, pAbs, rngRes());
      return { absReg: row.absent_count, absRes };
    }

    // Map observed absenteeism shock into a common uniform quantile uReg so all policies face identical shift shock
    const obsSched = Math.max(1, row.scheduled_headcount);
    const obsPmf = binomialPmf(obsSched, probLib.clamp(row.predAbsentRate, 0.002, 0.4));
    let cdfLow = 0;
    let cdfHigh = 1;
    let running = 0;
    for (const entry of obsPmf) {
      if (entry.k === row.absent_count) {
        cdfLow = running;
        cdfHigh = running + entry.p;
        break;
      }
      running += entry.p;
    }
    const rngTie = probLib.randomGenerator(hashString(`${row.date}|${row.shift}|reg`));
    const uReg = cdfLow + (cdfHigh - cdfLow) * rngTie();
    const absReg = binomialQuantile(regularTotal, pAbs, uReg);

    const rngRes = probLib.randomGenerator(hashString(`${row.date}|${row.shift}|res`));
    const absRes = binomialQuantile(reservePoolTotal, pAbs, rngRes());
    return { absReg, absRes };
  }

  function backtestPolicies(modelResult, scheduleObj, params) {
    const L = params.lineCount;
    const resScale = scaledDemandScale(L);
    const valRows = modelResult.validationRows;
    const policySpecs = [
      {
        id: "legacy_baseline",
        label: "現行慣行（同曜日平均＋余裕10%）",
        headcountFor: (row) => ({
          regularPerLine: Math.max(1, Math.ceil((row.naivePred * 1.1) / params.shiftHours)),
          reservePoolTotal: 0,
        }),
      },
      {
        id: "point_forecast_only",
        label: "点予測ベース（P50・予備なし）",
        headcountFor: (row) => ({
          regularPerLine: Math.max(1, Math.round(row.predP50 / params.shiftHours)),
          reservePoolTotal: 0,
        }),
      },
      {
        id: "fixed_overstaff",
        label: "固定増員のみ（予備なし・SLA確保）",
        headcountFor: (row) => {
          const entry = scheduleObj.schedule[`${row.shift}|${row.regime}`].fixedOnly;
          return { regularPerLine: entry.regularPerLine, reservePoolTotal: 0 };
        },
      },
      {
        id: "optimal_with_reserve",
        label: "最適シフト＋予備人員計画（推奨）",
        headcountFor: (row) => {
          const entry = scheduleObj.schedule[`${row.shift}|${row.regime}`].optimal;
          return { regularPerLine: entry.regularPerLine, reservePoolTotal: entry.reservePoolTotal };
        },
      },
    ];

    const results = policySpecs.map((spec) => {
      let regularCost = 0;
      let reserveNetCost = 0;
      let overtimeCost = 0;
      let stopPenaltyCost = 0;
      let overtimeHours = 0;
      let unmetHours = 0;
      let lineStopShifts = 0;
      let regularHeadcountSum = 0;
      let reserveHeadcountSum = 0;
      const shiftDetails = [];

      for (const row of valRows) {
        const { regularPerLine, reservePoolTotal } = spec.headcountFor(row);
        const regularTotal = regularPerLine * L;
        const { absReg, absRes } = validationRowCrnAbsences(row, regularTotal, reservePoolTotal, params);
        const presentReg = regularTotal - absReg;
        const presentRes = reservePoolTotal - absRes;

        const demand = L === 1
          ? row.required_hours
          : Math.max(10 * L, L * row.regMean + (row.required_hours - row.regMean) * resScale);

        const regularCap = presentReg * params.shiftHours;
        const reserveCap = presentRes * params.shiftHours * params.reserveEfficiency;
        const overtimeCap = presentReg * params.maxOvertimeHours;

        const shortfall = Math.max(0, demand - regularCap);
        const reserveUsed = Math.min(shortfall, reserveCap);
        const remaining = Math.max(0, shortfall - reserveUsed);
        const otUsed = Math.min(remaining, overtimeCap);
        const unmet = Math.max(0, remaining - otUsed);

        const shiftMeta = dataLib.SHIFT_META[row.shift];
        const regCost = presentReg * params.shiftHours * params.hourlyWage * shiftMeta.wageMult;
        const idleFrac = reserveCap > 0 ? (reserveCap - reserveUsed) / reserveCap : 1;
        const resNet = presentRes * params.shiftHours * params.hourlyWage * shiftMeta.wageMult * (1 - idleFrac * params.reserveIdleCredit);
        const otCost = otUsed * params.hourlyWage * shiftMeta.overtimeMult;
        const stopCost = unmet * params.lineStopPenalty;
        const stopped = unmet > 0.05 ? 1 : 0;

        regularCost += regCost;
        reserveNetCost += resNet;
        overtimeCost += otCost;
        stopPenaltyCost += stopCost;
        overtimeHours += otUsed;
        unmetHours += unmet;
        lineStopShifts += stopped;
        regularHeadcountSum += regularTotal;
        reserveHeadcountSum += reservePoolTotal;

        shiftDetails.push({
          date: row.date,
          shift: row.shift,
          demand,
          regularCap,
          withReserveCap: regularCap + reserveCap,
          totalCap: regularCap + reserveCap + overtimeCap,
          stopped,
        });
      }

      const n = Math.max(1, valRows.length);
      const totalCost = regularCost + reserveNetCost + overtimeCost + stopPenaltyCost;
      return {
        id: spec.id,
        label: spec.label,
        totalCost,
        regularCost,
        reserveNetCost,
        overtimeCost,
        stopPenaltyCost,
        overtimeHours,
        unmetHours,
        lineStopShifts,
        totalShifts: valRows.length,
        serviceLevel: 1 - lineStopShifts / n,
        avgRegularTotal: regularHeadcountSum / n,
        avgReserveTotal: reserveHeadcountSum / n,
        shiftDetails,
      };
    });

    const baselineCost = results[0].totalCost;
    for (const item of results) {
      item.costDeltaVsBaseline = item.totalCost - baselineCost;
      item.costReductionPct = baselineCost > 0 ? (baselineCost - item.totalCost) / baselineCost : 0;
    }

    // Summarize risk-pooling effect using normal-day across the 3 shifts
    const normalKeys = dataLib.SHIFTS.map((s) => `${s}|normal`);
    const pooledReserveSum = normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].optimal.reservePoolTotal, 0);
    const pooledRegularSum = normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].optimal.regularTotal, 0);
    const pooledCostSum = normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].optimal.totalCost, 0);
    const independentReserveSum = L > 1
      ? normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].independent.reservePoolTotal, 0)
      : pooledReserveSum;
    const independentRegularSum = L > 1
      ? normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].independent.regularTotal, 0)
      : pooledRegularSum;
    const independentCostSum = L > 1
      ? normalKeys.reduce((s, k) => s + scheduleObj.schedule[k].independent.totalCost, 0)
      : pooledCostSum;

    return {
      policies: results,
      poolingSummary: {
        lineCount: L,
        pooledDailyReserve: pooledReserveSum,
        pooledDailyRegular: pooledRegularSum,
        pooledDailyCost: pooledCostSum,
        independentDailyReserve: independentReserveSum,
        independentDailyRegular: independentRegularSum,
        independentDailyCost: independentCostSum,
        reserveSavedPerDay: independentReserveSum - pooledReserveSum,
        headcountSavedPerDay: (independentRegularSum + independentReserveSum) - (pooledRegularSum + pooledReserveSum),
        costSavedPerDay: independentCostSum - pooledCostSum,
      },
    };
  }

  function computeSensitivity(modelResult, params, ledgerEstimates = ESTIMATES) {
    const normalProfiles = dataLib.SHIFTS.map((s) => modelResult.bucketProfiles[`${s}|normal`]);
    const solveNormalMetrics = (overrideParams) => {
      let reserveSum = 0;
      let regularSum = 0;
      for (const profile of normalProfiles) {
        const solved = optimizeBucket(profile, overrideParams, { includeIndependent: false });
        reserveSum += solved.optimal.reservePoolTotal;
        regularSum += solved.optimal.regularTotal;
      }
      return { reserveSum, regularSum, signature: `${regularSum}+${reserveSum}` };
    };

    const current = solveNormalMetrics(params);
    const specs = [
      { id: "E-004", paramKey: "lineStopPenalty", label: "ライン停止損失単価", unit: "円/人時" },
      { id: "E-002", paramKey: "reserveIdleCredit", label: "予備人員の待機活用率", unit: "ratio" },
      { id: "E-005", paramKey: "baseAbsentRate", label: "基準の突発欠勤率", unit: "ratio" },
    ];

    return specs.map((spec) => {
      const est = ledgerEstimates[spec.id];
      const low = est?.low ?? params[spec.paramKey] * 0.5;
      const high = est?.high ?? params[spec.paramKey] * 1.5;
      const points = 11;
      const samples = [];
      for (let i = 0; i < points; i++) {
        const val = low + ((high - low) * i) / (points - 1);
        const solved = solveNormalMetrics({ ...params, [spec.paramKey]: val });
        samples.push({ val, ...solved });
      }
      const reserves = samples.map((s) => s.reserveSum);
      const regulars = samples.map((s) => s.regularSum);
      const firstDiff = samples.find((s) => s.signature !== current.signature);
      // Also find nearest boundary where configuration changes around current value
      let nearestBreakpoint = null;
      let minDist = Infinity;
      for (let i = 1; i < samples.length; i++) {
        if (samples[i].signature !== samples[i - 1].signature) {
          const mid = (samples[i].val + samples[i - 1].val) / 2;
          const dist = Math.abs(mid - params[spec.paramKey]);
          if (dist < minDist) {
            minDist = dist;
            nearestBreakpoint = mid;
          }
        }
      }

      return {
        id: spec.id,
        label: spec.label,
        unit: spec.unit,
        low,
        currentValue: params[spec.paramKey],
        high,
        currentRegular: current.regularSum,
        currentReserve: current.reserveSum,
        minReserve: Math.min(...reserves),
        maxReserve: Math.max(...reserves),
        minRegular: Math.min(...regulars),
        maxRegular: Math.max(...regulars),
        changesWithinRange: Boolean(firstDiff),
        breakpoint: nearestBreakpoint,
      };
    });
  }

  const api = {
    LINE_CORRELATION,
    defaultParams,
    binomialPmf,
    evaluatePlanBucket,
    optimizeBucket,
    optimizeSchedule,
    backtestPolicies,
    computeSensitivity,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.FactoryStaffingOptimizer = api;
})();
