(function (model, timing, evidence) {
  "use strict";

  const { VERSION, PROFILES, BASIS, sum, mean, clamp, requireValue, bounded, integer, range, stats,
    probabilityTable, sampler, moments, triangular, quantile, stream, taskMultiplier, scalability, rateFor, spearman } = model;
  const { dateNumber, calendar, priorityOrder, capacities, schedule, assign } = timing;
  const { calibrate } = evidence;
  const RISK_KEYS = ["scope", "technology", "external", "testing", "tools", "ability"];
  const COST_KEYS = ["modelPerMillion", "tokensPerAgentDay", "subscription", "localEquipment", "computePerDay",
    "powerPerDay", "sandboxPerDay", "testPerDay", "vendorFixed", "reserve", "quote", "sale"];
  const RESOURCE_NAMES = ["agent", "model", "review", "test", "build", "external", "merge"];
  const OBJECTIVES = ["effort", "cost", "duration", "deadline", "dependency", "balanced"];
  const QUALITY_COMPONENTS = ["unassisted", "accelerated", "context", "instruction", "supervision", "review", "rework", "test", "merge"];

  const defaults = {
    budgetMode: "total", spentEffort: 0, trials: 10000, seed: 481516, effortBudget: 175, start: "2026-12-07", deadline: "2027-04-30", holidays: [],
    objective: "balanced", assignmentUsesAI: true, ai: true, agents: 4, expertThreshold: 5, useCalibration: false, reworkScale: 1, multiplierNoise: 0.1, applicabilityNoise: 0.12,
    distribution: { kind: "discrete", rows: PROFILES },
    resources: { agent: 4, model: 16, review: 1, test: 2, build: 2, external: 1, merge: 1 },
    environment: { docs: 0.88, tests: 0.82, structure: 0.88, clarity: 0.9, harness: 0.88,
      modelSpeed: 1, modelQuality: 0.88, contention: 0.28, coordination: 0.035,
      model: "demo-standard", harnessId: "demo-harness" },
    risk: { scope: 0.18, technology: 0.16, external: 0.28, testing: 0.18, tools: 0.12 },
    costs: { modelPerMillion: 2600, tokensPerAgentDay: 85000, subscription: 4800, localEquipment: 0,
      computePerDay: 140, powerPerDay: 55, sandboxPerDay: 420, testPerDay: 1800, vendorFixed: 0,
      reserve: 1200000, quote: 18500000, sale: 21000000 },
  };

  function settingsFor(overrides) {
    const settings = { ...defaults, ...overrides };
    for (const key of ["resources", "environment", "risk", "costs"]) settings[key] = { ...defaults[key], ...overrides?.[key] };
    integer(settings.trials, 1, 50000, "試行数");
    integer(settings.seed, 0, 4294967295, "シード");
    requireValue(["total", "remaining"].includes(settings.budgetMode), "工数予算の対象を確認してください。");
    if (settings.spentEffort != null) bounded(settings.spentEffort, 0, 1e8, "消化人日");
    settings.remainingBudget = settings.budgetMode === "remaining" ? settings.effortBudget :
      settings.spentEffort == null ? null : settings.effortBudget - settings.spentEffort;
    bounded(settings.effortBudget, 0, 1e7, "工数予算");
    integer(settings.agents, 1, 32, "エージェント数");
    bounded(settings.expertThreshold, 0.5, 20, "高度人材とみなす倍率");
    bounded(settings.reworkScale, 0, 8, "再作業係数");
    bounded(settings.multiplierNoise, 0, 0.5, "タスク倍率の偶然変動");
    bounded(settings.applicabilityNoise, 0, 0.5, "対象割合の偶然変動");
    requireValue(typeof settings.ai === "boolean" && typeof settings.useCalibration === "boolean", "AI活用・校正の設定を確認してください。");
    requireValue(OBJECTIVES.includes(settings.objective), "人員配置の目的を指定してください。");
    requireValue(dateNumber(settings.deadline) >= dateNumber(settings.start), "納期は見積起算日以降にしてください。");
    requireValue(Array.isArray(settings.holidays), "休日は日付の配列で指定してください。");
    settings.holidays.forEach(dateNumber);
    for (const key of RESOURCE_NAMES) integer(settings.resources[key], 1, 32, key + "容量");
    for (const key of ["docs", "tests", "structure", "clarity", "harness", "modelSpeed"]) bounded(settings.environment[key], 0.25, 1.5, key);
    for (const key of ["modelQuality", "contention", "coordination"]) bounded(settings.environment[key], 0, 1, key);
    for (const key of RISK_KEYS.slice(0, -1)) bounded(settings.risk[key], 0, 1, key + "リスク発生確率");
    for (const key of COST_KEYS) bounded(settings.costs[key], 0, 1e12, key);
    return settings;
  }

  function validate(tasks, people) {
    requireValue(Array.isArray(tasks) && tasks.length <= 200, "WBSは200作業以内で指定してください。");
    requireValue(Array.isArray(people) && people.length >= 1 && people.length <= 32, "人員は1〜32人で指定してください。");
    const shortId = value => typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(value)
      && !Object.hasOwn(Object.prototype, value);
    const ids = new Set();
    for (const person of people) {
      requireValue(shortId(person.id) && !ids.has(person.id) && Array.isArray(person.skills) && person.skills.length > 0,
        "人材IDまたはスキルを確認してください。");
      ids.add(person.id);
      range(person.traditional, person.id + "の従来型能力", 0.15, 5);
      range(person.availability, person.id + "の稼働率", 0.05, 1);
      bounded(person.dayRate, 0, 1e9, person.id + "の日額");
      integer(person.maxAgents, 1, 32, person.id + "の同時運用枠");
      for (const skill of Object.values(person.skillRates ?? {})) bounded(skill, 0.25, 2, "スキル別能力");
      for (const skill of Object.values(person.aiSkills ?? {})) bounded(skill, 0.25, 1.5, "AI活用の要素別能力");
    }
    const quantities = new Map();
    for (const task of tasks) {
      requireValue(shortId(task.id) && Array.isArray(task.dependencies) && typeof task.name === "string"
        && typeof task.stage === "string" && typeof task.skill === "string" && typeof task.acceptance === "string"
        && task.acceptance.trim() && BASIS.includes(task.basis?.kind), "WBSの作業ID、工程、スキル、完了条件と根拠を確認してください。");
      range(task.effort, task.id + "の基準工数", 0, 5000);
      if (task.effortFactors) {
        const { quantity, perItem } = task.effortFactors;
        range(quantity, task.id + "の共通規模", 0, 1e12);
        range(perItem, task.id + "の単位あたり工数", 0, 5000);
        requireValue(typeof quantity.id === "string" && quantity.id.length > 0, task.id + "の共通規模IDがありません。");
        const existing = quantities.get(quantity.id);
        for (const key of ["low", "base", "high"]) {
          requireValue(!existing || existing[key] === quantity[key], quantity.id + "の共通規模が作業間で一致しません。");
          requireValue(Math.abs(quantity[key] * perItem[key] - task.effort[key]) <= 1e-10 * Math.max(1, task.effort[key]),
            task.id + "の共通規模と単位工数が3点見積に一致しません。");
        }
        quantities.set(quantity.id, quantity);
      }
      if (task.wait) range(task.wait, task.id + "の外部待ち", 0, 365);
      if (task.resources) requireValue(task.resources.every(key => RESOURCE_NAMES.includes(key)), `${task.id} のリソースが不明です。`);
      bounded(task.aiShare, 0, 1, task.id + "のAI対象割合");
      bounded(task.suitability, 0, 1, task.id + "のAI適合性");
      bounded(task.difficulty, 0.25, 4, task.id + "の難易度");
      bounded(task.qualityRisk, 0, 1, task.id + "の品質リスク");
      if (task.remaining !== undefined) bounded(task.remaining, 0, 1, task.id + "の残作業割合");
    }
    return quantities;
  }

  function makeContext(input) {
    const settings = settingsFor(input.settings);
    const tasks = input.tasks;
    const people = input.people;
    const quantities = validate(tasks, people);
    const ordered = priorityOrder(tasks);
    const work = calendar(settings.start, settings.holidays);
    const limits = capacities(people, settings.resources);
    const prior = probabilityTable(settings.distribution);
    const calibrated = settings.useCalibration ? calibrate(prior, input.observations ?? [], {
      asOf: settings.start, stack: input.stack, model: settings.environment.model, harness: settings.environment.harnessId,
    }) : null;
    const usedCalibration = calibrated?.matched && calibrated;
    const profiles = people.map(person => {
      const rows = person.distribution ? probabilityTable(person.distribution)
        : Object.hasOwn(usedCalibration?.byPerson ?? {}, person.id) ? usedCalibration.byPerson[person.id]
          : usedCalibration?.rows ?? prior;
      return { person, rows, draw: sampler(rows) };
    });
    const dates = { deadline: dateNumber(settings.deadline) };
    const index = new Map(people.map((person, i) => [person.id, i]));
    const stageEffects = Object.fromEntries(Object.entries(usedCalibration?.byStage ?? {}).map(([key, rows]) =>
      [key, clamp(moments(usedCalibration.rows).inverse / moments(rows).inverse, 0.8, 1.25)]));
    const fixed = input.fixed ?? {};
    for (const id of Object.keys(fixed)) {
      requireValue(ordered.some(task => task.id === id), `固定割当のWBS ID ${id} がありません。`);
    }
    return { settings, ordered, limits, profiles, calibrated, stageEffects, work, dates, index, fixed, quantities,
      systems: [...new Set(tasks.filter(task => task.wait && task.system && !task.waitIncludesRisk).map(task => task.system))] };
  }

  function trialState(context, n) {
    const { settings, profiles, systems, quantities } = context;
    const seed = settings.seed ^ Math.imul(n + 1, 0x9e3779b1);
    const risks = stream(seed, "project");
    const scope = risks() < settings.risk.scope;
    const technology = risks() < settings.risk.technology;
    const testing = risks() < settings.risk.testing;
    const tools = risks() < settings.risk.tools;
    const external = new Map(systems.map(id => [id, stream(seed, "external/" + id)() < settings.risk.external]));
    const sampledQuantities = new Map([...quantities].map(([id, quantity]) => [id, triangular(quantity, stream(seed, "quantity/" + id)())]));
    let highPeople = 0;
    const people = profiles.map(({ person, draw }) => {
      const random = stream(seed, "person/" + person.id);
      const traditional = triangular(person.traditional, random());
      const availability = triangular(person.availability, random());
      const multiplier = draw(random());
      if (multiplier >= settings.expertThreshold) highPeople++;
      return { traditional, availability, multiplier, person };
    });
    return { seed, people, external, scope, technology, testing, tools, sampledQuantities,
      signals: { scope, technology, external: [...external.values()].some(Boolean), testing, tools, ability: highPeople === 0 }, highPeople };
  }

  function typicalState(context) {
    const people = context.profiles.map(({ person }) => ({
      person, traditional: person.traditional.base, availability: person.availability.base,
    }));
    return { people, external: new Map(), scope: false, technology: false, testing: false, tools: false };
  }

  function taskWork(context, task, state, personState, reviewer, expected = false) {
    const { settings } = context;
    const { person, traditional, availability } = personState;
    const { environment, resources, costs } = settings;
    const uniform = expected ? null : stream(state.seed, "task/" + task.id);
    let base = task.effort.base;
    if (!expected) {
      const factors = task.effortFactors;
      base = factors
        ? state.sampledQuantities.get(factors.quantity.id) * triangular(factors.perItem, uniform())
        : triangular(task.effort, uniform());
    }
    const waiting = task.wait ? (expected ? task.wait.base : triangular(task.wait, uniform())) : 0;
    const affected = task.remaining ?? 1;
    const scope = state.scope && task.scopeSensitive ? 1.26 : 1;
    const technical = state.technology && task.technical ? 1.37 : 1;
    const original = base * affected;
    const baseline = original * scope * technical / (traditional * rateFor(task, person));
    const canUseAI = settings.ai && task.aiShare > 0 && affected > 0;
    const share = canUseAI ? task.aiShare * (state.tools ? 0.18 : 1) * (expected ? 1 : 1 + settings.applicabilityNoise * (2 * uniform() - 1)) : 0;
    const exposed = clamp(share, 0, 1);
    const shift = Object.hasOwn(context.stageEffects, task.stage) ? context.stageEffects[task.stage] : 1;
    const qualityEvidence = Object.hasOwn(context.calibrated?.qualityByStage ?? {}, task.stage) ? context.calibrated.qualityByStage[task.stage].rate : 0;
    let multiplier = 1;
    if (canUseAI) {
      if (expected) {
        const rows = context.profiles[context.index.get(person.id)].rows;
        multiplier = 1 / sum(rows.map(row => row.probability / taskMultiplier(row.multiplier, task, environment, person, shift)));
      } else {
        multiplier = taskMultiplier(personState.multiplier, task, environment, person, shift * (1 + settings.multiplierNoise * (2 * uniform() - 1)));
      }
    }
    const eligible = baseline * exposed;
    const unassisted = baseline - eligible;
    const accelerated = eligible / multiplier;
    const n = canUseAI && task.agent ? Math.min(settings.agents, resources.agent, resources.model, person.maxAgents) : 0;
    const runtime = n ? eligible * 0.18 / scalability(n, environment.contention, environment.coordination) : 0;
    const qualitySkill = ((person.aiSkills?.review ?? 1) + (person.aiSkills?.errorDetection ?? 1)) / 2;
    const risk = clamp((task.qualityRisk + qualityEvidence * 0.35) * settings.reworkScale * task.difficulty
      * (1.4 - 0.6 * environment.modelQuality) / qualitySkill, 0, 0.88);
    const faults = eligible > 0 && (expected ? risk : uniform() < risk);
    const deepFaults = expected ? risk * risk * 0.5 : (faults && uniform() < risk * 0.5 ? 1 : 0);
    const retries = (faults || 0) + deepFaults;
    const accepted = expected || !deepFaults || uniform() >= risk * 0.1;
    const surcharge = task.overheadIncluded ? 0 : eligible;
    const contextEffort = surcharge * 0.032 / (person.aiSkills?.context ?? 1);
    const instruction = surcharge * 0.026 / (person.aiSkills?.decomposition ?? 1);
    const supervision = surcharge * 0.018 * (1 + Math.log2(Math.max(1, n)) / 3);
    const reviewEffort = task.overheadIncluded
      ? (reviewer.person.id === person.id ? 0 : accelerated * 0.12)
      : surcharge * (0.042 + 0.045 * retries) / (reviewer.person.aiSkills?.review ?? 1);
    const rework = surcharge * ((faults || 0) * 0.32 + deepFaults * 0.9);
    const testEffort = surcharge * (0.026 + 0.035 * retries);
    const merge = n > 1 ? surcharge * environment.coordination * (n - 1) ** 1.35 : 0;
    const agentDays = runtime * (1 + 0.35 * retries) * (state.tools ? 1.35 : 1);
    const parts = { unassisted, accelerated, context: contextEffort, instruction, supervision,
      review: reviewEffort, rework, test: testEffort, merge };
    if (task.overheadIncluded) parts.accelerated -= reviewEffort;
    const effort = sum(Object.values(parts));
    const qaEffort = task.skill === "review" || task.skill === "qa" ? effort : reviewEffort + testEffort;
    const testsSlow = state.testing && (task.resources?.includes("test") || task.skill === "qa") ? 1.5 : 1;
    const externalDays = affected > 0 ? waiting * (!task.waitIncludesRisk && state.external.get(task.system) ? 2.5 : 1) : 0;

    const externalShare = task.resources?.includes("external") && task.system ? 0.18 : 0;
    const buildResources = Object.fromEntries((task.resources ?? []).filter(key => key !== "external").map(key => [key, 1]));
    const primary = unassisted + parts.accelerated + supervision;
    function humanPhase(name, days, capacity, personId, needs = {}, slowdown = 1) {
      return { name, duration: days / capacity * slowdown, effort: days, person: personId,
        resources: { ["human/" + personId]: 1, ...needs } };
    }
    const phases = [
      humanPhase("prepare", contextEffort + instruction, availability, person.id),
      { name: "agent", duration: agentDays, effort: 0, resources: { agent: n, model: n } },
      humanPhase(task.skill === "review" ? "review" : "work", primary * (1 - externalShare), availability, person.id, buildResources, testsSlow),
      humanPhase("external", primary * externalShare, availability, person.id, { external: 1 }, testsSlow),
      humanPhase("review", reviewEffort, reviewer.availability, reviewer.person.id, { review: 1 }),
      humanPhase("rework", rework, availability, person.id),
      humanPhase("extraTest", testEffort, availability, person.id, { test: 1 }, testsSlow),
      humanPhase("integration", merge, availability, person.id, { merge: 1 }),
      { name: "vendor", duration: externalDays, effort: 0, resources: {} },
    ];
    const interactive = canUseAI && !task.agent ? eligible * 0.12 : 0;
    const tokens = (agentDays * n + interactive) * costs.tokensPerAgentDay;
    const modelCost = tokens * costs.modelPerMillion / 1e6;
    const subcontract = (person.external ? 1 : 0) * (effort - reviewEffort) * person.dayRate
      + (reviewer.person.external ? 1 : 0) * reviewEffort * reviewer.person.dayRate;
    const labor = (effort - reviewEffort) * person.dayRate + reviewEffort * reviewer.person.dayRate - subcontract;
    const execution = agentDays * n * costs.computePerDay;
    const electricity = agentDays * n * costs.powerPerDay;
    const sandbox = agentDays * n * costs.sandboxPerDay;
    const testCost = sum(phases.filter(phase => phase.resources.test).map(phase => phase.duration)) * costs.testPerDay;
    const qualityCost = reviewEffort * reviewer.person.dayRate + (qaEffort - reviewEffort) * person.dayRate;
    return { original, baseline, effort, parts, qaEffort, accepted, firstPass: !faults, retries, multiplier,
      agentDays, agentSlots: n, externalDays, tokens, labor, subcontract, modelCost, execution, electricity, sandbox,
      testCost, qualityCost, phases };
  }

  function workTrial(context, allocation, state, expected = false, detail = false, taskValues) {
    const { settings, index, ordered, work, limits } = context;
    const workload = state.people.map(() => 0);
    const costs = { labor: 0, subcontract: 0, modelCost: 0, execution: 0, electricity: 0, sandbox: 0,
      testCost: 0, qualityCost: 0, tokens: 0 };
    const phases = new Map();
    const totals = Object.fromEntries(QUALITY_COMPONENTS.map(key => [key, 0]));
    const details = [];
    const active = new Set();
    let baseline = 0;
    let original = 0;
    let effort = 0;
    let agentDays = 0;
    let reviews = 0;
    let failures = 0;
    let retries = 0;
    let externalDays = 0;
    let firstPass = 0;
    for (let i = 0; i < ordered.length; i++) {
      const task = ordered[i];
      const assigned = allocation[task.id];
      const worker = index.get(assigned.person);
      const reviewer = index.get(assigned.reviewer);
      const result = taskWork(context, task, state, state.people[worker], state.people[reviewer], expected);
      if (result.phases[1].duration || result.parts.accelerated) active.add(assigned.person);
      effort += result.effort;
      baseline += result.baseline;
      original += result.original;
      agentDays += result.agentDays * result.agentSlots;
      externalDays += result.externalDays;
      reviews += result.qaEffort;
      firstPass += +result.firstPass;
      failures += +!result.accepted;
      retries += result.retries;
      workload[worker] += result.effort - result.parts.review;
      workload[reviewer] += result.parts.review;
      for (const key of QUALITY_COMPONENTS) totals[key] += result.parts[key];
      for (const key of Object.keys(costs)) costs[key] += result[key];
      phases.set(task.id, result.phases);
      if (taskValues) taskValues[i].push(result.effort);
      if (detail) details.push({ ...result, phases: undefined, id: task.id, person: assigned.person, reviewer: assigned.reviewer });
    }

    const calendarResult = schedule(ordered, phases, limits, work, detail);
    const { calendarDays: days, workDays, date, reviewWait, agentWait } = calendarResult;
    const subscriptions = settings.ai ? active.size * settings.costs.subscription * days / 30 : 0;
    const localEquipment = active.size > 0 ? settings.costs.localEquipment : 0;
    const aiCost = costs.modelCost + costs.execution + costs.electricity + costs.sandbox + subscriptions + localEquipment;
    const vendorFixed = ordered.length > 0 ? settings.costs.vendorFixed : 0;
    const internal = costs.labor + costs.subcontract + costs.testCost + vendorFixed + aiCost;
    const accepted = failures === 0;
    const onTime = accepted && dateNumber(date) <= context.dates.deadline;
    const inBudget = settings.remainingBudget == null ? null : effort <= settings.remainingBudget;
    const concentration = effort ? Math.max(...workload) / effort : 0;
    const utilization = workload.map((value, i) => workDays > 0 ? value / (state.people[i].availability * workDays) : 0);
    const record = { original, baseline, effort, days, workDays, cost: internal, aiCost, accepted,
      finishDate: accepted ? date : null, onTime, inBudget, totalEffort: settings.spentEffort == null ? null : settings.spentEffort + effort,
      acceptedInBudget: inBudget == null ? null : accepted && inBudget, concentration,
      firstPass: ordered.length ? firstPass / ordered.length : 1,
      retries, agentDays, externalDays, reviews, reviewWait, agentWait, workload, utilization, parts: totals,
      costs: { ...costs, subscriptions, localEquipment, vendorFixed, internal,
        reserve: settings.costs.reserve, quote: settings.costs.quote, sale: settings.costs.sale, profit: settings.costs.sale - internal },
      signals: state.signals, highPeople: state.highPeople,
    };
    if (detail) Object.assign(record, { schedule: calendarResult.trace, criticalPath: calendarResult.criticalPath, taskDetails: details,
      sampledQuantities: Object.fromEntries(state.sampledQuantities ?? []),
      personMultipliers: Object.fromEntries(state.people.map(row => [row.person.id, row.multiplier])) });
    return record;
  }

  function planning(context, people) {
    const { settings } = context;
    const estimation = settings.assignmentUsesAI ? context : { ...context, settings: { ...settings, ai: false } };
    const typical = typicalState(estimation);
    const planningContext = { ...estimation, settings: { ...estimation.settings, seed: settings.seed ^ 0x7051bf27 } };
    const deadlineTrials = settings.objective === "deadline"
      ? Array.from({ length: 64 }, (_, i) => trialState(planningContext, i)) : [];
    const evaluate = allocation => {
      const result = workTrial(estimation, allocation, typical, true);
      const onTime = deadlineTrials.length
        ? mean(deadlineTrials.map(state => +workTrial(planningContext, allocation, state).onTime))
        : +result.onTime;
      return { ...result, onTime,
        score: result.effort / Math.max(1, settings.effortBudget) + result.days / Math.max(1, context.dates.deadline - dateNumber(settings.start) + 1)
          + 0.45 * result.cost / Math.max(1, settings.costs.quote) + 0.4 * result.concentration };
    };
    const expected = (task, person) => {
      const worker = typical.people[context.index.get(person.id)];
      const result = taskWork(estimation, task, typical, worker, worker, true);
      return { effort: result.effort, cost: result.effort * person.dayRate + result.modelCost, review: result.parts.review };
    };
    // Risk-based configuration comparison is simulated separately. The fixed assignment uses only information available at planning time.
    return assign(context.ordered, people, expected, evaluate, settings.objective, context.fixed, settings.ai);
  }

  function acceptedQuantiles(samples, field) {
    const accepted = samples.filter(row => row.accepted).sort((a, b) => a[field] - b[field]);
    const values = {};
    const dates = {};
    for (const p of [10, 50, 80, 90, 95]) {
      const index = Math.max(0, Math.ceil(p / 100 * samples.length) - 1);
      values["p" + p] = accepted[index]?.[field] ?? null;
      dates["p" + p] = accepted[index]?.finishDate ?? null;
    }
    return { values, dates };
  }

  function simulate(input, { detail = true } = {}) {
    const context = makeContext(input);
    const { settings } = context;
    const plan = planning(context, input.people);
    const taskValues = detail ? context.ordered.map(() => []) : null;
    const samples = Array.from({ length: settings.trials }, (_, i) => workTrial(context, plan.allocation, trialState(context, i), false, false, taskValues));
    const summary = {};
    for (const key of ["original", "baseline", "effort", "days", "cost", "aiCost", "concentration", "reviews", "reviewWait", "agentWait", "agentDays", "externalDays", "retries", "firstPass"]) {
      summary[key] = stats(samples.map(sample => sample[key]));
    }
    summary.inBudget = mean(samples.map(sample => +sample.inBudget));
    summary.acceptedInBudget = mean(samples.map(sample => +sample.acceptedInBudget));
    summary.onTime = mean(samples.map(sample => +sample.onTime));
    summary.joint = mean(samples.map(sample => +(sample.onTime && sample.inBudget)));
    if (settings.remainingBudget == null) summary.inBudget = summary.acceptedInBudget = summary.joint = null;
    summary.accepted = mean(samples.map(sample => +sample.accepted));
    summary.highPeople = mean(samples.map(sample => +(sample.highPeople > 0)));
    const completion = acceptedQuantiles(samples, "days");
    summary.completion = completion.values;
    summary.completionDates = completion.dates;
    summary.acceptedEffort = acceptedQuantiles(samples, "effort").values;
    summary.parts = Object.fromEntries(QUALITY_COMPONENTS.map(key => [key, mean(samples.map(sample => sample.parts[key]))]));
    summary.costs = Object.fromEntries(Object.keys(samples[0].costs).map(key => [key, mean(samples.map(sample => sample.costs[key]))]));
    summary.people = input.people.map((person, i) => ({ id: person.id, name: person.name,
      effort: mean(samples.map(sample => sample.workload[i])), utilization: mean(samples.map(sample => sample.utilization[i])) }));
    const effort = samples.map(sample => sample.effort);
    const days = samples.map(sample => sample.days);
    const sensitivity = detail ? RISK_KEYS.map(key => {
      const present = samples.map(sample => +sample.signals[key]);
      return { key, effort: spearman(present, effort), days: spearman(present, days) };
    }).sort((a, b) => Math.abs(b.days) - Math.abs(a.days)) : [];
    let representative;
    if (detail) {
      let index = 0;
      for (let i = 1; i < samples.length; i++) {
        if (Math.abs(samples[i].effort - summary.effort.p50) < Math.abs(samples[index].effort - summary.effort.p50)) index = i;
      }
      representative = { trial: index + 1, ...workTrial(context, plan.allocation, trialState(context, index), false, true) };
    }
    const wbs = context.ordered.map((task, i) => ({
      ...task, ...plan.allocation[task.id], eligible: input.people.filter(person => model.canAssign(task, person)).map(person => person.id),
      ...(taskValues ? { simulated: stats(taskValues[i]) } : {}),
    }));
    return { version: VERSION, settings, summary, samples, wbs, representative, sensitivity,
      planning: { method: plan.strategy, considered: plan.considered, allocation: plan.allocation },
      calibration: context.calibrated, prior: context.prior,
      skills: context.profiles.map(({ person, rows }) => ({ id: person.id, distribution: rows, moments: moments(rows, settings.expertThreshold),
        byTask: context.ordered.map(task => ({ id: task.id, eligible: model.canAssign(task, person),
          multiplier: 1 / sum(rows.map(row => row.probability / taskMultiplier(row.multiplier, task, settings.environment, person))) })) })),
    };
  }

  function pareto(rows) {
    const metrics = row => [row.effort, row.cost, row.days ?? Infinity, 1 - row.onTime, row.concentration];
    return rows.filter(row => !rows.some(other => {
      const a = metrics(other);
      const b = metrics(row);
      return a.every((value, i) => value <= b[i]) && a.some((value, i) => value < b[i]);
    }));
  }

  function compare(candidates, objective, trials, seed) {
    requireValue(OBJECTIVES.includes(objective) && candidates.length > 0, "比較する候補と目的が必要です。");
    const rows = [];
    const infeasible = [];
    for (const { id, label, input } of candidates) {
      try {
        const { summary, planning } = simulate({ ...input, settings: { ...input.settings, trials, seed } }, { detail: false });
        rows.push({ id, label, people: input.people.length, agents: input.settings.ai ? input.settings.agents : 0,
          effort: summary.effort.mean, cost: summary.cost.mean, days: summary.completion.p80,
          scheduledDays: summary.days.p80, onTime: summary.onTime,
          concentration: summary.concentration.mean, accepted: summary.accepted, inBudget: summary.inBudget,
          acceptedInBudget: summary.acceptedInBudget,
          labor: summary.costs.labor + summary.costs.subcontract, aiCost: summary.aiCost.mean,
          reviews: summary.reviews.mean, reviewWait: summary.reviewWait.mean,
          utilization: mean(summary.people.map(person => person.utilization)), allocation: planning.allocation });
      } catch (error) {
        infeasible.push({ id, label, reason: error.message });
      }
    }
    if (!rows.length) return { trials, rows, frontier: [], best: null, infeasible };
    const keys = { effort: "effort", cost: "cost", duration: "days", deadline: "onTime", dependency: "concentration" };
    const frontier = pareto(rows);
    const bounds = ["effort", "cost", "days", "onTime", "concentration"];
    const ranges = bounds.map(key => {
      const values = rows.map(row => row[key]).filter(Number.isFinite);
      return { low: Math.min(...values), high: Math.max(...values) };
    });
    function score(row) {
      if (objective !== "balanced") return (row[keys[objective]] ?? Infinity) * (objective === "deadline" ? -1 : 1);
      return sum(bounds.map((key, i) => {
        const { low, high } = ranges[i];
        if (row[key] === null) return 1;
        if (low === high) return 0;
        return (key === "onTime" ? high - row[key] : row[key] - low) / (high - low);
      }));
    }
    const best = [...frontier].sort((a, b) => score(a) - score(b) || (a.days ?? Infinity) - (b.days ?? Infinity) || a.cost - b.cost)[0];
    return { trials, rows, frontier: frontier.map(row => row.id), best: best.id, infeasible };
  }

  function independentAppearance(p, n) {
    bounded(p, 0, 1, "出現確率");
    integer(n, 1, 32, "人数");
    return 1 - (1 - p) ** n;
  }

  const api = { settingsFor, simulate, pareto, compare, independentAppearance };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).simulation = api;
})(
  typeof module === "object" && module.exports ? require("./model.js") : globalThis.Kakudo.effort.model,
  typeof module === "object" && module.exports ? require("./schedule.js") : globalThis.Kakudo.effort.schedule,
  typeof module === "object" && module.exports ? require("./evidence.js") : globalThis.Kakudo.effort.evidence,
);
