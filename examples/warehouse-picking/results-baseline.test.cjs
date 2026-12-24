"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extra, main, recorded } = require("./results-baseline.cjs");

test("計算結果が記録したハッシュと一致する（種2個分。全部は results-baseline.cjs --check）", () => {
  const expected = recorded();
  const seeds = expected.seeds.slice(0, 2);
  assert.deepEqual(main(seeds), Object.fromEntries(Object.entries(expected.main).map(([name, hashes]) => [name, hashes.slice(0, 2)])));
});

test("台数、補充台の開始、誤った入力の結果が記録と一致する", () => {
  assert.deepEqual(extra(), recorded().extra);
});
