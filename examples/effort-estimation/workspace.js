(function (model, engine, evidence, scenarios, wbs, ledger, history, retrieval, intake) {
  "use strict";

  const { mean, stats, requireValue, reciprocalExample, probabilityTable } = model;
  const defaultProject = "if";
  const defaultTeam = "optimized";
  const holidays = ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-11", "2027-02-11",
    "2027-02-23", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05"];
  const studyNames = [
    ["Q-001", "外部APIの仕様と回答予定を確認", "external", 2, 120000, 4, 0.87, 0.90, "外部待ち長期化"],
    ["Q-002", "既存コードの影響範囲を調査", "technology", 3, 190000, 5, 0.82, 0.79, "技術的な追加作業"],
    ["Q-003", "移行データをサンプリング", "technology", 3, 210000, 6, 0.74, 0.84, "データ処理の追加作業"],
    ["Q-004", "非機能要件と受入条件を合意", "scope", 2, 95000, 5, 0.89, 0.92, "スコープの追加"],
    ["Q-005", "同品質の作業を対照試行", "ability", 4, 290000, 8, 0.8, 0.82, "高度人材の不足"],
    ["Q-006", "モデルとハーネスのPoC", "tools", 3, 180000, 5, 0.78, 0.85, "ツールの利用制約"],
  ];
  const studies = studyNames.map(([id, label, signal, effort, cost, days, sensitivity, specificity, information]) => ({
    id, label, signal, effort, cost, days, sensitivity, specificity, information,
    decision: "追加レビュー・外部調整の予備枠を事前購入するか",
  }));

  const options = {
    reserveCost: 1050000, lateLoss: 2900000, budgetLoss: 1660000, protectedLate: 0.55, protectedBudget: 0.35,
  };
  const investmentOptions = { initial: 4200000, maintenance: 850000, annualProjects: 4, years: 4, discount: 0.08 };

  function projectById(id) {
    const project = scenarios.projects.find(item => item.id === id);
    requireValue(project, "案件IDを確認してください。");
    return project;
  }

  function applyBundle(project, bundle) {
    if (!bundle) return project;
    requireValue(bundle.schemaVersion === 1 && Array.isArray(bundle.requirements), "取込ファイルの仕様バージョンか要求事項を確認してください。");
    return { ...project, ...bundle.project, id: project.id,
      requirements: intake.restoreQuantities(bundle), counts: { ...project.counts, ...bundle.project?.counts, ...bundle.counts },
      external: bundle.external?.length || bundle.intake && Array.isArray(bundle.external) ? bundle.external : project.external,
      ...(bundle.intake ? { intake: bundle.intake } : {}),
      designEvidence: bundle.designEvidence ?? null, imported: true };
  }

  function previewWbs(bundle, { project = defaultProject, vendorDelay = 0 } = {}) {
    return wbs.buildWbs(applyBundle(projectById(project), bundle), { vendorDelay });
  }

  function selectedRelations(project, bundle) {
    const set = bundle?.retrieval ?? (!project.imported && retrieval);
    if (!set) return { status: { mode: "unsearched" }, rows: [] };
    const rows = Object.entries(set.queries).filter(([key]) => key.startsWith(project.id + "/")).map(([, row]) => ({
      ...row, results: evidence.availableBefore(row.results, project.start),
    }));
    return { status: set.status, rows };
  }

  function getInput(config = {}) {
    const preset = config.preset ? scenarios.presets.find(item => item.id === config.preset) : null;
    requireValue(!config.preset || preset, "プリセットIDを確認してください。");
    const bundle = config.bundle;
    const project = applyBundle(projectById(config.project ?? preset?.project ?? defaultProject), bundle);
    const team = config.team ?? preset?.team ?? defaultTeam;
    requireValue(Object.hasOwn(scenarios.teamModes, team), "人員構成を確認してください。");
    const p = preset?.settings ?? {};
    const s = config.settings ?? {};
    const headcount = config.headcount ?? p.headcount;
    const environment = { ...p.environment, ...s.environment };
    if (project.family === "agents" && !Object.hasOwn(environment, "docs")) Object.assign(environment, { docs: 1, tests: 1, harness: 1 });
    const settings = engine.settingsFor({
      start: project.start, deadline: project.deadline, effortBudget: project.budget, holidays,
      objective: team === "optimized" ? "balanced" : "duration",
      ...p, ...s, environment,
      ai: team !== "traditional",
      assignmentUsesAI: team !== "random",
      resources: { ...p.resources, ...s.resources, agent: s.agents ?? p.agents ?? 4 },
    });
    const asOfProject = { ...project, start: settings.start };
    const relations = selectedRelations(asOfProject, bundle);
    const records = bundle?.history ?? history.records;
    const observations = bundle?.observations ?? history.observations;
    const generated = wbs.buildWbs(asOfProject, {
      relations: relations.rows, history: records, baselineMode: config.baselineMode ?? "wbs",
      progress: config.progress ?? bundle?.progress, vendorDelay: config.vendorDelay ?? p.vendorDelay ?? 0,
    });
    const count = headcount ?? ({ small: 3, specialists: 4 }[team] ?? 6);
    model.integer(count, 1, Math.min(asOfProject.people.length, 32), "配置する人数");
    let teamPeople = scenarios.buildTeam(asOfProject, team, count);
    const departed = config.departed ?? (p.departure ? "P02" : null);
    if (departed) {
      requireValue(teamPeople.some(person => person.id === departed), "離脱する人員IDが見つかりません。");
      teamPeople = teamPeople.filter(person => person.id !== departed);
    }
    if (config.people) teamPeople = config.people;
    const input = { tasks: generated.tasks, people: teamPeople, settings, observations, fixed: config.fixed, stack: project.stack };
    const reference = evidence.referenceRates(records, {
      level: "project", unit: generated.size.primary.unit === "実装単位" ? "units" : generated.size.primary.unit,
      size: generated.size.primary.value, family: project.family, quality: project.quality,
    }, settings.start);
    return { config, input, project: asOfProject, generated, relations, team, headcount: count, reference, departed, records };
  }

  function estimate(config = {}) {
    const context = getInput(config);
    const forecast = engine.simulate(context.input);
    const { project, generated, input, relations } = context;
    const { settings, summary } = forecast;
    const enterprise = { ...options, ...config.decision };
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
      headline: { ...summary, actualEffort: generated.actual, expectedTotalEffort: generated.actual + summary.effort.mean },
      size: generated.size, completed: generated.completed, progress: config.progress ?? config.bundle?.progress ?? {},
      assumptions: { ...ledger, affected }, reference: context.reference,
      similar: relations, confidence, decisions, inverse, independent, activeDistribution,
      baselineMode: config.baselineMode ?? "wbs", departed: context.departed,
    };
  }

  function comparisons(config = {}, count = 350) {
    const context = getInput(config);
    const { project, input, departed } = context;
    const base = { ...config, project: project.id, departed: false };
    const make = (id, label, changes = {}) => ({ id, label, input: getInput({ ...base, ...changes }).input });
    const candidates = Object.entries(scenarios.teamModes).map(([id, label]) => make("team-" + id, label, {
      team: id, departed: false,
      preset: config.preset === "departure" ? undefined : config.preset, fixed: undefined, people: undefined,
      headcount: Math.min({ small: 3, specialists: 4 }[id] ?? 6, project.people.length),
    }));
    candidates.push({ id: "current", label: "今回の設定", input });
    const agentCount = [1, 2, 4, 8, 16, 32];
    for (const agents of agentCount) {
      candidates.push({ id: "agent-" + agents, label: `${agents} エージェント`,
        input: { ...input, settings: { ...input.settings, ai: true, agents, resources: { ...input.settings.resources, agent: agents } } } });
    }
    for (const n of [3, 4, 6, 8].filter(n => n <= project.people.length)) {
      candidates.push(make("count-" + n, `${n} 人で配置`, { headcount: n, preset: config.preset === "departure" ? undefined : config.preset,
        fixed: undefined, people: undefined }));
    }
    const fullRoster = departed
      ? getInput({ ...config, departed: false }).input : input;
    const withoutId = departed ?? input.people.reduce((a, b) => {
      function expected(person) {
        return person.distribution ? model.moments(probabilityTable(person.distribution)).multiplier : 0;
      }
      return expected(a) >= expected(b) ? a : b;
    }).id;
    candidates.push({ id: "absence-base", label: "離脱前", input: fullRoster });
    if (fullRoster.people.length > 1) candidates.push({ id: "absence", label: withoutId + "が離脱",
      input: { ...fullRoster, fixed: {}, people: fullRoster.people.filter(person => person.id !== withoutId) } });
    for (const profile of [{ id: "speed", speed: 1.25, quality: 0.98, pricing: 2.5, label: "高性能モデル" },
      { id: "lowcost", speed: 0.76, quality: 0.66, pricing: 0.4, label: "低単価モデル" }]) {
      candidates.push({ id: profile.id, label: profile.label, input: { ...fullRoster, settings: {
        ...fullRoster.settings, ai: true,
        environment: { ...fullRoster.settings.environment, modelSpeed: profile.speed, modelQuality: profile.quality,
          model: "demo-" + profile.id },
        costs: { ...fullRoster.settings.costs, modelPerMillion: fullRoster.settings.costs.modelPerMillion * profile.pricing },
      } } });
    }
    const countTrials = Math.max(1, Math.min(count, input.settings.trials));
    const comparison = engine.compare(candidates, input.settings.objective, countTrials, input.settings.seed);
    const relevant = comparison.rows.filter(row => !/^(?:agent|absence|count)-/.test(row.id) && row.id !== "absence");
    const frontier = engine.pareto(relevant).map(row => row.id);
    return { ...comparison, teamFrontier: frontier, withoutId };
  }

  function investment(config = {}, count = 350) {
    const { input } = getInput(config);
    const { settings } = input;
    const limited = { ...settings, trials: Math.max(1, Math.min(count, settings.trials)), ai: true };
    const improved = { ...limited, environment: { ...limited.environment, docs: 1.10, tests: 1.18, structure: 1.06, harness: 1.12,
      harnessId: "demo-sdk-harness" } };
    const base = engine.simulate({ ...input, settings: limited }, { detail: false });
    const built = engine.simulate({ ...input, settings: improved }, { detail: false });
    const differences = base.samples.map((row, i) => row.cost - built.samples[i].cost);
    const budget = { ...investmentOptions, ...config.investment };
    for (const key of ["initial", "maintenance"]) model.bounded(budget[key], 0, 1e10, key);
    model.integer(budget.annualProjects, 1, 40, "年あたり案件数");
    model.integer(budget.years, 1, 15, "評価年数");
    model.bounded(budget.discount, 0, 1, "割引率");
    return { ...evidence.investment(mean(differences), budget), savingDistribution: stats(differences),
      effortSaved: base.summary.effort.mean - built.summary.effort.mean, trials: limited.trials };
  }

  const api = { estimate, getInput, previewWbs, comparisons, investment, studies, options, investmentOptions, defaultProject, defaultTeam };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortWorkspace = api;
})(
  typeof module === "object" && module.exports ? require("../shared/effort-model.js") : globalThis.KakudoEffortModel,
  typeof module === "object" && module.exports ? require("../shared/effort-engine.js") : globalThis.KakudoEffortEngine,
  typeof module === "object" && module.exports ? require("../shared/effort-evidence.js") : globalThis.KakudoEffortEvidence,
  typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios,
  typeof module === "object" && module.exports ? require("./wbs.js") : globalThis.EffortWbs,
  typeof module === "object" && module.exports ? require("./ledger-data.js") : globalThis.effortLedger,
  typeof module === "object" && module.exports ? require("./history.js") : globalThis.EffortHistory,
  typeof module === "object" && module.exports ? require("./retrieval-data.js") : globalThis.effortRetrieval,
  typeof module === "object" && module.exports ? require("./intake.js") : globalThis.EffortIntake,
);
