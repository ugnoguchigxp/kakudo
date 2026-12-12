(() => {
  "use strict";

  const MAX_ARRIVAL_INTERVALS = 50000;

  function summarizeIntervals(intervals, processingTimes, routeIds) {
    if (!Array.isArray(intervals) || !intervals.length || intervals.length > MAX_ARRIVAL_INTERVALS) return null;
    if (routeIds !== undefined && (processingTimes === undefined || !Array.isArray(routeIds) || routeIds.length !== intervals.length ||
        routeIds.some(id => typeof id !== "string" || !id.trim()))) return null;
    let total = 0;
    for (const interval of intervals) {
      if (!Number.isFinite(interval) || interval < 0 || interval > 1e9) return null;
      total += interval;
    }
    const meanMs = total / intervals.length;
    const measuredRps = 1000 / meanMs;
    if (!Number.isFinite(measuredRps)) return null;
    const summary = { meanMs, measuredRps, count: intervals.length };
    if (processingTimes === undefined) return summary;
    if (!Array.isArray(processingTimes) || processingTimes.length !== intervals.length) return null;
    let processingTotal = 0;
    for (const duration of processingTimes) {
      if (!Number.isFinite(duration) || duration < 0 || duration > 1e9) return null;
      processingTotal += duration;
    }
    const meanProcessingMs = processingTotal / intervals.length;
    return meanProcessingMs > 0 ? { ...summary, meanProcessingMs } : null;
  }

  const api = { MAX_ARRIVAL_INTERVALS, summarizeIntervals };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).workload ??= {}).arrivalIntervals = api;
})();
