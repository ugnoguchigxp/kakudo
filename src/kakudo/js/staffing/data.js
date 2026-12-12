(() => {
  "use strict";

  const csvLib = typeof module === "object" && module.exports
    ? require("../data/csv.js")
    : globalThis.Kakudo.data.csv;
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
      validationDays: Math.min(30, Math.max(7, Math.floor(uniqueDates.size / 6))),
      rows,
      requiredHoursReconstructed: reconstructedAny,
    };
  }

  const api = {
    SHIFTS, SHIFT_META, CSV_COLUMNS, REQUIRED_CSV_COLUMNS, dayOfWeek, addUtcDays, round1, round2, rowsToCsv, parseCsvText,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).staffing ??= {}).data = api;
})();
