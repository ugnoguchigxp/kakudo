"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { evaluate } = require("../../src/kakudo/js/estimation/learning.cjs");
const engine = require("../../src/kakudo/js/estimation/fermi.js");

const assumption = { unit: "kg/個", low: 48, base: 50, high: 52 };

function comparison(count, features, makeRow) {
  return {
    source: "検証用の合成データ",
    unit: assumption.unit,
    target: { group: "対象", features },
    rows: Array.from({ length: count }, (_, index) => ({ group: `比較先 ${index}`, ...makeRow(index) })),
  };
}

function smoothData() {
  return comparison(48, { scale: 31.5 }, (i) => ({ features: { scale: i }, value: 20 + 2 * i + (i % 3 - 1) }));
}

function learn(data) {
  return evaluate(JSON.stringify(data), assumption);
}

test("別のグループでも両方の基準より誤差が小さいモデルで、計算式の入力と幅を更新できる", () => {
  const data = smoothData();
  const learned = learn(data);
  assert.equal(learned.model, "距離加重k近傍法");
  assert.equal(learned.trainingGroups, 36);
  assert.equal(learned.testGroups.length, 12);
  assert.ok(learned.mae < learned.meanMae && learned.mae < learned.currentMae);
  assert.ok(learned.range.base > 79 && learned.range.base < 87);
  assert.ok(learned.range.base - learned.range.low >= learned.maxError - 1e-12);
  assert.ok(learned.range.high - learned.range.base >= assumption.high - assumption.base);
  assert.deepEqual(learn(data), learned);

  const plan = { scope: "荷物全体の重さ", unit: "kg", checks: [], methods: [{
    name: "個数と重量", description: "1個の重さを個数に掛ける。",
    assumptions: [
      { id: "weight", label: "荷物1個の重さ", note: "重さを仮定。", kind: "assumed", ...assumption },
      { id: "count", label: "荷物の数", note: "問いで指定。", kind: "given", low: 100, base: 100, high: 100, unit: "個" },
    ],
    steps: [{ id: "total", label: "重さの合計", op: "multiply", inputs: ["weight", "count"], unit: "kg" }],
  }] };
  const updated = engine.withInputRange(plan, [{ methodIndex: 0, assumptionId: "weight" }], learned.range);
  assert.equal(engine.evaluate(plan).methods[0].value, 5000);
  const { value, distribution, trace } = engine.evaluate(updated).methods[0];
  assert.equal(value, 100 * learned.range.base);
  assert.equal(trace[0].inputs[0].value, learned.range.base);
  assert.ok(distribution.p90 > distribution.p10);
});

test("特徴量に不要な値が混じる比較データで、ランダムフォレストを選択して予測できる", () => {
  const data = comparison(140, { scale: 112, a: 28, b: 15, c: 5 }, (i) => ({
    features: { scale: i, a: i * 17 % 43, b: i * 13 % 39, c: i * 11 % 31 },
    value: i < 70 ? 15 : 120,
  }));
  const result = learn(data);
  assert.equal(result.model, "ランダムフォレスト");
  assert.ok(result.candidates[0].mae < result.candidates[1].mae);
  assert.ok(result.mae < 10);
  assert.ok(result.range.base > 110 && result.range.base <= 120);
});

test("対象自身と同じグループの行は一切使わず、検証グループはモデル選択から除く", () => {
  const data = smoothData();
  data.target.group = "Target A";
  const original = learn(data);
  data.rows.push({ group: " ＴＡＲＧＥＴ　Ａ ", features: { scale: 31.5 }, value: 1e80 });
  assert.deepEqual(learn(data), { ...original, excludedRows: 1 });

  const testing = new Set(original.testGroups);
  data.rows = data.rows.map((row) => testing.has(row.group) ? { ...row, value: 5000 } : row);
  const withChangedValidation = learn(data);
  assert.deepEqual(withChangedValidation.candidates, original.candidates);
  assert.equal(withChangedValidation.model, original.model);
  assert.equal(withChangedValidation.mean, original.mean);
  assert.ok(withChangedValidation.mae > original.mae);
});

test("同じ比較先を複数行にしても、行は同じ用途に割り当てる", () => {
  const data = smoothData();
  const first = learn(data);
  data.rows.push(...data.rows.filter(({ group }) => first.testGroups.includes(group)));
  const repeated = learn(data);
  assert.deepEqual(repeated.testGroups, first.testGroups);
  assert.equal(repeated.trainingRows, first.trainingRows);
  assert.equal(repeated.testRows, first.testRows * 2);
  assert.deepEqual(repeated.candidates, first.candidates);
  assert.ok(Math.abs(repeated.mae - first.mae) < 1e-12);
});

test("基準と同等のデータや学習範囲外の対象には、学習値を割り当てない", () => {
  const constant = smoothData();
  for (const row of constant.rows) row.value = assumption.base;
  const noGain = learn(constant);
  assert.equal(noGain.range, null);
  assert.equal(noGain.currentMae, 0);

  const outside = smoothData();
  outside.target.features.scale = 70;
  const extrapolation = learn(outside);
  assert.deepEqual(extrapolation.outside, ["scale"]);
  assert.equal(extrapolation.range, null);
});

test("対象の特徴量が未取得でも比較先の誤差を計測し、式に反映する値は作らない", () => {
  const data = smoothData();
  const complete = learn(data);
  data.target.features = null;
  const incomplete = learn(data);
  assert.equal(incomplete.mae, complete.mae);
  assert.equal(incomplete.missingTarget, true);
  assert.equal(incomplete.range, null);
});

test("単位や特徴量、独立したグループ数が不足するデータを検出する", () => {
  const data = smoothData();
  assert.throws(() => learn({ ...data, unit: "g/個" }), /単位を式の入力と同じ/);
  assert.throws(() => learn({ ...data, target: { ...data.target, value: 80 } }), /対象にはグループ名と特徴量/);
  assert.throws(() => learn({ ...data, rows: data.rows.slice(0, 11) }), /12以上の比較グループ/);
  assert.throws(() => learn({ ...data, target: { ...data.target, features: { weight: 31.5 } } }), /特徴量の名前を推定対象とそろえて/);
  const invalid = smoothData();
  invalid.rows[0].value = "20";
  assert.throws(() => learn(invalid), /有限の数値/);
});

test("比率から総数を検証する際はすべての母数を確認する", () => {
  const data = comparison(12, { scale: 10 }, (i) => ({ features: { scale: i + 1 }, value: 2 + i }));
  const evaluateTotal = (feature) => evaluate(JSON.stringify(data), assumption, { unit: "kg", feature });
  assert.ok(Number.isFinite(evaluateTotal("scale").totalErrors.mae));
  assert.throws(() => evaluateTotal("missing"), /正の母数/);
  data.rows[0].features.scale = -1;
  assert.throws(() => evaluateTotal("scale"), /正の母数/);
  data.rows[0].features.scale = 1;
  data.target.features.scale = 0;
  assert.throws(() => evaluateTotal("scale"), /正の母数/);
});

test("比較先の率を作る除算を学習値に差し替え、推定対象の母数を残す", () => {
  const plan = { scope: "仮想地域の利用者数", unit: "人", checks: [], methods: [{ name: "比較率", description: "比較率を対象人口に掛ける。",
    assumptions: [
      { id: "people", label: "対象人口", note: "人口統計", kind: "assumed", unit: "人", low: 500, base: 500, high: 500 },
      { id: "members", label: "他地域の利用者数", note: "他地域の統計", kind: "assumed", unit: "人", low: 50, base: 50, high: 50 },
      { id: "reference", label: "他地域の人口", note: "他地域の統計", kind: "assumed", unit: "人", low: 1000, base: 1000, high: 1000 },
    ],
    steps: [{ id: "rate", label: "比較先の利用率", unit: "1", op: "divide", inputs: ["members", "reference"], match_periods: true },
      { id: "total", label: "利用者数", unit: "人", op: "multiply", inputs: ["people", "rate"] }],
  }] };
  assert.equal(engine.comparisonInputs(plan).find(({ id }) => id === "rate").base, 0.05);
  const learned = engine.withComparison(plan, "rate", { low: 0.04, base: 0.06, high: 0.08 });
  assert.deepEqual(learned.methods[0].assumptions.map(({ id }) => id), ["people", "rate"]);
  assert.equal(engine.evaluate(learned).methods[0].value, 30);
  assert.equal(engine.evaluate(plan).methods[0].value, 25);
});
