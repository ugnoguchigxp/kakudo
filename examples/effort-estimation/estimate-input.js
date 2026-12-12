(function (model, engine, evidence, scenarios, wbs, history, retrieval, intake) {
  "use strict";

  const { requireValue } = model;
  const defaultProject = "if";
  const defaultTeam = "optimized";
  const holidays = ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-11", "2027-02-11",
    "2027-02-23", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05"];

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

  const api = { getInput, previewWbs, defaultProject, defaultTeam };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortEstimateInput = api;
})(
  typeof module === "object" && module.exports ? require("../shared/effort-model.js") : globalThis.KakudoEffortModel,
  typeof module === "object" && module.exports ? require("../shared/effort-engine.js") : globalThis.KakudoEffortEngine,
  typeof module === "object" && module.exports ? require("../shared/effort-evidence.js") : globalThis.KakudoEffortEvidence,
  typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios,
  typeof module === "object" && module.exports ? require("./wbs.js") : globalThis.EffortWbs,
  typeof module === "object" && module.exports ? require("./history.js") : globalThis.EffortHistory,
  typeof module === "object" && module.exports ? require("./retrieval-data.js") : globalThis.effortRetrieval,
  typeof module === "object" && module.exports ? require("./intake.js") : globalThis.EffortIntake,
);
