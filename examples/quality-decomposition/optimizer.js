((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const runtime = common ? require("../disaster-response/highs-runtime.js") : root.disasterHighsRuntime;
  const planning = common ? require("./planning.js") : root.qualityPlanning;
  const api = factory(runtime, planning);
  if (common) {
    module.exports = api;
    return;
  }

  let workerSource;
  async function optimize(plan, { signal } = {}) {
    signal?.throwIfAborted();
    let worker, url;
    try {
      workerSource ??= `
        const rateTolerance = ${planning.rateTolerance};
        const outboundLimit = (${planning.outboundLimit});
        const bandFor = (${planning.bandFor});
        const effectiveRate = (${planning.effectiveRate});
        const evaluate = (${planning.evaluate});
        const api = (${factory})({ load: (${runtime.load}), gzip: ${JSON.stringify(runtime.gzip)} },
          { ppm: ${planning.ppm}, outboundLimit, bandFor, effectiveRate, evaluate });
        onmessage = async ({ data }) => {
          try { postMessage({ result: await api.optimize(data) }); }
          catch (error) { postMessage({ error: error.message }); }
        };
      `;
      url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
      worker = new Worker(url);
    } catch {
      if (url) URL.revokeObjectURL(url);
      return api.optimize(plan);
    }
    let abort;
    try {
      const response = await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal?.addEventListener("abort", abort, { once: true });
        worker.addEventListener("message", ({ data }) => resolve(data), { once: true });
        worker.addEventListener("error", (event) => {
          event.preventDefault();
          resolve(null);
        }, { once: true });
        worker.postMessage(plan);
      });
      if (!response) {
        signal?.throwIfAborted();
        return api.optimize(plan);
      }
      if (response.error) throw new Error(response.error);
      return response.result;
    } finally {
      signal?.removeEventListener("abort", abort);
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  }
  root.qualityOptimizer = { optimize };
})(globalThis, (runtime, planning) => {
  "use strict";

  const { ppm, outboundLimit, bandFor, effectiveRate, evaluate } = planning;
  let highsPromise;

  async function loadHighs() {
    const bytes = Uint8Array.from(atob(runtime.gzip), (letter) => letter.charCodeAt(0));
    const content = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
    const wasm = await WebAssembly.compile(await new Response(content).arrayBuffer());
    return runtime.load()({ instantiateWasm(imports, ready) {
      const instance = new WebAssembly.Instance(wasm, imports);
      ready(instance);
      return instance.exports;
    } });
  }

  function createProblem(plan) {
    const lower = [], upper = [], columns = [];
    const rowLower = [], rowUpper = [];
    const objectives = { cost: new Map(), defect: new Map(), transfer: new Map(), gain: new Map() };
    const newColumn = (min, max) => {
      lower.push(min);
      upper.push(max);
      return columns.push([]) - 1;
    };
    function constraint(min, max, terms) {
      const row = rowLower.length;
      rowLower.push(min);
      rowUpper.push(max);
      for (const [column, coefficient] of terms) {
        if (coefficient !== 0) columns[column].push([row, coefficient]);
      }
    }

    const factories = new Map();
    const routesByProduct = new Map(plan.products.map(({ id }) => [id, []]));
    const rateCut = plan.assumptions.projectEffect / 100;
    const routeVariables = new Map();
    const transferFee = Math.round(plan.assumptions.transferCost);
    const budgetTerms = [];
    const bounds = new Map();
    const requiredByProduct = new Map(plan.products.map(({ id }) => [id, 0]));
    for (const route of plan.routes) {
      const min = route.base - outboundLimit(plan, route);
      requiredByProduct.set(route.product, requiredByProduct.get(route.product) + min);
    }
    for (const plant of plan.factories) {
      const routes = plan.routes.filter(({ factory }) => factory === plant.id);
      let required = 0, possible = 0;
      for (const route of routes) {
        const min = route.base - outboundLimit(plan, route);
        const max = Math.min(plant.limit, plan.demand.get(route.product) - requiredByProduct.get(route.product) + min);
        if (min > max) return null;
        bounds.set(route.id, { min, max });
        required += min;
        possible += max;
      }
      const bands = plant.bands ?? [bandFor(plant, 0)];
      const choices = bands.flatMap((band, index) => {
        const min = Math.max(required, band.min);
        const max = Math.min(plant.limit, possible, (bands[index + 1]?.min ?? Infinity) - 1);
        if (min > max) return [];
        const cuts = rateCut > 0 && plant.investment <= plan.assumptions.budget ? [0, rateCut] : [0];
        return cuts.map((cut) => {
          const selected = newColumn(0, 1);
          if (cut) {
            objectives.cost.set(selected, plant.investment);
            budgetTerms.push([selected, plant.investment]);
          }
          return { selected, band, cut, min, max, required, quantities: [] };
        });
      });
      if (!choices.length) return null;
      factories.set(plant.id, choices);
      constraint(1, 1, choices.map(({ selected }) => [selected, 1]));
    }

    for (const route of plan.routes) {
      const { min, max } = bounds.get(route.id);
      const inbound = newColumn(0, Math.max(0, max - route.base));
      objectives.cost.set(inbound, transferFee);
      objectives.transfer.set(inbound, 1);
      const variables = factories.get(route.factory).map((choice) => {
        const limit = Math.min(max, choice.max - choice.required + min);
        const production = newColumn(0, limit);
        if (min === limit) constraint(0, 0, [[production, 1], [choice.selected, -min]]);
        else {
          constraint(-Infinity, 0, [[production, 1], [choice.selected, -limit]]);
          if (min) constraint(0, Infinity, [[production, 1], [choice.selected, -min]]);
        }
        const risk = Math.ceil(effectiveRate(route, choice.band, choice.cut) * ppm);
        const savings = Math.ceil(effectiveRate(route, choice.band) * ppm) - risk;
        choice.quantities.push([production, 1]);
        objectives.defect.set(production, risk);
        objectives.gain.set(production, savings);
        objectives.cost.set(production, route.cost);
        return { production, risk, selected: choice.selected };
      });
      routeVariables.set(route.id, variables);
      const terms = variables.map(({ production }) => [production, 1]);
      routesByProduct.get(route.product).push(...terms);
      constraint(min, max, terms);
      constraint(-Infinity, route.base, [...terms, [inbound, -1]]);
    }
    for (const [id, terms] of routesByProduct) {
      const demand = plan.demand.get(id);
      constraint(demand, demand, terms);
    }
    for (const choices of factories.values()) {
      for (const { min, max, selected, quantities } of choices) {
        constraint(-Infinity, 0, [...quantities, [selected, -max]]);
        if (min) constraint(0, Infinity, [...quantities, [selected, -min]]);
      }
    }
    constraint(-Infinity, plan.assumptions.budget, budgetTerms);
    const qualityCap = Math.floor(plan.assumptions.target * (ppm / 100) + 1e-8) * plan.total;
    constraint(-Infinity, qualityCap, objectives.defect);
    const baseRows = rowLower.length;

    function materialize(highs, objective, caps = {}) {
      rowLower.length = rowUpper.length = baseRows;
      for (const column of columns) {
        while (column.length && column[column.length - 1][0] >= baseRows) column.pop();
      }
      for (const [name, cap] of Object.entries(caps)) constraint(-Infinity, cap, objectives[name]);
      const starts = [0], indices = [], values = [];
      for (const column of columns) {
        for (const [index, coefficient] of column) {
          indices.push(index);
          values.push(coefficient);
        }
        starts.push(indices.length);
      }
      const numRows = rowLower.length, numCols = lower.length;
      const senses = highs.constants.objectiveSense;
      return highs.createModel({
        numRows, numCols, sense: objective === "gain" ? senses.maximize : senses.minimize,
        colCost: lower.map((_, i) => objectives[objective].get(i) ?? 0), colLower: lower, colUpper: upper,
        integrality: new Int32Array(numCols).fill(1), rowLower, rowUpper,
        matrix: { format: "csc", numRows, numCols, starts, indices, values },
      });
    }

    function read(vector, caps) {
      if (!vector || vector.length !== lower.length || vector.some((value) =>
        !Number.isFinite(value) || Math.abs(value - Math.round(value)) > 1e-5)) return null;
      const integers = Array.from(vector, Math.round);
      if (integers.some((value, index) => value < lower[index] || value > upper[index])) return null;
      const quantities = new Map();
      const projects = new Map();
      const choicesUsed = new Map();
      for (const [id, choices] of factories) {
        const active = choices.filter(({ selected }) => integers[selected]);
        if (active.length !== 1) return null;
        const [choice] = active;
        choicesUsed.set(id, choice);
        if (choice.cut) projects.set(id, choice.cut);
      }
      let encodedDefects = 0;
      for (const [id, variables] of routeVariables) {
        let count = 0;
        for (const { production, risk, selected } of variables) {
          const produced = integers[production];
          if (produced && !integers[selected]) return null;
          count += produced;
          encodedDefects += risk * produced;
        }
        quantities.set(id, count);
      }
      const metrics = evaluate(plan, quantities, projects);
      for (const [id, { min, max, band }] of choicesUsed) {
        const risk = metrics.factoryRisk.get(id);
        if (risk.load < min || risk.load > max || risk.bandStart !== band.start) return null;
      }
      if (!metrics.feasible || encodedDefects > qualityCap || metrics.cost > (caps.cost ?? Infinity)
        || encodedDefects > (caps.defect ?? Infinity) || metrics.moved > (caps.transfer ?? Infinity)) return null;
      return { quantities, projects, metrics, encodedDefects };
    }

    return { materialize, read };
  }

  async function optimize(plan) {
    const modelInput = createProblem(plan);
    if (!modelInput) return { status: "infeasible", plans: [] };
    if (!highsPromise) highsPromise = loadHighs().catch((error) => { highsPromise = null; throw error; });
    const highs = await highsPromise;
    const statuses = highs.constants.modelStatus;

    function solve(objective, caps = {}, incumbent) {
      const model = modelInput.materialize(highs, objective, caps);
      try {
        model.options.set({ output_flag: false, mip_rel_gap: 0, mip_abs_gap: 0,
          mip_max_nodes: 500, random_seed: 0 });
        if (incumbent) model.setSolution({ colValue: incumbent.vector });
        const { modelStatus } = model.run();
        if (modelStatus === statuses.infeasible) return { status: "infeasible" };
        const optimal = modelStatus === statuses.optimal;
        const vector = model.getSolution().colValue;
        const choice = modelInput.read(vector, caps);
        if (!choice) {
          if (optimal) throw new Error("The optimization result violates a planning constraint");
          return { status: "unknown" };
        }
        return { ...choice, status: optimal ? "optimal" : "feasible", vector: Array.from(vector) };
      } finally {
        model.dispose();
      }
    }

    const cost = solve("cost");
    if (cost.status === "infeasible") return { status: "infeasible", plans: [] };
    const hasPlan = (result) => Boolean(result.metrics);
    const quality = solve("defect", {}, hasPlan(cost) ? cost : undefined);
    if (!hasPlan(cost) && !hasPlan(quality)) return { status: "unknown", plans: [] };
    const bestCost = hasPlan(cost) ? solve("defect", { cost: cost.metrics.cost }, cost) : null;
    const bestQuality = hasPlan(quality) ? solve("cost", { defect: quality.encodedDefects }, quality) : null;
    const start = hasPlan(cost) ? cost : quality;
    const alternatives = [];
    if (bestCost?.metrics && bestQuality?.metrics && bestCost.metrics.cost < bestQuality.metrics.cost) {
      const cap = Math.floor((bestCost.metrics.cost + bestQuality.metrics.cost) / 2);
      alternatives.push(["balance", solve("defect", { cost: cap }, bestCost)]);
    }
    const transfer = solve("transfer", {}, start);
    const lowTransfer = hasPlan(transfer) ? solve("cost", { transfer: transfer.metrics.moved }, transfer) : null;
    const plans = [
      ["cost", bestCost?.metrics ? { ...bestCost, status: cost.status === "optimal" ? bestCost.status : "feasible" } : cost],
      ...alternatives,
      ["quality", bestQuality?.metrics ? { ...bestQuality, status: quality.status === "optimal" ? bestQuality.status : "feasible" } : quality],
      ["transfer", lowTransfer?.metrics ? { ...lowTransfer, status: transfer.status === "optimal" ? lowTransfer.status : "feasible" } : transfer],
      ["gain", solve("gain", {}, start)],
    ].filter(([, result]) => hasPlan(result)).map(([id, { vector, ...result }]) => ({ id, ...result }));
    return { status: "solved", plans };
  }

  return { optimize };
});
