(() => {
  "use strict";

  const probability = typeof module === "object" && module.exports
    ? require("../shared/probability.js")
    : globalThis.KakudoProbability;
  const csvLib = typeof module === "object" && module.exports
    ? require("../shared/csv.js")
    : globalThis.KakudoCsv;
  const ledgerData = typeof module === "object" && module.exports
    ? require("./ledger-data.js")
    : globalThis.factoryStaffingLedgerData;

  const SHIFTS = ["early", "late", "night"];
  const SHIFT_META = {
    early: { id: "early", label: "早番 (06–14)", shortLabel: "早番", wageMult: 1.0, overtimeMult: 1.25 },
    late: { id: "late", label: "遅番 (14–22)", shortLabel: "遅番", wageMult: 1.0, overtimeMult: 1.25 },
    night: { id: "night", label: "夜勤 (22–06)", shortLabel: "夜勤", wageMult: 1.25, overtimeMult: 1.5 },
  };

  const CSV_COLUMNS = [
    "date", "shift", "planned_units", "changeovers", "temp_c", "is_holiday",
    "rush_flag", "scheduled_headcount", "absent_count", "required_hours",
    "completed_hours", "overtime_hours", "line_stop_minutes", "shortage_flag",
  ];
  const REQUIRED_CSV_COLUMNS = [
    "date", "shift", "planned_units", "changeovers", "temp_c", "is_holiday",
    "rush_flag", "scheduled_headcount", "absent_count", "completed_hours",
  ];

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

  function addUtcDays(isoDate, delta) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    return dt.toISOString().slice(0, 10);
  }

  function dayOfWeek(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun .. 6=Sat
  }

  function isValidIsoDate(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    const [y, m, d] = text.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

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

  function rowsToCsv(rows) {
    const body = rows.map((row) => CSV_COLUMNS.map((col) => row[col]));
    return csvLib.toCsv([CSV_COLUMNS, ...body]);
  }

  function parseNumberCell(raw, label, line, { integer = false, min = null, max = null } = {}) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) throw new Error(`CSV ${line}行目: ${label}が空です。`);
    const value = Number(trimmed);
    if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) {
      throw new Error(`CSV ${line}行目: ${label}に有効な${integer ? "整数" : "数値"}を指定してください（"${trimmed}"）。`);
    }
    if (min !== null && value < min) {
      throw new Error(`CSV ${line}行目: ${label}は${min}以上にしてください（${value}）。`);
    }
    if (max !== null && value > max) {
      throw new Error(`CSV ${line}行目: ${label}は${max}以下にしてください（${value}）。`);
    }
    return value;
  }

  function parseFlagCell(raw, label, line) {
    const val = parseNumberCell(raw, label, line, { integer: true, min: 0, max: 1 });
    return val;
  }

  function parseCsvText(text) {
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("CSVファイルが空です。");
    }
    const normalized = text.replace(/^\uFEFF/, "");
    const rawRows = csvLib.csvRows(normalized);
    if (rawRows.length < 2) {
      throw new Error("CSVにヘッダー行とデータ行が必要です。");
    }

    const header = rawRows[0].fields.map((col) => col.trim());
    const colIndex = new Map();
    header.forEach((name, idx) => {
      if (name && !colIndex.has(name)) colIndex.set(name, idx);
    });
    for (const requiredCol of REQUIRED_CSV_COLUMNS) {
      if (!colIndex.has(requiredCol)) {
        throw new Error(`CSVの必須列「${requiredCol}」が見つかりません。`);
      }
    }

    const hasRequiredHours = colIndex.has("required_hours");
    const hasOvertime = colIndex.has("overtime_hours");
    const hasStopMinutes = colIndex.has("line_stop_minutes");
    const hasShortageFlag = colIndex.has("shortage_flag");
    let reconstructedAny = false;

    const seenKeys = new Set();
    const rows = [];
    const getCell = (fields, col) => {
      const idx = colIndex.get(col);
      return idx === undefined ? "" : (fields[idx] ?? "");
    };

    for (let i = 1; i < rawRows.length; i++) {
      const { fields, line } = rawRows[i];
      if (fields.length < header.length) {
        throw new Error(`CSV ${line}行目: 列数がヘッダー（${header.length}列）より不足しています。`);
      }
      const date = getCell(fields, "date").trim();
      if (!isValidIsoDate(date)) {
        throw new Error(`CSV ${line}行目: dateはYYYY-MM-DD形式の有効な日付にしてください（"${date}"）。`);
      }
      const shift = getCell(fields, "shift").trim();
      if (!SHIFTS.includes(shift)) {
        throw new Error(`CSV ${line}行目: shiftは early / late / night のいずれかにしてください（"${shift}"）。`);
      }
      const key = `${date}|${shift}`;
      if (seenKeys.has(key)) {
        throw new Error(`CSV ${line}行目: ${date} の ${shift} が重複しています。`);
      }
      seenKeys.add(key);

      const plannedUnits = parseNumberCell(getCell(fields, "planned_units"), "planned_units", line, { min: 0 });
      const changeovers = parseNumberCell(getCell(fields, "changeovers"), "changeovers", line, { integer: true, min: 0 });
      const tempC = parseNumberCell(getCell(fields, "temp_c"), "temp_c", line, { min: -30, max: 60 });
      const isHoliday = parseFlagCell(getCell(fields, "is_holiday"), "is_holiday", line);
      const rushFlag = parseFlagCell(getCell(fields, "rush_flag"), "rush_flag", line);
      const scheduledHeadcount = parseNumberCell(getCell(fields, "scheduled_headcount"), "scheduled_headcount", line, { integer: true, min: 1 });
      const absentCount = parseNumberCell(getCell(fields, "absent_count"), "absent_count", line, { integer: true, min: 0 });
      if (absentCount > scheduledHeadcount) {
        throw new Error(`CSV ${line}行目: absent_count（${absentCount}）が scheduled_headcount（${scheduledHeadcount}）を超えています。`);
      }
      const completedHours = parseNumberCell(getCell(fields, "completed_hours"), "completed_hours", line, { min: 0 });
      const present = scheduledHeadcount - absentCount;

      const stopMinutesRaw = hasStopMinutes && getCell(fields, "line_stop_minutes").trim() !== ""
        ? parseNumberCell(getCell(fields, "line_stop_minutes"), "line_stop_minutes", line, { min: 0 })
        : 0;
      const shortageFlag = hasShortageFlag && getCell(fields, "shortage_flag").trim() !== ""
        ? parseFlagCell(getCell(fields, "shortage_flag"), "shortage_flag", line)
        : (stopMinutesRaw > 0 ? 1 : 0);

      let requiredHours;
      if (hasRequiredHours && getCell(fields, "required_hours").trim() !== "") {
        requiredHours = parseNumberCell(getCell(fields, "required_hours"), "required_hours", line, { min: 0 });
      } else {
        reconstructedAny = true;
        const unmetApprox = shortageFlag ? (stopMinutesRaw / 60) * Math.max(1, present) : 0;
        requiredHours = round2(completedHours + unmetApprox);
      }

      const overtimeHours = hasOvertime && getCell(fields, "overtime_hours").trim() !== ""
        ? parseNumberCell(getCell(fields, "overtime_hours"), "overtime_hours", line, { min: 0 })
        : round2(Math.max(0, completedHours - present * 8));

      rows.push({
        date,
        shift,
        planned_units: plannedUnits,
        changeovers,
        temp_c: tempC,
        is_holiday: isHoliday,
        rush_flag: rushFlag,
        scheduled_headcount: scheduledHeadcount,
        absent_count: absentCount,
        required_hours: requiredHours,
        completed_hours: completedHours,
        overtime_hours: overtimeHours,
        line_stop_minutes: stopMinutesRaw,
        shortage_flag: shortageFlag,
      });
    }

    const shiftOrder = { early: 0, late: 1, night: 2 };
    rows.sort((a, b) => a.date.localeCompare(b.date) || shiftOrder[a.shift] - shiftOrder[b.shift]);

    const uniqueDates = new Set(rows.map((r) => r.date));
    if (uniqueDates.size < 35) {
      throw new Error(`学習（最低28日）と検証（最低7日）を分けるため、35日以上のデータが必要です（現在 ${uniqueDates.size}日）。`);
    }

    return {
      presetId: "custom",
      preset: {
        id: "custom",
        label: "読込CSVデータ",
        description: "アップロードされた実績CSVから学習・検証を行います。",
        validationDays: Math.min(30, Math.max(7, Math.floor(uniqueDates.size / 6))),
        defaultMaxOvertime: DEFAULT_MAX_OT,
      },
      rows,
      requiredHoursReconstructed: reconstructedAny,
    };
  }

  const api = {
    SHIFTS,
    SHIFT_META,
    CSV_COLUMNS,
    REQUIRED_CSV_COLUMNS,
    PRESETS,
    dayOfWeek,
    addUtcDays,
    generateDataset,
    rowsToCsv,
    parseCsvText,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.FactoryStaffingData = api;
})();
