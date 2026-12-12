"use strict";

const fs = require("node:fs");
const path = require("node:path");

function effort(root, input) {
  const sdk = path.join(root, "src/kakudo/js/effort");
  const { toBundle } = require(path.join(sdk, "intake.js"));
  const { prepareLegacyInput } = require(path.join(sdk, "legacy-input.js"));
  const { simulate } = require(path.join(sdk, "simulation.js"));
  // This versioned calibration preserves the assumptions of the public v1 MCP result.
  const { project: baseProject, ledger, smallTeamSkills } = require("./legacy-effort-settings.json");
  const bundle = { ...toBundle(input), history: [], observations: [] };
  const settings = {
    start: input.startDate, deadline: input.startDate, holidays: [], effortBudget: 0,
    trials: 10000, seed: 481516, useCalibration: false,
  };
  const { input: simulation } = prepareLegacyInput({ bundle, headcount: input.teamSize, settings },
    { baseProject, ledger, smallTeamSkills, team: "traditional" });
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
  const { evaluateSlo } = require(path.join(root, "src/kakudo/js/performance/slo.js"));
  const { p95Ms, sloLimitRps, serviceLimitMs, status } = evaluateSlo(input);
  return {
    data: { p95Ms, sloLimitRps, serviceLimitMs, status },
    assumptions: ["ポアソン到着・指数サービス時間、同等な並列ワーカーを仮定。"],
  };
}

function system(root, input) {
  try {
    return require(path.join(root, "src/kakudo/js/effort/system-record.js")).summary(input);
  } catch {
    return { error: "invalid_input" };
  }
}

const operations = { effort, system, slo };
try {
  const [, , operation, root] = process.argv;
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(operations[operation](root, input)));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof RangeError ? "invalid_input" : "execution_failed" }));
}
