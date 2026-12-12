(function (model, engine, evidence) {
  "use strict";

  const { mean, stats, reciprocalExample, probabilityTable } = model;

  function estimateLegacy(context, { ledger, studies, decision }) {
    const { config } = context;
    const forecast = engine.simulate(context.input);
    const { project, generated, input, relations } = context;
    const { settings, summary } = forecast;
    const enterprise = decision;
    for (const key of ["reserveCost", "lateLoss", "budgetLoss"]) model.bounded(enterprise[key], 0, 1e10, key);
    for (const key of ["protectedLate", "protectedBudget"]) model.bounded(enterprise[key], 0, 1, key);
    const decisions = evidence.lossInformation(forecast.samples, studies, enterprise);
    const prior = probabilityTable(settings.distribution);
    const activeDistribution = forecast.calibration?.matched ? forecast.calibration.rows : prior;
    const inverse = reciprocalExample(activeDistribution);
    const independent = engine.independentAppearance(inverse.highProbability, input.people.length);
    const affected = generated.affected;
    const recorded = forecast.wbs.filter(task => task.basis.kind === "ACTUAL").length;
    const adoptedIds = new Set(forecast.wbs.flatMap(({ basis }) => {
      if (!basis.weightedFrom) return [];
      return basis.weightedFrom === "parametric" ? basis.alternatives.trainingIds : basis.alternatives.ids;
    }));
    const calibrationIds = new Set(settings.ai && forecast.wbs.some(task => task.aiShare > 0) ? forecast.calibration?.records : []);
    const actualReferences = context.records.filter(row => !row.synthetic && adoptedIds.has(row.id)).length;
    const actualCalibration = input.observations.filter(row => !row.synthetic && calibrationIds.has(row.id)).length;
    const confidence = {
      level: recorded || actualReferences || actualCalibration ? "要検証（実績を一部使用）" : "参考値（合成・仮定）",
      actualTasks: recorded, tasks: generated.tasks.length,
      actualReferences, actualCalibration,
      calibrationCount: forecast.calibration?.matched ?? 0, pointEvidence: forecast.wbs.reduce((acc, task) => (
        { ...acc, [task.basis.kind]: (acc[task.basis.kind] ?? 0) + 1 }
      ), {}),
    };
    const scope = { ...project, people: undefined, designEvidence: project.designEvidence ?? null };
    return {
      ...forecast, config: { ...config }, scope, team: context.team, people: input.people,
      headline: { ...summary, actualEffort: generated.actual, remainingBudget: settings.remainingBudget,
        expectedTotalEffort: generated.actual == null ? null : generated.actual + summary.effort.mean },
      size: generated.size, completed: generated.completed, progress: config.progress ?? config.bundle?.progress ?? {},
      assumptions: { ...ledger, affected }, reference: context.reference,
      similar: relations, confidence, decisions, inverse, independent, activeDistribution,
      baselineMode: config.baselineMode ?? "wbs", departed: context.departed,
    };
  }

  function compareInvestment(input, { environment, budget, trials = 350 }) {
    const { settings } = input;
    const limited = { ...settings, trials: Math.max(1, Math.min(trials, settings.trials)), ai: true };
    const improved = { ...limited, environment: { ...limited.environment, ...environment } };
    const base = engine.simulate({ ...input, settings: limited }, { detail: false });
    const built = engine.simulate({ ...input, settings: improved }, { detail: false });
    const differences = base.samples.map((row, i) => row.accepted && built.samples[i].accepted ? row.cost - built.samples[i].cost : 0);
    const comparable = base.samples.filter((row, i) => row.accepted && built.samples[i].accepted).length;
    for (const key of ["initial", "maintenance"]) model.bounded(budget[key], 0, 1e10, key);
    model.integer(budget.annualProjects, 1, 40, "年あたり案件数");
    model.integer(budget.years, 1, 15, "評価年数");
    model.bounded(budget.discount, 0, 1, "割引率");
    return { ...evidence.investment(mean(differences), budget), savingDistribution: stats(differences),
      comparable, excluded: differences.length - comparable, basis: "両案とも受入できた試行の節減額。その他の試行の便益は0円と仮定",
      effortSaved: base.summary.effort.mean - built.summary.effort.mean, trials: limited.trials };
  }

  const api = { estimateLegacy, compareInvestment };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).legacyEstimate = api;
})(
  typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./simulation.js") : globalThis.Kakudo.effort.simulation,
  typeof module === "object" && module.exports ? require("./evidence.js") : globalThis.Kakudo.effort.evidence,
);
