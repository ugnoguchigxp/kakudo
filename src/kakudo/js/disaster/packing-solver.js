(() => {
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

  const api = { createPackingSolver };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).disaster ??= {}).packingSolver = api;
})();
