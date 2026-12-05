"use strict";

const { readFileSync } = require("node:fs");
const { parseArgs } = require("node:util");
const { create, presets } = require("./scenarios.js");
const { evaluate, addObservationFiles, exportInput } = require("./engine.js");

const usage = [
  "Usage: node examples/incident-recovery/run.cjs [input.json | --preset s01]",
  "  --list                   List the 18 synthetic incidents",
  "  --sample                 Export the inputs instead of running diagnosis",
  "  --observations FILE      Append a JSON, JSONL, CSV or text log (repeatable)",
  "  --as-of TIME             Set the analysis time (ISO 8601 with offset)",
  "  --trials N --seed N      Set the Monte Carlo settings",
].join("\n");

function readInput(path) {
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("入力JSONの構文を確認してください。");
  }
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, list: { type: "boolean" }, sample: { type: "boolean" },
    preset: { type: "string" }, observations: { type: "string", multiple: true }, "as-of": { type: "string" },
    trials: { type: "string" }, seed: { type: "string" },
  } });
  if (values.help) return console.log(usage);
  if (values.list) return console.log(Object.entries(presets).map(([id, [label]]) => id + "\t" + label).join("\n"));
  if (positionals.length > 1 || (positionals.length && values.preset)) throw new Error("入力JSONとプリセットのどちらかを指定してください。");
  let input = positionals.length ? readInput(positionals[0]) : create(values.preset);
  if (values["as-of"] !== undefined) input.asOf = values["as-of"];
  if (values.seed !== undefined || values.trials !== undefined) {
    input.timing = { ...input.timing };
    if (values.seed !== undefined) input.timing.seed = Number(values.seed);
    if (values.trials !== undefined) input.timing.trials = Number(values.trials);
  }
  input = addObservationFiles(input, (values.observations ?? []).map((filename) => ({ filename, content: readFileSync(filename, "utf8") })));
  const report = values.sample ? exportInput(input) : evaluate(input);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
