(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const spatial = local ? require("./spatial.js") : globalThis.Kakudo.search.spatial;
  const planner = local ? require("./planner.js") : globalThis.Kakudo.search.planner;
  const scout = local ? require("./scout.js") : globalThis.Kakudo.search.scout;
  const { sum } = spatial;

  function crossing(start, end, reached) {
    let low = start;
    let high = end;
    for (let i = 0; i < 28; i += 1) {
      const time = (low + high) / 2;
      if (reached(time)) high = time;
      else low = time;
    }
    return high;
  }

  function trial(model, settings, result, plan, pin, seed, { threshold, humanPlans, useBearings = true } = {}) {
    const draw = spatial.random(seed);
    const modes = planner.timings(model, settings);
    const { at } = modes[spatial.sampleIndex(modes.map(({ chance }) => chance), draw())];
    const { sampleGrid } = result;
    const hiddenCell = sampleGrid.cells[spatial.sampleIndex(sampleGrid.prior, draw())];
    const point = pin ?? { x: hiddenCell.x, y: hiddenCell.y };
    if (!(point.x >= 0 && point.x <= model.width && point.y >= 0 && point.y <= model.height)) {
      throw new RangeError("地図内に正解を置いてください。");
    }
    const sampledDose = -Math.log1p(-draw());
    const targetDose = threshold ?? sampledDose;
    const visibility = settings.visibility[spatial.areaAt(model, point)] / 100;
    const rounds = [];
    let accumulated = 0;
    let foundAt = null;

    function localDose(round, time) {
      return sum(round.human.map((path) => spatial.doseAt(model, path, point, time, visibility)));
    }

    function advanceRound() {
      if (foundAt != null || (rounds.length && !plan.first.length)) return;
      const previous = rounds.at(-1);
      const observations = previous?.outgoing ?? [];
      const reportsForPeople = useBearings ? observations : observations.map((report) =>
        typeof report.direction === "number" ? { ...report, direction: "signal", outcome: "signal" } : report);
      const humanPlan = humanPlans?.[rounds.length] ?? (previous
        ? planner.next(model, settings, result, plan, previous, reportsForPeople)
        : planner.begin(model, result, plan));
      if (humanPlans) humanPlans[rounds.length] = humanPlan;
      const { scouts, reports } = scout.patrols(model, settings, plan.scoutCount, at, humanPlan.start, humanPlan.end,
        previous?.scouts ?? [], (window) => scout.observe(model, settings, window, point, draw));
      const round = { ...humanPlan, scouts, outgoing: reports };
      rounds.push(round);
      const dose = localDose(round, round.end);
      if (plan.first.length && accumulated + dose >= targetDose) {
        foundAt = crossing(round.start, round.end, (time) => accumulated + localDose(round, time) >= targetDose);
      }
      accumulated += dose;
    }

    function through(time) {
      while (!rounds.length || (plan.first.length && foundAt == null && rounds.at(-1).end <= time)) advanceRound();
      const clock = Math.min(time, foundAt ?? Infinity);
      const index = Math.min(rounds.length - 1, Math.floor(clock / model.checkpoint));
      return { clock, index, round: rounds[index] };
    }

    return { point, rounds, advanceRound, through, get foundAt() { return foundAt; } };
  }

  function summary(times, comparisonTime) {
    const sorted = times.toSorted((a, b) => a - b);
    const center = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[center] : (sorted[center - 1] + sorted[center]) / 2;
    return { times: sorted, median, early: times.filter((time) => time <= comparisonTime).length / times.length };
  }

  async function sampleTimes(model, settings, result, choices, pin, options) {
    const { cancelled = () => false, progress = () => {} } = options;
    const series = choices.map(({ plan, useBearings }) => ({
      plan, useBearings, times: [], humanPlans: plan.scoutCount ? undefined : [],
    }));
    let slice = performance.now();
    for (let i = 0; i < model.estimateTrials; i += 1) {
      const seed = Math.imul(1 + i, 2654435761);
      for (const { plan, useBearings, times, humanPlans } of series) {
        const run = trial(model, settings, result, plan, pin, seed, { useBearings, humanPlans });
        while (run.foundAt == null) {
          if (cancelled()) return null;
          run.advanceRound();
          if (performance.now() - slice >= 20) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            slice = performance.now();
          }
        }
        times.push(run.foundAt);
      }
      if (cancelled()) return null;
      progress(i + 1, model.estimateTrials);
    }
    return series.map(({ times }) => times);
  }

  async function estimate(model, settings, result, plan, pin, options = {}) {
    if (!plan.first.length || !pin) return null;
    const samples = await sampleTimes(model, settings, result, [{ plan }], pin, options);
    return samples && summary(samples[0], model.comparisonTime);
  }

  function earlierTrials(experiment, baseline) {
    const tolerance = 1e-6;
    let earlier = 0;
    let later = 0;
    for (const [i, time] of experiment.entries()) {
      if (time < baseline[i] - tolerance) earlier += 1;
      if (time > baseline[i] + tolerance) later += 1;
    }
    return { earlier, later, tied: experiment.length - earlier - later };
  }

  async function compareDogs(model, settings, result, preset, pin, options = {}) {
    if (!pin || planner.staffing(settings).pairs < 2 || options.cancelled?.()) return null;
    const conditions = settings.dogs ? settings : { ...settings, dogs: 1 };
    const compared = settings.dogs ? result : planner.compare(model, conditions, { ...preset, baseline: false });
    const scoutPlan = compared.plans.find(({ id }) => id === "adaptive");
    const footPlan = compared.plans.find(({ id }) => id === "human");
    const samples = await sampleTimes(model, conditions, compared,
      [{ plan: scoutPlan }, { plan: footPlan }, { plan: scoutPlan, useBearings: false }], pin, options);
    if (!samples) return null;
    const [dog, foot, signalOnly] = samples;
    return {
      dog: summary(dog, model.comparisonTime), foot: summary(foot, model.comparisonTime),
      signalOnly: summary(signalOnly, model.comparisonTime),
      dogEffect: earlierTrials(dog, foot), bearingEffect: earlierTrials(dog, signalOnly),
      scouts: scoutPlan.scoutCount, walkersWithDog: scoutPlan.first.length, walkers: footPlan.first.length,
    };
  }

  const api = { trial, estimate, compareDogs, summary };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).search ??= {}).simulation = api;
})();
