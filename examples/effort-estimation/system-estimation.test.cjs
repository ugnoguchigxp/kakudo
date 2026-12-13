"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createApp } = require("../fermi-estimation/serve.cjs");
const { approval, knowledge } = require("./system-examples.js");
const { estimate, updateAnswer, acceptanceQuantile } = require("../../src/kakudo/js/effort/system-estimate.js");
const { encode, snapshot } = require("./system-report.js");
const { verifyCoverage } = require("./system-cover.cjs");
const { applyCoverage } = require("../../src/kakudo/js/effort/system-coverage.js");
const { observedSystemBacktest } = require("./system-backtest.cjs");
const { createSystemIntake, SYSTEM_ESTIMATE_PATH } = require("./system-intake.cjs");
const { modelFixture, withLegacyPricing } = require("./system-test-fixture.cjs");
const { main } = require("./run.cjs");

function fixedApproval() {
  const bundle = withLegacyPricing(approval());
  bundle.answers = { ...bundle.answers, policies: "simple", execution: "direct", access: "open" };
  return bundle;
}
const first = bundle => estimate(bundle).scenarios[0];

test("both built-in samples use the same Astra rates and a single usage range as a new RFP", async () => {
  for (const [name, factory, hours, input, ai, cost] of [
    ["approval", approval, 47, 2625000, 5975.5, 291975.5],
    ["knowledge", knowledge, 90, 3550000, 7170.6, 547170.6],
  ]) {
    const sample = factory();
    const intake = createSystemIntake(async () => modelFixture(sample));
    const { bundle } = await intake(sample.project.source);
    const [model] = sample.pricing.models;
    assert.deepEqual(model, bundle.pricing.models[0]);
    const report = JSON.parse(main(["estimate", "--sample", name, "--format", "json"]));
    const current = report.result.scenarios[0].point;
    assert.equal(current.cost, cost);
    assert.deepEqual(current.ai.gaps, []);
    assert.deepEqual(current.ai.unknown, []);
    assert.equal(current.ai.options.find(row => row.mode === "base").totalTokens, (input + 400000) / 2.5);
    for (const b of [sample, bundle, report.config.bundle]) {
      const scales = b.inputs.filter(r => r.id.startsWith("dev_token_multiplier"));
      assert.deepEqual(scales.map(r => [r.id, r.low, r.base, r.high]), [[model.tokenMultiplier, 2, 2.5, 3]]);
      const { point } = first(b);
      assert.deepEqual([point.hours, point.inputTokens, point.outputTokens], [hours, input, 400000]);
      assert.ok(Math.abs(point.aiCost - ai) < 1e-6);
      assert.ok(Math.abs(point.cost - cost) < 1e-6);
    }
    model.inputRate = 0;
    const multiplier = sample.inputs.find(r => r.id === model.tokenMultiplier);
    multiplier.base = 2;
    assert.equal(first(factory()).point.cost, cost);
  }
});

test("the original four acceptance cases still cost eight additional hours at the frozen synthetic rates", () => {
  const bundle = withLegacyPricing(approval());
  const result = estimate(bundle);
  const [through, direct] = result.scenarios;
  assert.equal(through.point.cost, 287690);
  assert.equal(through.point.hours, 47);
  assert.equal(through.point.inputTokens, 1050000);
  assert.equal(through.point.outputTokens, 160000);
  assert.equal(through.point.aiCost, 1690);
  assert.equal(direct.point.cost, 239690);
  assert.equal(direct.point.hours, 39);
  assert.deepEqual([through.tests[0].cases, direct.tests[0].cases], [4, 4]);
  assert.deepEqual([through.tests[0].setupHours, direct.tests[0].setupHours], [6, 2]);
  assert.equal(result.questions[0].changes[0].cost, -48000);
  const resolved = first(updateAnswer(bundle, "execution", "direct"));
  assert.deepEqual(resolved.point, direct.point);
  assert.equal(first(fixedApproval()).point.cost, 185540);
  const department = updateAnswer(fixedApproval(), "rules", "department");
  const departmentResult = estimate(department);
  assert.equal(departmentResult.scenarios[0].point.cost, 258620);
  assert.match(encode("md", snapshot(department, departmentResult)), /\| rules \| 承認規程 \| 4／4／4 \|/);
  assert.equal(first(updateAnswer(fixedApproval(), "access", "limited")).point.cost, 209540);
  const replay = first(updateAnswer(updateAnswer(fixedApproval(), "execution", "through"), "retry", "once"));
  assert.equal(replay.tests[0].recoveryHours, 2);
  assert.equal(replay.tests[0].executions, 5);
  assert.equal(replay.point.cost, 257540);
});

test("coefficients apply to disjoint portions, with a more specific observation replacing the same condition", () => {
  const bundle = fixedApproval();
  const build = bundle.tasks.find(row => row.id === "build");
  const baseline = build.items[0];
  build.environment = "integration";
  build.items.splice(0, 1, { ...baseline, quantity: 6 }, { ...baseline, id: "local", quantity: 2 });
  bundle.conditions.push({ id: "other_case", label: "外部担当者への照会", baseline: "開発担当者が判断", group: "team",
    basis: "provisional", source: "架空の比較試験" });
  const common = { kind: "human", coefficient: 1.5, conditions: ["other_case"], version: "1", reason: "照会に追加工数" };
  bundle.factors.push({ id: "shared_default", ...common, environment: "integration", stage: "build" },
    { id: "local_actual", ...common, coefficient: 1, task: "build", part: "local" });
  assert.equal(first(bundle).point.taskRows.find(row => row.id === "build").hours, 11);
  bundle.conditions.push({ id: "permission", label: "参照制限", baseline: "直接参照できる", group: "ai", basis: "provisional", source: "架空の試験" });
  bundle.factors.push({ id: "independent", ...common, conditions: ["permission"], coefficient: 2, task: "build", part: "local" });
  assert.throws(() => estimate(bundle), /条件が重なっています/);
  bundle.factors.push({ id: "joint", ...common, conditions: ["permission", "other_case"], coefficient: 2.25, task: "build", part: "local" });
  assert.equal(first(bundle).point.taskRows.find(row => row.id === "build").hours, 13.5);
  bundle.inputs.push({ id: "ledger_k", label: "台帳の係数", unit: "倍", low: 2.25, base: 2.25, high: 2.25, basis: "provisional", source: "台帳の仮定値" });
  bundle.factors.at(-1).coefficient = "ledger_k";
  assert.equal(first(bundle).point.taskRows.find(row => row.id === "build").hours, 13.5);
  bundle.factors.at(-1).coefficient = 0;
  assert.throws(() => estimate(bundle), /省ける作業の根拠/);
});

test("resource windows constrain acceptance and cached usage is charged only once", () => {
  const bundle = fixedApproval();
  const environment = bundle.pricing.environments[0];
  environment.rate = 400;
  environment.windows = [{ date: "2026-12-22", from: .25, to: .75 }];
  const execution = bundle.tasks.find(task => task.id === "execution");
  execution.items.push({ id: "equipment", kind: "equipment", owner: "integration", quantity: 3, source: "設備の専有作業" });
  const build = bundle.tasks.find(task => task.id === "build");
  const normal = build.items.find(row => row.kind === "input");
  normal.quantity -= 100000;
  build.items.push({ ...normal, id: "cached", kind: "cached", quantity: 100000 });
  bundle.pricing.models[0].cachedRate = 200;
  const completed = first(bundle);
  assert.equal(completed.point.cost, 186660);
  assert.equal(completed.point.hours, 30);
  assert.equal(completed.point.cachedTokens, 100000);
  assert.equal(completed.point.inputTokens, 900000);
  assert.equal(completed.point.equipmentCost, 1200);
  assert.equal(completed.point.finish, "2026-12-23");
  environment.windows = [];
  const blocked = first(bundle);
  assert.equal(blocked.point.accepted, false);
  assert.equal(blocked.summary.acceptanceP80, null);
  assert.equal(blocked.point.spent.equipmentCost, 0);
  assert.equal(blocked.projected.cost, completed.point.cost);
  assert.ok(blocked.point.blocked.some(row => row.id === "delivery"));
  assert.equal(acceptanceQuantile(Array.from({ length: 10 }, (_, i) => ({ accepted: i < 7, cost: i + 1 })), "cost", .8), null);
});

test("an activity needs a reservation only when it actually uses the equipment", () => {
  const bundle = fixedApproval();
  delete bundle.answers.retry;
  bundle.pricing.environments[0].windows = [];
  const recovery = bundle.tasks.find(task => task.id === "restore");
  delete recovery.items[0].count;
  recovery.items.push({ id: "equipment", activity: "recovery", kind: "equipment", owner: "integration", count: "reruns", quantity: 3,
    source: "試験をやり直すときだけ実機を使う" });
  const [withoutEquipment, usingEquipment] = estimate(bundle).scenarios;
  assert.equal(withoutEquipment.point.equipmentHours, 0);
  assert.equal(withoutEquipment.point.accepted, true);
  assert.equal(usingEquipment.point.equipmentHours, 3);
  assert.equal(usingEquipment.point.accepted, false);
  assert.deepEqual(usingEquipment.point.blocked.map(row => row.id), ["restore", "delivery"]);
  assert.equal(usingEquipment.projected.accepted, true);
});

test("a projected schedule keeps feasible reservations while resolving independent blockers", () => {
  const bundle = fixedApproval();
  const setup = bundle.tasks.find(task => task.id === "setup");
  setup.items.push({ id: "equipment", kind: "equipment", owner: "integration", quantity: 3, source: "設備の専有作業" });
  const environment = bundle.pricing.environments[0];
  environment.windows = [{ date: "2027-01-12", from: 0, to: 1 }];
  const completed = first(bundle);
  const setupEntry = completed.point.schedule.trace.find(row => row.id === "setup").phases.find(row => row.key === "equipment");
  assert.ok(setupEntry.start > 10);
  assert.equal(setupEntry.duration, .5);
  assert.equal(setupEntry.windows, undefined);

  bundle.questions.find(row => row.id === "retry").options[0].blocks = ["delivery"];
  const waitingForAcceptance = first(bundle);
  assert.equal(waitingForAcceptance.point.accepted, false);
  assert.equal(waitingForAcceptance.projected.days, completed.point.days);
  assert.equal(waitingForAcceptance.projected.relaxedWindows, undefined);

  bundle.pricing.environments.push({ ...environment, id: "testbed", label: "再確認用設備", windows: [] });
  bundle.tasks.find(task => task.id === "execution").items.splice(1, 0, {
    id: "testbed", activity: "cases", kind: "equipment", owner: "testbed", quantity: 3, source: "ケース実行中だけ設備を使う",
  });
  const waitingForEquipment = first(bundle);
  assert.equal(waitingForEquipment.point.accepted, false);
  assert.deepEqual(waitingForEquipment.point.blocked.find(row => row.id === "delivery").reasons,
    ["失敗後は前段から試し直しますか？／再実行なし", "再確認用設備の予約枠が不足しています。"]);
  assert.equal(waitingForEquipment.projected.days, completed.point.days);
  assert.deepEqual(waitingForEquipment.projected.relaxedWindows, ["再確認用設備の予約枠が不足しています。"]);
});

test("cost bounds include opposite endpoints in a Fermi expression", () => {
  const bundle = fixedApproval();
  const bounds = { kind: "bounds", basis: "provisional", source: "現場計測までの範囲" };
  bundle.inputs.push({ ...bounds, id: "volume", label: "既知の作業工数", unit: "人時", low: 100, base: 150, high: 200 },
    { ...bounds, id: "speed", label: "現場での作業速度の補正", unit: "1", low: 1, base: 1.5, high: 2 });
  bundle.derived.push({ id: "adjusted_hours", label: "現場での実働工数", unit: "人時", op: "divide", inputs: ["volume", "speed"] });
  bundle.tasks.find(task => task.id === "requirements").items[0].quantity = "adjusted_hours";
  const result = estimate(bundle);
  const scenario = result.scenarios[0];
  assert.equal(scenario.point.cost, 773540);
  assert.equal(scenario.summary.cost.p50, 773540);
  assert.equal(scenario.summary.acceptanceP80, null);
  assert.equal(scenario.summary.draws, 0);
  assert.deepEqual(scenario.ends.map(row => row.cost), [773540, 773540]);
  assert.deepEqual(scenario.costBounds, [473540, 1373540]);
  assert.deepEqual(result.comparedCosts, [473540, 1373540]);
  assert.match(encode("md", snapshot(bundle, result)), /原価の上下限 473,540円〜1,373,540円/);
});

test("a joint observed distribution retains blocked trials in the budget denominator", () => {
  const bundle = knowledge();
  bundle.settings.budget = 1e7;
  bundle.answers = { migration: "pilot" };
  const { project } = bundle;
  bundle.scenarioWeights = { basis: "actual", availableAt: project.asOf, source: "検算用の観測頻度",
    rows: [
      { answers: { migration: "pilot", standard: "internal" }, probability: .7 },
      { answers: { migration: "pilot", standard: "blocked" }, probability: .3 },
      { answers: { migration: "pilot", standard: "extended" }, probability: 0 },
    ] };
  const result = estimate(bundle);
  assert.equal(result.mixture.acceptanceP80, null);
  assert.ok(Math.abs(result.mixture.budgetProbability - .7) < 1e-8);
  assert.ok(result.mixture.assumptionsAtBase);
  assert.deepEqual(result, estimate(bundle));
  const positive = estimate(updateAnswer(bundle, "standard", "internal"));
  assert.equal(positive.mixture.acceptanceP80, positive.scenarios[0].summary.acceptanceP80);
  bundle.scenarioWeights.availableAt = "2026-12-13T00:00:00.000Z";
  assert.throws(() => estimate(bundle), /見積基準日時より後/);
});

test("a large series keeps every task and its cost in the feasible fixed schedule", () => {
  const bundle = fixedApproval();
  const sample = bundle.tasks[0];
  bundle.questions = [];
  bundle.answers = {};
  bundle.conditions = [];
  bundle.factors = [];
  bundle.tasks = Array.from({ length: 201 }, (_, i) => ({ ...sample, id: "t" + i, stage: "test",
    environment: "integration", dependencies: i ? ["t" + (i - 1)] : [],
    items: [{ ...sample.items[0], quantity: 1 }] }));
  bundle.tests = [{ ...bundle.tests[0], setup: [], recovery: [], execution: ["t200"] }];
  const result = first(bundle);
  assert.equal(result.point.taskRows.length, 201);
  assert.equal(result.point.hours, 201);
  assert.equal(result.point.cost, 1206000);
  assert.ok(Math.abs(result.point.workDays - 33.5) < 1e-9);
});

test("coverage proof counts mandatory scenarios only once and updates the execution quantity", async () => {
  const bundle = knowledge();
  const test = bundle.tests[0];
  const proof = await verifyCoverage({ model: test.coverageModel, mandatory: test.mandatory });
  assert.equal(proof.verification.status, "complete");
  assert.equal(proof.verification.required, 12);
  assert.equal(proof.uniqueCases, 5);
  assert.equal(proof.mandatoryCases, 2);
  const result = first(applyCoverage(bundle, test.id, proof));
  assert.equal(result.tests[0].cases, 5);
  assert.equal(result.tests[0].executionHours, 5);
  assert.equal(result.point.cost, 529073.7);
  assert.equal(result.point.inputTokens, 3475000);
  const legacy = withLegacyPricing(bundle);
  assert.equal(first(legacy).point.cost, 542060);
  assert.equal(first(applyCoverage(legacy, test.id, proof)).point.cost, 524030);
  assert.throws(() => applyCoverage(bundle, test.id, { ...proof, model: { ...proof.model, strength: 3 } }), /一致しません/);
});

test("the RFP route rejects missing citations and external actions while two distinct RFPs reach the CLI", async () => {
  const origin = "http://127.0.0.1:4178";
  const inputs = [approval(), knowledge()];
  const fallback = createSystemIntake(async () => modelFixture(inputs[0]));
  await assert.rejects(fallback({ text: "別の業務を改善してアプリを作りたい" }), /引用がRFP原文にありません/);
  const toolAttempt = createSystemIntake(async () => ({ ...modelFixture(inputs[0]), queries: ["unrequested-search"] }));
  await assert.rejects(toolAttempt({ text: inputs[0].project.source.text }), /AIの分解案を見積入力として検査できません/);
  const folder = mkdtempSync(join(tmpdir(), "kakudo-system-cli-"));
  try {
    for (const [index, source] of inputs.entries()) {
      const app = createApp({ sdk: () => "installed", run: async ({ input, search }) => {
        assert.equal(search, false);
        assert.equal(input.document.text, source.project.source.text);
        return modelFixture(source);
      } });
      const init = { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(source.project.source) };
      const rejected = await app(new Request(origin + SYSTEM_ESTIMATE_PATH, { ...init, headers: { ...init.headers, origin: "http://example.invalid" } }));
      assert.equal(rejected.status, 403);
      const response = await app(new Request(origin + SYSTEM_ESTIMATE_PATH, init));
      assert.equal(response.status, 200);
      const { bundle } = await response.json();
      assert.equal(bundle.project.title, source.project.title);
      assert.equal(bundle.intake.usage.output, 200);
      const file = join(folder, index + ".txt");
      writeFileSync(file, source.project.source.text);
      const cli = await main(["estimate", "--rfp", file, "--format", "json"], { intake: createSystemIntake(async () => modelFixture(source)) });
      const report = JSON.parse(cli);
      assert.equal(report.config.bundle.project.title, source.project.title);
      assert.equal(report.result.scenarios[0].point.cost, estimate(bundle).scenarios[0].point.cost);
      assert.equal(report.result.quotes[report.config.bundle.requirements[0].id].startLine,
        bundle.project.source.text.slice(0, bundle.project.source.text.indexOf(bundle.requirements[0].quote)).split("\n").length);
    }
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("the RFP intake keeps activity groups and repairs conflicting answer keys before estimating", async () => {
  const source = approval();
  const output = modelFixture(source);
  const proposal = JSON.parse(output.finalResponse);
  const index = proposal.conditions.findIndex(row => row.id === "fullflow");
  const when = proposal.conditions[index].when;
  assert.equal(when.length, 1);
  when.push({ ...when[0] });
  const build = proposal.tasks.find(task => task.id === "build");
  for (const row of build.items.slice(0, 2)) row.activity = "実装・照合 / 第1工程";
  build.items[2].id = "activity_1";
  const withDraft = () => ({ ...output, finalResponse: JSON.stringify(proposal) });
  const confirmed = await createSystemIntake(async () => withDraft())(source.project.source);
  const grouped = confirmed.bundle.tasks.find(task => task.id === "build").items;
  assert.equal(grouped[0].activity, grouped[1].activity);
  assert.notEqual(grouped[0].activity, grouped[2].id);
  assert.equal(first(confirmed.bundle).point.cost, 291975.5);

  when.push({ question: "execution", option: "direct" });
  const requests = [];
  const repair = createSystemIntake(async ({ input }) => {
    requests.push(input);
    if (requests.length === 1) return withDraft();
    return { ...output, finalResponse: JSON.stringify({
      changes: [{ path: ["conditions", String(index), "when"], replacement: JSON.stringify([when[0]]) }],
    }) };
  });
  const corrected = await repair(source.project.source);
  assert.equal(requests.length, 2);
  assert.match(requests[1].error, /条件 fullflow の回答の「execution」に異なる値/);
  assert.equal(first(corrected.bundle).point.cost, 291975.5);
  assert.equal(corrected.bundle.intake.usage.output, 400);
});

test("new RFPs price development usage once, separately from intake, task factors and agent time", async () => {
  const sample = approval();
  const { bundle } = await createSystemIntake(async () => modelFixture(sample))(sample.project.source);
  const [model] = bundle.pricing.models;
  assert.match(model.label, /GPT-6\.3 Astra Standard/);
  assert.deepEqual([model.inputRate, model.cachedRate, model.outputRate], [1292, 64.6, 6460]);
  assert.deepEqual(bundle.intake.usage, { input: 900, cached: 50, output: 200 });
  const scale = bundle.inputs.find(row => row.id === model.tokenMultiplier);
  assert.deepEqual([scale.low, scale.base, scale.high, scale.kind, scale.basis], [2, 2.5, 3, "bounds", "provisional"]);
  const result = estimate(bundle);
  const { point, costBounds } = result.scenarios[0];
  assert.deepEqual([point.hours, point.inputTokens, point.outputTokens, point.aiCost], [47, 2625000, 400000, 5975.5]);
  assert.deepEqual(costBounds, [290780.4, 293170.6]);
  const report = snapshot(bundle, result);
  const md = encode("md", report);
  assert.match(md, /使用量は基準の2\.5倍（2〜3倍）/);
  assert.match(md, /300,000 トークン × 2\.5（使用量） × 1\.5 = 1,125,000 トークン/);
  const saved = JSON.parse(encode("json", report)).config.bundle;
  assert.deepEqual(first(saved).point, point);
  assert.equal(first(updateAnswer(saved, "execution", "direct")).point.cost, 243975.5);
  assert.equal(first(sample).point.cost, 291975.5);

  const build = bundle.tasks.find(row => row.id === "build");
  build.items.push({ id: "cache", kind: "cached", owner: "ai", quantity: 100000, source: "再利用する資料" },
    { id: "runtime", kind: "agent", owner: "ai", quantity: 2, source: "無人実行" });
  const cached = first(bundle).point;
  assert.deepEqual([cached.cachedTokens, cached.inputTokens, cached.aiCost, cached.agentHours],
    [250000, 2875000, 5991.65, 2]);
  scale.low = 0;
  assert.throws(() => estimate(bundle), /正の値/);
  model.tokenMultiplier = "unknown";
  assert.throws(() => estimate(bundle), /単位「1」/);
});

test("plain RFP estimates compile into priced quantities, test execution, and a conditional quote", async () => {
  const fixed = value => ({ low: value, base: value, high: value });
  const draft = {
    insufficient: "", title: "設備点検システム", scope: "設備の点検を記録する", outside: "",
    requirements: [{ label: "記録", quote: "点検を記録する", acceptance: "記録が表示される" }],
    work: [
      { stage: "build", label: "入力画面の作成", count: fixed(2), hoursPerItem: fixed(5),
        inputTokensPerItem: 10000, outputTokensPerItem: 5000, basis: "入力画面と確認画面の2画面", effortFactor: null },
      { stage: "delivery", label: "引継ぎ", count: fixed(1), hoursPerItem: fixed(1),
        inputTokensPerItem: 0, outputTokensPerItem: 0, basis: "受入手順を一度引き継ぐ", effortFactor: null },
    ],
    tests: [{ label: "点検の受入", environment: "実機", method: "手動照合", basis: "点検値と保存結果を照合する",
      cases: fixed(2), preparationHours: fixed(3), executionHoursPerCase: fixed(.5), hoursOfEquipmentPerCase: .5,
      rerunCases: 1, recoveryHours: 1, requirementNumbers: [1], mandatory: [{ label: "入力", expected: "記録が表示される" }],
      executionFactor: { label: "手動照合", group: "integration", baseline: "自動判定", quote: "手動照合",
        multiplier: 2, reason: "出力を比較する時間が掛かる" } }],
    questions: [
      { label: "追加画面が要るか", owner: "業務担当", impact: "追加の設計", quote: "",
        baseline: "2画面", alternative: "3画面", stage: "design", extraHours: 4, extraInputTokens: 0,
        extraOutputTokens: 0, waitDays: 0, cannotProceed: false, basis: "画面一つの追加設計" },
      { label: "実機の承認はいつか", owner: "試験担当", impact: "実機試験の開始", quote: "",
        baseline: "承認済み", alternative: "3暦日の承認待ち", stage: "test", extraHours: 0, extraInputTokens: 0,
        extraOutputTokens: 0, waitDays: 3, affectedTestNumber: 1, cannotProceed: false, basis: "試験枠の承認待ち" },
      { label: "過去記録の移行量", owner: "業務担当", impact: "移行対象の件数が必要", quote: "",
        baseline: "初回の新規記録", alternative: "過去記録も移行", stage: "build", extraHours: 0, extraInputTokens: 0,
        extraOutputTokens: 0, waitDays: 0, cannotProceed: false, basis: "過去記録の件数と形式が未確認" },
    ],
  };
  const intake = createSystemIntake(async () => ({ finalResponse: JSON.stringify(draft), queries: [] }),
    { now: () => new Date("2026-12-14T00:00:00.000Z") });
  const { bundle } = await intake({ text: "設備の点検を記録する。実機で手動照合する。" });
  const result = estimate(bundle);
  const [baseline, later, alternative] = result.scenarios;
  assert.equal(result.scenarios.length, 4);
  assert.equal(result.questions.find(row => row.id === "question_3").unpriced, true);
  assert.ok(result.scenarios.every(row => !row.label.includes("過去記録")));
  assert.equal(baseline.point.hours, 18);
  assert.deepEqual([baseline.point.inputTokens, baseline.point.outputTokens], [50000, 25000]);
  assert.equal(baseline.point.cost, 108226.1);
  assert.equal(baseline.tests[0].cases, 2);
  assert.equal(baseline.tests[0].executionHours, 3);
  assert.equal(baseline.tests[0].recoveryHours, 1);
  assert.equal(alternative.point.cost - baseline.point.cost, 24000);
  assert.ok(alternative.point.days > baseline.point.days);
  assert.equal(later.point.cost, baseline.point.cost);
  assert.equal(later.point.taskRows.find(row => row.id === "question_2_work").wait, 3);
  assert.equal(later.point.days - baseline.point.days, 5);
  const gate = later.point.schedule.trace.find(row => row.id === "question_2_work");
  const setup = later.point.schedule.trace.find(row => row.id === "test_1_setup");
  assert.equal(setup.start, gate.end);

  assert.throws(() => estimate(updateAnswer(bundle, "question_3", "alternative")), /金額・日程の影響は未算定/);
  const answers = { question_1: "baseline", question_2: "baseline" };
  const observed = { ...bundle, answers, scenarioWeights: {
    basis: "actual", source: "他部署での移行有無の実測頻度", availableAt: bundle.project.asOf,
    rows: [
      { answers: { ...answers, question_3: "baseline" }, probability: .75 },
      { answers: { ...answers, question_3: "alternative" }, probability: .25 },
    ],
  } };
  const partlyPriced = estimate(observed);
  assert.equal(partlyPriced.scenarios[0].point.cost, baseline.point.cost);
  assert.deepEqual(partlyPriced.mixture, { available: false, reason: "unpriced", source: observed.scenarioWeights.source });

  Object.assign(draft.questions[0], { extraInputTokens: 20000, extraOutputTokens: 10000 });
  const extra = await intake(bundle.project.source);
  const priced = first(updateAnswer(extra.bundle, "question_1", "alternative")).point;
  assert.deepEqual([priced.inputTokens, priced.outputTokens, priced.hours], [100000, 50000, 22]);
  assert.equal(priced.aiCost, 452.2);
});

test("saved reports keep the original result, support a child version and evaluate only prior matching cases", () => {
  const bundle = approval();
  bundle.project.synthetic = false;
  const report = snapshot(bundle, estimate(bundle, { detailedComparison: true }), { now: new Date("2026-12-12T10:00:00.000Z") });
  const folder = mkdtempSync(join(tmpdir(), "kakudo-system-versions-"));
  try {
    const saved = join(folder, "initial.json");
    writeFileSync(saved, encode("json", report));
    assert.deepEqual(JSON.parse(main(["estimate", "--bundle", saved, "--format", "json"])), report);
    const replies = join(folder, "answers.json");
    writeFileSync(replies, JSON.stringify({ execution: "direct" }));
    const next = JSON.parse(main(["estimate", "--previous", saved, "--answers", replies, "--reason", "試験条件の回答", "--format", "json"]));
    assert.equal(next.parent, report.id);
    assert.equal(next.result.scenarios[0].point.cost, 243975.5);
    assert.equal(JSON.parse(readFileSync(saved, "utf8")).result.scenarios[0].point.cost, 291975.5);
    assert.match(encode("md", next), /243,976円/);
    assert.match(encode("yaml", next), /243975\.5/);
    assert.match(encode("csv", next), /"作業ID","工程"/);

    const observed = { id: "field_01", estimate: "initial.json", startedOn: "2026-12-14", observedAt: "2026-12-26T00:00:00.000Z",
      answers: report.result.scenarios[0].answers, actual: { accepted: true, hours: 47, cost: 291975.5, inputTokens: 2625000 } };
    const evaluated = observedSystemBacktest([observed], () => report, { majorOverrun: 30000 });
    assert.equal(evaluated.models.adjusted.metrics.cost.mae, 0);
    assert.equal(evaluated.models.neutral.metrics.cost.mae, 102484.5);
    assert.equal(evaluated.models.adjusted.metrics.outputTokens.missing, 1);
    assert.deepEqual(evaluated.models.adjusted.p80, { count: 0, missing: 1, reached: null });
    const sampled = structuredClone(bundle);
    const rate = sampled.inputs.find(r => r.id === "fixed_cases");
    Object.assign(rate, { kind: "triangular", high: 3 });
    const forecast = snapshot(sampled, estimate(sampled), { now: new Date(report.savedAt) });
    assert.equal(observedSystemBacktest([observed], () => forecast).models.adjusted.p80.reached, 1);
    assert.ok(evaluated.conditions.integration.neutralGroup.metrics.cost.mae > 0);
    assert.throws(() => observedSystemBacktest([observed], () => next), /初回見積もり/);
    assert.throws(() => observedSystemBacktest([observed], () => ({ ...next, parent: null })), /保存版の見積結果が欠けている/);

    writeFileSync(replies, JSON.stringify({ execution: 0 }));
    assert.throws(() => main(["estimate", "--previous", saved, "--answers", replies, "--reason", "誤った回答"]), /回答する確認質問/);
    const broken = structuredClone(report);
    broken.result.questions[0].options = [];
    assert.throws(() => observedSystemBacktest([observed], () => broken), /保存版の見積結果が欠けている/);
    broken.result.questions = report.result.questions;
    delete broken.result.scenarios[0].summary;
    writeFileSync(saved, JSON.stringify(broken));
    assert.throws(() => main(["estimate", "--bundle", saved, "--format", "json"]), /保存版の見積結果が欠けている/);
    delete broken.result;
    writeFileSync(saved, JSON.stringify(broken));
    assert.throws(() => main(["estimate", "--bundle", saved]), /保存版の見積結果が欠けている/);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("a ledger coefficient is pinned to its available revision and reopens without the ledger", async () => {
  const bundle = approval();
  const setting = bundle.factors.find(row => row.id === "test_setup");
  setting.ledgerId = "E-021";
  delete setting.coefficient;
  const folder = mkdtempSync(join(tmpdir(), "kakudo-system-ledger-"));
  try {
    const prepared = join(folder, "input.json");
    const ledger = join(__dirname, "ledger.yaml");
    writeFileSync(prepared, JSON.stringify(bundle));
    const result = JSON.parse(await main(["estimate", "--bundle", prepared, "--ledger", ledger, "--format", "json"]));
    const pin = result.config.bundle.inputs.find(row => row.ledger?.id === "E-021");
    assert.deepEqual([pin.low, pin.base, pin.high, pin.unit, pin.ledger.revision], [1, 1.25, 1.6, "倍", "E-021"]);
    assert.equal(result.result.scenarios[0].point.cost, 270975.5);
    writeFileSync(prepared, JSON.stringify(result));
    assert.deepEqual(JSON.parse(main(["estimate", "--bundle", prepared, "--format", "json"])), result);
    const reloaded = JSON.parse(await main(["estimate", "--bundle", prepared, "--ledger", ledger, "--format", "json"]));
    assert.deepEqual(reloaded.config.bundle.inputs, result.config.bundle.inputs);
    assert.deepEqual(reloaded.result, result.result);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});
