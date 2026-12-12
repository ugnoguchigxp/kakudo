((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const solver = factory(common ? require("./highs-runtime.js") : root.disasterHighsRuntime,
    common ? require("node:worker_threads").Worker : null,
    (common ? require("../../src/kakudo/js/disaster/packing-solver.js") : root.Kakudo.disaster.packingSolver).createPackingSolver);
  if (common) module.exports = solver;
  else root.disasterJointSolver = solver;
})(globalThis, (runtime, NodeWorker, createPackingSolver) => {
  "use strict";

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
