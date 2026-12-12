"use strict";

const fs = require("node:fs");
const path = require("node:path");

function effort(root, input) {
  const { toBundle } = require(path.join(root, "examples/effort-estimation/intake.js"));
  const { getInput } = require(path.join(root, "examples/effort-estimation/estimate-input.js"));
  const { simulate } = require(path.join(root, "examples/shared/effort-engine.js"));
  const bundle = { ...toBundle(input), history: [], observations: [] };
  const settings = {
    start: input.startDate, deadline: input.startDate, holidays: [], effortBudget: 0,
    trials: 10000, seed: 481516, useCalibration: false,
  };
  const { input: simulation } = getInput({ bundle, headcount: input.teamSize, team: "traditional", settings });
  const result = simulate(simulation);
  const quantiles = ({ p50, p80 }) => ({ p50, p80 });
  return {
    data: {
      wbs: result.wbs.map(({ id, name, stage, effort, basis }) => ({ id, name, stage, effort, basis })),
      acceptedPersonDays: quantiles(result.summary.acceptedEffort),
      completionCalendarDays: quantiles(result.summary.completion),
      acceptanceRate: result.summary.accepted,
    },
    assumptions: [...bundle.intake.assumptions,
      "既存の従来開発用の合成人材と単位工数を使用。土日は休み。"],
    seed: settings.seed,
    trials: settings.trials,
  };
}

function slo(root, input) {
  const { evaluate } = require(path.join(root, "examples/performance-slo/engine.js"));
  const { p95Ms, sloLimitRps, serviceLimitMs, status } = evaluate(input);
  return {
    data: { p95Ms, sloLimitRps, serviceLimitMs, status },
    assumptions: ["ポアソン到着・指数サービス時間、同等な並列ワーカーを仮定。"],
  };
}

const operations = { effort, slo };
try {
  const [, , operation, root] = process.argv;
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(operations[operation](root, input)));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof RangeError ? "invalid_input" : "execution_failed" }));
}
