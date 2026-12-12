(function (information, probability) {
  "use strict";

  const { sum } = probability;
  // Bound synchronous work even when a plan has many studies or outcomes.
  const MAX_WEIGHTED_BRANCHES = 2_000_000;

  function limitDifference(left, right) {
    const delta = left - right;
    const rounding = 16 * Number.EPSILON * Math.max(left, right);
    return Number.isFinite(delta) && Math.abs(delta) <= rounding ? 0 : delta;
  }

  function studyLimit(plan, study, elapsedDays, spent) {
    if (plan.deadlineDays !== null && limitDifference(elapsedDays + study.days, plan.deadlineDays) > 0) {
      return { status: "late", issue: "判断期限に間に合わない" };
    }
    if (plan.budget != null && limitDifference(spent + study.cost, plan.budget) > 0) {
      return { status: "overBudget", issue: "調査予算を超える" };
    }
    return null;
  }

  function maximumCount(amounts, used, limit) {
    if (limit == null) return amounts.length;
    let count = 0;
    for (const amount of amounts.sort((left, right) => left - right)) {
      used += amount;
      if (limitDifference(used, limit) > 0) break;
      count++;
    }
    return count;
  }

  function searchScope(plan, problem, available, elapsedDays, spent) {
    const groups = new Map();
    for (const { study, group } of available) {
      const limits = groups.get(group) ?? { cost: Infinity, days: Infinity, outcomes: 0 };
      limits.cost = Math.min(limits.cost, study.cost);
      limits.days = Math.min(limits.days, study.days);
      limits.outcomes += study.outcomes.length;
      groups.set(group, limits);
    }
    const limits = [...groups.values()];
    const possible = Math.min(
      maximumCount(limits.map(item => item.cost), spent, plan.budget),
      maximumCount(limits.map(item => item.days), elapsedDays, plan.deadlineDays),
    );
    const outcomes = limits.map(item => item.outcomes).sort((left, right) => left - right);
    const workPerResult = problem.weights.length * (problem.expectedCosts.length + 1);
    let width = sum(outcomes);
    let frontier = 1;
    let work = 0;
    let depth = 0;
    while (depth < possible) {
      frontier *= width;
      work += frontier * workPerResult;
      if (depth > 0 && work > MAX_WEIGHTED_BRANCHES) break;
      width -= outcomes[depth++];
    }
    return { depth, exhaustive: depth === possible };
  }

  function decision(action, total) {
    return { kind: "decision", action, total, lowerBound: total, stopCost: total, researchCost: 0 };
  }

  function isUninformative(weights, likelihoods) {
    const reference = likelihoods[weights.findIndex(weight => weight > 0)];
    return !reference || likelihoods.every((row, state) =>
      weights[state] === 0 || row.every((value, outcome) => value === reference[outcome]));
  }

  function certify(best, otherLowerBound) {
    if (limitDifference(best.total, otherLowerBound) <= 0) return best;
    // The upper bound comes from the best feasible policy found so far.
    const { total, lowerBound, stopCost, researchCost } = best;
    return { kind: "uncertain", total, lowerBound: Math.min(lowerBound, otherLowerBound), stopCost, researchCost };
  }

  function createPolicySearch(plan, problem, candidates, elapsedDays, spent) {
    const options = candidates.map((candidate, index) => ({ ...candidate, index, group: candidate.study.group.trim() }));
    const informative = options.filter(({ likelihoods }) => !isUninformative(problem.weights, likelihoods));
    const available = informative.filter(({ study }) => !studyLimit(plan, study, elapsedDays, spent));
    const scope = searchScope(plan, problem, available, elapsedDays, spent);
    const cache = new Map();
    const starts = new Map();
    const now = decision(problem.action, problem.currentCost);
    const start = { problem, candidates: available, elapsedDays, spent, depth: scope.depth, path: [] };

    function best(state, cache) {
      const { problem, candidates, depth, path } = state;
      let bestRoute = decision(problem.action, problem.currentCost);
      if (!candidates.length) return bestRoute;

      // Given the underlying state, likelihoods multiply in any order. The
      // simulated time, cost and remaining sources also depend only on this set.
      const key = [...path].sort(([left], [right]) => left - right).map(pair => pair.join(":")).join(",");
      const cached = cache.get(key);
      if (cached) return cached;
      let otherLowerBound = Infinity;
      for (const option of candidates) {
        const { study } = option;
        // Perfect knowledge is a lower bound on future selection cost.
        const lowerBound = study.cost + study.waitCost + problem.perfectCost;
        if (depth === 0 || limitDifference(bestRoute.total, lowerBound) <= 0) {
          otherLowerBound = Math.min(otherLowerBound, lowerBound);
          continue;
        }
        const route = investigate(state, option, cache);
        if (limitDifference(bestRoute.total, route.total) > 0) {
          otherLowerBound = Math.min(otherLowerBound, bestRoute.lowerBound);
          bestRoute = route;
        } else {
          otherLowerBound = Math.min(otherLowerBound, route.lowerBound);
        }
      }
      const policy = certify(bestRoute, otherLowerBound);
      cache.set(key, policy);
      return policy;
    }

    function investigate(state, option, cache, duration = option.study.days) {
      const { problem, candidates, elapsedDays, spent, depth, path } = state;
      const { study, likelihoods, group, index } = option;
      const time = elapsedDays + duration;
      const cost = spent + study.cost;
      const remaining = candidates.filter(candidate => candidate.group !== group && !studyLimit(plan, candidate.study, time, cost));
      const { branches: outcomes } = information.evaluate(problem, likelihoods);
      const branches = outcomes.map(({ probability, action, cost: stopCost }, result) => {
        const outcome = study.outcomes[result];
        if (probability === 0) return { outcome, probability, next: null };
        if (!remaining.length) return { outcome, probability, next: decision(action, stopCost) };
        const weights = information.posterior(problem.weights, likelihoods.map(row => row[result]));
        const supportChanged = weights.some((weight, index) => weight === 0 && problem.weights[index] > 0);
        const candidates = supportChanged
          ? remaining.filter(candidate => !isUninformative(weights, candidate.likelihoods)) : remaining;
        const next = best({
          problem: information.prepare(problem.costs, weights), candidates,
          elapsedDays: time, spent: cost,
          depth: depth - 1, path: [...path, [index, result]],
        }, cache);
        return { outcome, probability, next };
      });
      const immediate = study.cost + study.waitCost;
      const total = immediate + sum(branches.map(branch => branch.probability * (branch.next?.total ?? 0)));
      const lowerBound = Math.min(total, immediate + sum(branches.map(branch => branch.probability * (branch.next?.lowerBound ?? 0))));
      const researchCost = immediate + sum(branches.map(branch => branch.probability * (branch.next?.researchCost ?? 0)));
      return { kind: "study", study, branches, total, lowerBound, stopCost: problem.currentCost, researchCost };
    }

    function planned(option) {
      if (!starts.has(option.index)) starts.set(option.index, investigate(start, option, cache));
      return starts.get(option.index);
    }

    return {
      ...scope,
      uninformativeCount: options.length - informative.length,
      ranked() {
        const routes = [now, ...available.map(planned)]
          .sort((left, right) => limitDifference(left.total, right.total));
        const [bestRoute, ...others] = routes;
        const otherLowerBound = others.reduce((lowest, route) => Math.min(lowest, route.lowerBound), Infinity);
        return { alternatives: routes.filter(route => Number.isFinite(route.total)), policy: certify(bestRoute, otherLowerBound) };
      },
      forecast(studyId, duration, replan = false) {
        const option = options.find(({ study }) => study.id === studyId);
        if (!option) return null;
        const actualDays = duration ?? option.study.days;
        if (available.includes(option) && actualDays === option.study.days && (!replan || scope.exhaustive)) return planned(option);
        const time = elapsedDays + actualDays;
        const cost = spent + option.study.cost;
        const remaining = informative.filter(candidate => candidate.group !== option.group && !studyLimit(plan, candidate.study, time, cost));
        const { depth } = searchScope(plan, problem, remaining, time, cost);
        return investigate({ ...start, candidates: remaining, depth: depth + 1 }, option, new Map(), actualDays);
      },
    };
  }

  const api = { limitDifference, studyLimit, isUninformative, createPolicySearch };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).informationValue ??= {}).policy = api;
})(
  typeof module === "object" && module.exports ? require("./value.js") : globalThis.Kakudo.informationValue.value,
  typeof module === "object" && module.exports ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability,
);
