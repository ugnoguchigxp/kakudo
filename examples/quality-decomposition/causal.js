((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const api = factory(common ? require("./data.js") : root.qualityData);
  if (common) module.exports = api;
  else root.qualityCausal = api;
})(globalThis, (data) => {
  "use strict";

  const { randomSource, binomial, clamp } = data;
  const nodes = {
    factory: { label: "工場", x: 0.09, y: 0.18 },
    difficulty: { label: "製品難易度", x: 0.09, y: 0.68 },
    equipment: { label: "製造設備", x: 0.30, y: 0.30 },
    volume: { label: "生産数量／負荷", x: 0.30, y: 0.72 },
    action: { label: "品質改善施策", x: 0.53, y: 0.29 },
    unstable: { label: "工程不安定", x: 0.75, y: 0.14 },
    outcome: { label: "不良発生", x: 0.91, y: 0.46 },
    inspection: { label: "重点検査", x: 0.75, y: 0.73 },
    shock: { label: "未記録の工程異常", x: 0.50, y: 0.92 },
  };
  const edges = [
    ["factory", "difficulty"], ["factory", "equipment"], ["factory", "volume"], ["difficulty", "equipment"],
    ["factory", "action"], ["factory", "outcome"], ["difficulty", "action"], ["difficulty", "outcome"],
    ["equipment", "action"], ["equipment", "outcome"], ["volume", "action"], ["volume", "outcome"],
    ["action", "unstable"], ["unstable", "outcome"], ["action", "outcome"],
    ["action", "inspection"], ["shock", "inspection"], ["shock", "outcome"],
  ];

  const binary = [0, 1];
  const shockProbability = 0.22;
  const inspect = [[0.03, 0.75], [0.75, 0.98]];
  const prob = (value, p) => value ? p : 1 - p;

  function study(rows, assumptions, initialSeed) {
    const strata = new Map();
    for (const row of rows) {
      if (!row.count) continue;
      const key = JSON.stringify([row.factory, row.product, row.line]);
      if (!strata.has(key)) strata.set(key, { n: 0, risk: 0, load: 0, difficulty: row.difficulty, equipment: row.equipment });
      const stratum = strata.get(key);
      stratum.n += row.count;
      stratum.risk += row.expectedRate * row.count;
      stratum.load += row.load * row.count;
    }
    const random = randomSource(initialSeed ^ 0x2E7212);
    const crude = [{ n: 0, d: 0 }, { n: 0, d: 0 }];
    const truth = [0, 0];
    const adjusted = { sum: 0, weight: 0 };
    const mediated = { sum: 0, weight: 0 };
    const selected = { sum: 0, weight: 0 };
    let total = 0, sampleTotal = 0, inspected = 0;

    const cells = () => [{ n: 0, d: 0 }, { n: 0, d: 0 }];
    function accumulate(result, arms, weight) {
      if (!arms[0].n || !arms[1].n) return;
      result.sum += weight * (arms[1].d / arms[1].n - arms[0].d / arms[0].n);
      result.weight += weight;
    }

    for (const { n, risk, load, difficulty, equipment } of strata.values()) {
      const baseRisk = risk / n;
      const pressure = load / n;
      const propensity = clamp(0.07 + 0.52 * baseRisk / 0.06 + 0.10 * pressure
        + 0.045 * difficulty + 0.07 * (equipment - 0.8), 0.06, 0.92);
      const baseOutcome = 0.004 + 0.76 * baseRisk + 0.007 * pressure;
      const sampleN = Math.max(420, n);
      const treated = binomial(sampleN, propensity, random);
      const arms = cells();
      const selection = cells();
      const mediator = [cells(), cells()];
      total += n;
      sampleTotal += sampleN;

      for (const action of binary) {
        const armN = action ? treated : sampleN - treated;
        const shocks = binomial(armN, shockProbability, random);
        const unstableProbability = clamp(0.54 + 0.12 * pressure - action * assumptions.stabilityGain / 100, 0, 1);
        for (const shock of binary) {
          const shockN = shock ? shocks : armN - shocks;
          const unstableN = binomial(shockN, unstableProbability, random);
          for (const unstable of binary) {
            const cellN = unstable ? unstableN : shockN - unstableN;
            const outcome = clamp(baseOutcome + shock * assumptions.shockEffect / 100
              + unstable * assumptions.unstableEffect / 100 - action * assumptions.directEffect / 100, 0, 1);
            truth[action] += n * prob(shock, shockProbability) * prob(unstable, unstableProbability) * outcome;
            const checkN = binomial(cellN, inspect[action][shock], random);
            const checkD = binomial(checkN, outcome, random);
            const defects = checkD + binomial(cellN - checkN, outcome, random);
            inspected += checkN;
            arms[action].n += cellN;
            arms[action].d += defects;
            selection[action].n += checkN;
            selection[action].d += checkD;
            mediator[unstable][action].n += cellN;
            mediator[unstable][action].d += defects;
          }
        }
        crude[action].n += n / sampleN * arms[action].n;
        crude[action].d += n / sampleN * arms[action].d;
      }

      accumulate(adjusted, arms, n);
      accumulate(selected, selection, n);
      for (const armsAtState of mediator) {
        const weight = n * (armsAtState[0].n + armsAtState[1].n) / sampleN;
        accumulate(mediated, armsAtState, weight);
      }
    }

    const result = ({ sum, weight }) => ({ estimate: weight ? sum / weight : null, coverage: total ? weight / total : 0 });
    return {
      sampleTotal, inspected, strata: strata.size,
      trueRates: truth.map((expected) => total ? expected / total : null),
      truth: total ? (truth[1] - truth[0]) / total : null,
      crude: crude.every(({ n }) => n > 0) ? crude[1].d / crude[1].n - crude[0].d / crude[0].n : null,
      adjusted: result(adjusted), mediated: result(mediated), selected: result(selected),
    };
  }

  return { nodes, edges, study };
});
