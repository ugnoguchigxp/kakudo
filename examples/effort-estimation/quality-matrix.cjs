"use strict";

// Offline reproducibility checks for T08. Only synthetic projects and fixed drafts are used.
const assert = require("node:assert/strict");
const { platform, arch } = require("node:os");
const { estimate: legacy } = require("./workspace.js");
const { projects, presets } = require("./scenarios.js");
const { estimate } = require("../../src/kakudo/js/effort/system-estimate.js");
const { readBundle } = require("./system-intake.cjs");
const { snapshot, readSnapshot } = require("./system-report.js");
const { draft, text } = require("../../tests/fixtures/effort-estimation/stock.json");

function runLegacy(project, preset, trials = 350, seed = 481516) {
  const { scope, summary } = legacy({ project, preset, settings: { trials, seed } });
  assert.equal(scope.id, project);
  assert.ok(summary.joint <= Math.min(summary.acceptedInBudget, summary.onTime));
  assert.ok(summary.onTime <= summary.accepted);
  for (const range of [summary.acceptedEffort, summary.completion]) {
    if (range.p80 != null) assert.ok(range.p50 <= range.p80);
  }
  return { trials, seed, personDaysP80: summary.acceptedEffort.p80, calendarDaysP80: summary.completion.p80 };
}

function stock() {
  const now = new Date("2026-12-14T00:00:00Z");
  const { bundle } = readBundle({ ...draft, questions: [] }, { text, name: "stock" }, now);
  return bundle;
}

function serial(count) {
  const b = stock();
  b.requirements.forEach(r => { r.waiver = { reason: "日程単独検算", approvedBy: "検算担当" }; });
  b.tests = [];
  b.tasks = Array.from({ length: count }, (_, i) => ({
    id: "serial_" + i, dependencies: i ? ["serial_" + (i - 1)] : [], requirements: ["requirement_1", "requirement_2"],
    stage: "build", label: "実装" + i, acceptance: "検算", items: [
      { id: "labor", kind: "human", owner: "engineer", quantity: 1, source: "検算" },
    ],
  }));
  const result = estimate(b);
  const { point } = result.scenarios[0];
  assert.ok(Math.abs(point.workDays - count / 6) < 1e-8);
  assert.equal(point.hours, count);
  assert.equal(point.cost, count * 6000);
  assert.equal(point.schedule.trace.length, count);
  assert.ok(point.accepted);
  readSnapshot(snapshot(b, result));
  return { count, hours: point.hours, workDays: point.workDays, finish: point.finish, cost: point.cost };
}

function distributions() {
  const b = stock();
  const input = b.inputs.find(r => r.id === "dev_token_multiplier");
  const results = [];
  for (const kind of ["bounds", "fixed", "triangular", "empirical"]) {
    Object.assign(input, { kind, low: kind === "fixed" ? 2.5 : 2, high: kind === "fixed" ? 2.5 : 3 });
    if (kind === "empirical") Object.assign(input, { observations: [2, 2.1, 2.5, 3], basis: "analog", availableAt: b.project.asOf });
    const first = estimate(b);
    assert.deepEqual(estimate(b), first);
    readSnapshot(snapshot(b, first));
    const { summary, point } = first.scenarios[0];
    assert.equal(summary.draws, ["bounds", "fixed"].includes(kind) ? 0 : b.settings.trials);
    assert.ok(Math.abs(point.cost - 150145.35) < 1e-6);
    results.push({ kind, draws: summary.draws, representative: point.cost, p80: summary.acceptanceP80 });
  }
  return results;
}

function matrix() {
  const start = performance.now();
  for (const { id } of projects) for (const preset of presets) runLegacy(id, preset.id);
  const runs = projects.length * presets.length;
  assert.equal(runs, 120);
  const stable = [350, 10000].flatMap(n => [481516, 2026, 101].map(seed => runLegacy("if", undefined, n, seed)));
  const legacyMs = Math.round(performance.now() - start);
  const system = { serial: [201, 1000].map(serial), distributions: distributions() };
  return { environment: { node: process.version, platform: platform(), arch: arch() },
    legacy: { projects: projects.length, presets: presets.length, runs, trials: 350, stable }, system,
    legacyMs, systemMs: Math.round(performance.now() - start) - legacyMs, maxRssKiB: process.resourceUsage().maxRSS };
}

if (require.main === module) console.log(JSON.stringify(matrix(), null, 2));

module.exports = { distributions, serial };
