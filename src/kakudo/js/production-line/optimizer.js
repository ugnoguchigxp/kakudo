(() => {
  "use strict";

  function createOptimizer(engine, {
    breaks, furnaceRotation, restStarts, trainingOffsets = [1, 2, 3, 4, 5],
    reviewOffsets = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  }) {
    const { FURNACE, RACK, STAGES, simulate } = engine;

    function baselinePolicies(config) {
      const rests = breaks[config.breaks];
      const schedule = { rests, furnaceRests: config.furnaceBreaks === "rotation" ? furnaceRotation : undefined };
      return [
        { mode: "push", ...schedule },
        { mode: "kanban", ...schedule, cards: config.cards },
        { mode: "dbr", ...schedule, buffer: config.buffer },
      ];
    }

    function replaySeeds(config, policy, offsets) {
      const runs = offsets.map((offset) => simulate({ ...config, seed: config.seed + 104729 * offset }, policy).metrics);
      const mean = (key) => runs.reduce((sum, run) => sum + run[key], 0) / runs.length;
      return { onTime: mean("onTime"), daysMet: runs.filter(({ onTime }) => onTime === config.demand).length,
        worstOnTime: Math.min(...runs.map(({ onTime }) => onTime)),
        unfilled: mean("unfilled"), avgWip: mean("avgWip"), extra: mean("extra"), furnaceWait: mean("furnaceOperatorWait") };
    }

    function byScore(a, b) {
      return b.replayOnTime - a.replayOnTime || b.score.daysMet - a.score.daysMet
        || b.score.worstOnTime - a.score.worstOnTime || b.score.onTime - a.score.onTime
        || a.score.unfilled - b.score.unfilled || a.score.avgWip - b.score.avgWip || a.score.extra - b.score.extra;
    }

    function optimize(config, baselines, { allowBreakChanges = true } = {}) {
      const evaluated = new Map();
      function evaluate(policy) {
        const key = JSON.stringify(policy);
        if (evaluated.has(key)) return;
        evaluated.set(key, { policy, replayOnTime: simulate(config, policy).metrics.onTime,
          score: replaySeeds(config, policy, trainingOffsets) });
      }

      const { rests, furnaceRests } = baselines[0];
      const schedules = allowBreakChanges
        ? [rests, breaks.staggered, [...breaks.staggered].reverse(), ...restStarts.map((start) => Array(STAGES.length).fill(start))]
          .map((pattern) => ({
            rests: pattern.map((start, index) => index === FURNACE ? rests[index] : start),
            furnaceRests: furnaceRotation,
          }))
        : [{ rests, furnaceRests }];
      const { lot } = config;
      const cardOptions = [...new Set([config.cards, lot, lot + 2, 2 * lot, 3 * lot, RACK])].filter((cards) => cards >= lot && cards <= RACK);
      const bufferOptions = [...new Set([config.buffer, 0, 10, 20, 35, 50])];
      for (const schedule of schedules) {
        evaluate({ mode: "push", ...schedule });
        for (const cards of cardOptions) evaluate({ mode: "kanban", ...schedule, cards });
        for (const buffer of bufferOptions) {
          for (const reserveLots of [0, 1]) evaluate({ mode: "dbr", ...schedule, buffer, reserveLots });
        }
      }

      for (let round = 0; allowBreakChanges && round < 2; round++) {
        const leaders = [...evaluated.values()].sort(byScore).slice(0, 3);
        for (const { policy } of leaders) {
          for (const [index, start] of policy.rests.entries()) {
            if (index === FURNACE) continue;
            for (const offset of [-15, 15]) {
              if (!restStarts.includes(start + offset)) continue;
              const rests = policy.rests.map((value, position) => position === index ? start + offset : value);
              evaluate({ ...policy, rests });
            }
          }
        }
      }

      const best = [...evaluated.values()].sort(byScore)[0];
      return { policy: best.policy, candidates: evaluated.size, trials: reviewOffsets.length,
        review: [...baselines, best.policy].map((policy) => replaySeeds(config, policy, reviewOffsets)) };
    }

    return { baselinePolicies, optimize };
  }

  const api = { createOptimizer };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).productionLine ??= {}).optimizer = api;
})();
