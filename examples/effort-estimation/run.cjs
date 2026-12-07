"use strict";

const { parseArgs } = require("node:util");
const { readFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const { estimate, comparisons, investment, getInput } = require("./workspace.js");
const { encode, versionEntry } = require("./report.js");
const { queries } = require("./wbs.js");

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function main(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: "string" }, bundle: { type: "string" }, lookup: { type: "string" }, history: { type: "string" },
    observations: { type: "string" }, progress: { type: "string" }, project: { type: "string" },
    preset: { type: "string" }, team: { type: "string" }, format: { type: "string", default: "md" },
    trials: { type: "string" }, seed: { type: "string" }, previous: { type: "string" },
    records: { type: "string" },
    reason: { type: "string" }, help: { type: "boolean" },
  } });
  const [command = "estimate", ...rest] = positionals;
  if (values.help) {
    return `Usage: node examples/effort-estimation/run.cjs [estimate|queries|history|observations|backtest]
  --project ID  --preset ID  --team ID  --trials N  --seed N
  --config INPUT.json  --bundle PREPARED.json  --lookup RANKED.json  --history ACTUALS.json
  --observations RECORDS.json  --progress PROGRESS.json
  --format md|json|yaml|csv  --previous VERSION.json  --reason TEXT
  backtest --records ACTUALS.json
`;
  }
  if (rest.length) throw new Error("引数を確認してください。");
  if (command === "backtest") {
    if (!values.records) throw new Error("実績のJSONファイルを --records で指定してください。");
    const { observedBacktest } = require("./benchmark.cjs");
    const path = resolve(values.records);
    return JSON.stringify(observedBacktest(read(path), estimate => read(resolve(dirname(path), estimate))), null, 2) + "\n";
  }
  if (command === "history" || command === "observations") {
    const data = require("./history.js");
    return JSON.stringify(data[command === "history" ? "records" : "observations"], null, 2) + "\n";
  }
  const previous = values.previous ? read(values.previous) : null;
  const config = values.config ? read(values.config) : { ...previous?.config };
  if (config.modelVersion) throw new Error("以前の出力を使う場合は --previous を指定してください。");
  if (values.preset && !require("./scenarios.js").presets.some(item => item.id === values.preset)) throw new Error("プリセットIDを確認してください。");
  for (const key of ["project", "preset", "team"]) if (values[key]) config[key] = values[key];
  config.settings ??= {};
  for (const key of ["trials", "seed"]) if (values[key] !== undefined) config.settings[key] = Number(values[key]);
  if (values.bundle) config.bundle = read(values.bundle);
  if (values.observations || values.lookup || values.history) {
    config.bundle ??= { schemaVersion: 1, requirements: getInput(config).project.requirements };
    if (values.observations) {
      const data = read(values.observations);
      config.bundle.observations = Array.isArray(data) ? data : data.observations;
      config.settings.useCalibration = true;
    }
    if (values.lookup) config.bundle.retrieval = read(values.lookup);
    if (values.history) {
      const data = read(values.history);
      if (!Array.isArray(data)) throw new Error("履歴ファイルには案件・作業の配列を指定してください。");
      config.bundle.history = data;
    }
  }
  if (values.progress) {
    const data = read(values.progress);
    config.progress = data.progress ?? data;
    if (data.start) config.settings.start = data.start;
  }
  if (command === "queries") return JSON.stringify(queries(getInput(config).project), null, 2) + "\n";
  if (command !== "estimate") throw new Error("コマンドは estimate / queries / history / observations / backtest から指定してください。");
  if (previous && !values.reason?.trim()) throw new Error("再見積を保存する変更理由を --reason で指定してください。");
  const result = estimate(config);
  const history = [...(previous?.history ?? [])];
  if (values.reason) history.push(versionEntry(result, history, values.reason));
  const suite = values.format === "csv" ? {} : { history, comparison: comparisons(config), investment: investment(config) };
  return encode(values.format, result, suite);
}

if (require.main === module) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { main };
