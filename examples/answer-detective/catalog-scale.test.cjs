"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { evaluate } = require("../../src/kakudo/js/identification/engine.js");
const { fixtures, runBenchmarks } = require("../../benchmarks/answer-detective/run.cjs");
const { runRealBenchmarks } = require("../../benchmarks/answer-detective/real-run.cjs");

test("100件の合成候補を、0〜2件の保留と両方の接続状態で判定する", () => {
  const { candidates, counts, failures } = runBenchmarks();
  assert.equal(candidates, 100);
  for (const mode of ["offline", "searchEnabled"]) {
    assert.deepEqual([0, 1, 2].map((skipped) => {
      const { expectedConfirm, expectedHold } = counts[`${mode}/${skipped}`];
      return [expectedConfirm, expectedHold];
    }), [[100, 0], [542, 108], [1105, 745]]);
  }
  assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 8), null, 2));
});

test("候補の属性が欠けている回答は、すべての手掛かりとの一致に数えない", () => {
  const { attributes, candidates, measures } = fixtures.animals;
  const [target, ...others] = candidates;
  const incomplete = { ...target, facts: { ...target.facts } };
  delete incomplete.facts[attributes.at(-1).id];
  const history = attributes.map(({ id }) => ({ type: "answer", questionId: id, answer: target.facts[id] ? "yes" : "no" }));
  const snapshot = evaluate(attributes, [incomplete, ...others], history, measures, { searchContext: true, adaptive: true });
  assert.deepEqual(snapshot.compatible.map(({ candidate }) => candidate.id), [target.id]);
  assert.equal(snapshot.guess, null);
});

test("実在の人物・動物・道具・名所100件を、確認できる事実で判定する", () => {
  const { counts, failures } = runRealBenchmarks();
  const groupSizes = { historical: 20, singers: 20, animals: 25, places: 25, objects: 10 };
  for (const mode of ["offline", "searchEnabled"]) {
    for (const [group, size] of Object.entries(groupSizes)) {
      const full = counts[`${group}/${mode}/0`];
      assert.equal(full.played, size);
      assert.equal(full.confirmed, size);
      assert.ok(counts[`${group}/${mode}/1`].confirmed > 0);
      assert.ok(counts[`${group}/${mode}/2`].held > 0);
    }
  }
  assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 4), null, 2));
});
