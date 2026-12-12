"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const intake = require("../../src/kakudo/js/effort/intake.js");
const workspace = require("./workspace.js");
const ledger = require("./ledger-data.js");
const report = require("./report.js");

function customDraft() {
  return {
    ...intake.newDraft("発注システムと倉庫の在庫が一致しない。同期と履歴の移行を行いたい。"),
    items: [
      { label: "倉庫の在庫を同期する", type: "api", count: 2 },
      { label: "旧システムの入出庫履歴を移す", type: "migration", count: null },
    ],
    outside: "過年度の請求書を再発行する",
    acceptance: "注文確定後に在庫を同期し、移行前後で履歴の全件数が一致する。",
    acceptanceCount: 4,
    dependency: "required",
    dependencyDetail: "倉庫システム提供元からAPIの利用承認",
    allowAssumptions: true,
  };
}

test("the decomposed example produces a WBS, preserves scope, and does not inherit an external wait", () => {
  const draft = require("./intake-example.js").exampleDraft();
  const bundle = intake.toBundle(draft);
  const { tasks } = workspace.previewWbs(bundle);
  const implementation = tasks.find(task => task.id === "S1-DEV");
  const rate = ledger.estimates[implementation.basis.estimateId];
  assert.deepEqual(implementation.effort, { low: 3 * rate.low, base: 3 * rate.base, high: 3 * rate.high });
  assert.equal(implementation.size.estimate.certainty, "counted");
  assert.equal(tasks.find(task => task.id === "SYS").acceptance, draft.acceptance);
  assert.equal(tasks.find(task => task.id === "SYS").size.value, 3);
  assert.deepEqual(bundle.project.outside, ["会計システムとの連携", "過年度の在庫履歴の移行"]);
  assert.ok(!tasks.some(task => task.wait));
});

test("scope and acceptance are required and only explicit unknown counts receive the default range", () => {
  assert.throws(() => intake.toBundle(intake.newDraft("業務を改善したい")), /成果・機能/);
  const draft = customDraft();
  assert.throws(() => intake.toBundle({ ...draft, acceptance: "" }), /受け入れられる状態/);
  assert.throws(() => intake.toBundle({ ...draft, allowAssumptions: false }), /未確認の件数/);
  assert.throws(() => intake.toBundle({ ...draft, dependencyDetail: "" }), /待つ相手/);
  const bundle = intake.toBundle(draft);
  const { tasks, size } = workspace.previewWbs(bundle);
  const move = tasks.find(task => task.id === "S2-MOVE");
  const rate = ledger.estimates[move.basis.estimateId];
  assert.deepEqual(move.effort, { low: rate.low, base: 3 * rate.base, high: 8 * rate.high });
  assert.deepEqual([move.size.estimate.low, move.size.value, move.size.estimate.high], [1, 3, 8]);
  assert.ok(move.dependencies.includes("COORD-1"));
  assert.ok(tasks.find(task => task.id === "S1-INT").dependencies.includes("COORD-1"));
  assert.ok(tasks.find(task => task.id === "COORD-1").wait.high > 0);
  assert.ok(bundle.intake.assumptions.some(assumption => assumption.includes("1・3・8")));
  assert.ok(size.estimated.includes("entities"));
  assert.equal(bundle.requirements[0].metrics.operations, 2);
});

test("explicit work types drive specialized tasks without copying the sample problem", () => {
  const draft = {
    ...customDraft(),
    items: [{ label: "既存の請求画面を修正する", type: "change", count: 1 }, { label: "検証環境を作る", type: "infrastructure", count: 2 }],
    dependency: "unknown",
    acceptanceCount: null,
  };
  const bundle = intake.toBundle(draft);
  const { tasks } = workspace.previewWbs(bundle);
  assert.ok(tasks.some(task => task.id === "S1-REG"));
  assert.ok(tasks.find(task => task.id === "S2-INT").dependencies.includes("S2-INFRA"));
  assert.ok(tasks.find(task => task.id === "S2-INFRA").dependencies.includes("COORD-1"));
  assert.ok(tasks.every(task => !task.name.includes("棚卸し")));
  assert.equal(tasks.find(task => task.id === "SYS").size.certainty, "assumed");
  assert.ok(bundle.intake.assumptions.some(note => note.includes("承認の要否は未確認")));
});

test("revising the answers changes the WBS and the same inputs reach the simulation and export", () => {
  const draft = customDraft();
  const base = intake.toBundle(draft);
  const before = workspace.estimate({ bundle: base, settings: { trials: 30 } });
  const updated = intake.toBundle({
    ...draft,
    items: [{ ...draft.items[0], count: 6 }, { ...draft.items[1], count: 12 }],
  });
  const preview = workspace.previewWbs(updated);
  const after = workspace.estimate({ bundle: updated, settings: { trials: 30 } });
  const baseline = tasks => Object.fromEntries(tasks.map(task => [task.id, task.effort]));
  assert.deepEqual(baseline(preview.tasks), baseline(after.wbs));
  assert.ok(after.summary.effort.p50 > before.summary.effort.p50);
  assert.equal(after.scope.intake.items[1].count, 12);
  const json = JSON.parse(report.encode("json", after));
  assert.equal(json.scope.intake.acceptance, draft.acceptance);
  assert.match(report.encode("md", after), /少なめ人日 \| 標準人日 \| 多め人日/);
  assert.match(report.encode("md", after), /回答待ちの情報と仮置きした条件/);
});

test("an earlier interview export regains shared quantities without replacing edited metrics", () => {
  const bundle = intake.toBundle(customDraft());
  const requirements = bundle.requirements.map(({ countEstimate, metricEstimates, ...req }) => ({
    ...req, metricEstimates: Object.fromEntries(Object.entries(metricEstimates).map(([name, { perItem, ...value }]) => [name, value])),
  }));
  const legacy = { ...bundle, requirements };
  assert.deepEqual(workspace.previewWbs(legacy).tasks, workspace.previewWbs(bundle).tasks);
  const req = requirements[0];
  req.metrics.rules = 7;
  req.metricEstimates.rules = { ...req.metricEstimates.rules, low: 5, base: 7, high: 9 };
  const edited = workspace.previewWbs(legacy).tasks.find(task => task.id === "S1-DES");
  assert.equal(edited.size.value, 7);
  assert.equal(edited.effortFactors, undefined);
});

test("confirmed waiting days feed the calendar and block exactly the chosen stages", () => {
  const draft = { ...customDraft(), dependencyWait: { base: 2 }, dependencyStages: ["0/detail", "shared/environment"] };
  const short = intake.toBundle(draft);
  const long = intake.toBundle({ ...draft, dependencyWait: { base: 56 } });
  assert.deepEqual(short.external[0].gates, [{ requirement: "INTAKE-1", stage: "detail" }, { stage: "environment" }]);
  const { tasks } = workspace.previewWbs(short, { vendorDelay: 20 });
  const wait = tasks.find(task => task.id === "COORD-1");
  assert.deepEqual(wait.wait, { low: 2, base: 2, high: 2 });
  assert.equal(wait.waitIncludesRisk, true);
  assert.ok(!wait.assumptions.includes("E-020"));
  assert.deepEqual(tasks.filter(task => task.dependencies.includes(wait.id)).map(task => task.id), ["ENV", "S1-DES"]);
  const config = { vendorDelay: 20, settings: { trials: 120, seed: 481516, risk: { external: 1 } } };
  const fast = workspace.estimate({ ...config, bundle: short });
  const slow = workspace.estimate({ ...config, bundle: long });
  assert.deepEqual(fast.wbs.find(task => task.id === wait.id).wait, wait.wait);
  assert.equal(fast.summary.externalDays.p80, 2);
  assert.equal(slow.summary.externalDays.p80, 56);
  assert.ok(slow.summary.completion.p80 > fast.summary.completion.p80 + 30);
  const markdown = report.encode("md", slow);
  assert.match(markdown, /COORD-1.*56 \/ 56 \/ 56.*確認回答.*ENV、S1-DES/);
});

test("external waiting validates the range and affected stages with a stable legacy fallback", () => {
  const draft = customDraft();
  assert.throws(() => intake.toBundle({ ...draft, dependencyWait: { low: 5, base: 3, high: 8 } }), /外部待ちの暦日/);
  assert.throws(() => intake.toBundle({ ...draft, dependencyWait: { low: 5 } }), /外部待ちの暦日/);
  assert.throws(() => intake.toBundle({ ...draft, dependencyStages: ["1/implementation"] }), /止まる工程/);
  const legacy = workspace.previewWbs(intake.toBundle(draft), { vendorDelay: 3 });
  assert.deepEqual(legacy.tasks.find(task => task.id === "COORD-1").wait, { low: 5, base: 9, high: 17 });
  const noWait = intake.toBundle({ ...draft, dependency: "none", dependencyWait: { base: 56 }, dependencyStages: ["0/detail"] });
  assert.deepEqual(noWait.external, []);
  assert.equal(noWait.intake.dependencyWait, null);
  assert.deepEqual(noWait.intake.dependencyStages, []);
});

test("complexity raises the estimate for the affected deliverable at the same count", () => {
  const draft = customDraft();
  const note = "拠点別の認可、監査ログ、失敗時の再送と二重更新防止";
  assert.throws(() => intake.toBundle({ ...draft, items: [{ ...draft.items[0], complexity: "complex" }] }), /追加条件/);
  const standard = intake.toBundle(draft);
  const complex = intake.toBundle({ ...draft, items: [{ ...draft.items[0], complexity: "complex", complexityDetail: note }, draft.items[1]] });
  const preview = workspace.previewWbs(complex).tasks;
  const base = workspace.previewWbs(standard).tasks;
  const find = (rows, id) => rows.find(task => task.id === id);
  const original = find(base, "S1-DEV");
  const adjusted = find(preview, "S1-DEV");
  const multiplier = ledger.estimates["E-021"];
  assert.deepEqual(adjusted.size, original.size);
  assert.deepEqual(adjusted.effort, { low: original.effort.low * multiplier.low, base: original.effort.base * multiplier.base,
    high: original.effort.high * multiplier.high });
  assert.equal(adjusted.basis.complexity.detail, note);
  assert.ok(adjusted.assumptions.includes("E-021"));
  assert.deepEqual(find(preview, "S2-MOVE").effort, find(base, "S2-MOVE").effort);
  assert.deepEqual(find(preview, "SYS").effort, find(base, "SYS").effort);
  const settings = { trials: 120, seed: 481516 };
  const normal = workspace.estimate({ bundle: standard, settings });
  const forecast = workspace.estimate({ bundle: complex, settings });
  assert.deepEqual(find(forecast.wbs, "S1-DEV").effortFactors, adjusted.effortFactors);
  assert.ok(forecast.summary.original.p80 > normal.summary.original.p80);
  assert.match(report.encode("md", forecast), /拠点別の認可.*複雑さ 1・1\.25・1\.6 倍/);
});
