(function (model, scheduling, informationValue) {
  "use strict";

  const { sum, mean, clamp, requireValue, bounded, integer, stats } = model;
  const { dateNumber } = scheduling;

  function availableBefore(records, asOf) {
    if (typeof asOf === "string" && asOf.includes("T")) {
      const cutoff = Date.parse(asOf);
      return records.filter(record => Date.parse(record.availableAt) <= cutoff);
    }
    const cutoff = dateNumber(asOf);
    return records.filter(record => dateNumber(record.availableAt) < cutoff);
  }

  function calibrate(prior, records, context) {
    const support = prior.filter(row => row.probability > 0);
    const usable = availableBefore(records, context.asOf).filter(row =>
      row.stack === context.stack && row.model === context.model && row.harness === context.harness);
    const matched = [];
    let unpaired = 0;
    for (const row of usable) {
      for (const name of ["humanDays", "agentDays", "reviewDays", "reworkDays", "testDays", "aiCost"]) {
        bounded(row[name], 0, 1e10, name);
      }
      integer(row.agents, 1, 32, "実績エージェント数");
      bounded(row.quality, 0, 1, "品質");
      bounded(row.generationHumanDays, 0, row.humanDays, "初回生成の人日");
      requireValue(typeof row.personId === "string" && typeof row.stage === "string"
        && typeof row.completed === "boolean" && typeof row.accepted === "boolean"
        && typeof row.generated === "boolean" && (!row.accepted || row.completed && row.generated),
      "実績の匿名ID、工程、完了・受入状態を確認してください。");
      const control = row.control;
      if (!control || control.acceptance !== row.acceptance || control.stack !== row.stack
        || control.size !== row.size || control.difficulty !== row.difficulty || !control.accepted
        || dateNumber(control.availableAt) >= dateNumber(context.asOf)) {
        unpaired++;
        continue;
      }
      bounded(control.eligibleDays, 1e-6, 1e6, "従来の対象人日");
      bounded(row.difficulty, 0.25, 4, "実績難易度");
      bounded(row.suitability, 0, 1, "実績AI適合性");
      bounded(row.environmentFit, 0.25, 1.5, "実績環境適合性");
      const exposure = clamp(row.suitability * row.environmentFit / Math.sqrt(row.difficulty), 0, 1);
      const likelihood = support.map(({ multiplier }) => {
        if (!row.generationHumanDays || !exposure) return 1;
        const difference = Math.log(control.eligibleDays / row.generationHumanDays) - Math.log(multiplier) * exposure;
        // With generation still incomplete, observed time is a lower bound on its eventual effort.
        if (!row.generated) return 1 / (1 + Math.exp(-difference / 0.65));
        return Math.exp(-0.5 * (difference / 0.65) ** 2) + 1e-12;
      });
      matched.push({ row, likelihood });
    }

    function update(base, group, strength) {
      const mass = base.map(row => row.probability * strength);
      for (const item of group) {
        const weights = base.map((row, i) => row.probability * item.likelihood[i]);
        const normalizer = sum(weights);
        weights.forEach((weight, i) => { mass[i] += weight / normalizer; });
      }
      return base.map((row, i) => ({ ...row, probability: mass[i] / (strength + group.length) }));
    }

    const population = update(support, matched, 12);
    const stageGroups = new Map();
    const personGroups = new Map();
    for (const item of matched) {
      const { stage, personId } = item.row;
      if (!stageGroups.has(stage)) stageGroups.set(stage, []);
      if (!personGroups.has(personId)) personGroups.set(personId, []);
      stageGroups.get(stage).push(item);
      personGroups.get(personId).push(item);
    }
    // Use disjoint groups for prior and local update. Their posterior means retain prior mass.
    function conditional(group) {
      const local = new Set(group);
      return update(update(support, matched.filter(item => !local.has(item)), 12), group, 8);
    }
    const byPerson = Object.fromEntries([...personGroups].map(([key, group]) => [key, conditional(group)]));
    const byStage = Object.fromEntries([...stageGroups].map(([key, group]) => [key, conditional(group)]));
    const qualityByStage = Object.fromEntries([...stageGroups].map(([key, group]) => {
      const failed = group.filter(item => !item.row.accepted).length;
      return [key, { observed: group.length, failed, rate: (1 + failed) / (10 + group.length) }];
    }));
    return { rows: population, byPerson, byStage, qualityByStage, matched: matched.length, unpaired,
      failed: matched.filter(item => !item.row.accepted).length, unfinished: matched.filter(item => !item.row.completed).length,
      records: matched.map(item => item.row.id) };
  }

  function prediction(value, center, spread) {
    return { p50: value * center, p80: value * (center + Math.max(0, spread.p80 - spread.p50)),
      p90: value * (center + Math.max(0, spread.p90 - spread.p50)),
      p10: value * Math.max(0, center - (spread.p50 - spread.p10)) };
  }

  function referenceRates(records, query, asOf) {
    const candidates = availableBefore(records, asOf).filter(row => row.level === query.level
      && row.quality === query.quality && row.ai === "off" && row.completed && row.size > 0 && row.effort > 0);
    // A fit for the rate is compared only within the same measurement unit.
    const sameUnit = candidates.filter(row => row.unit === query.unit && (!query.stage || row.stage === query.stage));
    const analogous = sameUnit.filter(row => row.family === query.family && (!query.stage || row.stage === query.stage));
    const selected = analogous.sort((a, b) => Math.abs(Math.log(a.size / query.size)) - Math.abs(Math.log(b.size / query.size))
      || b.availableAt.localeCompare(a.availableAt)).slice(0, 5);
    const rates = stats(selected.map(row => row.effort / row.size));
    const fit = stats(sameUnit.map(row => row.effort / row.size));
    const slope = fit ? sum(sameUnit.map(row => row.size * row.effort)) / sum(sameUnit.map(row => row.size ** 2)) : null;
    return {
      analogy: rates && prediction(query.size, rates.p50, rates),
      parametric: fit && prediction(query.size, slope, fit),
      referenceClass: rates,
      ids: selected.map(row => row.id),
      trainingIds: sameUnit.map(row => row.id),
    };
  }

  function lossInformation(samples, studies, decision) {
    const { reserveCost, lateLoss, budgetLoss, protectedLate, protectedBudget } = decision;
    const available = samples.every(row => row.inBudget != null);
    const losses = samples.map(sample => {
      const lost = (!sample.onTime ? lateLoss : 0) + (!sample.inBudget ? budgetLoss : 0);
      const reserved = reserveCost + (!sample.onTime ? lateLoss * (1 - protectedLate) : 0)
        + (!sample.inBudget ? budgetLoss * (1 - protectedBudget) : 0);
      return [lost, reserved];
    });
    const problem = informationValue.prepare(losses);
    const [lossWithout, lossWith] = problem.expectedCosts;
    const effortMean = mean(samples.map(sample => sample.effort));
    const rows = studies.map(study => {
      const likelihoods = samples.map(sample => {
        const positive = sample.signals[study.signal] ? study.sensitivity : 1 - study.specificity;
        return [positive, 1 - positive];
      });
      const { branches: [positive, negative], evsi } = informationValue.evaluate(problem, likelihoods);
      const mass = positive.mass;
      let positiveEffort = 0;
      let negativeEffort = 0;
      samples.forEach((sample, i) => {
        const [p, q] = likelihoods[i];
        positiveEffort += p * sample.effort;
        negativeEffort += q * sample.effort;
      });
      const n = samples.length;
      const explainedVariance = ((mass ? mass * (positiveEffort / mass - effortMean) ** 2 : 0)
        + (n > mass ? (n - mass) * (negativeEffort / (n - mass) - effortMean) ** 2 : 0)) / n;
      const deadline = study.decisionDays ?? decision.decisionDays;
      const timely = deadline == null || study.days != null && study.days <= deadline;
      const net = !available ? null : (timely ? evsi : 0) - study.cost;
      return { ...study, timely, available, recommended: net > 0, positiveProbability: mass / n, evsi: available ? evsi : null, net, explainedVariance,
        positiveAction: positive.action === 0 ? "none" : "reserve",
        negativeAction: negative.action === 0 ? "none" : "reserve" };
    });
    if (!available) return { decision, action: null, currentLoss: null, lossWithout: null, lossWith: null, evpi: null, studies: rows };
    return { decision, action: problem.action === 0 ? "none" : "reserve", currentLoss: problem.currentCost,
      lossWithout, lossWith, evpi: problem.evpi, studies: rows.sort((a, b) => b.net - a.net) };
  }

  function investment(savings, options) {
    const { initial, maintenance, annualProjects, years, discount } = options;
    let balance = -initial;
    let breakEven = null;
    const curve = [{ project: 0, npv: balance }];
    for (let project = 1; project <= annualProjects * years; project++) {
      const year = Math.ceil(project / annualProjects);
      balance += (savings - maintenance / annualProjects) / (1 + discount) ** year;
      if (balance >= 0 && breakEven === null) breakEven = project;
      curve.push({ project, npv: balance });
    }
    const sensitivity = [.5, 1, 1.5].map(ratio => ({ ratio, npv: Array.from({ length: years }, (_, i) =>
      (annualProjects * savings * ratio - maintenance) / (1 + discount) ** (i + 1)).reduce((a, b) => a + b, -initial) }));
    return { ...options, sensitivity, savings, breakEven, paybackYears: breakEven === null ? null : breakEven / annualProjects,
      npv: balance, curve };
  }

  const api = { availableBefore, calibrate, referenceRates, lossInformation, investment };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).evidence = api;
})(
  typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./schedule.js") : globalThis.Kakudo.effort.schedule,
  typeof module === "object" && module.exports ? require("../information-value/value.js") : globalThis.Kakudo.informationValue.value,
);
