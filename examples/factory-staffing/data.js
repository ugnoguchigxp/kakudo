(() => {
  "use strict";

  const probability = typeof module === "object" && module.exports
    ? require("../../src/kakudo/js/statistics/probability.js")
    : globalThis.Kakudo.statistics.probability;
  const core = typeof module === "object" && module.exports
    ? require("../../src/kakudo/js/staffing/data.js") : globalThis.Kakudo.staffing.data;
  const { SHIFTS, SHIFT_META, addUtcDays, dayOfWeek, round1, round2 } = core;
  const ledgerData = typeof module === "object" && module.exports
    ? require("./ledger-data.js")
    : globalThis.factoryStaffingLedgerData;

  const DEFAULT_ABSENT_BASE = ledgerData?.estimates?.["E-005"]?.typical ?? 0.045;
  const DEFAULT_MAX_OT = ledgerData?.estimates?.["E-006"]?.typical ?? 2.0;

  const PRESETS = {
    standard: {
      id: "standard",
      label: "標準（4〜9月・6ヶ月稼働）",
      description: "前半5ヶ月（150日）で学習し、直近1ヶ月（30日）で検証する標準データです。",
      seed: 20260401,
      days: 180,
      validationDays: 30,
      baseAbsentRate: DEFAULT_ABSENT_BASE,
      heatAbsentMult: 1.4,
      tempBias: 0,
      demandScale: 1.0,
      rushScale: 1.0,
      tightStaffingOffset: 0,
      defaultMaxOvertime: DEFAULT_MAX_OT,
    },
    summer_heat: {
      id: "summer_heat",
      label: "猛暑・突発欠勤急増",
      description: "酷暑により夏季の欠勤率と設備負荷が跳ね上がり、予備プールの効果が顕著になるケースです。",
      seed: 20260715,
      days: 180,
      validationDays: 30,
      baseAbsentRate: DEFAULT_ABSENT_BASE * 1.15,
      heatAbsentMult: 1.85,
      tempBias: 3.5,
      demandScale: 1.02,
      rushScale: 1.05,
      tightStaffingOffset: 0,
      defaultMaxOvertime: DEFAULT_MAX_OT,
    },
    peak_surge: {
      id: "peak_surge",
      label: "繁忙期・特注急増（打ち切り多発）",
      description: "特注急増に対して現場の配置が追い付かず、過去の処理実績（completed_hours）に右側打ち切りが多発するケースです。",
      seed: 20260820,
      days: 180,
      validationDays: 30,
      baseAbsentRate: DEFAULT_ABSENT_BASE,
      heatAbsentMult: 1.45,
      tempBias: 0.8,
      demandScale: 1.1,
      rushScale: 1.22,
      tightStaffingOffset: -1,
      defaultMaxOvertime: DEFAULT_MAX_OT,
    },
    overtime_strict: {
      id: "overtime_strict",
      label: "残業規制強化（上限1h/シフト）",
      description: "標準履歴と同じ需要で、時間外上限を1時間/シフトへ引き締めた場合の配置案を評価します。",
      seed: 20260401,
      days: 180,
      validationDays: 30,
      baseAbsentRate: DEFAULT_ABSENT_BASE,
      heatAbsentMult: 1.4,
      tempBias: 0,
      demandScale: 1.0,
      rushScale: 1.0,
      tightStaffingOffset: 0,
      defaultMaxOvertime: 1.0,
    },
  };

  // Fixed Japanese public holidays within Apr–Sep 2026 (synthetic benchmark calendar).
  const JP_HOLIDAYS_2026 = new Set([
    "2026-04-29", "2026-05-03", "2026-05-04", "2026-05-05", "2026-05-06",
    "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23",
  ]);

  function binomialDraw(n, p, rng) {
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (rng() < p) count++;
    }
    return count;
  }

  function buildMonthEndRushSet(startDate, days) {
    const byMonth = new Map();
    for (let offset = 0; offset < days; offset++) {
      const iso = addUtcDays(startDate, offset);
      const dow = dayOfWeek(iso);
      if (dow === 0 || JP_HOLIDAYS_2026.has(iso)) continue;
      const month = iso.slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push(iso);
    }
    const rushDates = new Set();
    for (const list of byMonth.values()) {
      for (const iso of list.slice(-3)) rushDates.add(iso);
    }
    return rushDates;
  }

  function generateDataset(presetId = "standard", options = {}) {
    const preset = PRESETS[presetId] ?? PRESETS.standard;
    const days = options.days ?? preset.days;
    const seed = options.seed ?? preset.seed;
    const startDate = options.startDate ?? "2026-04-01";
    const rng = probability.randomGenerator(seed);
    const normal = probability.makeNormal(rng);
    const rushDates = buildMonthEndRushSet(startDate, days);

    const rows = [];
    for (let dayIndex = 0; dayIndex < days; dayIndex++) {
      const date = addUtcDays(startDate, dayIndex);
      const dow = dayOfWeek(date);
      const isHoliday = dow === 0 || JP_HOLIDAYS_2026.has(date) ? 1 : 0;
      const isMonday = dow === 1 ? 1 : 0;
      const isFriday = dow === 5 ? 1 : 0;
      const isSaturday = dow === 6 ? 1 : 0;

      // Seasonal temperature wave peaking in early August (~33C), Apr ~16C, late Sep ~24C.
      const daySeasonal = 16.5 + 16.2 * Math.sin((Math.PI * (dayIndex + 10)) / 215) + preset.tempBias + normal() * 1.8;
      const occasionalSurge = !isHoliday && rng() < 0.07 ? 1 : 0;
      const dayRush = !isHoliday && (rushDates.has(date) || occasionalSurge) ? 1 : 0;

      for (const shift of SHIFTS) {
        const shiftTempOffset = shift === "early" ? -2.0 : shift === "late" ? 2.2 : -4.2;
        const tempC = round1(probability.clamp(daySeasonal + shiftTempOffset + normal() * 0.6, 5, 41));

        const baseUnits = shift === "early" ? 1180 : shift === "late" ? 1120 : 940;
        const dowUnitsFactor = isHoliday ? 0.64 : isSaturday ? 0.86 : isMonday ? 1.05 : isFriday ? 1.07 : 1.0;
        const rushUnitsFactor = dayRush ? 1.24 * preset.rushScale : 1.0;
        const seasonalLoad = 1 + 0.05 * Math.sin((2 * Math.PI * dayIndex) / 180);
        const plannedUnits = Math.max(
          350,
          Math.round(baseUnits * preset.demandScale * dowUnitsFactor * rushUnitsFactor * seasonalLoad * (1 + normal() * 0.045)),
        );

        const changeovers = Math.max(
          0,
          Math.min(
            8,
            Math.round((shift === "early" ? 2.4 : shift === "late" ? 2.1 : 1.2) + (dayRush ? 1.3 : 0) + (isHoliday ? -0.8 : 0) + normal() * 0.9),
          ),
        );

        const heatLoad = Math.max(0, tempC - 28) * 1.05;
        const shiftSetupHours = shift === "early" ? 6.0 : shift === "late" ? 7.5 : 5.5;
        const dowHoursBump = isMonday ? 2.8 : isFriday ? 3.4 : isSaturday ? -1.5 : 0;
        const minorStopShock = rng() < 0.08 ? 6 + rng() * 8 : 0; // Right-tail equipment/material hiccup

        const expectedRequired =
          shiftSetupHours
          + 0.068 * plannedUnits
          + 3.6 * changeovers
          + (dayRush ? 9.5 : 0)
          + (isHoliday ? -4.0 : 0)
          + dowHoursBump
          + heatLoad;
        const requiredHours = round2(Math.max(24, expectedRequired + normal() * 4.4 + minorStopShock));

        // Legacy static scheduling in history (approx. fixed headcount by shift & holiday).
        const baseScheduled = shift === "early"
          ? (isHoliday ? 9 : 12)
          : shift === "late"
            ? (isHoliday ? 9 : 12)
            : (isHoliday ? 8 : 10);
        const scheduledHeadcount = Math.max(4, baseScheduled + preset.tightStaffingOffset);

        const absentProb = probability.clamp(
          preset.baseAbsentRate
            * (shift === "night" ? 1.35 : shift === "late" ? 1.08 : 1.0)
            * (isMonday ? 1.45 : 1.0)
            * (isHoliday ? 1.2 : 1.0)
            * (tempC >= 30 ? preset.heatAbsentMult : 1.0),
          0.005,
          0.35,
        );
        const absentCount = binomialDraw(scheduledHeadcount, absentProb, rng);
        const present = scheduledHeadcount - absentCount;
        const regularCap = present * 8;
        const maxHistoricalCap = present * 10; // 8h regular + up to 2h overtime in history
        const completedHours = round2(Math.min(requiredHours, maxHistoricalCap));
        const overtimeHours = round2(Math.max(0, completedHours - regularCap));
        const unmetHours = round2(Math.max(0, requiredHours - completedHours));
        const shortageFlag = unmetHours > 0.05 ? 1 : 0;
        const lineStopMinutes = shortageFlag
          ? Math.max(5, Math.round((unmetHours / Math.max(1, present)) * 60))
          : 0;

        rows.push({
          date,
          shift,
          planned_units: plannedUnits,
          changeovers,
          temp_c: tempC,
          is_holiday: isHoliday,
          rush_flag: dayRush,
          scheduled_headcount: scheduledHeadcount,
          absent_count: absentCount,
          required_hours: requiredHours,
          completed_hours: completedHours,
          overtime_hours: overtimeHours,
          line_stop_minutes: lineStopMinutes,
          shortage_flag: shortageFlag,
        });
      }
    }

    return {
      presetId: preset.id,
      preset,
      rows,
      requiredHoursReconstructed: false,
    };
  }

  function parseCsvText(text) {
    const { validationDays, rows, requiredHoursReconstructed } = core.parseCsvText(text);
    return {
      presetId: "custom",
      preset: {
        id: "custom", label: "読込CSVデータ", description: "アップロードされた実績CSVから学習・検証を行います。",
        validationDays, defaultMaxOvertime: DEFAULT_MAX_OT,
      },
      rows, requiredHoursReconstructed,
    };
  }

  const api = { ...core, PRESETS, generateDataset, parseCsvText };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.FactoryStaffingData = api;
})();
