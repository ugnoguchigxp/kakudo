((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const solver = factory(common ? require("./highs-runtime.js") : root.disasterHighsRuntime,
    common ? require("node:worker_threads").Worker : null);
  if (common) module.exports = solver;
  else root.disasterJointSolver = solver;
})(globalThis, (runtime, NodeWorker) => {
  "use strict";

  function createPackingSolver(load, gzip) {
    let highsPromise;
    async function loadHighs() {
      const bytes = Uint8Array.from(atob(gzip), (letter) => letter.charCodeAt(0));
      const content = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
      const wasm = await WebAssembly.compile(await new Response(content).arrayBuffer());
      return load({ instantiateWasm(imports, ready) {
        const instance = new WebAssembly.Instance(wasm, imports);
        ready(instance);
        return instance.exports;
      } });
    }

    return async function solve({ limits, choices, incumbent }) {
      const highs = await (highsPromise ??= loadHighs());
      const starts = [0];
      const indices = [];
      for (const { rows } of choices) {
        indices.push(...rows);
        starts.push(indices.length);
      }
      const numRows = limits.length;
      const numCols = choices.length;
      const model = highs.createModel({
        numRows, numCols, sense: highs.constants.objectiveSense.maximize,
        colCost: choices.map(({ gain }) => gain), colLower: new Float64Array(numCols),
        colUpper: new Float64Array(numCols).fill(1), integrality: new Int32Array(numCols).fill(1),
        rowLower: new Float64Array(numRows), rowUpper: limits,
        matrix: { format: "csc", numRows, numCols, starts, indices, values: new Float64Array(indices.length).fill(1) },
      });
      try {
        model.options.set({ output_flag: false, mip_rel_gap: 0, mip_abs_gap: 0, mip_max_nodes: 800, random_seed: 0 });
        const colValue = new Float64Array(numCols);
        for (const index of incumbent) colValue[index] = 1;
        model.setSolution({ colValue });
        const { modelStatus } = model.run();
        const optimal = modelStatus === highs.constants.modelStatus.optimal;
        if (!optimal && modelStatus !== highs.constants.modelStatus.iterationLimit
            && modelStatus !== highs.constants.modelStatus.solutionLimit) {
          throw new Error(`Unexpected HiGHS status ${modelStatus}`);
        }
        const solution = model.getSolution().colValue;
        const selected = [];
        solution.forEach((value, index) => {
          if (Math.min(Math.abs(value), Math.abs(1 - value)) > 1e-5) throw new Error("Non-integral assignment");
          if (value > .5) selected.push(index);
        });
        const bound = model.info.get("mip_dual_bound");
        if (!Number.isFinite(bound)) throw new Error("No finite bound from HiGHS");
        return { selected, optimal, bound };
      } finally {
        model.dispose();
      }
    };
  }

  function runSolverWorker(load, gzip, createSolver) {
    const solve = createSolver(load, gzip);
    globalThis.onmessage = async ({ data }) => {
      try {
        postMessage({ id: data.id, result: await solve(data) });
      } catch (error) {
        postMessage({ id: data.id, error: error.message });
      }
    };
  }

  class WorkerUnavailable extends Error {}

  let worker, inlineSolver;
  let useInline = false;
  let sequence = 0;
  const pending = new Map();

  function openWorker() {
    const source = `(${runSolverWorker})((${runtime.load.toString()})(), ${JSON.stringify(runtime.gzip)}, ${createPackingSolver});`;
    let instance;
    let handle;
    if (NodeWorker) {
      const adapter = 'const { parentPort } = require("node:worker_threads");\n'
        + 'globalThis.postMessage = (message) => parentPort.postMessage(message);\n'
        + 'parentPort.on("message", (data) => globalThis.onmessage({ data }));\n';
      instance = new NodeWorker(adapter + source, { eval: true });
      handle = { message: (callback) => instance.on("message", callback), failure: (callback) => {
        instance.on("error", callback);
        instance.on("exit", (code) => callback(new Error(`Solver worker exited (${code})`)));
      } };
    } else {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        instance = new Worker(url);
      } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
      }
      handle = { message: (callback) => instance.addEventListener("message", ({ data }) => callback(data)), failure: (callback) => {
        instance.addEventListener("error", (event) => callback(new Error(event.message || "Solver worker failed to load")));
      } };
      instance.addEventListener("message", () => URL.revokeObjectURL(url), { once: true });
      instance.addEventListener("error", () => URL.revokeObjectURL(url), { once: true });
    }
    handle.message(({ id, result, error }) => {
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      if (!pending.size) instance.unref?.();
      if (error) job.reject(new Error(error));
      else job.resolve(result);
    });
    handle.failure((error) => {
      if (worker !== instance) return;
      worker = undefined;
      const failure = NodeWorker ? error : new WorkerUnavailable(error.message);
      for (const job of pending.values()) job.reject(failure);
      pending.clear();
      if (!NodeWorker) instance.terminate();
    });
    return instance;
  }

  function requestWorker(data) {
    return new Promise((resolve, reject) => {
      try {
        worker ??= openWorker();
      } catch (error) {
        reject(NodeWorker ? error : new WorkerUnavailable(error.message));
        return;
      }
      worker.ref?.();
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, ...data });
      } catch (error) {
        pending.delete(id);
        if (!pending.size) worker.unref?.();
        reject(error);
      }
    });
  }

  async function solvePacking(limits, choices, incumbent = []) {
    if (!choices.length) return { selected: [], optimal: true, bound: 0 };
    const data = { limits, choices, incumbent };
    if (!useInline) {
      try {
        return await requestWorker(data);
      } catch (error) {
        if (!(error instanceof WorkerUnavailable)) throw error;
        // Some browsers block Blob workers when the demo is opened from a file.
        useInline = true;
      }
    }
    inlineSolver ??= createPackingSolver(runtime.load(), runtime.gzip);
    return inlineSolver(data);
  }

  return { solvePacking };
});
