(() => {
  "use strict";

  function cheapest(costs) {
    return costs.reduce((best, cost, index) => cost < costs[best] ? index : best, 0);
  }

  // Rows are mutually exclusive states and columns are the same eligible actions.
  // Unit weights preserve the original arithmetic for equally weighted effort trials.
  function prepare(costs, weights = costs.map(() => 1)) {
    const totals = costs[0].map(() => 0);
    let mass = 0;
    let perfect = 0;
    costs.forEach((row, state) => {
      const weight = weights[state];
      mass += weight;
      perfect += weight * Math.min(...row);
      row.forEach((cost, action) => { totals[action] += weight * cost; });
    });
    const expectedCosts = totals.map(total => total / mass);
    const action = cheapest(expectedCosts);
    const currentCost = expectedCosts[action];
    const perfectCost = perfect / mass;
    return { costs, weights, mass, expectedCosts, action, currentCost, perfectCost,
      evpi: Math.max(0, currentCost - perfectCost) };
  }

  // Each likelihood row gives P(outcome | state). Compare weighted losses within
  // each outcome before averaging, including outcomes with zero probability.
  function evaluate(problem, likelihoods) {
    const outcomes = likelihoods[0].map(() => ({ mass: 0, totals: problem.expectedCosts.map(() => 0) }));
    problem.costs.forEach((row, state) => {
      outcomes.forEach((outcome, index) => {
        const weight = problem.weights[state] * likelihoods[state][index];
        outcome.mass += weight;
        row.forEach((cost, action) => { outcome.totals[action] += weight * cost; });
      });
    });
    const branches = outcomes.map(({ mass, totals }) => {
      const action = cheapest(totals);
      return { mass, probability: mass / problem.mass, action, weightedCost: totals[action],
        cost: mass > 0 ? totals[action] / mass : null };
    });
    const afterCost = branches.reduce((total, branch) => total + branch.weightedCost, 0) / problem.mass;
    return { branches, afterCost, evsi: Math.max(0, problem.currentCost - afterCost) };
  }

  function posterior(weights, likelihood) {
    const joint = weights.map((weight, index) => weight * likelihood[index]);
    const mass = joint.reduce((total, value) => total + value, 0);
    return mass > 0 ? joint.map(value => value / mass) : null;
  }

  const api = { prepare, evaluate, posterior };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).informationValue ??= {}).value = api;
})();
