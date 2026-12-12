"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const data = require("./data.js");
const analysis = require("../../src/kakudo/js/quality/analysis.js");
const causal = require("./causal.js");

const close = (actual, expected, tolerance = 1e-12) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
const count = (factory, n, d, product = "P") => ({ factory, count: n, defects: d, product });
const before = [count("A", 900, 18), count("B", 100, 12)];
const after = [count("A", 100, 1), count("B", 900, 90)];

test("seeded monthly production rolls up to identical totals on every axis", () => {
  const dataset = data.generate();
  assert.equal(data.months.length, 24);
  assert.equal(dataset.factories.length, 6);
  assert.equal(dataset.products.length, 10);
  assert.deepEqual(dataset, data.generate());
  assert.notDeepEqual(dataset.rows, data.generate({ initialSeed: data.seed + 1 }).rows);
  assert.ok(dataset.rows.every((row) => Number.isInteger(row.count) && row.defects >= 0 && row.defects <= row.count));
  assert.ok(dataset.rows.every((row) => row.product !== "P10" || row.month >= 16));
  for (const [start, end] of [[0, 11], [12, 23], [0, 23]]) {
    const rows = data.periodRows(dataset.rows, [start, end]);
    const n = rows.reduce((sum, value) => sum + value.count, 0);
    const d = rows.reduce((sum, value) => sum + value.defects, 0);
    for (const axes of [["month"], ["factory"], ["product"], ["line"], ["factory", "product", "line"]]) {
      const { total, groups } = analysis.aggregate(rows, axes);
      assert.equal(total.n, n);
      assert.equal(total.d, d);
      assert.equal([...groups.values()].reduce((sum, group) => sum + group.n, 0), n);
      assert.equal([...groups.values()].reduce((sum, group) => sum + group.d, 0), d);
    }
  }
});

test("Kitagawa effects reconcile by cell and for every preset and aggregation axis", () => {
  const comparison = analysis.compare(before, after, ["factory"]);
  const result = analysis.kitagawa(comparison);
  close(result.before, .030);
  close(result.after, .091);
  close(result.rateEffect, -.015);
  close(result.mixEffect, .076);
  close(result.delta, .061);
  for (const model of ["simple", "network"]) {
    for (const preset of Object.keys(data.presets)) {
      const { rows } = data.generate({ model, preset });
      for (const axes of [["factory"], ["product"], ["line"], ["factory", "product"]]) {
        const periods = data.periods.annual;
        const comparison = analysis.compare(data.periodRows(rows, periods.before), data.periodRows(rows, periods.after), axes);
        const decomposition = analysis.kitagawa(comparison);
        close(decomposition.rateEffect + decomposition.mixEffect, analysis.rate(comparison.b) - analysis.rate(comparison.a));
        for (const group of decomposition.contributions) {
          close(group.rateEffect + group.mixEffect, (group.r1 ?? 0) * group.w1 - (group.r0 ?? 0) * group.w0);
        }
        if (axes.length === 2) {
          const joint = analysis.allocateJointMix(decomposition);
          close(joint.factory + joint.product, decomposition.mixEffect);
        }
      }
    }
  }
});

test("fixed positive weights cannot reverse a unanimous improvement", () => {
  const random = data.randomSource(7);
  for (let sample = 0; sample < 250; sample += 1) {
    const a = [], b = [];
    for (let i = 0; i < 6; i += 1) {
      const n = 2 + Math.floor(random() * 2000);
      const defects = 1 + Math.floor(random() * n);
      a.push(count(String(i), n, defects));
      b.push(count(String(i), 3 * n, 3 * defects - 1 - Math.floor(random() * 3 * defects * .95)));
    }
    const comparison = analysis.compare(a, b, ["factory"]);
    assert.equal(analysis.reversal(comparison).lower, 6);
    assert.equal(analysis.direction(comparison.a, comparison.b), -1);
    close(analysis.kitagawa(comparison).mixEffect, 0);
  }
});

test("Shapley mix allocation is symmetric to axis order, including newly introduced products", () => {
  const { rows } = data.generate();
  const { before: earlier, after: later } = data.periods.annual;
  const [a, b] = [data.periodRows(rows, earlier), data.periodRows(rows, later)];
  const fp = analysis.allocateJointMix(analysis.kitagawa(analysis.compare(a, b, ["factory", "product"])));
  const pf = analysis.allocateJointMix(analysis.kitagawa(analysis.compare(a, b, ["product", "factory"])));
  close(fp.factory, pf.product);
  close(fp.product, pf.factory);
});

test("both models distinguish strict temporal reversals, a factory hotspot, and the product-mix rank reversal", () => {
  const { before: earlier, after: later } = data.periods.annual;
  for (const model of ["simple", "network"]) {
    for (const [preset, overall, kind] of [["improve", 1, "strict"], ["worsen", -1, "strict"], ["hotspot", -1, "partial"]]) {
      const { rows } = data.generate({ model, preset });
      const [a, b] = [data.periodRows(rows, earlier), data.periodRows(rows, later)];
      const comparison = analysis.compare(a, b, ["factory"]);
      const result = analysis.reversal(comparison);
      assert.equal(result.kind, kind);
      assert.equal(result.overall, overall);
      assert.ok(analysis.scan(a, b).some((finding) => finding.axis === "factory" && finding.kind === kind));
      if (preset === "hotspot") {
        assert.equal(result.higher, 1);
        const hotspot = comparison.groups.find(({ values }) => values[0] === "F06");
        assert.ok(hotspot.r1 / hotspot.r0 > 1.7);
      }
    }
    const rows = data.periodRows(data.generate({ model, preset: "ranking" }).rows, later);
    const pair = analysis.compare(rows.filter(({ factory }) => factory === "F01"),
      rows.filter(({ factory }) => factory === "F06"), ["product"]);
    assert.equal(analysis.reversal(pair).kind, "strict");
    assert.ok(analysis.rate(pair.a) > analysis.rate(pair.b));
    const standardized = analysis.standardize(pair, "pooled");
    assert.ok(standardized.before < standardized.after);
  }
});

test("new, closed, zero, missing and invalid records do not create a strict reversal", () => {
  const a = [...before, count("closed", 100, 1), count("zero", 0, 0), count("missingQty", undefined, 4)];
  const b = [...after, count("new", 200, 30), count("zero", 0, 0), count("missingDefects", 40, null),
    count("invalid", 40, 41), count(null, 10, 0)];
  const comparison = analysis.compare(a, b, ["factory"]);
  assert.equal(comparison.a.unknownCounts, 1);
  assert.equal(comparison.b.excludedUnits, 80);
  assert.equal(comparison.b.unlabeled, 1);
  assert.equal(comparison.b.zero, 1);
  assert.equal(comparison.a.n, 1100);
  assert.equal(comparison.b.n, 1210);
  assert.equal(comparison.b.d, 121);
  const finding = analysis.reversal(comparison);
  assert.equal(finding.kind, "partial");
  assert.equal(finding.opposite, 2);
  assert.equal(finding.unsupported, 6);
  const result = analysis.kitagawa(comparison);
  const opened = result.contributions.find(({ values }) => values[0] === "new");
  const closed = result.contributions.find(({ values }) => values[0] === "closed");
  assert.ok(opened.unsupported && closed.unsupported);
  close(opened.rateEffect, 0);
  close(closed.rateEffect, 0);
  close(opened.mixEffect, 30 / 1210);
  close(closed.mixEffect, -1 / 1100);
  close(result.rateEffect + result.mixEffect, result.delta);
  const empty = analysis.compare([count("zero", 0, 0)], b, ["factory"]);
  assert.equal(analysis.rate(empty.a), null);
  assert.equal(analysis.reversal(empty).kind, "unavailable");
  assert.equal(analysis.kitagawa(empty), null);
});

test("ties count as partial and standardization uses the selected reference weights", () => {
  const a = [...before, count("C", 100, 3)];
  const b = [...after, count("C", 200, 6)];
  assert.equal(analysis.reversal(analysis.compare(a, b, ["factory"])).kind, "partial");
  const comparison = analysis.compare(before, after, ["factory"]);
  const referenceBefore = analysis.standardize(comparison, "before");
  const referenceAfter = analysis.standardize(comparison, "after");
  const pooled = analysis.standardize(comparison, "pooled");
  close(referenceBefore.before, .030);
  close(referenceBefore.after, .019);
  close(referenceAfter.before, .110);
  close(referenceAfter.after, .091);
  close(pooled.before, .070);
  close(pooled.after, .055);
});

test("standardization reports missing support and uses common support only when requested", () => {
  const comparison = analysis.compare([count("A", 100, 2), count("closed", 100, 6)],
    [count("A", 200, 2), count("new", 100, 10)], ["factory"]);
  const warning = analysis.standardize(comparison, "pooled");
  assert.deepEqual(warning.missing, [[["new"]], [["closed"]]]);
  assert.equal(warning.before, null);
  assert.equal(warning.after, null);
  close(warning.coverage[0], .8);
  const restricted = analysis.standardize(comparison, "pooled", true);
  close(restricted.before, .02);
  close(restricted.after, .01);
  close(restricted.commonWeight, .6);
  const noOverlap = analysis.compare([count("A", 2, 1)], [count("B", 2, 0)], ["factory"]);
  assert.equal(analysis.standardize(noOverlap, "before", true).before, null);
});

test("zero observed defects in a small sample still have a nonzero upper confidence limit", () => {
  assert.equal(analysis.wilson({ n: 0, d: 0 }), null);
  const small = analysis.wilson({ n: 5, d: 0 });
  assert.equal(small.small, true);
  close(small.low, 0);
  close(small.high, .4344824648, 1e-9);
  assert.equal(analysis.wilson({ n: 10000, d: 200 }).small, false);
});

test("the synthetic intervention has known truth and conditioning changes the estimand", () => {
  const { rows, initialSeed } = data.generate();
  const sample = data.periodRows(rows, data.periods.annual.after);
  const estimate = causal.study(sample, data.defaults, initialSeed);
  close(estimate.truth, -.01195);
  assert.ok(estimate.crude > 0);
  close(estimate.adjusted.estimate, estimate.truth, .0015);
  close(estimate.adjusted.coverage, 1);
  assert.ok(Math.abs(estimate.mediated.estimate) < Math.abs(estimate.truth) / 2);
  assert.ok(estimate.selected.estimate < estimate.truth - .01);
  assert.deepEqual(estimate, causal.study(sample, data.defaults, initialSeed));
  const noEffect = causal.study(sample, { ...data.defaults, directEffect: 0, unstableEffect: 0 }, initialSeed);
  close(noEffect.truth, 0);
  assert.ok(noEffect.selected.estimate < -.01);
});
