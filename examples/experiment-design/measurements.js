"use strict";

(() => {
  const local = typeof module === "object" && module.exports;
  const config = local ? require("./config.js") : globalThis.expConfig;
  const { csvRows } = local ? require("../shared/csv.js") : globalThis.KakudoCsv;
  const qualityFields = [
    ["dimError", "寸法誤差 mm"], ["surface", "表面品質", 100],
    ["warp", "反り mm"], ["strength", "強度 MPa"],
  ];
  const qualityKeys = qualityFields.map(([key]) => key);
  const metadataKeys = ["batch", "printer", "resin", "date", "env"];

  function number(value, label, min = 0, max = Infinity) {
    const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      const range = Number.isFinite(max) ? `${min}〜${max}の` : min === 0 ? "0以上の" : "";
      throw new Error(`${label}には${range}数値を入力してください。`);
    }
    return parsed;
  }

  function normalize(values, input, factors) {
    if (!Array.isArray(values) || values.length !== factors.length) {
      throw new Error(`${factors.length}項目の因子値が必要です。`);
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("測定値が必要です。");
    }
    const success = input.success === true || input.success === "true";
    if (!success && input.success !== false && input.success !== "false") {
      throw new Error("造形成功の値は true または false を指定してください。");
    }
    const obs = { success };
    for (const [key, label, max] of qualityFields) {
      obs[key] = success ? number(input[key], label, 0, max) : null;
    }
    obs.materialG = number(input.materialG, "樹脂 g");
    obs.timeMin = number(input.timeMin, "時間 分");
    obs.costYen = number(input.costYen == null || input.costYen === "" ? 0 : input.costYen, "費用 円");
    obs.powerWh = input.powerWh == null || input.powerWh === "" ? null : number(input.powerWh, "電力量 Wh");
    for (const key of metadataKeys) {
      if (input[key] != null && typeof input[key] !== "string") throw new Error(`${key}は文字列を指定してください。`);
      obs[key] = input[key] ?? "";
    }
    return { values: factors.map((factor, i) => number(values[i], factor.label, -Infinity)), obs };
  }

  function csvRecords(text, factors) {
    const [header, ...rows] = csvRows(text);
    if (!header) throw new Error("CSVの見出し行が必要です。");
    const columns = header.fields.map((column) => column.trim());
    if (new Set(columns).size !== columns.length) throw new Error(`CSV ${header.line}行目に重複した列名があります。`);
    const required = [...factors.map(({ id }) => id), "success", ...qualityKeys, "materialG", "timeMin"];
    const missing = required.filter((key) => !columns.includes(key));
    if (missing.length) throw new Error(`CSV ${header.line}行目に必要な列がありません（${missing.join("、")}）。`);
    return rows.map(({ fields, line }) => {
      const location = `CSV ${line}行目`;
      if (fields.length !== columns.length) throw new Error(`${location}の列数を確認してください。`);
      const obs = Object.fromEntries(columns.map((key, index) => [key, fields[index]]));
      obs.success = obs.success.trim();
      return { values: factors.map(({ id }) => obs[id]), obs, location };
    });
  }

  function importRecords(text, format, factors, candidates) {
    const input = text.replace(/^\uFEFF/, "");
    let records;
    if (format === "json") {
      const data = JSON.parse(input);
      if (!Array.isArray(data)) throw new Error("JSONは測定記録の配列を指定してください。");
      records = data.map((record, index) => ({
        values: record?.candidate, units: record?.candidateUnits, obs: record?.obs, location: `JSON ${index + 1}件目`,
      }));
    } else {
      records = csvRecords(input, factors);
    }
    const keys = new Set(candidates.map(({ key }) => key));
    return records.map(({ values, units, obs, location }) => {
      try {
        if (units !== undefined) {
          if (!Array.isArray(units) || units.length !== factors.length) throw new Error("因子の単位を確認してください。");
          const mismatch = factors.findIndex(({ unit }, i) => unit !== units[i]);
          if (mismatch !== -1) {
            const { label, unit } = factors[mismatch];
            throw new Error(`${label}の単位は ${unit} で指定してください。`);
          }
        }
        const record = normalize(values, obs, factors);
        if (!keys.has(config.candidateKey(record.values))) {
          const condition = factors.map(({ label, unit }, i) => `${label} ${record.values[i]}${unit}`).join("、");
          throw new Error(`現在の候補に一致する条件がありません（${condition}）。因子と水準を確認してください。`);
        }
        return record;
      } catch (error) {
        throw new Error(`${location} ${error.message}`, { cause: error });
      }
    });
  }

  function evaluate(records, candidates, constraints) {
    const byKey = new Map(candidates.map((candidate) => [candidate.key, candidate]));
    const seen = new Set();
    return records.map(({ values, obs }, index) => {
      const key = config.candidateKey(values);
      const candidate = byKey.get(key) ?? null;
      const replicate = seen.has(key);
      seen.add(key);
      return {
        run: index + 1, values, candidate, obs: { ...obs, candidateId: candidate?.id ?? null },
        score: config.qualityScore(obs), feasible: Boolean(candidate) && config.meetsConstraints(obs, constraints), replicate,
      };
    });
  }

  function toJSON(history, factors) {
    const candidateUnits = factors.map(({ unit }) => unit);
    const data = history.map(({ run, values, obs, score, feasible }) => ({ run, candidate: values, candidateUnits, obs, score, feasible }));
    return JSON.stringify(data, null, 2);
  }

  function toCSV(history, factors) {
    function row(cells) {
      return cells.map((value) => {
        const text = String(value ?? "");
        return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
      }).join(",");
    }
    const header = ["run", ...factors.map(({ id }) => id), "success", ...qualityKeys, "materialG", "timeMin", "score", "feasible", ...metadataKeys, "costYen", "powerWh"];
    return [row(header), ...history.map(({ run, values, obs, score, feasible }) => row([
      run, ...values, obs.success, ...qualityKeys.map((key) => obs[key]), obs.materialG, obs.timeMin, score, feasible,
      ...metadataKeys.map((key) => obs[key]), obs.costYen, obs.powerWh,
    ]))].join("\n") + "\n";
  }

  const api = { normalize, importRecords, evaluate, toJSON, toCSV };
  if (local) module.exports = api;
  else globalThis.expMeasurements = api;
})();
