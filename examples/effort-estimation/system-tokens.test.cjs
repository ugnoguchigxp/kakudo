"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { readBundle, createSystemIntake } = require("./system-intake.cjs");
const { snapshot, readSnapshot, encode } = require("./system-report.js");
const { observedSystemBacktest } = require("./system-backtest.cjs");
const { estimate, updateAnswer, previewUsage } = require("../../src/kakudo/js/effort/system-estimate.js");
const { summary, rebase, checksum } = require("../../src/kakudo/js/effort/system-record.js");
const { text, draft } = require("../../tests/fixtures/effort-estimation/stock.json");
const frozen = require("../../tests/fixtures/effort-estimation/approval-2.2.0.json");
const { approval } = require("./system-examples.js");
const { main } = require("./run.cjs");

const now = new Date("2026-12-13T00:00:00Z");
const stock = (patch = {}) => readBundle(structuredClone({ ...draft, questions: [], ...patch }), { name: "在庫", text }, now).bundle;
const first = b => estimate(b).scenarios[0];
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + " ≠ " + b);
const line = (id, task, purpose, options) => ({ id, task, purpose, status: "priced", inputTokens: 25000,
  outputTokens: 500, runs: 1, calls: 1, source: "検算用・上限の範囲を全件読む", ...options });
const tests = ["test_1_setup", "test_1_run", "test_2_setup", "test_2_run"].map((task, n) =>
  ({ task, id: "manual_" + n, status: "none", purpose: "test", source: "人が実機を操作して確認" }));

test("17 frozen token cases: amounts, cache partitions, optional work, reruns and multipliers", () => {
  const data = readFileSync(resolve(__dirname, "../../spec/effort-estimation-validation/token-scenarios-89a842b.csv"), "utf8");
  const [header, ...rows] = data.trim().split(/\r?\n/).map(s => s.split(","));
  assert.equal(new Set(rows.map(r => r[0])).size, 17);
  const optional = estimate(stock({ questions: draft.questions })).scenarios;
  assert.equal(optional.length, 32);
  assert.ok(optional.every(s => s.point.inputTokens + s.point.outputTokens === 62500));
  const old = readSnapshot(frozen);
  for (const values of rows) {
    const r = Object.fromEntries(header.map((k, i) => [k, values[i]]));
    const id = r.case_id;
    let b = stock();
    if (id === "B02") {
      b = stock({ questions: draft.questions });
      b.answers = Object.fromEntries(b.questions.map(q => [q.id, "alternative"]));
    }
    if (["B03","B04","B05"].includes(id)) {
      const groups = structuredClone(draft.tests);
      if (id !== "B04") Object.assign(groups[0], { rerunCases: 1, recoveryHours: 1 });
      if (id !== "B03") Object.assign(groups[0], { inputTokensPerCase: 1000, outputTokensPerCase: 200 });
      b = stock({ tests: groups });
    }
    if (r.project === "approval") {
      b = structuredClone(old.config.bundle);
      if (id === "B06") b = updateAnswer(b, "retry", "none");
      if (id === "D01") b.aiUsage = { mode: "detail", lines: [
        line("logs", "execution", "test", { count: "runs", inputTokens: 50000, outputTokens: 10000 }),
      ] };
    }
    if (id.startsWith("R")) {
      const n = +r.calls / 2;
      b.aiUsage = { mode: "detail", lines: [...tests, ...[1, 2].flatMap(i => [
        line("read_" + i, "work_" + i, "research", { calls: n - 1, outputTokens: 0, cachedTokens: id === "R24C" ? 20000 : 0 }),
        line("work_" + i, "work_" + i, "build", { outputTokens: 6250, cachedTokens: id === "R24C" ? 20000 : 0 }),
      ])] };
    }
    if (id === "U01") b.aiUsage = { mode: "base" };
    if (id.startsWith("X")) b.aiUsage = { mode: "scale", factor: +id.slice(1) };
    const result = estimate(b);
    const p = result.scenarios[0].point;
    assert.deepEqual([p.hours, p.inputTokens, p.outputTokens, p.cachedTokens, p.inputTokens + p.outputTokens],
      [+r.human_hours, +r.input_tokens, +r.output_tokens, +r.cached_input_tokens, +r.total_tokens], id);
    near(p.aiCost, +r.ai_cost_jpy);
    near(p.cost, +r.total_cost_jpy);
    if (p.hours === 15) assert.equal(p.days, 2.5);
    assert.equal(readSnapshot(JSON.parse(encode("json", snapshot(b, result)))).result.scenarios[0].point.cost, p.cost);
  }
});

test("conditional AI work, shared research and progress do not apply two multipliers", () => {
  const b = stock({ questions: draft.questions.slice(0, 1) });
  b.aiUsage = { mode: "detail", lines: [
    ...tests, line("study", "work_1", "research", { count: 1 }),
    line("deliver", "work_1", "build", { calls: 2 }),
    { id: "reuse", task: "work_2", purpose: "research", status: "included", includedIn: "study", source: "共通調査に含む" },
    line("extra", "question_1_work", "refactor", { runs: 2, calls: 3 }),
  ] };
  const [normal, extra] = estimate(b).scenarios;
  assert.equal(normal.point.inputTokens, 75000);
  assert.equal(extra.point.inputTokens - normal.point.inputTokens, 150000);
  assert.equal(normal.point.ai.unknown.length, 0);
  assert.equal(normal.point.ai.gaps.length, 0);
  assert.deepEqual(previewUsage(b, extra.answers), extra.point);
  const pending = structuredClone(b);
  pending.progress = { question_1_work: { remaining: .5, remainingCalls: { extra: 2 } } };
  const [inactive, active] = estimate(pending).scenarios;
  assert.equal(inactive.point.inputTokens, normal.point.inputTokens);
  assert.equal(active.point.inputTokens - inactive.point.inputTokens, 50000);
  const next = updateAnswer(b, "question_1", "baseline");
  Object.assign(next.inputs.find(i => i.id === "work_1_count"), { low: 6, high: 6, base: 6 });
  assert.equal(first(next).point.inputTokens, 13 * 25000);
  next.progress = { work_1: { remaining: .5, remainingCalls: { study: 0, deliver: 5 } } };
  assert.equal(first(next).point.ai.rows.find(u => u.id === "reuse").includedIn, "study");
  assert.equal(first(next).point.inputTokens, 5 * 25000);
  next.progress.work_1.remaining = 0;
  assert.throws(() => estimate(next), /残り呼び出し/);
});

test("per-call tier, cache and cost bounds use exactly the same counters", () => {
  const b = stock();
  b.inputs.push({ id: "calls", label: "呼び出し数", low: 1, base: 2, high: 4, integer: true, unit: "1",
    basis: "confirmed", source: "検算範囲" });
  b.aiUsage = { mode: "detail", lines: [...tests, line("read", "work_1", "context", {
    inputTokens: 272000, cachedTokens: 12000, writeTokens: 10000, writeLongTokens: 10000, calls: "calls",
  }), line("output", "work_2", "docs", { inputTokens: 272001 })] };
  const s = first(b);
  const standard = (240000 * 1292 + 12000 * 64.6 + 10000 * 1615 + 10000 * 3230 + 500 * 6460) / 1e6;
  const long = (272001 * 2584 + 500 * 9690) / 1e6;
  near(s.point.aiCost, standard * 2 + long);
  near(s.costBounds[0], 150000 + standard + long);
  near(s.costBounds[1], 150000 + 4 * standard + long);
  assert.equal(s.point.inputTokens, 816001);
  assert.equal(s.point.cachedTokens, 24000);
  assert.equal(s.summary.draws, 0);
  Object.assign(b.inputs.at(-1), { kind: "triangular" });
  const sim = first(b);
  assert.equal(sim.summary.draws, 400);
  near(sim.summary.stages.build.totalTokens.p50, sim.summary.totalTokens.p50);
  near(sim.summary.aiCost.p50, sim.point.aiCost);
});

test("invalid quantities, duplicate usage, ambiguous inclusion and unknown usage are not free", () => {
  const b = stock();
  const invalid = (lines, re) => assert.throws(() => estimate({ ...b, aiUsage: { mode: "detail", lines } }), re);
  const a = line("a", "work_1", "plan");
  invalid([a, a], /重複/);
  invalid([a, { ...a, id: "b" }], /重複/);
  invalid([{ ...a, calls: -1 }], /回数|件数/);
  invalid([{ ...a, calls: .5 }], /整数/);
  invalid([{ ...a, cachedTokens: 25001 }], /入力総量/);
  invalid([{ ...a, task: "no" }], /対象作業/);
  const included = { id: "b", task: "work_1", status: "included", purpose: "plan", source: "共通化", includedIn: "c" };
  invalid([included, { ...included, task: "work_2", id: "c", includedIn: "b" }], /循環/);
  b.aiUsage = { mode: "detail", lines: [{ id: "missing", task: "work_1", status: "unknown", purpose: "plan", source: "未回答" }] };
  const s = first(b);
  assert.ok(s.assessment.unpriced);
  assert.equal(s.summary.budgetProbability, null);
  assert.equal(s.point.ai.unknown.length, 1);
  assert.equal(summary({ bundle: b }).data.tokenIssues.length, 5);
});

test("structured RFP usage, repeated failures, manual edits and snapshot exports", async () => {
  const make = (target, number, purpose, extra) => ({ target, number, purpose, status: "priced", calls: 2, runs: 1,
    inputTokens: 25000, outputTokens: 500, cachedTokens: 0, includedIn: 0, shared: false, reason: "修正と再読", ...extra });
  const groups = structuredClone(draft.tests);
  Object.assign(groups[0], { rerunCases: 1, recoveryHours: 1 });
  const aiUses = [make("work", 1, "plan", { shared: true }), make("work", 2, "build"),
    make("run", 1, "test"), make("repeat", 1, "test"), make("restore", 1, "repair"),
    make("extra", 1, "review")];
  const proposal = { ...draft, tests: groups, questions: draft.questions.slice(0, 1), aiUses };
  const decompose = createSystemIntake(async req => {
    assert.ok(req.outputSchema.properties.aiUses);
    assert.match(req.instructions, /リファクタリング/);
    return { finalResponse: JSON.stringify(proposal), queries: [], usage: { input_tokens: 999, cached_input_tokens: 0, output_tokens: 100 } };
  }, { now: () => now });
  const { bundle } = await decompose({ text });
  assert.equal(bundle.aiUsage.mode, "legacy");
  assert.equal(first(bundle).point.inputTokens, 50000);
  bundle.aiUsage.mode = "detail";
  assert.equal(first(bundle).point.inputTokens, 250000);
  assert.equal(estimate(bundle).scenarios[1].point.inputTokens, 300000);
  const pending = stock({ ...proposal, questions: [{ ...proposal.questions[0], extraHours: 0 }],
    aiUses: [...aiUses.slice(0, -1), make("extra", 1, "review", {
      status: "unknown", calls: 0, runs: 0, inputTokens: 0, outputTokens: 0,
    })] });
  const [baseline, alternate] = estimate(pending).scenarios;
  assert.equal(alternate.point.ai.unknown.length, baseline.point.ai.unknown.length + 1);
  const revised = structuredClone(bundle);
  Object.assign(bundle.aiUsage.lines[0], { basis: "confirmed", calls: 4 });
  const rebased = rebase(bundle, revised);
  assert.equal(first(rebased).point.inputTokens, 300000);
  const report = snapshot(rebased, estimate(rebased));
  const calculated = summary({ snapshot: report }).data;
  assert.equal(calculated.totalTokens, 306000);
  assert.equal(calculated.tokenMode, "detail");
  assert.match(encode("md", report), /用途別の積み上げ案/);
  assert.match(encode("csv", report), /AI用途別/);
  assert.match(encode("yaml", report), /usageId/);
  assert.equal(report.config.bundle.intake.usage.input, 999);
  report.result.scenarios[0].point.ai.options[0].totalTokens = 3;
  delete report.integrity;
  report.integrity = checksum(report);
  assert.throws(() => readSnapshot(report), /一致/);
});

test("early 2.3 snapshots without the five duplicated usage fields retain all recorded checks", () => {
  const b = approval({ withUsage: true });
  const report = snapshot(b, estimate(b));
  const sign = () => {
    delete report.integrity;
    report.integrity = checksum(report);
  };
  const item = report.result.scenarios[0].point.ai.rows[0];
  delete item.basis;
  sign();
  assert.throws(() => readSnapshot(report), /一致/);
  for (const { point } of report.result.scenarios) for (const row of point.ai.rows) {
    for (const field of ["basis", "availableAt", "cachedPerCall", "writePerCall", "writeLongPerCall"]) delete row[field];
  }
  sign();
  assert.equal(readSnapshot(report).result.scenarios[0].point.cost, 291975.5);
  item.calls++;
  sign();
  assert.throws(() => readSnapshot(report), /一致/);
});

test("CLI scale keeps measured entries fixed, and replay keeps the historical price", () => {
  const b = stock();
  b.tasks[0].items.filter(i => i.owner === "ai").forEach(i => { i.alreadyAdjusted = true; });
  b.aiUsage = { mode: "scale", factor: 10 };
  assert.equal(first(b).point.inputTokens, 260000);
  assert.throws(() => estimate({ ...b, aiUsage: { mode: "detail", lines: [line("dup","work_1","build")] } }), /補正済み/);
  const args = ["estimate", "--sample", "approval", "--format", "json"];
  const current = JSON.parse(main(args));
  const scaled = JSON.parse(main([...args, "--ai-mode", "10"]));
  const p = current.result.scenarios[0].point, changed = scaled.result.scenarios[0].point;
  assert.equal(changed.hours, p.hours);
  assert.equal(changed.days, p.days);
  assert.equal(changed.inputTokens, 10 * p.inputTokens);
  assert.equal(changed.outputTokens, 10 * p.outputTokens);
  assert.equal(changed.agentHours, p.agentHours);
  near(changed.aiCost, 10 * p.aiCost);
  const old = JSON.parse(main(["estimate", "--bundle", resolve(__dirname, "../../tests/fixtures/effort-estimation/approval-2.2.0.json"), "--format", "json"]));
  assert.equal(old.result.scenarios[0].point.cost, 311690);
  assert.throws(() => main([...args, "--ai-mode=-2"]), /計算方式/);
  assert.ok(approval({withUsage:true}).aiUsage);
});

test("fixed RFP responses cover new development, refactoring and IF retests without assuming missing work is free", async () => {
  const use = (target, purpose, runs, calls) => ({
    target, number: 1, purpose, shared: false, status: calls ? "priced" : "none",
    runs, calls, inputTokens: calls ? 20000 : 0, cachedTokens: 0, outputTokens: calls ? 1000 : 0,
    includedIn: 0, reason: calls ? "仕様とログを毎回読み直す" : "担当者が確認済み",
  });
  const manual = [use("setup", "test", 0, 0), use("run", "test", 0, 0)];
  const cases = [
    ["受注画面を新設する。開発中のAI利用は禁止。", [use("work", "build", 0, 0), ...manual], 0],
    ["既存画面を改修する。調査は完了。計画を2回改訂し、共通化する。",
      [use("work", "research", 0, 0), use("work", "plan", 3, 2), use("work", "refactor", 1, 4), ...manual], 10],
    ["受注データを出荷システムに連携する。疎通失敗を解析して2件を再試験する。",
      [use("work", "build", 1, 4), manual[0], use("run", "test", 1, 1),
        use("restore", "diagnose", 1, 2), use("repeat", "test", 1, 1)], 9, 2],
  ];
  for (const [rfp, aiUses, calls, retries = 0] of cases) {
    const label = rfp.split("。")[0];
    const response = { title: label, scope: label, outside: "運用保守", insufficient: "", aiUses,
      requirements: [{ label, quote: label, acceptance: "受注が一致する" }], questions: [],
      work: [{ ...draft.work[0], label, inputTokensPerItem: calls ? 1000 : 0, outputTokensPerItem: calls ? 100 : 0 }],
      tests: [{ ...draft.tests[0], label: "受注の確認", method: "受注結果を照合", hoursOfEquipmentPerCase: 0,
        mandatory: [{ label: "受注確認", expected: "受注が一致する" }], rerunCases: retries, recoveryHours: retries ? 1 : 0 }] };
    const intake = createSystemIntake(async () => ({ finalResponse: JSON.stringify(response), queries: [] }), { now: () => now, allowRepair: false });
    const document = { name: label, text: rfp };
    const { bundle } = await intake(document);
    const legacy = first(bundle);
    bundle.aiUsage.mode = "detail";
    const detailed = first(bundle);
    assert.equal(detailed.point.inputTokens + detailed.point.outputTokens, 21000 * calls);
    assert.equal(detailed.point.hours, legacy.point.hours);
    assert.equal(detailed.point.days, legacy.point.days);
    assert.deepEqual(detailed.point.ai.unknown, []);
    if (calls === 0) {
      assert.equal(detailed.point.ai.options[0].ratio, null);
      assert.throws(() => readBundle({ ...response, work: [draft.work[0]] }, document, now), /AI不使用/);
      assert.throws(() => readBundle({ ...response, aiUses: [{ ...aiUses[0], calls: 1 }, ...manual] }, document, now), /個別計上/);
    } else {
      const missing = readBundle({ ...response, aiUses: aiUses.slice(0, -1) }, document, now).bundle;
      assert.equal(first(missing).point.ai.unknown.length, 1);
      assert.equal(first(missing).summary.incompleteTokens, true);
    }
  }
});

test("observations distinguish retries, cache, unplanned work, scope, and missing measurements", () => {
  const b = stock();
  b.aiUsage = { mode: "detail", lines: [...tests, line("plan", "work_1", "plan"), line("build", "work_2", "build")] };
  const report = snapshot(b, estimate(b), { now });
  const event = { id: "one", model: "ai", task: "work_1", purpose: "plan", at: "2026-12-15T02:00:00.000Z",
    inputTokens: 300000, cachedTokens: 100000, writeTokens: 0, writeLongTokens: 0, outputTokens: 12500, aiCost: 600 };
  const retry = { ...event, id: "two", task: null, purpose: "repair", outcome: "failed", retryReason: "再試験" };
  const record = { id: "case", estimate: "base", startedOn: "2026-12-15", observedAt: "2026-12-17T00:00:00.000Z",
    actual: { accepted: true }, aiRequestsComplete: true, aiRequests: [event, retry, { ...event, id: "s", scope: "additional" }] };
  const run = patch => observedSystemBacktest([{ ...record, ...patch }], () => report);
  const result = run({});
  const { actual, ai } = result.cases[0].details;
  assert.equal(actual.totalTokens, 625000);
  assert.equal(actual.aiCost, 1200);
  near(actual.aiCostAtInitialRates, 2 * (200000 * 2584 + 100000 * 129.2 + 12500 * 9690) / 1e6);
  assert.equal(ai.unplanned.totalTokens, 312500);
  assert.equal(ai.additional.totalTokens, 312500);
  assert.equal(ai.unallocated.totalTokens, 312500);
  assert.equal(ai.byStage.build.totalTokens, 312500);
  assert.equal(ai.byPurpose.repair.totalTokens, 312500);
  const tasks = report.result.scenarios[0].point.taskRows.map(({ id, entries }) => ({
    id, entries: entries.map(({ id, quantity }) => ({ id, quantity })),
  }));
  const combined = run({ tasks }).cases[0].details;
  near(combined.actual.costAtInitialRates, 150000 + actual.aiCostAtInitialRates);
  assert.equal(combined.actual.totalTokens, 625000);
  assert.equal(combined.stages.build.actual.totalTokens, undefined);
  const assigned = run({ tasks, aiRequests: [event, { ...retry, task: "work_2" }] }).cases[0].details;
  assert.equal(assigned.stages.build.actual.totalTokens, 625000);
  near(assigned.stages.build.actual.aiCostAtInitialRates, actual.aiCostAtInitialRates);
  near(assigned.stages.build.actual.costAtInitialRates + assigned.stages.test.actual.costAtInitialRates,
    assigned.actual.costAtInitialRates);
  assert.equal(result.tokenComparison.ratios.median, 10);
  assert.equal(result.tokenComparison.ratios.atLeastTen, 1);
  assert.equal(result.tokenComparison.paired.scale10.totalTokens.wape, 0);
  assert.equal(result.tokenComparison.decision, "unevaluated");
  assert.equal(result.presented.metrics.totalTokens.count, 1);
  assert.equal(run({aiRequestsComplete:false}).presented.metrics.totalTokens.missing, 1);
  assert.equal(run({aiRequests:[{...event, cachedTokens:null}]}).presented.metrics.aiCostAtInitialRates.missing, 1);
  assert.equal(run({actual:{}}).tokenComparison.ratios.count, 0);
  assert.equal(run({aiRequests:[]}).presented.metrics.totalTokens.wape, null);
  assert.throws(() => run({aiRequests:[event,event]}), /重複/);
  assert.throws(() => run({actual:{inputTokens:0}}), /合計/);
  assert.throws(() => run({aiRequests:[{...event,at:"2027-01-01T00:00:00.000Z"}]}), /計測期間/);
});

test("a proposed method needs independent cohorts, complete invoices and gains over the 10x comparison", () => {
  const { compare } = require("./token-actuals.cjs");
  const measure = n => ({ inputTokens: 4*n, outputTokens: n, totalTokens: 5*n, aiCost: n });
  const rows = Array.from({ length: 20 }, (_, i) => ({
    projectId: String(i), cohort: i % 2 ? "新規開発" : "既存改修", reconciled: true,
    options: { base: measure(2), legacy: measure(5), scale10: measure(50), detail: measure(40) },
    actual: { accepted: true, aiCostAtInitialRates: 40, ...measure(40) },
  }));
  const judge = sample => compare(sample, 10, 4).decision;
  assert.equal(judge(rows), "candidate");
  assert.equal(judge(rows.slice(1)), "unevaluated");
  assert.equal(judge(rows.map(r => ({ ...r, cohort: "単一" }))), "unevaluated");
  assert.equal(judge(rows.map(r => ({ ...r, familyId: "派生" }))), "unevaluated");
  const training = rows.map((r, i) => i ? r : { ...r, references: ["1"] });
  assert.equal(judge(training), "unevaluated");
  assert.equal(compare(training, 10, 4).usedAsReference, 1);
  assert.equal(judge(rows.map(r => ({ ...r, reconciled: false }))), "unevaluated");
  assert.equal(judge(rows.map(r => ({ ...r, actual: { ...r.actual, ...measure(50), aiCostAtInitialRates: 50 } }))), "retain");
});
