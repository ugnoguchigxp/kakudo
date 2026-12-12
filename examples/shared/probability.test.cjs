"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const probability = require("../../src/kakudo/js/statistics/probability.js");

// Reference copies of the implementations that previously lived in the
// cloud-sizing and tolerance engines, used to prove equivalence.
function referenceErf(x) { const s = x < 0 ? -1 : 1; x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); return s * (1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)); }
function referenceNormal(rng) { let spare = null; return function () { if (spare !== null) { const v = spare; spare = null; return v; } let u = 0, v = 0, s = 0; do { u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0); const m = Math.sqrt(-2 * Math.log(s) / s); spare = v * m; return u * m; }; }

test("erfとnormalCdfは旧エンジン実装と一致する", () => {
  for (const x of [-2, -1, -0.5, 0, 0.5, 1, 2.5]) {
    assert.equal(probability.erf(x), referenceErf(x));
  }
  assert.equal(probability.normalCdf(0), 0.5 * (1 + referenceErf(0)));
  assert.ok(Math.abs(probability.normalCdf(1) - 0.841344746) < 1e-6);
  assert.equal(probability.normalCdf(5, 5, 0), 1);
  assert.equal(probability.normalCdf(4, 5, 0), 0);
});

test("makeNormalは旧エンジンと同じ乱数列を返す", () => {
  const shared = probability.makeNormal(probability.randomGenerator(42));
  const reference = referenceNormal(probability.randomGenerator(42));
  for (let i = 0; i < 20; i++) assert.equal(shared(), reference());
});

test("線形合同法で倉庫シナリオの端点を含むシードの乱数列を再現する", () => {
  for (const seed of [0, 20261207, 4294967295]) {
    let state = seed;
    const random = probability.linearCongruentialGenerator(seed);
    for (let index = 0; index < 100; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      assert.equal(random(), state / 4294967296);
    }
  }
});
