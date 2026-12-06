(() => {
  "use strict";

  const MAX_ARRIVAL_INTERVALS = 50000;

  function summarizeIntervals(intervals) {
    if (!Array.isArray(intervals) || !intervals.length || intervals.length > MAX_ARRIVAL_INTERVALS) return null;
    let total = 0;
    for (const interval of intervals) {
      if (!Number.isFinite(interval) || interval < 0 || interval > 1e9) return null;
      total += interval;
    }
    const meanMs = total / intervals.length;
    const measuredRps = 1000 / meanMs;
    return Number.isFinite(measuredRps) ? { meanMs, measuredRps, count: intervals.length } : null;
  }

  const api = { MAX_ARRIVAL_INTERVALS, summarizeIntervals };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoArrivalIntervals = api;
})();
