((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const api = factory(common ? require("./sampling.js") : root.Kakudo.quality.sampling);
  if (common) module.exports = api;
  else ((root.Kakudo ??= {}).quality ??= {}).planning = api;
})(globalThis, (data) => {
  "use strict";

  const { apportion, clamp } = data;
  const ppm = 1_000_000;
  const rateTolerance = 1e-10;
  const key = (factory, product) => `${factory}:${product}`;

  function bandFor(plant, load) {
    return plant.bands?.findLast(({ min }) => load >= min) ?? { min: 0, start: 0, multiplier: 1 };
  }

  function effectiveRate(route, band, improvement = 0) {
    return Math.min(1, route.rate * band.multiplier) * (1 - improvement);
  }

  function monthPlan(dataset, month, assumptions, riskMode = "constant", {
    utilizationBands, costPerDifficulty = 45,
  } = {}) {
    if (riskMode === "utilization" && (!Array.isArray(utilizationBands) || utilizationBands[0]?.start !== 0 ||
        utilizationBands.some(({ start, factor }, i) =>
          !Number.isFinite(start) || start <= (utilizationBands[i - 1]?.start ?? -1) || start > 100 ||
          !Number.isFinite(factor) || factor <= 0))) {
      throw new RangeError("稼働率と品質の関係を0%から昇順に指定してください。");
    }
    const factories = dataset.factories.map((plant) => ({
      ...plant, limit: Math.floor(plant.capacity * assumptions.capacityScale / 100),
      investment: Math.round(plant.projectFactor * assumptions.projectCost),
    }));
    const factoryMap = new Map(factories.map((plant) => [plant.id, plant]));
    const products = dataset.products.filter(({ launch }) => launch <= month);
    const productMap = new Map(products.map((product) => [product.id, product]));
    const acrossLines = new Map();
    for (const row of dataset.rows) {
      if (row.month !== month) continue;
      const id = key(row.factory, row.product);
      if (!acrossLines.has(id)) acrossLines.set(id, { id, factory: row.factory, product: row.product,
        base: 0, expected: 0, rateSum: 0, lines: 0 });
      const route = acrossLines.get(id);
      route.base += row.count;
      route.expected += row.count * row.expectedRate;
      route.rateSum += row.expectedRate;
      route.lines += 1;
    }
    const routes = Array.from(acrossLines.values(), ({ id, factory, product, base, expected, rateSum, lines }) => {
      const plant = factoryMap.get(factory);
      const item = productMap.get(product);
      return { id, factory, product, base, rate: base ? expected / base : rateSum / lines,
        cost: Math.round((plant.cost + costPerDifficulty * item.difficulty) * assumptions.costScale / 100) };
    });
    const demand = new Map(products.map(({ id }) => [id, 0]));
    for (const route of routes) demand.set(route.product, demand.get(route.product) + route.base);
    for (const plant of factories) {
      plant.baselineLoad = routes.filter(({ factory }) => factory === plant.id).reduce((sum, { base }) => sum + base, 0);
      if (riskMode === "utilization") {
        const bands = utilizationBands.map(({ start, factor }) => ({ start, factor, min: Math.ceil(plant.limit * start / 100) }));
        const reference = bands.findLast(({ min }) => plant.baselineLoad >= min).factor;
        plant.bands = bands.map(({ start, min, factor }) => ({ start, min, multiplier: factor / reference }));
      }
    }
    const total = Array.from(demand.values()).reduce((sum, count) => sum + count, 0);
    const precision = products.filter((product) => product.precision).reduce((sum, product) => sum + demand.get(product.id), 0);
    return { factories, products, routes, demand, total, precision, assumptions, month, riskMode };
  }

  function shiftDemand(plan, changePP) {
    if (!changePP) return plan;
    const demand = new Map();
    const assigned = new Map();
    const share = plan.precision / plan.total;
    const precision = Math.round(plan.total * clamp(share + changePP / 100, 0, 1));
    for (const high of [false, true]) {
      const group = plan.products.filter(({ precision: difficult }) => difficult === high);
      const quantities = apportion(high ? precision : plan.total - precision, group.map(({ id }) => plan.demand.get(id)));
      for (const [index, { id }] of group.entries()) {
        const routes = plan.routes.filter(({ product }) => product === id);
        const split = apportion(quantities[index], routes.map(({ base }) => base));
        demand.set(id, quantities[index]);
        for (const [i, route] of routes.entries()) assigned.set(route.id, split[i]);
      }
    }
    return { ...plan, demand, precision, routes: plan.routes.map((route) => ({ ...route, base: assigned.get(route.id) })) };
  }

  const outboundLimit = (plan, route) => Math.floor(route.base * plan.assumptions.transferLimit / 100);

  function evaluate(plan, quantities = new Map(), projects = new Map()) {
    const factoryLoads = new Map(plan.factories.map(({ id }) => [id, 0]));
    const production = new Map(plan.products.map(({ id }) => [id, 0]));
    const routeIds = new Set(plan.routes.map(({ id }) => id));
    const errors = [];
    let expected = 0, avoided = 0, manufacture = 0, moved = 0, total = 0, investment = 0;
    for (const [id, count] of quantities) {
      if (!routeIds.has(id) || !Number.isSafeInteger(count) || count < 0) errors.push({ kind: "route", id });
    }
    for (const [id, cut] of projects) {
      const plant = plan.factories.find((item) => item.id === id);
      if (!plant || !Number.isFinite(cut) || cut < 0 || cut > 1) errors.push({ kind: "project", id });
      else investment += plant.investment;
    }
    for (const route of plan.routes) {
      const count = quantities.get(route.id) ?? route.base;
      if (route.base - count > outboundLimit(plan, route)) errors.push({ kind: "transfer", id: route.id });
      moved += Math.max(0, count - route.base);
      total += count;
      manufacture += count * route.cost;
      factoryLoads.set(route.factory, factoryLoads.get(route.factory) + count);
      production.set(route.product, production.get(route.product) + count);
    }
    const factoryRisk = new Map();
    for (const plant of plan.factories) {
      const { id, limit, baselineLoad } = plant;
      const load = factoryLoads.get(id);
      if (load > limit) errors.push({ kind: "capacity", id, excess: load - limit });
      const { start, multiplier } = bandFor(plant, load);
      factoryRisk.set(id, { load, utilization: limit ? load / limit : null, baselineUtilization: limit && baselineLoad !== undefined ? baselineLoad / limit : null,
        bandStart: start, multiplier, expected: 0 });
    }
    for (const route of plan.routes) {
      const count = quantities.get(route.id) ?? route.base;
      const band = factoryRisk.get(route.factory);
      const cut = projects.get(route.factory) ?? 0;
      const defects = count * effectiveRate(route, band, cut);
      expected += defects;
      avoided += count * effectiveRate(route, band) * cut;
      band.expected += defects;
    }
    for (const [id, demand] of plan.demand) {
      if (production.get(id) !== demand) errors.push({ kind: "demand", id });
    }
    if (investment > plan.assumptions.budget) errors.push({ kind: "budget" });
    const rate = total > 0 ? expected / total : null;
    const qualityMet = rate !== null && rate <= plan.assumptions.target / 100 + rateTolerance;
    const transfer = Math.round(plan.assumptions.transferCost) * moved;
    return { expected, avoided, rate, total, manufacture, moved, transfer, investment, cost: manufacture + transfer + investment,
      operational: errors.length === 0, qualityMet, feasible: errors.length === 0 && qualityMet, errors, factoryLoads, factoryRisk, production };
  }

  function routePair(plan, source, destination, product) {
    const from = plan.routes.find((route) => route.id === key(source, product));
    const to = plan.routes.find((route) => route.id === key(destination, product));
    return from && to && from.id !== to.id ? { from, to } : null;
  }

  function action(plan, { source, destination, product, transfer, improvement }) {
    const pair = routePair(plan, source, destination, product);
    const quantities = new Map();
    const projects = new Map(improvement > 0 ? [[destination, improvement / 100]] : []);
    const moved = pair ? Math.floor(pair.from.base * transfer / 100) : 0;
    if (pair) {
      quantities.set(pair.from.id, pair.from.base - moved);
      quantities.set(pair.to.id, pair.to.base + moved);
    }
    const metrics = evaluate(plan, quantities, projects);
    if (!pair && transfer > 0) {
      metrics.errors.push({ kind: "ineligible", id: destination });
      metrics.operational = metrics.feasible = false;
    }
    return { ...metrics, quantities, projects };
  }

  function appendInterval(ranges, from, to) {
    const previous = ranges.at(-1);
    if (previous && previous[1] + 1 === from) previous[1] = to;
    else ranges.push([from, to]);
  }

  function matchingIntervals(segments, passes) {
    const ranges = [];
    for (const [start, end] of segments) {
      const firstPasses = passes(start);
      if (firstPasses === passes(end)) {
        if (firstPasses) appendInterval(ranges, start, end);
        continue;
      }
      // Within a band, expected defects are linear in the number transferred.
      let low = start, high = end;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (passes(mid) === firstPasses) low = mid;
        else high = mid;
      }
      if (firstPasses) appendInterval(ranges, start, low);
      else appendInterval(ranges, high, end);
    }
    return ranges;
  }

  function transferBoundary(plan, source, destination, product, improvement, referenceRate) {
    const pair = routePair(plan, source, destination, product);
    if (!pair || !pair.from.base) return null;
    const { from, to } = pair;
    const projects = new Map(improvement > 0 ? [[destination, improvement / 100]] : []);
    const baseline = evaluate(plan, new Map(), projects);
    const fromPlant = plan.factories.find(({ id }) => id === source);
    const toPlant = plan.factories.find(({ id }) => id === destination);
    const fromLoad = baseline.factoryLoads.get(source);
    const toLoad = baseline.factoryLoads.get(destination);
    const min = Math.max(0, fromLoad - fromPlant.limit);
    const max = Math.min(outboundLimit(plan, from), toPlant.limit - toLoad);
    const blockedElsewhere = baseline.errors.some(({ kind, id }) => kind !== "capacity" || id !== source && id !== destination);
    const operational = min <= max && !blockedElsewhere ? [min, max] : null;
    const breaks = [
      ...(fromPlant.bands ?? []).slice(1).map(({ min }) => fromLoad - min + 1),
      ...(toPlant.bands ?? []).slice(1).map(({ min }) => min - toLoad),
    ];
    function segments(start, end) {
      const points = [...new Set([start, ...breaks.filter((n) => n > start && n <= end), end + 1])].sort((a, b) => a - b);
      return points.slice(0, -1).map((point, i) => [point, points[i + 1] - 1]);
    }
    const evaluations = new Map([[0, baseline]]);
    function at(units) {
      if (!evaluations.has(units)) {
        evaluations.set(units, evaluate(plan, new Map([[from.id, from.base - units], [to.id, to.base + units]]), projects));
      }
      return evaluations.get(units);
    }
    const feasibleSegments = operational ? segments(...operational) : [];
    const nonWorse = matchingIntervals(feasibleSegments, (units) => at(units).rate <= referenceRate + rateTolerance);
    const goal = matchingIntervals(feasibleSegments, (units) => at(units).feasible);
    const series = segments(0, from.base).map((segment) => segment.map((units) => [units / from.base, at(units).rate]));
    return { operational, nonWorse, goal, fromUnits: from.base, series };
  }

  function requiredQuality(plan, options) {
    const baseline = action(plan, { ...options, improvement: 0 });
    const eligible = plan.routes.filter(({ factory }) => factory === options.destination);
    const destUnits = eligible.reduce((sum, route) => sum + (baseline.quantities.get(route.id) ?? route.base), 0);
    const destDefects = baseline.factoryRisk.get(options.destination)?.expected ?? 0;
    const remaining = plan.assumptions.target / 100 * plan.total - (baseline.expected - destDefects);
    return {
      possible: remaining >= -1e-8,
      reduction: destDefects ? Math.max(0, 1 - remaining / destDefects) : null,
      maxRate: destUnits && remaining >= -1e-8 ? clamp(remaining / destUnits, 0, 1) : null,
      destUnits,
    };
  }

  function demandBoundary(plan, destination, improvement) {
    const familyTotals = [plan.total - plan.precision, plan.precision];
    if (familyTotals.includes(0)) return null;
    if (plan.riskMode === "utilization") {
      const [minimum, maximum] = demandChangeLimits(plan);
      const projects = new Map(improvement > 0 ? [[destination, improvement / 100]] : []);
      const accepted = [];
      const points = [];
      for (let change = minimum; change <= maximum; change++) {
        const shifted = shiftDemand(plan, change);
        const value = evaluate(shifted, new Map(), projects);
        points.push([shifted.precision / shifted.total, value.rate]);
        if (value.feasible) appendInterval(accepted, change, change);
      }
      const ranges = accepted.map((range) => range.map((change) => points[change - minimum][0]));
      return { points, ranges };
    }
    const rates = [0, 0];
    const plantWeights = new Map(plan.factories.map(({ id }) => [id, [0, 0]]));
    const high = new Set(plan.products.filter(({ precision }) => precision).map(({ id }) => id));
    for (const route of plan.routes) {
      const group = Number(high.has(route.product));
      const fraction = route.base / familyTotals[group];
      const drop = route.factory === destination ? improvement / 100 : 0;
      rates[group] += fraction * route.rate * (1 - drop);
      plantWeights.get(route.factory)[group] += fraction;
    }
    let lower = 0, upper = 1;
    function restrict(atZero, atOne, limit) {
      const slope = atOne - atZero;
      if (Math.abs(slope) < 1e-14) {
        if (atZero > limit) upper = -1;
      } else if (slope > 0) upper = Math.min(upper, (limit - atZero) / slope);
      else lower = Math.max(lower, (limit - atZero) / slope);
    }
    restrict(rates[0], rates[1], plan.assumptions.target / 100);
    for (const { id, limit } of plan.factories) {
      restrict(...plantWeights.get(id), limit / plan.total);
    }
    const destinationPlant = plan.factories.find(({ id }) => id === destination);
    const funded = !improvement || destinationPlant.investment <= plan.assumptions.budget;
    return { rates, interval: funded && lower <= upper ? [lower, upper] : null };
  }

  function demandChangeLimits(plan) {
    const share = plan.total ? plan.precision / plan.total : 0;
    return [Math.ceil(-100 * share), Math.floor(100 * (1 - share))];
  }

  function priorities(plan, scenario, axis, improvement = 0.10) {
    const forecast = new Map();
    for (const route of plan.routes) {
      const quantity = scenario.quantities.get(route.id) ?? route.base;
      const rate = effectiveRate(route, scenario.factoryRisk.get(route.factory), scenario.projects.get(route.factory) ?? 0);
      forecast.set(route[axis], (forecast.get(route[axis]) ?? 0) + quantity * rate * improvement);
    }
    return [...forecast].map(([id, avoided]) => ({ id, avoided, rateGain: avoided / plan.total }))
      .sort((a, b) => b.avoided - a.avoided || a.id.localeCompare(b.id));
  }

  function compareAlternatives(alternatives) {
    const feasible = alternatives.filter(({ result }) => result.feasible);
    if (!feasible.length) return null;
    const cheapest = feasible.reduce((best, plan) => plan.result.cost < best.result.cost ? plan : best);
    const fewest = feasible.reduce((best, plan) => plan.result.expected < best.result.expected ? plan : best);
    return { cheapest, fewest, additionalCost: fewest.result.cost - cheapest.result.cost,
      avoidedDefects: cheapest.result.expected - fewest.result.expected };
  }

  return { monthPlan, shiftDemand, outboundLimit, evaluate, action, compareAlternatives, transferBoundary, requiredQuality, demandBoundary,
    demandChangeLimits, priorities, key, ppm, rateTolerance, bandFor, effectiveRate };
});
