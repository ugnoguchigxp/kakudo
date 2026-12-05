"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { adoptObservation, applyComparison, evidenceCounts, resetMethod, saveDraft, setBasePlan } = require("./estimate-state.js");

test("統計、学習、手入力、リセットを一貫して結果と根拠に反映する", () => {
  const plan = {
    scope: "合成図書館の年間貸出数", unit: "冊/年", checks: [],
    methods: [{
      name: "館数から推定", description: "1館あたりの量を掛ける。",
      assumptions: [{ id: "libraries", label: "図書館数", unit: "館", kind: "assumed", low: 2, base: 3, high: 5, note: "館数の仮定",
        lookup: { metric: "開館中の図書館数", geography: "仮想市", period: "2025年" } },
      { id: "rate", label: "1館の貸出冊数", unit: "冊/(館*年)", kind: "assumed", low: 1, base: 3, high: 4, note: "利用頻度の仮定" }],
      steps: [{ id: "loans", label: "年間総貸出冊数", unit: "冊/年", op: "multiply", inputs: ["libraries", "rate"] }],
    }],
  };
  const state = { initialPlan: plan, drafts: new Map(), sources: new Map() };
  setBasePlan(state, plan);
  assert.equal(state.result.methods[0].value, 9);
  const input = { methodIndex: 0, assumptionId: "libraries" };
  adoptObservation(state, [input], { value: 5 });
  assert.equal(state.result.methods[0].value, 15);
  assert.deepEqual(evidenceCounts(state, 0), { observed: 1, learned: false, missing: 0 });

  applyComparison(state, { input: { id: "rate" }, report: { range: { low: 4, base: 5, high: 6 } } });
  assert.equal(state.result.methods[0].value, 25);
  const { result, learnedPlan } = state;
  assert.throws(() => saveDraft(state, 0, [{ low: "5", base: "", high: "5" }, { low: "1", base: "3", high: "4" }]));
  assert.equal(state.result, result);
  assert.equal(state.learnedPlan, learnedPlan);

  saveDraft(state, 0, [{ low: "5", base: "6", high: "7" }, { low: "1", base: "3", high: "4" }]);
  assert.equal(state.learnedPlan, undefined);
  assert.equal(state.comparison.stale, true);
  assert.equal(state.result.methods[0].value, 18);
  assert.deepEqual(evidenceCounts(state, 0), { observed: 0, learned: false, missing: 1 });
  resetMethod(state, 0);
  assert.equal(state.result.methods[0].value, 9);

  applyComparison(state, { input: { id: "rate" }, referenceRange: { low: 3, base: 4, high: 5 } });
  assert.equal(state.comparisonMode, "reference");
  assert.equal(state.result.methods[0].value, 12);
  setBasePlan(state, state.plan);
  assert.equal(state.comparisonMode, undefined);
  assert.equal(state.comparison.stale, undefined);
  assert.equal(state.result.methods[0].value, 9);
});
