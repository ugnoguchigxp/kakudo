"use strict";

// Opt-in. Keep unseen material and raw model responses outside the repository.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createSystemIntake, VERSION, readBundle } = require("./system-intake.cjs");
const { MODEL, runLuna } = require("../fermi-estimation/luna.cjs");

function score(bundle, expected) {
  const faults = [];
  for (const [key, value] of Object.entries(expected)) {
    const [kind, target] = key.split("/");
    const rows = bundle.constraints.filter(r => r.kind === kind && (!target || target === r.target));
    const applied = rows.filter(r => r.status === "applied");
    if (value === null ? applied.length || rows.length < 2 : !applied.length || applied.some(r => r.normalized !== value)) faults.push(key);
  }
  const citations = [...bundle.requirements, ...bundle.constraints, ...bundle.questions, ...bundle.conditions].filter(r => r.quote);
  if (!citations.length || citations.some(r => !bundle.project.source.text.includes(r.quote))) faults.push("citation");
  if (bundle.constraints.some(r => r.status === "applied" && !Object.hasOwn(expected, r.kind)
    && !Object.hasOwn(expected, r.kind + "/" + r.target))) faults.push("unexpected");
  return { faults, citations: citations.length, citedConditions: bundle.constraints.filter(r => r.citation).length, unresolved: bundle.constraints.filter(r => r.status !== "applied").length };
}

async function validate(directory, live, replay = false) {
  const file = name => path.join(directory, name);
  const data = fs.readFileSync(file("cases.json"));
  const digest = createHash("sha256").update(data).digest("hex");
  const cases = JSON.parse(data);
  if (cases.length !== 8) throw new Error("架空資料8件を用意してください");
  const rows = [];
  for (const [i, [name, text, expected]] of cases.entries()) {
    for (let j = 0; j < 3; j++) {
      const id = [i + 1, j + 1].join("-");
      const output = file(id + ".json");
      let record;
      if (fs.existsSync(output)) record = JSON.parse(fs.readFileSync(output));
      else {
        if (!live) continue;
        const started = Date.now();
        record = { id, digest, model: MODEL, version: VERSION };
        fs.writeFileSync(output, JSON.stringify({ ...record, error: "interrupted" }), { flag: "wx", mode: 0o600 });
        try {
          const intake = createSystemIntake(async request => {
            record.response = await runLuna(request);
            return record.response;
          }, { allowRepair: false });
          const { bundle } = await intake({ text, name });
          record.result = score(bundle, expected);
        } catch (error) {
          record.error = error.code || error.message;
        }
        record.durationMs = Date.now() - started;
        fs.writeFileSync(output, JSON.stringify(record));
      }
      if (record.digest !== digest) throw new Error("評価対象の内容が変更されています");
      const { response, ...row } = record;
      if (replay && response) {
        try {
          const { bundle } = readBundle(JSON.parse(response.finalResponse), { name, text }, new Date("2026-12-13T00:00:00Z"), response.usage);
          row.replay = score(bundle, expected);
        } catch (error) {
          row.replay = { error: error.message };
        }
      }
      rows.push({ ...row, usage: response?.usage ?? null, repair: false });
      const outcome = replay ? row.replay : row;
      console.log(id, outcome?.error ?? (replay ? outcome?.faults : outcome.result?.faults) ?? "missing");
      fs.writeFileSync(file(replay ? "offline.json" : "results.json"), JSON.stringify(rows, null, 2) + "\n");
      if (live && row.error && !response) throw new Error("モデル呼び出し失敗。検証を中断しました。");
    }
  }
  const passed = rows.filter(r => (replay ? r.replay : r.result)?.faults?.length === 0).length;
  console.log((replay ? "offline " + VERSION : "initial") + " " + passed + "/24");
  if (passed !== 24) process.exitCode = 1;
}

if (require.main === module) validate(process.argv[2], process.argv[3] === "--live", process.argv[3] === "--replay").catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { score };
