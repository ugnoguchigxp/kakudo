(function (model, engine, evidence, wbs, intake) {
  "use strict";

  const { requireValue } = model;

  function applyBundle(project, bundle) {
    if (!bundle) return project;
    requireValue(bundle.schemaVersion === 1 && Array.isArray(bundle.requirements), "取込ファイルの仕様バージョンか要求事項を確認してください。");
    const mode = bundle.importMode ?? (bundle.intake || bundle.project == null && Array.isArray(bundle.external) ? "new" : "template");
    requireValue(["new", "template", "append"].includes(mode), "取込方法を確認してください。");
    const defaults = engine.settingsFor({});
    const incoming = intake.restoreQuantities(bundle);
    const fresh = mode === "new";
    const source = fresh ? {
      id: "import", title: incoming[0]?.label, family: "import", people: project.people,
      stack: "未確認", quality: "要確認", acceptance: "要確認", description: "取込資料から作成",
      release: "未確認", reuse: "未確認", novelty: "未確認", complexity: "未確認", constraints: [], outside: [],
      start: defaults.start, deadline: defaults.deadline, budget: defaults.effortBudget,
    } : project;
    return { ...source, ...bundle.project, importMode: mode, templateId: fresh ? null : project.id,
      requirements: mode === "append" ? [...project.requirements, ...incoming] : incoming,
      counts: { ...source.counts, ...bundle.project?.counts, ...bundle.counts },
      external: bundle.external ?? source.external ?? [], externalUnknown: fresh && bundle.external == null,
      ...(bundle.intake ? { intake: bundle.intake } : {}),
      designEvidence: bundle.designEvidence ?? null, imported: true };
  }

  function selectedRelations(project, bundle, retrieval) {
    const set = bundle?.retrieval ?? (!project.imported && retrieval);
    if (!set) return { status: { mode: "unsearched" }, rows: [] };
    const rows = Object.entries(set.queries).filter(([key]) => key.startsWith(project.id + "/")).map(([, row]) => ({
      ...row, results: evidence.availableBefore(row.results, project.start),
    }));
    return { status: set.status, rows };
  }

  function buildTeam(roster, mode, headcount, smallTeamSkills) {
    const count = headcount ?? ({ small: 3, specialists: 4 }[mode] ?? 6);
    const fixed = multiplier => ({ kind: "discrete", rows: [{ multiplier, probability: 1 }] });
    const selected = roster.slice(0, count).map((person, i) => {
      if (mode === "uniform") return { ...person, distribution: fixed(2) };
      if (mode === "single" && i === 1) return { ...person, distribution: fixed(20), maxAgents: 32 };
      if (mode === "small" || mode === "specialists") {
        return { ...person, dayRate: person.dayRate * 1.24, maxAgents: 32,
          distribution: fixed(i < 2 ? (i ? 20 : 5) : 5) };
      }
      return { ...person };
    });
    if (count < 3 && smallTeamSkills) {
      return selected.map(person => ({ ...person, skills: smallTeamSkills }));
    }
    return selected;
  }

  function departureCandidate(people) {
    const expected = person => person.distribution
      ? model.moments(model.probabilityTable(person.distribution)).multiplier : 0;
    return people.reduce((a, b) => expected(a) >= expected(b) ? a : b).id;
  }

  function prepareLegacyInput(config, {
    baseProject, ledger, team, presetSettings = {}, holidays = [], history = {}, retrieval, smallTeamSkills,
  }) {
    const bundle = config.bundle;
    const project = applyBundle(baseProject, bundle);
    const p = presetSettings;
    const s = config.settings ?? {};
    const headcount = config.headcount ?? p.headcount;
    const environment = { ...p.environment, ...s.environment };
    if (project.family === "agents" && !Object.hasOwn(environment, "docs")) Object.assign(environment, { docs: 1, tests: 1, harness: 1 });
    const settings = engine.settingsFor({
      start: project.start, deadline: project.deadline, effortBudget: project.budget, holidays: bundle?.holidays ?? (project.importMode === "new" ? [] : holidays),
      objective: team === "optimized" ? "balanced" : "duration",
      ...p, ...s, environment,
      ai: team !== "traditional",
      assignmentUsesAI: team !== "random",
      resources: { ...p.resources, ...s.resources, agent: s.agents ?? p.agents ?? 4 },
    });
    const asOfProject = { ...project, start: settings.start };
    const relations = selectedRelations(asOfProject, bundle, retrieval);
    const inherited = project.importMode === "new" ? {} : history;
    const records = bundle?.history ?? inherited.records ?? [];
    const observations = bundle?.observations ?? inherited.observations ?? [];
    const generated = wbs.buildWbs(asOfProject, {
      ledger, relations: relations.rows, history: records, baselineMode: config.baselineMode ?? "wbs",
      progress: config.progress ?? bundle?.progress, vendorDelay: config.vendorDelay ?? p.vendorDelay ?? 0,
    });
    settings.spentEffort = generated.actual;
    const count = headcount ?? ({ small: 3, specialists: 4 }[team] ?? 6);
    model.integer(count, 1, Math.min(asOfProject.people.length, 32), "配置する人数");
    let teamPeople = buildTeam(asOfProject.people, team, count, smallTeamSkills);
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

  const api = { prepareLegacyInput, applyBundle, buildTeam, departureCandidate };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).legacyInput = api;
})(
  typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./simulation.js") : globalThis.Kakudo.effort.simulation,
  typeof module === "object" && module.exports ? require("./evidence.js") : globalThis.Kakudo.effort.evidence,
  typeof module === "object" && module.exports ? require("./wbs.js") : globalThis.Kakudo.effort.wbs,
  typeof module === "object" && module.exports ? require("./intake.js") : globalThis.Kakudo.effort.intake,
);
