"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createApp } = require("./serve.cjs");
const { createAnswerChecker, finalizeEstimate } = require("./actual.cjs");

const origin = "http://127.0.0.1:4178";
const question = "2024年にNYCの5区で有償調律を行った人は何人？";
const target = { metric: "有償のピアノ調律を行った人の年間実人数", geography: "ニューヨーク市5区", period: "2024年",
  answer_terms: ["number of piano tuners", "ピアノ調律師数"], geography_aliases: ["NYC", "New York City"] };
const households = { value: 300000, unit: "世帯", geography: target.geography, period: "2024年",
  source_title: "テスト用世帯統計", source_url: "https://example.org/households", source_row: "市内の世帯 300,000" };
const actual = { ...target, value: 25, unit: "人", source_title: "テスト用実績表", source_url: "https://example.org/tuners",
  source_row: "2024年 NYC 5区 有償ピアノ調律を行った人 25人" };

function pianoPlan() {
  const assumption = (id, label, unit, low, base, high, note, lookup = null) =>
    ({ id, label, unit, kind: "assumed", low, base, high, note, lookup });
  return { scope: question, unit: "人", checks: [], target, methods: [{
    name: "年間調律需要から推定", description: "家庭の年間調律件数を一人あたりの年間件数で割る合成例。",
    assumptions: [
      assumption("homes", "世帯数", "世帯", 200000, 250000, 400000, "世帯統計を参照",
        { metric: "世帯数", geography: target.geography, period: target.period }),
      assumption("ownership", "世帯あたりの保有台数", "台/世帯", 0.05, 0.1, 0.15, "アコースティックピアノの保有"),
      assumption("active", "現役で使う割合", "1", 0.25, 0.5, 0.75, "保有台数から休眠を除く"),
      assumption("frequency", "稼働台の年間調律頻度", "回/(台*年)", 0.4, 0.8, 1.2, "調律を見送る年を含めた平均"),
      assumption("capacity", "一人あたりの年間処理", "回/(人*年)", 400, 600, 800, "兼業と移動時間を含む年間対応数"),
    ],
    steps: [
      { id: "demand", label: "年間調律需要", unit: "回/年", op: "multiply", inputs: ["homes", "ownership", "active", "frequency"] },
      { id: "tuners", label: "調律に従事する人数", unit: "人", op: "divide", inputs: ["demand", "capacity"] },
    ],
  }] };
}

const review = { issue: null, method_issue: null, lookups: [], method_checks: [
  { method_index: 0, factor: "保有から稼働への絞り込み", node_ids: ["homes", "ownership", "active"], explanation: "保有世帯を全て利用とみなさない。" },
  { method_index: 0, factor: "年間の需要と処理能力", node_ids: ["frequency", "capacity"], explanation: "年間同士の対応件数を比べる。" },
] };

function response(value, queries = []) {
  return { finalResponse: JSON.stringify(value), queries };
}

function post(app, endpoint, body) {
  return app(new Request(origin + "/api/" + endpoint, { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

test("稼働率と年間頻度を落とした計画を、統計の検索前に差し戻す", async () => {
  const plan = pianoPlan();
  const incomplete = structuredClone(plan);
  const [method] = incomplete.methods;
  method.assumptions = method.assumptions.filter(({ id }) => id !== "active");
  Object.assign(method.assumptions.find(({ id }) => id === "frequency"), { low: 1, base: 1, high: 1, kind: "constant" });
  method.steps[0].inputs = method.steps[0].inputs.filter((id) => id !== "active");
  let reviews = 0;
  const app = createApp({ run: async ({ input, search, outputSchema }) => {
    assert.equal(search, false);
    if (outputSchema.properties.issue) {
      reviews += 1;
      return response(reviews === 1 ? { ...review, method_checks: [], method_issue: {
        method_index: 0, explanation: "稼働率が欠け、年間調律頻度を理由なく1回に固定しています。",
      } } : review);
    }
    if (!input.validation_error) return response(incomplete);
    assert.match(input.validation_error, /稼働率.*年間調律頻度/);
    return response(plan);
  } });
  const result = await post(app, "plan", { question });
  assert.equal(result.status, 200);
  assert.equal(reviews, 2);
  const accepted = (await result.json()).plan;
  assert.deepEqual(accepted.method_checks, review.method_checks);
  assert.ok(accepted.methods[0].steps[0].inputs.includes("active"));
  assert.ok(accepted.methods[0].steps[0].inputs.includes("frequency"));
});

test("入力統計の検索で対象の実人数を尋ねた結果を捨てる", async () => {
  const app = createApp({ run: async ({ search, outputSchema }) => {
    if (outputSchema.properties.issue) return response(review);
    if (!search) return response(pianoPlan());
    return response({ observation: households, rejection_reason: null }, ["NYC number of piano tuners"]);
  } });
  const plan = await (await post(app, "plan", { question })).json();
  const { findings } = await (await post(app, "research", plan)).json();
  assert.equal(findings[0].observation, null);
  assert.match(findings[0].note, /推定対象の実績/);
});

test("承認された入力統計で推定を確定し、実績検索には確定値を渡さずに差を出す", async () => {
  const actualCalls = [];
  const app = createApp({ run: async ({ input, search, outputSchema }) => {
    if (outputSchema.properties.issue) return response(review);
    if (!search) return response(pianoPlan());
    if (outputSchema.properties.observation) {
      assert.deepEqual(input, { metric: "世帯数", geography: target.geography, period: target.period, unit: "世帯" });
      return response({ observation: households, rejection_reason: null }, ["2024年 NYC 世帯統計"]);
    }
    actualCalls.push(input);
    return response({ records: [actual], note: "" }, ["2024 NYC number of piano tuners"]);
  } });
  const plan = await (await post(app, "plan", { question })).json();
  assert.equal((await post(app, "estimate", plan)).status, 400);
  assert.equal((await post(app, "actual", { estimate: { plan: plan.plan, methods: [] }, estimateProof: plan.approval })).status, 400);
  const stats = await (await post(app, "research", plan)).json();
  assert.equal(actualCalls.length, 0);

  const finalized = await post(app, "estimate", { ...plan, ...stats });
  assert.equal(finalized.status, 200);
  const frozen = await finalized.json();
  assert.equal(frozen.estimate.methods[0].value, 20);
  assert.equal(actualCalls.length, 0);
  const changed = structuredClone(frozen);
  changed.estimate.methods[0].value = 25;
  assert.equal((await post(app, "actual", changed)).status, 400);

  const { answerCheck } = await (await post(app, "actual", frozen)).json();
  assert.deepEqual(actualCalls, [{ metric: target.metric, geography: target.geography, period: target.period, unit: "人" }]);
  assert.equal(answerCheck.status, "matched");
  assert.deepEqual(answerCheck.gaps, [{ difference: -5, relativePercent: -20, inRange: true }]);
  assert.equal(frozen.estimate.methods[0].value, 20);
});

test("広い職業分類、別の地域・時期、同定義で競合する資料は差を出さない", async () => {
  const estimate = finalizeEstimate(pianoPlan(), []);
  const broad = { ...actual, metric: "楽器修理工・調律師全体" };
  const metro = { ...actual, geography: "New York-Newark-Jersey City都市圏" };
  const prior = { ...actual, period: "2023年" };
  const yearToMonth = { ...actual, period: "2024年5月" };
  const wrongRow = { ...actual, source_row: "2024年 NYC 5区 有償ピアノ調律を行った人 8人" };
  const rival = { ...actual, value: 30, source_row: "NYC 2024年 有償ピアノ調律を行った人 30人", source_url: "https://example.gov/other" };
  const query = ["2024 NYC piano tuner census"];
  for (const record of [broad, metro, prior, yearToMonth, wrongRow]) {
    const mismatch = await createAnswerChecker(async () => response({ records: [record], note: "" }, query))(estimate);
    assert.equal(mismatch.status, "unavailable");
    assert.equal(mismatch.gaps, undefined);
  }
  const withoutSearch = await createAnswerChecker(async () => response({ records: [actual], note: "" }))(estimate);
  assert.equal(withoutSearch.status, "unavailable");
  assert.equal(withoutSearch.gaps, undefined);
  const conflict = await createAnswerChecker(async () => response({ records: [actual, rival], note: "" }, query))(estimate);
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.records.length, 2);
  assert.equal(conflict.gaps, undefined);
});
