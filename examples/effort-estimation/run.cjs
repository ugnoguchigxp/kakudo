"use strict";

const { parseArgs } = require("node:util");
const { readFileSync } = require("node:fs");
const { basename, dirname, resolve } = require("node:path");
const { estimate, comparisons, investment, getInput } = require("./workspace.js");
const { encode, versionEntry } = require("./report.js");
const { queries } = require("../../src/kakudo/js/effort/wbs.js");

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function systemCommand(command, values, prepared, previous, intake) {
  const { estimate: estimateSystem, updateAnswer } = require("../../src/kakudo/js/effort/system-estimate.js");
  const { snapshot, encode: encodeSystem, unpack, isSnapshot, readSnapshot } = require("./system-report.js");
  if (!["estimate", "cover"].includes(command)) throw new Error("第2版の入力は estimate または cover で使用できます。");
  if (values.previous && !values.reason?.trim()) throw new Error("再見積もりの変更理由を --reason で指定してください。");
  const incompatible = ["lookup", "observations", "project", "preset", "team"].find(key => values[key]);
  if (incompatible) throw new Error("--" + incompatible + " は従来の見積もりで使用する引数です。");
  if (Number(Boolean(values.rfp)) + Number(Boolean(values.sample)) + Number(Boolean(prepared)) > 1) {
    throw new Error("新しい入力は --rfp、--sample、--bundle のいずれか一つを指定してください。");
  }
  if (previous && previous.schemaVersion !== 2) throw new Error("第2版の親には第2版の保存版を指定してください。");
  const saved = isSnapshot(prepared) ? readSnapshot(prepared) : null;
  const parent = previous?.schemaVersion === 2 ? readSnapshot(previous) : saved;

  function calculate(bundle) {
    const changed = ["ai-mode", "ai-usage", "evaluation", "progress", "rfp", "sample", "previous", "answers", "history", "trials", "seed", "reason", "audit", "ledger"].some(key => values[key] !== undefined);
    if (command === "estimate" && !changed && parent?.result) return encodeSystem(values.format, parent);
    if (values.rfp && parent) bundle = require("../../src/kakudo/js/effort/system-record.js").rebase(parent.config.bundle, bundle);
    if (values.evaluation) {
      bundle.evaluation = require("./system-backtest.cjs").evaluationSummary(read(values.evaluation), bundle.project);
    }
    if (values.progress) bundle.progress = read(values.progress);
    if (values["ai-usage"]) {
      const usage = read(values["ai-usage"]);
      if (!Array.isArray(usage?.lines)) throw new Error("AI用途の lines 配列を指定してください。");
      bundle.aiUsage = { mode: "detail", ...usage };
    }
    if (values["ai-mode"] !== undefined) {
      const selection = values["ai-mode"];
      const scale = ["3", "10", "20", "30"].includes(selection);
      if (!scale && !["base", "legacy", "detail"].includes(selection)) throw new Error("AI使用量の計算方式を確認してください。");
      bundle.aiUsage = { lines: bundle.aiUsage?.lines ?? [], mode: scale ? "scale" : selection,
        ...(scale ? { factor: Number(selection) } : {}) };
    }
    for (const key of ["trials", "seed"]) {
      if (values[key] !== undefined) bundle.settings[key] = Number(values[key]);
    }
    if (values.audit) bundle.settings.detailedComparison = true;
    if (values.history) bundle.references = read(values.history);
    if (values.answers) {
      const answers = read(values.answers);
      if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new Error("回答は質問IDと回答IDのJSONで指定してください。");
      for (const [id, answer] of Object.entries(answers)) bundle = updateAnswer(bundle, id, answer);
    }
    const summarize = (next, reason) => encodeSystem(values.format, snapshot(next,
      estimateSystem(next, { detailedComparison: Boolean(next.settings.detailedComparison) }), { parent, reason }));
    if (command === "cover") {
      const { prepare } = require("../../src/kakudo/js/effort/system-input.js");
      const { verifyCoverage } = require("./system-cover.cjs");
      const { applyCoverage } = require("../../src/kakudo/js/effort/system-coverage.js");
      prepare(bundle);
      const test = bundle.tests.find(row => row.id === values.test);
      if (!test?.coverageModel) throw new Error("条件表がある試験群を --test ID で指定してください。");
      return verifyCoverage({ model: test.coverageModel, mandatory: test.mandatory, seed: bundle.settings.seed })
        .then(proof => summarize(applyCoverage(bundle, test.id, proof), values.reason ?? "組み合わせテストの網羅性を再検査"));
    }
    return summarize(bundle, values.reason ?? (parent ? "見積条件を更新" : "初回見積もり"));
  }

  const calculateWithEvidence = bundle => values.ledger
    ? require("./system-ledger.cjs").pinLedger(bundle, values.ledger).then(calculate)
    : calculate(bundle);
  if (values.rfp) {
    const filename = values.rfp;
    const decompose = intake ?? require("./system-intake.cjs").createSystemIntake();
    return decompose({ text: readFileSync(filename, "utf8"), name: basename(filename), ...(values.extract ? { extract: true } : {}),
      ...(values.draft ? { draft: read(values.draft) } : {}) }).then(({ bundle }) => calculateWithEvidence(bundle));
  }
  if (values.sample) {
    const examples = require("./system-examples.js");
    if (!["approval", "knowledge"].includes(values.sample)) throw new Error("サンプルは approval / knowledge から指定してください。");
    return calculateWithEvidence(examples[values.sample]({ withUsage: true }));
  }
  const source = prepared ?? previous;
  if (!source) throw new Error("見積入力を --rfp、--bundle または --sample で指定してください。");
  const bundle = source === parent || source === saved ? source.config.bundle : unpack(source);
  return calculateWithEvidence(structuredClone(bundle));
}

function main(args, { intake } = {}) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: "string" }, bundle: { type: "string" }, lookup: { type: "string" }, history: { type: "string" },
    observations: { type: "string" }, progress: { type: "string" }, project: { type: "string" },
    preset: { type: "string" }, team: { type: "string" }, format: { type: "string", default: "md" },
    trials: { type: "string" }, seed: { type: "string" }, previous: { type: "string" },
    records: { type: "string" }, draft: { type: "string" }, extract: { type: "boolean" },
    rfp: { type: "string" }, sample: { type: "string" }, answers: { type: "string" }, test: { type: "string" },
    evaluation: { type: "string" }, from: { type: "string" }, through: { type: "string" },
    "ai-mode": { type: "string" }, "ai-usage": { type: "string" },
    audit: { type: "boolean" }, ledger: { type: "string" }, "major-overrun": { type: "string" }, "major-tokens": { type: "string" },
    reason: { type: "string" }, help: { type: "boolean" },
  } });
  const [command = "estimate", ...rest] = positionals;
  if (values.help) {
    return `Usage: node examples/effort-estimation/run.cjs [estimate|cover|queries|history|observations|backtest]
  estimate --rfp RFP.txt [--extract | --draft DRAFT.json] | --sample approval|knowledge | --bundle ESTIMATE.json
  estimate --previous VERSION.json --answers ANSWERS.json --reason TEXT
  cover --bundle ESTIMATE.json --test ID --format json
  --ledger LEDGER.yaml  Pin coefficients whose ledgerId is specified in the prepared bundle
  --ai-usage USAGE.json  Set AI calls per task (v2)
  --ai-mode legacy|base|detail|3|10|20|30  Select a usage scenario relative to the legacy estimate
  --audit  Save forecasts with each coefficient group disabled for observed backtests
  --project ID  --preset ID  --team ID  --trials N  --seed N
  --config INPUT.json  --bundle PREPARED.json  --lookup RANKED.json  --history ACTUALS.json
  --observations RECORDS.json  --progress PROGRESS.json
  --format md|json|yaml|csv  --previous VERSION.json  --reason TEXT
  --evaluation BACKTEST.json  Attach a prior matched evaluation to a v2 estimate
  backtest --records ACTUALS.json [--major-overrun JPY] [--major-tokens N] [--from UTC] [--through UTC]
`;
  }
  if (values.extract && (!values.rfp || values.draft)) throw new Error("--extract は --rfp と一緒に使います。--draft とは併用できません。");
  if (values.draft !== undefined && (!values.draft || !values.rfp)) throw new Error("--draft には --rfp で原文を指定してください。");
  if (rest.length) throw new Error("引数を確認してください。");
  if (command === "backtest") {
    if (!values.records) throw new Error("実績のJSONファイルを --records で指定してください。");
    const { observedBacktest } = require("./benchmark.cjs");
    const path = resolve(values.records);
    const records = read(path);
    const load = name => read(resolve(dirname(path), name));
    const report = Array.isArray(records) && records.length && typeof records[0]?.estimate === "string" ? load(records[0].estimate) : null;
    const value = report?.schemaVersion === 2
      ? require("./system-backtest.cjs").observedSystemBacktest(records, load, { majorOverrun: Number(values["major-overrun"] ?? 0), majorTokens: Number(values["major-tokens"] ?? 0), from: values.from, through: values.through })
      : observedBacktest(records, load);
    return JSON.stringify(value, null, 2) + "\n";
  }
  if (command === "history" || command === "observations") {
    const data = require("./history.js");
    return JSON.stringify(data[command === "history" ? "records" : "observations"], null, 2) + "\n";
  }
  const previous = values.previous ? read(values.previous) : null;
  const fromFile = values.config ? read(values.config) : null;
  const bundle = values.bundle ? read(values.bundle) : fromFile?.bundle ?? (fromFile?.schemaVersion === 2 ? fromFile : null);
  if (values["ai-usage"] || values["ai-mode"] || values.evaluation || values.rfp || values.sample || values.answers || values.audit || values.ledger || command === "cover"
      || bundle?.schemaVersion === 2 || previous?.schemaVersion === 2) {
    return systemCommand(command, values, bundle, previous, intake);
  }
  const config = fromFile ?? { ...previous?.config };
  if (config.modelVersion) throw new Error("以前の出力を使う場合は --previous を指定してください。");
  if (values.preset && !require("./scenarios.js").presets.some(item => item.id === values.preset)) throw new Error("プリセットIDを確認してください。");
  for (const key of ["project", "preset", "team"]) if (values[key]) config[key] = values[key];
  config.settings ??= {};
  for (const key of ["trials", "seed"]) if (values[key] !== undefined) config.settings[key] = Number(values[key]);
  if (values.bundle) config.bundle = bundle;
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
  if (command === "queries") return JSON.stringify(queries(getInput(config).project, require("./ledger-data.js")), null, 2) + "\n";
  if (command !== "estimate") throw new Error("コマンドは estimate / queries / history / observations / backtest から指定してください。");
  if (previous && !values.reason?.trim()) throw new Error("再見積を保存する変更理由を --reason で指定してください。");
  const result = estimate(config);
  const history = [...(previous?.history ?? [])];
  if (values.reason) history.push(versionEntry(result, history, values.reason));
  const suite = values.format === "csv" ? {} : { history, comparison: comparisons(config), investment: investment(config) };
  return encode(values.format, result, suite);
}

if (require.main === module) {
  Promise.resolve().then(() => main(process.argv.slice(2))).then(result => process.stdout.write(result)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
