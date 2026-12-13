"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readBundle } = require("./system-intake.cjs");
const { estimate, updateAnswer, summarize } = require("../../src/kakudo/js/effort/system-estimate.js");
const { checksum, rebase, summary } = require("../../src/kakudo/js/effort/system-record.js");
const { encode, snapshot, readSnapshot, statusLines } = require("./system-report.js");
const { observedSystemBacktest, recommendCalibration } = require("./system-backtest.cjs");
const { approval, knowledge } = require("./system-examples.js");
const { applyCoverage } = require("../../src/kakudo/js/effort/system-coverage.js");
const { verifyCoverage } = require("./system-cover.cjs");
const { draft, text } = require("../../tests/fixtures/effort-estimation/stock.json");
const { estimate: legacy } = require("./workspace.js");

const now = new Date("2026-12-14T00:00:00.000Z");
const fixed = base => ({ low: base, base, high: base });
const first = bundle => estimate(bundle).scenarios[0];
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + " ≠ " + b);
function stock({ questions = [], constraints = [], ...patch } = {}, document = text) {
  const source = structuredClone({ ...draft, questions, constraints, ...patch });
  return readBundle(source, { text: document, name: "架空の在庫管理" }, now).bundle;
}

test("T02 the first estimate uses cited rates and deadlines across outputs", () => {
  const b = stock({ constraints: draft.constraints });
  const result = estimate(b), s = result.scenarios[0], p = s.point;
  assert.deepEqual([p.hours, p.laborCost, p.equipmentCost, p.aiCost], [15, 90000, 60000, 145.35]);
  near(p.cost, 150145.35);
  near(p.budgetDelta, -30145.35);
  assert.deepEqual([p.workDays, p.finish, p.deadlineDelta, p.onTime], [2.5, "2027-01-06", -1, false]);
  assert.equal(s.summary.budgetProbability, null);
  assert.equal(s.summary.draws, 0);
  assert.ok(b.constraints.every(c => c.status === "applied" && text.slice(c.citation.start, c.citation.end) === c.quote));
  const report = snapshot(b, result);
  const md = encode("md", report);
  assert.match(md, /30,145円超過/);
  assert.match(md, /1日遅れ/);
  assert.doesNotMatch(md, /400試行|100%|予備費 0円/);
  assert.equal(readSnapshot(JSON.parse(encode("json", report))).result.scenarios[0].point.cost, p.cost);
  for (const format of ["csv", "yaml"]) assert.ok(encode(format, report).includes(report.id));
  assert.equal(summary({ snapshot: report }).data.cost, p.cost);
  const provisional = stock();
  assert.match(statusLines(first(provisional), provisional).join(" "), /実機利用2時間・単価未確認/);
});

test("conflicting dates, mistaken unit, wrong currency and repeated quotes retain pending evidence", () => {
  const wrong = { ...draft.constraints[2], value: "1200" };
  const extra = { ...draft.constraints[1], value: "2027-01-06", raw: "2027年1月6日", quote: "2027年1月6日", line: 4 };
  const other = { ...wrong, unit: "USD", raw: "500ドル", value: "500", line: 4, quote: "500ドル" };
  const b = stock({ constraints: [wrong, other, draft.constraints[1], extra, { ...draft.constraints[3], unit: "JPY/日" }] },
    text + "\n2027年1月6日 500ドル");
  assert.ok(b.constraints.every(c => c.status === "pending"));
  assert.equal(b.settings.budget, null);
  assert.equal(b.settings.deadline, undefined);
  const explicit = { ...draft.constraints[3], value: "0", raw: "1時間0円", quote: "1時間0円", line: 5 };
  const free = stock({ constraints: [explicit] }, text + "\n1時間0円\n1時間0円");
  assert.equal(free.constraints[0].citation.startLine, 5);
  assert.equal(free.pricing.environments[0].rateBasis, "stated");
  assert.equal(first(free).assessment.issues.length, 0);
});

test("T03 enumeration keeps the combined extreme, every frozen answer and safe limits", () => {
  assert.equal(estimate(stock({ questions: draft.questions.slice(0, 4) })).scenarios.length, 16);
  const b = stock({ questions: draft.questions });
  Object.assign(b.pricing.environments[0], { rateBasis: "confirmed", rate: 0, source: "検算用の無償環境" });
  const calculated = estimate(b);
  assert.equal(calculated.search.evaluated, 32);
  assert.equal(calculated.search.feasible, 32);
  assert.equal(calculated.search.display.length, 16);
  assert.ok(calculated.search.display.includes(31));
  assert.ok(calculated.questions.every(q => !q.stops.length && q.checkHours == null));
  near(calculated.comparedCosts[1], 270174.42);
  for (const row of calculated.scenarios) {
    const n = Object.values(row.answers).filter(x => x === "alternative").length;
    near(row.point.cost, 90145.35 + 36000 * n);
    assert.equal(row.point.hours, 15 + 6 * n);
    assert.deepEqual(row.point, first({ ...b, answers: row.answers }).point);
  }
  assert.equal(calculated.scenarios.at(-1).point.days, 9.5);
  const large = estimate(stock({ questions: [...draft.questions, ...draft.questions] }));
  assert.equal(large.exhaustive, false);
  assert.equal(large.search.feasible, null);
  assert.ok(large.search.reason);
  assert.equal(Math.max(...large.scenarios.map(r => r.point.hours)), 75);
});

test("T04 start gates affect only their target and pure work has no wait", () => {
  const gated = { ...draft.questions[0], extraHours: 0, waitDays: 2 };
  const [free, held] = estimate(stock({ questions: [gated] })).scenarios;
  assert.deepEqual([free.point.days, held.point.days], [2.5, 4.5]);
  const locked = { ...gated, cannotProceed: true };
  const blocked = estimate(stock({ questions: [locked] })).scenarios[1];
  assert.deepEqual([blocked.point.spent.cost, blocked.point.finish, blocked.point.scheduleFeasible], [0, null, false]);
  const partial = estimate(stock({ questions: [{ ...locked, affectedWorkNumbers: [1] }] })).scenarios[1];
  assert.equal(partial.point.spent.hours, 6);
  assert.throws(() => stock({ work: draft.work.map((w, i) => ({ ...w, dependsOn: [2 - i] })) }), /循環/);
});

test("T05 test plan sufficiency, additional execution, batched runs and inspection remain distinct", () => {
  const zero = stock({ tests: draft.tests.map(t => ({ ...t, mandatory: [], cases: fixed(0), preparationHours: fixed(0) })) });
  const p = first(zero).point;
  assert.deepEqual([p.scheduleFeasible, p.testPlan.sufficient, p.accepted, p.qualityProbability], [true, false, false, null]);
  const noTests = stock({ tests: [] });
  assert.equal(first(noTests).point.accepted, false);
  for (const requirement of noTests.requirements) requirement.waiver = { reason: "書面承認", approvedBy: "受入責任者" };
  assert.equal(first(noTests).point.accepted, true);
  const batch = stock();
  batch.tests[0].cases = 100;
  assert.equal(first(batch).point.accepted, false);
  Object.assign(batch.tests[0], { batchSize: 100, batchBasis: "一括で100件を照合" });
  assert.equal(first(batch).point.accepted, true);
  const q = { ...draft.questions[0], stage: "test", extraHours: 4, affectedTestNumber: 1 };
  const t = { ...draft.tests[0], cases: fixed(2), preparationHours: fixed(1), requirementNumbers: [1, 2] };
  const [base, extra] = estimate(stock({ questions: [q], tests: [t] })).scenarios;
  assert.deepEqual([base.point.hours, extra.point.hours, extra.tests[0].executionHours, extra.tests[0].perCaseHours], [15, 19, 6, 3]);
  for (const status of ["passedAfterRetry", "failed", "passed"]) {
    batch.inspection = { status, evidence: "判定記録", observedAt: now.toISOString() };
    assert.equal(first(batch).point.inspection.status, status);
  }
});

test("capacity, split reservations, deadline fractions and restarts use the same schedule", () => {
  const b = stock();
  b.pricing.roles.find(r => r.id === "engineer").slots = 2;
  near(first(b).point.cost, 90145.35);
  assert.equal(first(b).point.days, 1.5);
  b.tasks[1].dependencies.push(b.tasks[0].id);
  assert.equal(first(b).point.days, 2.5);
  b.settings.deadline = "2026-12-16";
  for (const [deadlineFraction, onTime] of [[.499, false], [.5, true], [.501, true]]) {
    b.settings.deadlineFraction = deadlineFraction;
    assert.equal(first(b).point.onTime, onTime);
  }
  const test = { ...draft.tests[0], cases: fixed(4), requirementNumbers: [1, 2] };
  const split = stock({ tests: [test] });
  const env = split.pricing.environments[0];
  env.dailyHours = 6;
  env.windows = ["2026-12-17", "2026-12-18"].map(date => ({ date, from: 0, to: .5 }));
  const run = split.tasks.find(row => row.id === "test_1_run");
  assert.equal(first(split).point.accepted, false);
  run.split = { unitHours: 1 };
  const booked = first(split).point;
  assert.equal(booked.accepted, true);
  assert.equal(booked.equipmentHours, 4);
  assert.equal(booked.finish, "2026-12-18");
  run.split.setupCost = 100;
  near(first(split).point.cost, booked.cost + 300);
  env.windows[1].expires = "2026-12-17";
  assert.equal(first(split).point.accepted, false);
  assert.equal(first(split).point.spent.equipmentHours, 3);
});

test("Astra uses each request tier, bypasses measured tokens, and separates workforce and tax", () => {
  const b = stock();
  b.settings.offer = { price: 200001, reserve: 300, taxRate: .1 };
  b.settings.personDayHours = 8;
  const t = b.tasks[0];
  const ai = t.items.filter(i => i.owner === "ai");
  ai.forEach(i => Object.assign(i, { requestInputTokens: 272000, alreadyAdjusted: true }));
  const normal = first(b);
  near(normal.point.aiCost, 145.35 / 2 + .01 * 1292 + .0025 * 6460);
  ai.forEach(i => { i.requestInputTokens++; });
  near(first(b).point.aiCost, 145.35 / 2 + .01 * 2584 + .0025 * 9690);
  for (const kind of ["cached", "write", "writeLong", "agent"]) {
    t.items.push({ id: kind.toLowerCase(), owner: "ai", kind, quantity: kind === "agent" ? 5 : 1000, source: "検算", ...(kind === "agent" ? {} : { alreadyAdjusted: true }) });
  }
  const withCache = first(b);
  near(withCache.point.aiCost, 145.35 / 2 + .01 * 2584 + .0025 * 9690 + .001 * (64.6 + 1615 + 3230));
  assert.deepEqual([withCache.point.hours, withCache.point.agentHours, withCache.assessment.personDays], [15, 5, 15 / 8]);
  assert.equal(withCache.assessment.quote.rounded, 220001);
  near(withCache.assessment.quote.adjustment, -.1);
});

test("joint achievement and asymmetric bounds use the correct denominator", () => {
  const trials = Array.from({ length: 10 }, (_, i) => ({ accepted: i < 8, cost: i + 1, days: 1, workDays: 1,
    onTime: i < 5 || i === 7, spent: { cost: i + 1, hours: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, agentHours: 0, equipmentHours: 0 } }));
  const s = summarize(trials, 7, "2026-12-25");
  assert.deepEqual([s.budgetProbability, s.onTimeProbability, s.jointProbability, s.acceptanceP80], [.7, .6, .5, 8]);
  trials[7].accepted = false;
  assert.equal(summarize(trials, 7).acceptanceP80, null);
  const work = draft.work.map(w => ({ ...w, hoursPerItem: { low: 3, base: 6, high: 24 } }));
  const bundle = stock({ work });
  bundle.settings.budget = 100000;
  const row = first(bundle);
  near(row.costBounds[0], 54116.28);
  near(row.costBounds[1], 306174.42);
  assert.equal(row.summary.acceptanceP80, null);
  assert.equal(row.summary.budgetProbability, null);
  near(row.sensitivity[0].costDelta, 126000);
});

test("I20 sensitivity compares endpoints with the same background draws and reports the sample size", () => {
  const b = stock();
  const read = id => b.inputs.find(i => i.id === id);
  Object.assign(read("work_1_count"), { low: 1, high: 2, kind: "bounds" });
  assert.equal(first(b).sensitivity.find(r => r.id === "work_1_count").paired, null);
  b.settings.trials = 11;
  const hours = [3, 6, 12];
  Object.assign(read("work_1_hour"), { low: 3, high: 12, kind: "empirical", observations: hours, basis: "analog", availableAt: b.project.asOf });
  Object.assign(read("work_2_hour"), { low: 1, high: 21, kind: "triangular" });
  const result = estimate(b), row = result.scenarios[0].sensitivity.find(r => r.id === "work_1_count");
  const next = require("../../src/kakudo/js/effort/model.js").stream(b.settings.seed, "system/work_1_hour");
  const extra = Array.from({ length: 11 }, () => hours[Math.floor(next() * 3)] * 6000 + 145.35 / 2);
  near(row.costDelta, 36000 + 145.35 / 2);
  near(row.paired.meanCostDelta, extra.reduce((sum, n) => sum + n) / 11);
  assert.deepEqual([row.paired.draws, row.paired.acceptedPairs], [11, 11]);
  assert.deepEqual(first(b).sensitivity, result.scenarios[0].sensitivity);
  assert.match(encode("md", snapshot(b, result)), /共通乱数11組/);
  b.settings.trials = 100;
  assert.equal(first(b).sensitivity[0].paired.draws, 32);
});

test("frozen inputs share quantity drivers and isolate requirements", () => {
  const work = draft.work.map(w => ({ ...w, countKey: "teams", count: fixed(2) }));
  const b = stock({ work });
  assert.equal(b.tasks[0].items[0].count, b.tasks[1].items[0].count);
  assert.deepEqual(b.tasks[0].requirements, ["requirement_1"]);
  const baseline = first(b).point;
  Object.assign(b.inputs.find(i => i.id === "work_1_count"), fixed(6));
  const expanded = first(b).point;
  assert.equal(expanded.hours - baseline.hours, 48);
  assert.equal(expanded.inputTokens - baseline.inputTokens, 200000);
  assert.equal(expanded.taskRows.find(t => t.id === "test_1_setup").cost, 3000);
  assert.throws(() => stock({ work: [work[0], { ...work[1], count: fixed(4) }] }), /共通件数/);
});

test("T06 total and remaining budgets are trial-identical in both engines", () => {
  const forecast = (actual, budgetMode = "total", effortBudget = 200) => legacy({ project: "if",
    settings: { trials: 350, effortBudget, budgetMode }, progress: { REQ: { remaining: 0, actual } } });
  for (const [spent, count] of [[4, 327], [80, 2], [220, 0]]) assert.equal(forecast(spent).summary.acceptedInBudget, count / 350);
  assert.deepEqual(forecast(80).samples.map(s => s.inBudget), forecast(80, "remaining", 120).samples.map(s => s.inBudget));
  assert.equal(forecast(null).summary.joint, null);
  const b = stock();
  b.settings.budget = 100000;
  b.progress = { work_1: { remaining: .5, actualCost: 40000, actualHours: 4 } };
  const p = first(b).point;
  near(p.totalCost, p.cost + 40000);
  assert.equal(p.totalHours, 16);
  Object.assign(b.settings, { budget: 60000, budgetMode: "remaining" });
  assert.equal(first(b).point.budgetDelta, p.budgetDelta);
  delete b.progress.work_1.actualCost;
  b.settings.budgetMode = "total";
  assert.equal(first(b).point.budgetDelta, null);
});

test("T06 observed data deduplicate, distinguish ex ante and realized P80 and reprice task entries", () => {
  const b = stock({ questions: [{ ...draft.questions[0], extraHours: 10 }] });
  Object.assign(b.pricing.environments[0], { rateBasis: "confirmed", rate: 0, source: "検算用の無償環境" });
  const scale = b.inputs.find(r => r.id === "dev_token_multiplier");
  Object.assign(scale, { kind: "triangular" });
  b.scenarioWeights = { basis: "actual", source: "検算用の記録", availableAt: now.toISOString(),
    rows: ["baseline", "alternative"].map((value, i) => ({ answers: { question_1: value }, probability: i ? .3 : .7 })) };
  const report = snapshot(b, estimate(b), { now });
  const record = { id: "record", estimate: "initial", startedOn: "2026-12-15", observedAt: "2026-12-29T00:00:00.000Z",
    answers: { question_1: "baseline" }, actual: { accepted: true, cost: 120000 } };
  const score = rows => observedSystemBacktest(rows, () => report);
  const result = score([record, { ...record, id: "duplicate" }]);
  assert.equal(result.records, 1);
  assert.equal(result.integrated.p80.reached, 1);
  assert.equal(result.models.adjusted.p80.reached, 0);
  assert.equal(result.models.adjusted.metrics.inputTokens.missing, 1);
  const stopped = score([{ ...record, actual: { accepted: false } }]);
  assert.equal(stopped.integrated.p80.reached, 0);
  assert.equal(stopped.models.adjusted.metrics.cost.count, 0);
  const pending = score([{ ...record, actual: { cost: 1 } }]);
  assert.equal(pending.pending, 1);
  assert.equal(pending.presented.metrics.cost.count, 0);
  const tasks = report.result.scenarios[0].point.taskRows.map(t => ({ id: t.id, cost: t.cost + (t.id === "work_1" ? 60000 : 0),
    entries: t.entries.map(({ id, quantity }) => ({ id, quantity })) }));
  const repriced = score([{ ...record, actual: { accepted: true }, tasks }]).cases[0].details;
  near(repriced.actual.costAtInitialRates, 90145.35);
  near(repriced.delta, 60000);
  near(repriced.unallocated, 0);
  assert.equal(repriced.stages.build.delta, 60000);
  assert.equal(recommendCalibration({ count: 10, mae: 1, majorOverruns: 2 }, { count: 10, mae: 3, majorOverruns: 1 }), "retain");
});

test("T07 rebase follows the question and pricing, rejects bad parent and corrupted totals even with a fresh checksum", () => {
  const q = draft.questions.slice(0, 2);
  const before = stock({ questions: q });
  before.pricing.roles.forEach(r => { r.rate = 10000; });
  before.answers.question_1 = "baseline";
  const next = rebase(before, stock({ questions: [...q].reverse() }));
  assert.deepEqual(next.answers, { question_2: "baseline" });
  near(first(next).point.cost, 150145.35);
  const newlyPriced = rebase(before, stock({ questions: q, constraints: draft.constraints }));
  assert.equal(newlyPriced.settings.budget, 120000);
  assert.equal(newlyPriced.pricing.environments[0].rate, 30000);
  const changed = rebase(before, stock({ questions: [{ ...q[0], label: "別の問い" }] }));
  assert.deepEqual(changed.answers, {});
  assert.ok(changed.reconciliation.some(r => r.status === "review"));
  const report = snapshot(next, estimate(next));
  const { integrity, ...broken } = structuredClone(report);
  broken.result.scenarios[0].point.cost = 5;
  assert.throws(() => readSnapshot({ ...broken, integrity: checksum(broken) }), /一致/);
  assert.throws(() => readSnapshot({ ...report, parent: "other" }), /一致/);
  const excluded = approval();
  excluded.exclusions = [{ access: "open", execution: "through" }];
  excluded.answers.execution = "through";
  delete excluded.answers.access;
  const result = estimate(excluded);
  assert.equal(result.scenarios[0].answers.access, "limited");
  assert.match(encode("md", snapshot(excluded, result)), /依存先資料を確認.*?参照制限あり \|/);
});

test("T07 historical version identifiers retain frozen amounts and cannot be silently upgraded", () => {
  const b = require("./system-test-fixture.cjs").withLegacyPricing(approval());
  const source = snapshot(b, estimate(b), { now });
  for (const version of ["2.0.0", "2.0.1", "2.1.0", "2.9.0"]) {
    const report = structuredClone(source);
    delete report.integrity;
    delete report.submission;
    report.modelVersion = report.result.version = "system-estimate-" + version;
    if (version === "2.9.0") {
      assert.throws(() => readSnapshot(report), /一致/);
      continue;
    }
    const original = JSON.stringify(report);
    const data = summary({ snapshot: readSnapshot(report), confirmed: true }).data;
    assert.equal(data.cost, 287690);
    assert.ok(data.reasons.some(r => r.includes("旧版")));
    assert.equal(JSON.stringify(report), original);
    report.result.scenarios[0].point.cost = 5;
    assert.throws(() => readSnapshot(report), /一致/);
  }
});

test("a changed answer invalidates proof and restores the original case count", async () => {
  const b = knowledge(), t = b.tests[0];
  const verified = applyCoverage(b, t.id, await verifyCoverage({ model: t.coverageModel, mandatory: t.mandatory, seed: 2026 }));
  const next = updateAnswer(verified, "standard", "internal");
  assert.equal(next.tests[0].coverage, undefined);
  assert.equal(first(next).tests[0].cases, 8);
});

test("manual CLI draft never calls the model and reuses the previous budget and set rates", async () => {
  const { main } = require("./run.cjs");
  const { createSystemIntake } = require("./system-intake.cjs");
  const fs = require("node:fs");
  const folder = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "estimate-manual-"));
  const file = key => require("node:path").join(folder, key);
  let calls = 0;
  const intake = createSystemIntake(async () => { calls++; throw new Error("unexpected"); }, { now: () => now });
  const args = ["estimate", "--rfp", file("rfp.txt"), "--draft", file("draft.json"), "--format", "json"];
  try {
    fs.writeFileSync(file("rfp.txt"), text);
    fs.writeFileSync(file("draft.json"), JSON.stringify({ ...draft, questions: [] }));
    const initial = JSON.parse(await main(args, { intake }));
    assert.equal(initial.config.bundle.intake.source, "manual");
    fs.writeFileSync(file("first.json"), JSON.stringify(initial));
    const next = JSON.parse(await main([...args, "--previous", file("first.json"), "--reason", "再検査"], { intake }));
    assert.equal(next.parent, initial.id);
    near(next.result.scenarios[0].point.cost, 150145.35);
    fs.writeFileSync(file("draft.json"), JSON.stringify({ ...draft, requirements: [{ ...draft.requirements[0], quote: "不正" }] }));
    await assert.rejects(main(args, { intake }), /分解案を修正/);
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("study timing, unavailable budgets, and stopped projects do not produce investment benefits", () => {
  const { lossInformation } = require("../../src/kakudo/js/effort/evidence.js");
  const { compareInvestment } = require("../../src/kakudo/js/effort/system-estimate.js");
  const samples = [true, false].map(onTime => ({ onTime, effort: 10, signals: { quality: onTime }, inBudget: true }));
  const decide = (cost, days) => lossInformation(samples, [{ cost, days, signal: "quality", sensitivity: 1, specificity: 1 }],
    { reserveCost: 30, lateLoss: 100, budgetLoss: 80, protectedLate: 1, protectedBudget: 1, decisionDays: 1 }).studies[0];
  assert.equal(decide(5, 1).net, 10);
  assert.equal(decide(20, 1).recommended, false);
  assert.equal(decide(5, 2).net, -5);
  samples[0].inBudget = null;
  assert.equal(decide(5, 1).net, null);
  const options = { initial: 4200000, annualProjects: 4, maintenance: 850000, years: 4, discount: .08 };
  const b = stock({ constraints: [draft.constraints[3]] });
  const next = structuredClone(b);
  next.pricing.roles.find(r => r.id === "engineer").rate -= 1000;
  const decision = compareInvestment(b, next, options);
  assert.equal(decision.available, true);
  near(decision.npv, [1, 2, 3, 4].reduce((sum, y) => sum + (4 * 12000 - 850000) / 1.08 ** y, -4200000));
  near(decision.sensitivity[1].npv, decision.npv);
  next.pricing.environments[0].windows = [];
  assert.equal(compareInvestment(b, next, options).available, false);
  next.requirements[0].acceptance = "別の受入条件";
  assert.throws(() => compareInvestment(b, next, options), /案件範囲/);
});

test("retrospective reports group held-out observations by stage, filter future cases and reject leakage", () => {
  const { evaluationSummary } = require("./system-backtest.cjs");
  const b = stock({ constraints: [draft.constraints[3]] });
  b.project.cohort = "在庫";
  b.project.profile = { quality: "standard", sizeUnit: "機能" };
  const past = { id: "past", type: "CSV", availableAt: now.toISOString(), comparable: true, reason: "同じ機能と品質",
    profile: b.project.profile, source: "回帰検査", hours: 900 };
  const before = first(b).point;
  b.references = [past, { ...past, id: b.project.id }, { ...past, id: "late", availableAt: "2026-12-29T00:00:00.000Z" },
    { ...past, id: "different", profile: { quality: "high" } }, { ...past, id: "holdout", holdout: true }];
  const calculated = estimate(b);
  assert.deepEqual(calculated.references.map(r => r.id), ["past"]);
  assert.deepEqual(calculated.scenarios[0].point, before);
  b.inputs.find(i => i.id === "dev_token_multiplier").kind = "triangular";
  const report = snapshot(b, estimate(b), { now });
  const tasks = report.result.scenarios[0].point.taskRows.map(row => ({ id: row.id, cost: row.cost,
    entries: row.entries.map(({ id, quantity }) => ({ id, quantity })) }));
  const record = { id: "initial", tasks, estimate: "base.json", startedOn: "2026-12-15",
    observedAt: "2026-12-22T00:00:00.000Z", actual: { accepted: true } };
  const simple = structuredClone(b);
  simple.tasks[0].items[0].quantity = 2;
  simple.tasks[0].items[0].source = "簡易見積の固定作業量";
  const other = snapshot(simple, estimate(simple), { now: new Date("2026-12-14T00:05:00.000Z") });
  const baseline = { ...record, baselines: { simple: "simple.json" } };
  const comparison = observedSystemBacktest([baseline], path => path === "simple.json" ? other : report);
  assert.equal(comparison.comparisons.simple.decision, "candidate");
  assert.throws(() => observedSystemBacktest([baseline], () => report), /対照となる/);
  const future = { ...record, id: "later", observedAt: "2027-01-31T00:00:00.000Z" };
  const study = observedSystemBacktest([future, record], () => report, { through: "2026-12-31T00:00:00.000Z" });
  assert.equal(study.excluded[0].reason, "future");
  assert.equal(study.realizedByStage.build.metrics.cost.intervals, 1);
  assert.equal(study.presentedByCohort["在庫"].metrics.hours.mae, 0);
  const next = stock();
  assert.throws(() => evaluationSummary(study, next.project), /見積基準日時/);
  next.project.asOf = future.observedAt;
  assert.throws(() => evaluationSummary(study, { ...next.project, id: b.project.id }), /同一案件/);
  next.evaluation = evaluationSummary(study, next.project);
  assert.match(encode("md", snapshot(next, estimate(next))), /平均絶対誤差/);
  assert.throws(() => observedSystemBacktest([record, { ...record, tasks: [] }], () => report), /訂正元/);
  assert.equal(observedSystemBacktest([record, { ...future, corrects: "initial", tasks: [] }], () => report).records, 1);
});

test("only unique omitted line breaks can be restored, without changing the supplied draft", () => {
  const row = { ...draft.requirements[0], quote: "出力する。照会権限" };
  const split = text.replace("。照会", "。\n照会");
  const b = stock({ requirements: [row, draft.requirements[1]] }, split);
  assert.equal(b.requirements[0].quote, "出力する。\n照会権限");
  assert.equal(b.intake.adjustments[0].before, row.quote);
  assert.throws(() => stock({ requirements: [row, draft.requirements[1]] }, split + "\n" + split), /引用/);
  assert.throws(() => stock({ requirements: [{ ...row, quote: "12万円" }, draft.requirements[1]] },
    text.replace("12万円", "1\n2万円")), /引用/);
});

test("department rollout ties tests and AI quantities to the same driver and isolates fixed work", () => {
  const work = structuredClone(draft.work);
  Object.assign(work[1], { countKey: "departments", count: fixed(2), agentHours: 2 });
  const tests = structuredClone(draft.tests);
  Object.assign(tests[1], { cases: fixed(2), caseCountKey: "departments", inputTokensPerCase: 100,
    outputTokensPerCase: 20, agentHoursPerCase: .5 });
  const b = stock({ work, tests });
  const before = first(b);
  const count = b.inputs.find(row => row.id === b.tests[1].cases);
  Object.assign(count, fixed(6));
  const after = first(b);
  assert.equal(after.point.hours - before.point.hours, 28);
  assert.equal(after.point.inputTokens - before.point.inputTokens, 101000);
  assert.equal(after.point.agentHours - before.point.agentHours, 10);
  assert.equal(after.tests[1].executions, 6);
  assert.equal(after.point.taskRows[0].cost, before.point.taskRows[0].cost);
  assert.equal(after.assessment.traceability[0].linkedCost, before.assessment.traceability[0].linkedCost);
  assert.equal(after.tests[1].setupHours, before.tests[1].setupHours);
  const changed = structuredClone(b);
  changed.tasks[1].items.find(i => i.kind === "agent").quantity *= 2;
  assert.equal(first(changed).point.hours, after.point.hours);
  const empty = stock({ work: [work[0], { ...work[1], count: fixed(0) }] });
  assert.equal(first(empty).point.taskRows[1].hours, 0);
  assert.equal(first(empty).point.taskRows[1].inputTokens, 0);
});

test("quality evidence has a date, a complete answer set and a denominator independent of the schedule", () => {
  const b = stock({ questions: [draft.questions[0]] });
  b.qualityEvidence = { source: "検算", comparability: "同じ合格基準", observed: 10, passed: 7,
    availableAt: now.toISOString(), answers: { question_1: "baseline" } };
  const [same, other] = estimate(b).scenarios;
  assert.equal(same.point.scheduleFeasible, true);
  assert.equal(same.point.qualityProbability, .7);
  assert.equal(same.point.inspection.status, "pending");
  assert.equal(other.point.qualityProbability, null);
  b.qualityEvidence.availableAt = "2026-12-15T00:00:00.000Z";
  assert.throws(() => estimate(b), /見積後/);
});

test("a standalone change cannot borrow the cost or time of an excluded pair", () => {
  const b = stock({ questions: draft.questions.slice(0, 2) });
  b.exclusions = [{ question_1: "alternative", question_2: "baseline" }];
  const result = estimate(b);
  assert.equal(result.scenarios.length, 3);
  const q = result.questions.find(r => r.id === "question_1");
  assert.deepEqual(q.changes[0].also, ["question_2"]);
  assert.match(q.priority, /連動/);
  const pair = result.scenarios.find(r => r.id === q.changes[0].scenarioId);
  near(q.changes[0].cost, pair.point.cost - result.scenarios[0].point.cost);
  near(q.changes[0].days, pair.point.days - result.scenarios[0].point.days);
});

test("T05 the compact document-search draft updates AI and execution quantities from 12 verified conditions", async () => {
  const source = knowledge();
  const test = require("./system-test-fixture.cjs").proposal(source).tests[0];
  const work = [
    ["business", "閲覧権限と検索基準の合意", 12, 1, 200000, 0],
    ["build", "文書取込と検索の実装", 40, 1, 960000, 160000],
    ["build", "既存ファイル移行", 10, 2, 90000, 0],
    ["delivery", "受入と引継ぎ", 6, 1, 0, 0],
  ].map(([stage, label, hours, count, inputTokensPerItem, outputTokensPerItem]) => ({
    stage, label, hoursPerItem: fixed(hours), count: fixed(count), inputTokensPerItem, outputTokensPerItem,
    requirementNumbers: [1, 2], basis: "文書検索の検算条件",
  }));
  const compact = { title: source.project.title, scope: source.project.scope, requirements: source.requirements, work,
    questions: [], tests: [{ ...test, requirementNumbers: [1, 2], preparationHours: fixed(4), executionHoursPerCase: fixed(1),
      mandatory: test.mandatory.map((row, i) => ({ ...row, requirementNumbers: i ? [1, 2] : [2] })),
      hoursOfEquipmentPerCase: .25, inputTokensPerCase: 10000, cases: fixed(8), rerunCases: 0, recoveryHours: 0,
      basis: "1回の実行ごとに1万入力トークン" }] };
  const { bundle } = readBundle(compact, source.project.source, now);
  const t = bundle.tests[0];
  assert.equal(first(bundle).tests[0].coverage, undefined);
  const proof = await verifyCoverage({ model: t.coverageModel, mandatory: t.mandatory, seed: 2026 });
  assert.equal(proof.verification.covered, 12);
  assert.equal(proof.verification.required, 12);
  const after = applyCoverage(bundle, t.id, proof);
  assert.deepEqual([bundle, after].map(b => first(b).tests[0].cases), [8, 5]);
  assert.deepEqual([bundle, after].map(b => Math.round(first(b).point.cost)), [547171, 529074]);
  assert.equal(first(bundle).point.hours - first(after).point.hours, 3);
  assert.equal(first(bundle).point.inputTokens - first(after).point.inputTokens, 75000);
  assert.throws(() => applyCoverage(bundle, t.id, { ...proof, verification: { ...proof.verification, covered: 11 } }), /判定と条件数/);
});
