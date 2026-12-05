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
        const evaluate = (${planning.evaluate});
        const api = (${factory})({ load: (${runtime.load}), gzip: ${JSON.stringify(runtime.gzip)} },
          { ppm: ${planning.ppm}, outboundLimit, evaluate });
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

  const { ppm, outboundLimit, evaluate } = planning;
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

    const factories = new Map(plan.factories.map(({ id, limit, investment }) => [id, {
      limit, investment, project: newColumn(0, 1), routes: [],
    }]));
    const routesByProduct = new Map(plan.products.map(({ id }) => [id, []]));
    const rateCut = plan.assumptions.projectEffect / 100;
    const routeVariables = new Map();
    const transferFee = Math.round(plan.assumptions.transferCost);
    for (const route of plan.routes) {
      const plant = factories.get(route.factory);
      const max = Math.min(plant.limit, plan.demand.get(route.product));
      const min = route.base - outboundLimit(plan, route);
      if (min > max) return null;
      const production = newColumn(min, max);
      const inbound = newColumn(0, Math.max(0, max - route.base));
      const improved = newColumn(0, max);
      const risk = Math.ceil(route.rate * ppm);
      const savings = risk - Math.ceil(route.rate * (1 - rateCut) * ppm);
      routeVariables.set(route.id, { production, improved, risk, savings });
      plant.routes.push([production, 1]);
      routesByProduct.get(route.product).push([production, 1]);
      objectives.defect.set(production, risk);
      objectives.defect.set(improved, -savings);
      objectives.gain.set(improved, savings);
      objectives.cost.set(production, route.cost);
      objectives.cost.set(inbound, transferFee);
      objectives.transfer.set(inbound, 1);
      constraint(-Infinity, route.base, [[production, 1], [inbound, -1]]);
      constraint(-Infinity, 0, [[improved, 1], [production, -1]]);
      constraint(-Infinity, 0, [[improved, 1], [plant.project, -max]]);
      constraint(-Infinity, max, [[production, 1], [improved, -1], [plant.project, max]]);
    }
    for (const [id, terms] of routesByProduct) {
      const demand = plan.demand.get(id);
      constraint(demand, demand, terms);
    }
    for (const { limit, investment, project, routes } of factories.values()) {
      constraint(-Infinity, limit, routes);
      objectives.cost.set(project, investment);
    }
    constraint(-Infinity, plan.assumptions.budget,
      Array.from(factories.values(), ({ project, investment }) => [project, investment]));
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
      const quantities = new Map();
      const projects = new Map();
      for (const [id, { project }] of factories) {
        const choice = Math.round(vector[project]);
        if (choice < 0 || choice > 1) return null;
        if (choice) projects.set(id, rateCut);
      }
      let encodedDefects = 0;
      for (const { id, factory } of plan.routes) {
        const { production, improved, risk, savings } = routeVariables.get(id);
        const count = Math.round(vector[production]);
        const treated = projects.has(factory) ? count : 0;
        if (Math.round(vector[improved]) !== treated) return null;
        quantities.set(id, count);
        encodedDefects += risk * count - savings * treated;
      }
      const metrics = evaluate(plan, quantities, projects);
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
