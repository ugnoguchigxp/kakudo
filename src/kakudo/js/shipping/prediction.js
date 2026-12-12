const delayPrediction = (() => {
  "use strict";

  function distribution(training, query) {
    const neighbors = training.filter(({ mode }) => mode === query.mode).map((record) => ({
      distance: Math.hypot((query.distanceKm - record.distanceKm) / 250, query.plannedDays - record.plannedDays),
      days: Math.max(0, record.actualDays - record.plannedDays),
    })).sort((a, b) => a.distance - b.distance).slice(0, 32);
    if (!neighbors.length) return [];
    const weights = new Map();
    for (const { days, distance } of neighbors) weights.set(days, (weights.get(days) ?? 0) + 1 / (0.25 + distance));
    const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
    return [...weights].sort(([a], [b]) => a - b).map(([days, weight]) => ({ days, probability: weight / total }));
  }

  function onTime(outcomes, slack) {
    if (slack < 0) return 0;
    if (!outcomes.length) return null;
    if (slack >= outcomes.at(-1).days) return 1;
    return outcomes.reduce((sum, item) => sum + (item.days <= slack ? item.probability : 0), 0);
  }

  function buffer(outcomes, threshold) {
    if (!threshold) return 0;
    return outcomes.find(({ days }) => onTime(outcomes, days) >= threshold)?.days ?? Infinity;
  }

  function train(history) {
    const training = [];
    const validation = [];
    for (const mode of ["truck", "rail"]) {
      const records = history.records.filter((row) => row.mode === mode);
      const boundary = records.length - Math.floor(records.length / 5);
      training.push(...records.slice(0, boundary));
      validation.push(...records.slice(boundary));
    }
    const predict = (query) => distribution(training, query);
    const scores = validation.map((record) => {
      const observed = Number(record.actualDays <= record.plannedDays);
      const predicted = onTime(predict(record), 0);
      const sameMode = training.filter(({ mode }) => mode === record.mode);
      const baseline = sameMode.filter((row) => row.actualDays <= row.plannedDays).length / sameMode.length;
      return { model: (predicted - observed) ** 2, baseline: (baseline - observed) ** 2 };
    });
    const average = (key) => scores.length ? scores.reduce((sum, score) => sum + score[key], 0) / scores.length : null;
    return { predict, metrics: { source: history.source, training: training.length, validation: validation.length,
      brier: average("model"), baselineBrier: average("baseline") } };
  }

  return { train, onTime, buffer };
})();

if (typeof module === "object" && module.exports) module.exports = delayPrediction;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).prediction = delayPrediction;
