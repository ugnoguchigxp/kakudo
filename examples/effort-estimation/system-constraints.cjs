"use strict";

const { dateNumber } = require("../../src/kakudo/js/effort/schedule.js");
const { evidenceQuote } = require("../../src/kakudo/js/effort/system-input.js");
const units = { start: "日付", deadline: "日付", holiday: "日付", budget: "JPY", cap: "JPY", roleRate: "JPY/人時",
  equipmentRate: "JPY/時間", dailyHours: "時間/日", slots: "枠", count: "件", answerDue: "日付", window: "日内比率" };

function verify(row, source) {
  const { quote, raw, kind, unit } = row;
  if (typeof raw !== "string" || !Number.isInteger(row.line) || row.line < 0) throw new Error("原文と行番号を確認してください");
  let line = row.line;
  if (!quote || !raw || !quote.includes(raw)) throw new Error("原文の値を含む引用が必要です");
  const citation = evidenceQuote(source, quote, kind);
  let offset = source.text.indexOf(quote);
  if (source.text.indexOf(quote, offset + 1) < 0 && line !== citation.startLine) {
    row.correctedLine = { from: line, to: citation.startLine };
    line = citation.startLine;
  }
  if (line > 0) {
    const lines = source.text.split("\n");
    if (!lines[line - 1]?.includes(quote.split("\n")[0])) throw new Error("引用行を確認してください");
    offset = lines.slice(0, line - 1).reduce((n, s) => n + s.length + 1, 0);
    const at = source.text.indexOf(quote, offset);
    if (at >= offset + lines[line - 1].length) throw new Error("引用の開始行を確認してください");
    offset = at;
  }
  if (offset < 0 || source.text.indexOf(quote, offset + 1) >= 0 && (!line ||
      source.text.slice(0, source.text.indexOf(quote, offset + 1)).split("\n").length === line)) throw new Error("引用位置が一意ではありません");
  row.citation = { ...citation, startLine: line || citation.startLine, endLine: (line || citation.startLine) + quote.split("\n").length - 1,
    start: offset, end: offset + quote.length };
  if (!Object.hasOwn(units, kind) || units[kind] !== unit) throw new Error("単位または通貨が未対応です");
  const rawValue = raw.normalize("NFKC").replace(/[,\s]/g, "");
  // A tax-exclusive yen budget is compared only with pre-tax cost. Keep the qualification visible.
  if (row.uncertainty) {
    if (kind !== "budget" || !/^税別[^0-9]*[0-9]+(?:\.[0-9]+)?[億万千]?円$/.test(rawValue)) throw new Error(row.uncertainty);
    row.caveat = row.uncertainty;
  }
  if (unit === "日付" || kind === "window") {
    const [date, from, to] = String(row.value).split(",");
    dateNumber(date);
    const parts = rawValue.match(/[0-9]+/g)?.map(Number) ?? [];
    if (!date.split("-").every((part, i) => Number(part) === parts[i])) throw new Error("日付を原文と照合できません");
    if (kind !== "window") {
      if (parts.length !== 3 || from != null) throw new Error("時刻や複数の日付を含む条件です");
      return date;
    }
    if (!from || !to || !(0 <= +from && +from < +to && +to <= 1)) throw new Error("時間帯が不正です");
    const ratios = rawValue.match(/\d+(?:\.\d+)?%?/g).slice(3)
      .map(part => part.endsWith("%") ? Number(part.slice(0, -1)) / 100 : Number(part));
    if (ratios.length !== 2 || ratios[0] !== +from || ratios[1] !== +to) throw new Error("稼働時間に対する開始・終了比率を確認してください");
    return { date, from: +from, to: +to };
  }
  const value = Number(row.value);
  if (!String(row.value).trim() || !Number.isFinite(value) || value < 0 || value > 1e14) throw new Error("数値が不正です");
  const numbers = [...rawValue.matchAll(/(\d+(?:\.\d+)?)(億|万|千)?/g)];
  const monetary = unit.startsWith("JPY");
  if (monetary && (!/[円¥]|JPY/i.test(rawValue) || /[$€]|USD|EUR|ドル/.test(rawValue))) throw new Error("通貨要確認");
  if (unit.includes("/") && monetary && (!/(?:時間|人時|\/h|時給)/i.test(quote) || /(?:[2-9]|\d\d)時間/.test(rawValue))) {
    throw new Error("時間当たりの単価を確認してください");
  }
  if (monetary && (rawValue.match(/(?:\d+(?:\.\d+)?[億万千]?円|(?:¥|JPY)\d+(?:\.\d+)?)/gi)?.length !== 1 ||
      /[-−△]\d|税込/.test(rawValue))) throw new Error("税区分または金額の範囲を確認してください");
  if (!monetary && (numbers.length !== 1 || /[-−△]\d/.test(rawValue))) throw new Error("数量を一つに特定できません");
  if (!numbers.some(([, n, scale]) => Number(n) * ({ 億: 1e8, 万: 1e4, 千: 1e3 }[scale] ?? 1) === value
      && (!monetary || rawValue.includes(n + (scale || "") + "円") || rawValue.toUpperCase().includes("JPY" + n)
        || rawValue.includes("¥" + n)))) throw new Error("値を原文と照合できません");
  return value;
}

function applyConstraints(bundle, rows) {
  const { settings, pricing, project, tasks, questions, inputs } = bundle;
  if (!Array.isArray(rows) || rows.length > 500) throw new Error("条件の件数を確認してください。");
  const actions = new Map();
  const constraints = rows.map((entry, i) => {
    const { kind: type, target: resource, raw, value, unit, quote, line, uncertainty } = entry;
    const row = { kind: type, target: resource, raw, value, unit, quote, line, uncertainty, id: "constraint_" + (i + 1), status: "pending", availableAt: project.asOf };
    const { kind, target } = row;
    try {
      const value = row.normalized = verify(row, project.source);
      let list = [settings], field = kind;
      if (["slots", "dailyHours", "equipmentRate", "window", "roleRate"].includes(kind)) {
        list = (kind === "roleRate" ? pricing.roles : pricing.environments)
          .filter(r => r.label === target || r.id === target || kind === "roleRate" && target === "all");
        if (kind.endsWith("Rate")) field = "rate";
        if (kind === "window") field = "windows";
      } else if (kind === "count") {
        const refs = new Set(tasks.filter(t => t.countKey && t.countKey === target || t.label === target).map(t => t.items[0]?.count));
        list = inputs.filter(r => refs.has(r.id));
        field = "base";
      } else if (kind === "answerDue") {
        list = questions.filter(q => q.label === target);
        field = "deadline";
      } else if (kind === "holiday") field = "holidays";
      if (!list.length || list.length > 1 && !(kind === "roleRate" && target === "all")) throw new Error("反映先が一意ではありません");
      if (kind === "roleRate" && target === "all" && row.uncertainty) throw new Error("全役割に共通する単価か確認してください");
      if (kind === "count" && !Number.isSafeInteger(value) || kind === "slots" && (!Number.isInteger(value) || value < 1 || value > 100)
          || kind === "dailyHours" && !(value > 0 && value <= 24)) throw new Error("数量の範囲を確認してください");
      row.destinations = list.map(item => (item.id || "settings") + "." + field);
      row.before = list.map(item => structuredClone(item[field] ?? null));
      for (const [index, item] of list.entries()) {
        const key = row.destinations[index] + (["window", "holiday"].includes(kind) ? JSON.stringify(value) : "");
        if (!actions.has(key)) actions.set(key, []);
        actions.get(key).push({ item, field, row });
      }
    } catch (error) { row.reason = error.message; }
    return row;
  });
  for (const group of actions.values()) {
    if (new Set(group.map(a => JSON.stringify(a.row.normalized))).size > 1) {
      for (const { row } of group) row.reason = "同じ反映先に異なる値が指定されています";
    }
  }
  for (const group of actions.values()) {
    const valid = group.filter(a => !a.row.reason);
    if (!valid.length) continue;
    const { item, field, row } = valid[0], value = row.normalized;
    if (field === "base") Object.assign(item, { low: value, base: value, high: value, kind: "fixed", basis: "stated", source: row.quote });
    else if (["windows", "holidays"].includes(field)) (item[field] ??= []).push(value);
    else item[field] = value;
    if (field === "rate") item.rateBasis = "stated";
    for (const action of valid) action.row.status = "applied";
  }
  bundle.constraints = constraints;
  return bundle;
}

module.exports = { applyConstraints };
