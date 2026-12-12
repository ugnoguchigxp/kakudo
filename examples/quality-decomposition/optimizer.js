((root) => {
  const common = typeof module === "object" && module.exports;
  const runtime = common ? require("../disaster-response/highs-runtime.js") : root.disasterHighsRuntime;
  const planning = common ? require("./planning.js") : root.qualityPlanning;
  const { createOptimizer } = common ? require("../../src/kakudo/js/quality/optimizer.js") : root.Kakudo.quality.optimizer;
  const api = createOptimizer(runtime, planning);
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
        const api = (${createOptimizer})({ load: (${runtime.load}), gzip: ${JSON.stringify(runtime.gzip)} },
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
})(globalThis);
