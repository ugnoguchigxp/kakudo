((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const api = factory(common ? require("./data.js") : root.qualityData);
  if (common) module.exports = api;
  else root.qualityPlanning = api;
})(globalThis, (data) => {
  "use strict";

  const { apportion, clamp } = data;
  const ppm = 1_000_000;
  const rateTolerance = 1e-10;
  const key = (factory, product) => `${factory}:${product}`;

  function monthPlan(dataset, month, assumptions) {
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
        cost: Math.round((plant.cost + 45 * item.difficulty) * assumptions.costScale / 100) };
    });
    const demand = new Map(products.map(({ id }) => [id, 0]));
    for (const route of routes) demand.set(route.product, demand.get(route.product) + route.base);
    const total = Array.from(demand.values()).reduce((sum, count) => sum + count, 0);
    const precision = products.filter((product) => product.precision).reduce((sum, product) => sum + demand.get(product.id), 0);
    return { factories, products, routes, demand, total, precision, assumptions, month };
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
      expected += count * route.rate * (1 - (projects.get(route.factory) ?? 0));
      avoided += count * route.rate * (projects.get(route.factory) ?? 0);
      manufacture += count * route.cost;
      factoryLoads.set(route.factory, factoryLoads.get(route.factory) + count);
      production.set(route.product, production.get(route.product) + count);
    }
    for (const { id, limit } of plan.factories) {
      if (factoryLoads.get(id) > limit) errors.push({ kind: "capacity", id, excess: factoryLoads.get(id) - limit });
    }
    for (const [id, demand] of plan.demand) {
      if (production.get(id) !== demand) errors.push({ kind: "demand", id });
    }
    if (investment > plan.assumptions.budget) errors.push({ kind: "budget" });
    const rate = total > 0 ? expected / total : null;
    const qualityMet = rate !== null && rate <= plan.assumptions.target / 100 + rateTolerance;
    const transfer = Math.round(plan.assumptions.transferCost) * moved;
    return { expected, avoided, rate, total, manufacture, moved, transfer, investment, cost: manufacture + transfer + investment,
      operational: errors.length === 0, qualityMet, feasible: errors.length === 0 && qualityMet, errors, factoryLoads, production };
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

  function allowedTransfers(range, baseline, slope, cap) {
    if (!range || !Number.isFinite(cap)) return null;
    let [min, max] = range;
    const room = cap - baseline + 1e-8;
    if (Math.abs(slope) < 1e-14) return room >= 0 ? range : null;
    if (slope > 0) max = Math.min(max, Math.floor(room / slope));
    else min = Math.max(min, Math.ceil(room / slope));
    return min <= max ? [min, max] : null;
  }

  function transferBoundary(plan, source, destination, product, improvement, referenceRate) {
    const pair = routePair(plan, source, destination, product);
    if (!pair || !pair.from.base) return null;
    const { from, to } = pair;
    const projects = new Map(improvement > 0 ? [[destination, improvement / 100]] : []);
    const baseline = evaluate(plan, new Map(), projects);
    const fromCapacity = plan.factories.find(({ id }) => id === source).limit;
    const toCapacity = plan.factories.find(({ id }) => id === destination).limit;
    const min = Math.max(0, baseline.factoryLoads.get(source) - fromCapacity);
    const max = Math.min(outboundLimit(plan, from), toCapacity - baseline.factoryLoads.get(destination));
    const blockedElsewhere = baseline.errors.some(({ kind, id }) => kind !== "capacity" || id !== source && id !== destination);
    const operational = min <= max && !blockedElsewhere ? [min, max] : null;
    const slope = to.rate * (1 - improvement / 100) - from.rate;
    const nonWorse = allowedTransfers(operational, baseline.expected, slope, referenceRate * plan.total);
    const goal = allowedTransfers(operational, baseline.expected, slope, plan.assumptions.target / 100 * plan.total);
    return { baseline: baseline.rate, noTransferComparison: slope < 0 ? "better" : slope > 0 ? "worse" : "equal",
      operational, nonWorse, goal, fromUnits: from.base, fullRate: (baseline.expected + slope * from.base) / plan.total };
  }

  function requiredQuality(plan, options) {
    const baseline = action(plan, { ...options, improvement: 0 });
    const eligible = plan.routes.filter(({ factory }) => factory === options.destination);
    const destUnits = eligible.reduce((sum, route) => sum + (baseline.quantities.get(route.id) ?? route.base), 0);
    const destDefects = eligible.reduce((sum, route) => sum + (baseline.quantities.get(route.id) ?? route.base) * route.rate, 0);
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

  function priorities(plan, scenario, axis, improvement = 0.10) {
    const forecast = new Map();
    for (const route of plan.routes) {
      const quantity = scenario.quantities.get(route.id) ?? route.base;
      const rate = route.rate * (1 - (scenario.projects.get(route.factory) ?? 0));
      forecast.set(route[axis], (forecast.get(route[axis]) ?? 0) + quantity * rate * improvement);
    }
    return [...forecast].map(([id, avoided]) => ({ id, avoided, rateGain: avoided / plan.total }))
      .sort((a, b) => b.avoided - a.avoided || a.id.localeCompare(b.id));
  }

  return { monthPlan, shiftDemand, outboundLimit, evaluate, action, transferBoundary, requiredQuality, demandBoundary,
    priorities, key, ppm, rateTolerance };
});
