"use strict";

const { readFileSync } = require("node:fs");
const { parseArgs } = require("node:util");
const { evaluate } = require("./analysis.js");
const { create, presets } = require("./presets.js");
const cloud = require("../../src/kakudo/js/cloud/engine.js");
const defaultCatalog = require("../cloud-architecture/catalog.json");

const usage = `Usage: node examples/global-batch-scheduling/run.cjs [--preset ID | scenario.json]
  --list                 List the 15 scenario presets
  --workload FILE        Read Workload Profile v1 using scenario.workloadBinding
  --history FILE         Read an array of jobId/durationSeconds observations
  --prices FILE          Read a Cloud Resource Matching price table
  --trials N --seed N    Override scenario sampling settings
  --time-limit-ms N      Limit offset search
  --profile NAME         report | schedule | workload | decision (default: report)
  --format TYPE          json | csv (CSV applies to schedule occurrences)
  --summary              Omit occurrence exports and the decision map from report
`;

function read(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(path + ": " + error.message, { cause: error });
  }
}

function csv(schedule) {
  const columns = ["siteId", "jobId", "timeZone", "releaseUtc", "desiredUtc", "startUtc", "endUtc", "startJst", "startLocal",
    "deadlineUtc", "freshnessUtc", "meetsDeadline", "meetsFreshness", "status", "reason", "carryIn", "carryOut"];
  const quote = (value) => '"' + String(value ?? "").replaceAll('"', '""') + '"';
  return [columns.join(","), ...schedule.occurrences.map((row) => columns.map((key) => quote(row[key])).join(","))].join("\n");
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, list: { type: "boolean" }, preset: { type: "string" },
    trials: { type: "string" }, seed: { type: "string" }, "time-limit-ms": { type: "string" },
    workload: { type: "string" }, history: { type: "string" }, prices: { type: "string" },
    profile: { type: "string", default: "report" }, format: { type: "string", default: "json" }, summary: { type: "boolean" },
  } });
  if (values.help) return console.log(usage);
  if (values.list) return console.log(Object.entries(presets).map(([key, [name]]) => key + "\t" + name).join("\n"));
  if (positionals.length > 1 || (positionals.length && values.preset)) throw new Error("シナリオとプリセットはどちらか一方を指定してください。");
  if (!["report", "schedule", "workload", "decision"].includes(values.profile)) throw new Error("--profile が不正です。");
  if (values.format !== "json" && !(values.format === "csv" && values.profile === "schedule")) {
    throw new Error("CSVは --profile schedule の場合に指定できます。");
  }
  const input = positionals.length ? read(positionals[0]) : create(values.preset);
  if (values.trials !== undefined) input.trials = Number(values.trials);
  if (values.seed !== undefined) input.seed = Number(values.seed);
  if (values["time-limit-ms"] !== undefined) input.timeLimitMs = Number(values["time-limit-ms"]);
  if (values.workload) input.workloadProfile = read(values.workload);
  if (values.history) input.history = read(values.history);
  const catalog = values.prices ? cloud.applyPriceTable(defaultCatalog, read(values.prices)).catalog : defaultCatalog;
  const report = evaluate(input, { catalog, schedules: values.profile === "schedule" || (values.profile === "report" && !values.summary),
    map: values.profile === "report" && !values.summary });
  const data = values.profile === "report" ? report : report[values.profile];
  process.stdout.write((values.format === "csv" ? csv(data) : JSON.stringify(data, null, 2)) + "\n");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
