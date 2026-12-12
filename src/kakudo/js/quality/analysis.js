((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((root.Kakudo ??= {}).quality ??= {}).analysis = api;
})(globalThis, () => {
  "use strict";

  const empty = () => ({ n: 0, d: 0, zero: 0, excluded: 0, excludedUnits: 0, unknownCounts: 0, unlabeled: 0 });
  const rate = ({ n, d }) => n > 0 ? d / n : null;

  function addRow(group, row, unlabeled) {
    const validCount = Number.isSafeInteger(row.count) && row.count >= 0;
    if (!validCount || !Number.isSafeInteger(row.defects) || row.defects < 0 || row.defects > row.count) {
      group.excluded += 1;
      if (validCount) group.excludedUnits += row.count;
      else group.unknownCounts += 1;
      return;
    }
    group.n += row.count;
    group.d += row.defects;
    if (row.count === 0) group.zero += 1;
    if (unlabeled && row.count > 0) group.unlabeled += 1;
  }

  function aggregate(rows, dimensions = []) {
    const total = empty();
    const groups = new Map();
    for (const row of rows) {
      const values = dimensions.map((dimension) => row[dimension] ?? null);
      const key = JSON.stringify(values);
      const unlabeled = values.some((value) => value === null || value === "");
      if (!groups.has(key)) groups.set(key, { values, ...empty() });
      addRow(groups.get(key), row, unlabeled);
      addRow(total, row, unlabeled);
    }
    return { total, groups };
  }

  function compare(beforeRows, afterRows, dimensions) {
    const before = aggregate(beforeRows, dimensions);
    const after = aggregate(afterRows, dimensions);
    const groups = [];
    for (const key of new Set([...before.groups.keys(), ...after.groups.keys()])) {
      const left = before.groups.get(key);
      const right = after.groups.get(key);
      const a = left ?? empty();
      const b = right ?? empty();
      groups.push({
        key, values: (left ?? right).values, a, b, r0: rate(a), r1: rate(b),
        w0: before.total.n ? a.n / before.total.n : 0,
        w1: after.total.n ? b.n / after.total.n : 0,
      });
    }
    return { a: before.total, b: after.total, groups };
  }

  function direction(a, b) {
    if (!a.n || !b.n) return null;
    const difference = BigInt(b.d) * BigInt(a.n) - BigInt(a.d) * BigInt(b.n);
    return difference > 0n ? 1 : difference < 0n ? -1 : 0;
  }

  function reversal(comparison) {
    const overall = direction(comparison.a, comparison.b);
    const directions = { lower: 0, higher: 0, tied: 0, unsupported: 0 };
    for (const { a, b } of comparison.groups) {
      if (!a.n && !b.n && !a.excluded && !b.excluded) continue;
      const sign = direction(a, b);
      if (sign === null || a.unlabeled || b.unlabeled) directions.unsupported += 1;
      else if (sign === 1) directions.higher += 1;
      else if (sign === -1) directions.lower += 1;
      else directions.tied += 1;
    }
    const opposite = overall === 1 ? directions.lower : overall === -1 ? directions.higher : 0;
    const population = Object.values(directions).reduce((a, b) => a + b, 0);
    const incomplete = Boolean(comparison.a.excluded || comparison.b.excluded || directions.unsupported);
    let kind = "none";
    if (overall === null || population < 2) kind = "unavailable";
    else if (opposite === population && !incomplete) kind = "strict";
    else if (opposite > 0) kind = "partial";
    return { kind, overall, opposite, incomplete, ...directions };
  }

  function scan(before, after) {
    const axes = ["factory", "product", "line"];
    const findings = axes.map((axis) => ({ axis, parent: [], ...reversal(compare(before, after, [axis])) }));
    for (const parent of ["factory", "product"]) {
      const values = new Set([...before, ...after].map((row) => row[parent]));
      for (const value of values) {
        const a = before.filter((row) => row[parent] === value);
        const b = after.filter((row) => row[parent] === value);
        for (const axis of axes.filter((name) => name !== parent)) {
          const finding = reversal(compare(a, b, [axis]));
          if (finding.opposite) findings.push({ axis, parent: [parent, value], ...finding });
        }
      }
    }
    return findings;
  }

  function kitagawa(comparison) {
    const before = rate(comparison.a);
    const after = rate(comparison.b);
    if (before === null || after === null) return null;
    const contributions = comparison.groups.map((group) => {
      // A cell that was absent on one side contributes its entire difference to mix.
      const r0 = group.r0 ?? group.r1 ?? 0;
      const r1 = group.r1 ?? group.r0 ?? 0;
      return { ...group, midpoint: (r0 + r1) / 2, unsupported: (group.r0 === null) !== (group.r1 === null),
        rateEffect: (group.w0 + group.w1) / 2 * (r1 - r0),
        mixEffect: (group.w1 - group.w0) * (r0 + r1) / 2 };
    });
    const rateEffect = contributions.reduce((sum, group) => sum + group.rateEffect, 0);
    const mixEffect = contributions.reduce((sum, group) => sum + group.mixEffect, 0);
    const delta = after - before;
    const residual = delta - rateEffect - mixEffect;
    if (Math.abs(residual) > 1e-12) throw new Error("Kitagawa contributions do not reconcile");
    return { before, after, contributions, delta, rateEffect, mixEffect, residual };
  }

  function allocateJointMix(decomposition) {
    function byOrdering(axis) {
      const margins = new Map();
      for (const { values, w0, w1 } of decomposition.contributions) {
        const key = values[axis];
        const margin = margins.get(key) ?? [0, 0];
        margin[0] += w0;
        margin[1] += w1;
        margins.set(key, margin);
      }
      function value(marginPeriod, conditionalPeriod) {
        let result = 0;
        for (const { values, midpoint, w0, w1 } of decomposition.contributions) {
          const [m0, m1] = margins.get(values[axis]);
          const conditional = conditionalPeriod === 0 && m0 ? w0 / m0
            : conditionalPeriod === 1 && m1 ? w1 / m1
              : m0 ? w0 / m0 : m1 ? w1 / m1 : 0;
          result += (marginPeriod === 0 ? m0 : m1) * conditional * midpoint;
        }
        return result;
      }
      const v00 = value(0, 0), v10 = value(1, 0), v01 = value(0, 1), v11 = value(1, 1);
      return { marginal: ((v10 - v00) + (v11 - v01)) / 2, conditional: ((v01 - v00) + (v11 - v10)) / 2 };
    }
    const factoryFirst = byOrdering(0);
    const productFirst = byOrdering(1);
    const factory = (factoryFirst.marginal + productFirst.conditional) / 2;
    const product = (factoryFirst.conditional + productFirst.marginal) / 2;
    if (Math.abs(factory + product - decomposition.mixEffect) > 1e-12) {
      throw new Error("Joint mix contributions do not reconcile");
    }
    return { factory, product };
  }

  function standardize(comparison, reference, commonOnly = false) {
    const { a, b, groups } = comparison;
    const refN = reference === "before" ? a.n : reference === "after" ? b.n : a.n + b.n;
    const sums = [0, 0];
    const weights = [0, 0];
    const missing = [[], []];
    let commonWeight = 0;
    let usedWeight = 0;
    for (const group of groups) {
      const quantity = reference === "before" ? group.a.n : reference === "after" ? group.b.n : group.a.n + group.b.n;
      if (!quantity) continue;
      const weight = quantity / refN;
      const both = group.r0 !== null && group.r1 !== null;
      if (both) commonWeight += weight;
      if (commonOnly && !both) continue;
      usedWeight += weight;
      for (const [side, value] of [group.r0, group.r1].entries()) {
        if (value === null) missing[side].push(group.values);
        else {
          sums[side] += weight * value;
          weights[side] += weight;
        }
      }
    }
    const [before, after] = sums.map((sum, side) => !usedWeight || missing[side].length ? null : sum / usedWeight);
    return { before, after, delta: before === null || after === null ? null : after - before,
      coverage: weights, commonWeight, missing, available: Boolean(refN) };
  }

  function wilson({ n, d }) {
    if (!n) return null;
    const p = d / n;
    const z = 1.959963984540054;
    const denominator = 1 + z * z / n;
    const center = (p + z * z / (2 * n)) / denominator;
    const halfWidth = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator;
    return { low: Math.max(0, center - halfWidth), high: Math.min(1, center + halfWidth),
      small: n < 200 || d < 5 || n - d < 5 };
  }

  return { aggregate, compare, rate, direction, reversal, scan, kitagawa, allocateJointMix, standardize, wilson };
});
