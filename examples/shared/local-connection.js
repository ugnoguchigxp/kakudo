(() => {
  "use strict";

  async function readStatus(endpoint) {
    if (location.protocol === "file:") return null;
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(3000) });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  globalThis.demoConnection = { readStatus };
})();
