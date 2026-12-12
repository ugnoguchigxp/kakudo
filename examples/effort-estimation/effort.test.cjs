"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const model = require("../../src/kakudo/js/effort/model.js");
const engine = require("../../src/kakudo/js/effort/simulation.js");
const timing = require("../../src/kakudo/js/effort/schedule.js");
const evidence = require("../../src/kakudo/js/effort/evidence.js");
const scenarios = require("./scenarios.js");
const workspace = require("./workspace.js");
const history = require("./history.js");
const report = require("./report.js");
const { outcomes, predictions } = require("./benchmark.cjs");
const { main } = require("./run.cjs");
const retrieval = require("./retrieval-data.js");

const constant = number => ({ low: number, base: number, high: number });
const point = multiplier => ({ kind: "discrete", rows: [{ multiplier, probability: 1 }] });
const close = (x, y, tolerance = 1e-8) => assert.ok(Math.abs(x - y) < tolerance, `${x} ≠ ${y}`);
const person = (id, options = {}) => ({ id, name: id, skills: ["development", "review"], traditional: constant(1),
  availability: constant(1), dayRate: 10000, maxAgents: 32, ...options });
const work = (id, options = {}) => ({ id, name: id, skill: "development", stage: "implementation", acceptance: "All checks pass",
  dependencies: [], effort: constant(5), basis: { kind: "ASSUMPTION" }, aiShare: 0.6, qualityRisk: 0, agent: false,
  difficulty: 1, suitability: 1, ...options });
const input = (tasks, people = [person("A")], options = {}) => ({
  tasks, people, stack: "Python/OpenAPI",
  settings: { trials: 40, seed: 105, start: "2026-12-07", deadline: "2027-01-07",
    environment: { docs: 1, tests: 1, structure: 1, clarity: 1, harness: 1 },
    risk: { scope: 0, technology: 0, external: 0, testing: 0, tools: 0 }, ...options },
});

test("the legacy comparison selects a departure using the team's own ability distributions", () => {
  const config = { settings: { trials: 2 } };
  const people = workspace.getInput(config).input.people.map((member, index) => ({
    ...member, distribution: point(index === 1 || index === 2 ? 20 : 1),
  }));
  const comparison = workspace.comparisons({ ...config, people }, 2);
  assert.equal(comparison.withoutId, people[1].id);
  assert.ok(comparison.rows.some(row => row.id === "absence"));
});

test("backtest scores the saved first estimate and scope changes against the same observations", () => {
  const folder = mkdtempSync(join(tmpdir(), "kakudo-effort-backtest-"));
  try {
    const estimate = { schemaVersion: 1, modelVersion: "fixture", result: { summary: {
      original: { p50: 90, p80: 120 }, effort: { p50: 85, p80: 110 }, completion: { p50: 29 },
    } } };
    writeFileSync(join(folder, "estimate.json"), JSON.stringify(estimate));
    const records = join(folder, "observed.json");
    const observation = { id: "test", estimate: "estimate.json", estimatedOn: "2026-09-01", observedOn: "2026-11-01",
      originalScopePersonDays: 100, additionalScopePersonDays: 15, reworkPersonDays: 8, elapsedDays: 35, externalWaitDays: 5 };
    writeFileSync(records, JSON.stringify([observation]));
    const result = JSON.parse(main(["backtest", "--records", records]));
    assert.deepEqual(result.estimateDates, { recorded: 0, declaredOnly: 1 });
    assert.equal(result.cases[0].reworkPersonDays, 8);
    assert.equal(result.cases[0].externalWaitDays, 5);
    close(result.models["three-point"].originalScope.wape, 0.1);
    close(result.models.detailed.includingChanges.wape, 30 / 115);
    assert.equal(result.models["three-point"].includingChanges.coverageP80, 1);
    assert.equal(result.models.detailed.includingChanges.coverageP80, 0);
    assert.equal(result.models.detailed.includingChanges.durationMAE, 6);
    writeFileSync(records, JSON.stringify([{ ...observation, estimatedOn: observation.observedOn }]));
    assert.throws(() => main(["backtest", "--records", records]), /実績確定日は見積日より後/);

    writeFileSync(records, JSON.stringify([observation]));
    const savedAt = "2026-09-01T00:00:00.000Z";
    writeFileSync(join(folder, "estimate.json"), JSON.stringify({ ...estimate, savedAt }));
    const withTimestamp = JSON.parse(main(["backtest", "--records", records]));
    assert.deepEqual(withTimestamp.estimateDates, { recorded: 1, declaredOnly: 0 });
    assert.equal(withTimestamp.cases[0].estimateSavedAt, savedAt);
    assert.deepEqual(withTimestamp.models, result.models);
    writeFileSync(join(folder, "estimate.json"), JSON.stringify({ ...estimate, savedAt: "2026-09-02T00:00:00.000Z" }));
    assert.throws(() => main(["backtest", "--records", records]), /保存日より前/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("backtest rejects a saved estimate made after the outcome, including legacy version history", () => {
  const folder = mkdtempSync(join(tmpdir(), "kakudo-effort-saved-date-"));
  try {
    const estimate = JSON.parse(main(["estimate", "--trials", "100", "--format", "json", "--reason", "再見積の検証"]));
    assert.match(estimate.savedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(estimate.history.at(-1).savedAt, /^\d{4}-\d{2}-\d{2}T/);
    const path = join(folder, "estimate.json"), records = join(folder, "actuals.json");
    writeFileSync(records, JSON.stringify([{ id: "past", estimate: "estimate.json", estimatedOn: "2025-01-01", observedOn: "2025-02-01",
      originalScopePersonDays: 50, additionalScopePersonDays: 0, reworkPersonDays: 0, elapsedDays: 20, externalWaitDays: 0 }]));
    writeFileSync(path, JSON.stringify(estimate));
    assert.throws(() => main(["backtest", "--records", records]), /実績確定日より前に保存/);
    delete estimate.savedAt;
    writeFileSync(path, JSON.stringify(estimate));
    assert.throws(() => main(["backtest", "--records", records]), /実績確定日より前に保存/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("inverse multiplier, support, and independent appearance match the mathematical presets", () => {
  close(model.aiEffort(100, 0.6, 1), 100);
  close(model.aiEffort(100, 0.6, 0.5), 160);
  close(model.aiEffort(100, 0.6, 20), 43);
  for (const speed of [0.5, 1, 20]) close(model.aiEffort(100, 0, speed), 100);
  const spec = { kind: "discrete", rows: model.PROFILES };
  const moments = model.reciprocalExample(model.probabilityTable(spec));
  close(moments.multiplier, 3.95);
  close(moments.inverse, 0.695);
  close(moments.direct, 55.1898734177);
  close(moments.expected, 81.7);
  close(engine.independentAppearance(0.1, 10), 0.6513215599);
  assert.throws(() => model.probabilityTable({ ...spec, rows: [spec.rows[0]] }), /100%/);
  for (const shape of [{ kind: "beta", min: 0.5, max: 20, alpha: 2, beta: 4 },
    { kind: "lognormal", min: 0.5, max: 20, median: 2, logSd: 1.5 },
    { kind: "mixture", components: [{ weight: 0.7, distribution: spec }, { weight: 0.3, distribution: point(20) }] }]) {
    const table = model.probabilityTable(shape);
    close(model.sum(table.map(row => row.probability)), 1);
    assert.ok(table.every(row => row.multiplier >= 0.5 && row.multiplier <= 20));
  }
});

test("an exactly known neutral baseline is unchanged and agent execution adds no human days", () => {
  const tasks = [work("X", { agent: true, overheadIncluded: true })];
  const forecast = engine.simulate(input(tasks, [person("A", { distribution: point(1) })], { agents: 4, trials: 10, multiplierNoise: 0 }));
  assert.ok(forecast.representative.taskDetails[0].agentDays > 0);
  close(forecast.summary.effort.mean, 5);
  assert.equal(forecast.summary.parts.rework, 0);
  const trial = forecast.representative;
  close(trial.effort, model.sum(trial.schedule.flatMap(task => task.phases).map(phase => phase.effort)));
  assert.ok(trial.schedule.flatMap(task => task.phases).filter(phase => phase.name === "agent")
    .every(phase => phase.effort === 0 && !phase.person));
});

test("a person's latent multiplier is reused and an external-system shock reaches both tasks", () => {
  const wait = constant(2);
  const tasks = [work("X", { wait, system: "erp" }), work("Y", { wait, system: "erp" })];
  const outcome = engine.simulate(input(tasks, undefined, { trials: 140, risk: { external: 0.5, tools: 0 } }));
  const sample = outcome.representative;
  const latent = sample.personMultipliers.A;
  for (const row of sample.taskDetails) {
    assert.ok(Math.abs(row.multiplier - latent) <= 0.11 * latent + 1e-8);
  }
  assert.deepEqual(new Set(outcome.samples.map(sample => sample.externalDays)), new Set([4, 10]));
  assert.ok(outcome.samples.every(sample => sample.signals.external === (sample.externalDays === 10)));
});

test("one sampled scope quantity drives every task with the same source count", () => {
  const quantity = { id: "interface-operations", low: 1, base: 3, high: 8 };
  const withRate = (id, rate) => work(id, {
    effort: { low: quantity.low * rate, base: quantity.base * rate, high: quantity.high * rate },
    effortFactors: { quantity, perItem: constant(rate) },
  });
  const tasks = [withRate("X", 1), withRate("Y", 2)];
  const args = input(tasks, undefined, { ai: false, trials: 500 });
  const result = engine.simulate(args);
  const expected = triangularQuantities(args.settings.seed, args.settings.trials, quantity);
  for (const [i, sample] of result.samples.entries()) close(sample.effort, 3 * expected[i]);
  const independent = engine.simulate({ ...args, tasks: tasks.map(({ effortFactors, ...task }) => task) });
  assert.ok(result.summary.effort.p90 - result.summary.effort.p10 > independent.summary.effort.p90 - independent.summary.effort.p10);
  assert.throws(() => engine.simulate({ ...args, tasks: [tasks[0], { ...tasks[1],
    effortFactors: { ...tasks[1].effortFactors, quantity: { ...quantity, high: 9 } },
    effort: { ...tasks[1].effort, high: 18 },
  }] }), /共通規模が作業間で一致しません/);
});

function triangularQuantities(seed, trials, quantity) {
  return Array.from({ length: trials }, (_, i) => model.triangular(quantity,
    model.stream(seed ^ Math.imul(i + 1, 0x9e3779b1), "quantity/" + quantity.id)()));
}

test("the same seed reproduces paired outcomes and project quantiles come from total samples", () => {
  const task = work("L", { effort: { low: 3, base: 5, high: 15 } });
  const args = input([task, { ...task, id: "R" }], [person("A"), person("B")], { trials: 320 });
  const left = engine.simulate(args);
  const repeat = engine.simulate(args);
  assert.deepEqual(left.samples, repeat.samples);
  assert.deepEqual(left.representative, repeat.representative);
  const p80 = model.quantile(left.samples.map(row => row.effort).sort((a, b) => a - b), 0.8);
  close(left.summary.effort.p80, p80);
  assert.notEqual(left.summary.effort.p80, model.sum(left.wbs.map(row => row.simulated.p80)));
  close(left.summary.joint, model.mean(left.samples.map(sample => +(sample.inBudget && sample.onTime))));
  assert.notDeepEqual(engine.simulate({ ...args, settings: { ...args.settings, seed: 106 } }).samples, left.samples);
});

test("capacity and dependencies hold at every interval including reviewer and agent resources", () => {
  const args = input([work("X", { agent: true, resources: ["test"] }), work("Y", { agent: true, resources: ["test"] }),
    work("Z", { dependencies: ["X", "Y"], agent: true, resources: ["merge"] })],
  [person("A"), person("B")], { agents: 4, resources: { agent: 3, model: 2, review: 1, test: 1 } });
  const outcome = engine.simulate(args);
  const rows = outcome.representative.schedule;
  const byId = new Map(rows.map(row => [row.id, row]));
  const phases = rows.flatMap(row => row.phases);
  for (const task of args.tasks) {
    for (const prior of task.dependencies) assert.ok(byId.get(task.id).start >= byId.get(prior).end);
  }
  const limits = timing.capacities(args.people, outcome.settings.resources);
  for (const [resource, capacity] of limits) {
    for (const boundary of phases) {
      const count = model.sum(phases.filter(phase => phase.start <= boundary.start && phase.end > boundary.start)
        .map(phase => phase.resources[resource] ?? 0));
      assert.ok(count <= capacity, `${resource} at ${boundary.start}`);
    }
  }
  assert.throws(() => engine.simulate(input([work("X", { dependencies: ["Y"] }), work("Y", { dependencies: ["X"] })])), /循環/);
  const friday = timing.calendar("2026-12-11", ["2026-12-14"]);
  assert.equal(friday.completedAt(1).date, "2026-12-11");
  assert.equal(friday.completedAt(1.5).date, "2026-12-15");
  assert.equal(friday.wait(1, 2).work, 1);
});

test("external waits preserve their actual instant across closed days", () => {
  const day = timing.calendar("2026-12-11");
  const tasks = [work("I"), work("W1", { dependencies: ["I"] }), work("W2", { dependencies: ["W1"] })];
  const phases = new Map([
    ["I", [{ name: "work", duration: 1, resources: {} }]],
    ["W1", [{ name: "vendor", duration: 1, resources: {} }]],
    ["W2", [{ name: "vendor", duration: 1, resources: {} }]],
  ]);
  const result = timing.schedule(tasks, phases, new Map(), day, true);
  assert.equal(result.calendarDays, 3);
  assert.equal(result.workDays, 1);
  assert.equal(result.date, "2026-12-13");
  assert.deepEqual(result.criticalPath, ["I", "W1", "W2"]);
  assert.deepEqual(timing.calendar("2026-12-12").completedAt(0), { calendarDays: 0, date: "2026-12-12" });
});

test("the small assignment solver agrees with an independent exhaustive oracle", () => {
  const slow = person("A", { availability: constant(0.5), dayRate: 1 });
  const fast = person("B", { dayRate: 10 });
  const jobs = [work("X"), work("Y")];
  const source = input(jobs, [slow, fast], { ai: false, objective: "duration" });
  const forecast = engine.simulate(source);
  const reference = [];
  for (const a of [slow, fast]) {
    for (const b of [slow, fast]) {
      const workDays = a === b ? 10 / a.availability.base : Math.max(5 / a.availability.base, 5 / b.availability.base);
      reference.push({ duration: timing.calendar("2026-12-07").completedAt(workDays).calendarDays, a: a.id, b: b.id });
    }
  }
  assert.equal(forecast.planning.method, "exhaustive-assignments");
  assert.equal(forecast.planning.considered, reference.length);
  close(forecast.summary.days.p50, Math.min(...reference.map(row => row.duration)));
  const cheap = engine.simulate({ ...source, settings: { ...source.settings, objective: "cost" } });
  assert.equal(cheap.planning.allocation.X.person, "A");
  assert.equal(cheap.planning.allocation.Y.person, "A");
  const deadline = engine.simulate({ ...source, settings: { ...source.settings, objective: "deadline" } });
  assert.deepEqual(deadline.planning.allocation, engine.simulate({ ...source, settings: {
    ...source.settings, objective: "deadline", trials: 75,
  } }).planning.allocation);
});

test("quality risk adds treatment effort and failed acceptance does not count as a timely finish", () => {
  const tasks = [work("X", { qualityRisk: 0.5, difficulty: 1.4, agent: true })];
  const optimistic = engine.simulate(input(tasks, undefined, { reworkScale: 0, trials: 350 }));
  const stressed = engine.simulate(input(tasks, undefined, { reworkScale: 8, trials: 350 }));
  assert.ok(stressed.summary.parts.rework > optimistic.summary.parts.rework);
  assert.ok(stressed.summary.accepted < optimistic.summary.accepted);
  assert.ok(stressed.samples.filter(row => !row.accepted).every(row => row.finishDate === null && !row.onTime));
  assert.equal(stressed.wbs[0].acceptance, optimistic.wbs[0].acceptance);
  assert.ok(model.scalability(32, 0.28, 0.035) < model.scalability(4, 0.28, 0.035));
});

test("quality assurance is counted from actual human work and test environments from occupancy", () => {
  const qaPerson = person("A", { skills: ["qa"], availability: constant(0.5), dayRate: 100, distribution: point(20) });
  const tasks = [work("QA", { skill: "qa", aiShare: 1, qualityRisk: 0, effort: constant(10), resources: ["test"] })];
  const settings = { multiplierNoise: 0, applicabilityNoise: 0, costs: { testPerDay: 50 } };
  const accelerated = engine.simulate(input(tasks, [qaPerson], settings));
  const summary = accelerated.summary;
  close(summary.reviews.mean, summary.effort.mean);
  close(summary.costs.qualityCost, summary.costs.labor);
  assert.ok(summary.costs.qualityCost < 1000);
  const manual = engine.simulate(input(tasks, [qaPerson], { ...settings, ai: false }));
  close(manual.summary.effort.mean, 10);
  close(manual.summary.costs.testCost, 20 * 50);
});

test("low consumption cannot count as budget-compliant acceptance for unfinished trials", () => {
  const tasks = Array.from({ length: 14 }, (_, i) =>
    work("X" + i, { effort: constant(1), difficulty: 1.4, qualityRisk: 1, aiShare: 1 }));
  const summary = engine.simulate(input(tasks, undefined, { reworkScale: 8, effortBudget: 1000, trials: 800 })).summary;
  assert.equal(summary.inBudget, 1);
  assert.equal(summary.acceptedInBudget, summary.accepted);
  assert.ok(summary.accepted < 0.8);
  assert.equal(summary.acceptedEffort.p80, null);
  assert.equal(summary.completion.p80, null);
  assert.ok(Number.isFinite(summary.effort.p80));
});

test("posterior uses matched observations, retains failures and leaves unavailable records out", () => {
  const prior = model.probabilityTable({ kind: "discrete", rows: model.PROFILES });
  const ifRows = history.observations.filter(row => row.id.startsWith("T-if-"));
  const record = { ...ifRows[0], id: "future", availableAt: "2026-12-07" };
  const context = { stack: "Python/OpenAPI", model: "demo-standard", harness: "demo-harness", asOf: "2026-12-07" };
  const updated = evidence.calibrate(prior, [...ifRows, record], context);
  assert.equal(updated.matched, 7);
  assert.equal(updated.failed, 2);
  assert.equal(updated.unfinished, 2);
  assert.ok(!updated.records.includes(record.id));
  close(model.sum(updated.rows.map(row => row.probability)), 1);
  assert.notDeepEqual(updated.rows, prior);
  assert.ok(updated.byPerson.P01.every(row => row.probability > 0));
  assert.equal(evidence.calibrate(prior, ifRows, { ...context, model: "different" }).matched, 0);
});

test("assumptions, remaining work, version history and all report formats are connected", () => {
  const original = workspace.estimate({ settings: { trials: 30 } });
  const next = workspace.estimate({ settings: { trials: 30 }, progress: { REQ: { remaining: 0, actual: 3 }, GAP: { remaining: 0.5, actual: 4 } } });
  assert.equal(next.headline.actualEffort, 7);
  assert.ok(next.summary.effort.mean < original.summary.effort.mean);
  assert.ok(!next.wbs.some(task => task.dependencies.includes("REQ")));
  assert.ok(next.assumptions.affected["E-005"].tasks.some(id => id.endsWith("-DEV")));
  const first = report.versionEntry(original, [], "初回", new Date("2026-12-07T00:00:00Z"));
  const revision = report.versionEntry(next, [first], "進捗反映", new Date("2026-12-08T00:00:00Z"));
  assert.equal(revision.parent, first.id);
  assert.equal(JSON.parse(report.encode("json", next, { history: [first, revision] })).samples.length, 30);
  assert.equal(report.encode("yaml", next).split("\n")[1], '"modelVersion": "effort-1.1.0"');
  assert.match(report.encode("md", next), /見積根拠書.*異種システム/);
  assert.match(report.encode("csv", next), /"作業ID","工程"/);
  const done = workspace.estimate({ settings: { trials: 2 }, progress: Object.fromEntries(original.wbs.map(task => [task.id, 0])) });
  assert.deepEqual(done.wbs, []);
  assert.equal(done.summary.effort.p80, 0);
  assert.equal(done.summary.completion.p80, 0);
  assert.equal(done.summary.cost.mean, 0);
});

test("only comparable records actually used by the forecast change the evidence label", () => {
  const project = scenarios.projects.find(item => item.id === "if");
  const analogy = { id: "past-api-implementation", level: "task", quality: project.quality, ai: "off", completed: true,
    family: project.family, stage: "implementation", unit: "units", effort: 12, size: 6, availableAt: "2025-04-03", synthetic: false };
  const unrelated = { ...analogy, id: "unrelated", unit: "rows" };
  const input = { bundle: { schemaVersion: 1, requirements: project.requirements, history: [analogy, unrelated] },
    settings: { trials: 4 } };
  const unused = workspace.estimate(input);
  assert.equal(unused.confidence.actualReferences, 0);
  assert.equal(unused.confidence.level, "参考値（合成・仮定）");
  const used = workspace.estimate({ ...input, baselineMode: "analogy" });
  assert.equal(used.confidence.actualReferences, 1);
  assert.equal(used.confidence.level, "要検証（実績を一部使用）");
  assert.ok(used.wbs.some(task => task.basis.weightedFrom === "analogy"));
});

test("all eight projects and fifteen phenomena run with traceable task and project retrieval", () => {
  assert.equal(scenarios.projects.length, 8);
  assert.equal(scenarios.presets.length, 15);
  for (const scenario of scenarios.presets) {
    const result = workspace.estimate({ preset: scenario.id, settings: { trials: 4 } });
    assert.ok(result.wbs.length > 0 && result.wbs.every(task => task.requirements.length && task.acceptance && task.basis.revision));
  }
  assert.equal(retrieval.status.embedding_model, "cl-nagoya/ruri-v3-310m");
  assert.equal(retrieval.status.reranker_model, "cl-nagoya/ruri-v3-reranker-310m");
  assert.equal(retrieval.status.mode, "snapshot");
  for (const key of ["if/project", "if/implementation"]) {
    assert.ok(retrieval.queries[key].results.some(row => row.synthetic && Number.isFinite(row.embedding) && Number.isFinite(row.reranker)));
  }
  const fromIF = workspace.estimate({ bundle: retrieval.integration, settings: { trials: 4 } });
  assert.ok(fromIF.size.counts.mappings > 0);
  assert.ok(fromIF.wbs.some(task => task.sources.some(source => source.kind === "kakudo-design")));
});

test("temporal backtesting never trains with records first available after its forecast date", () => {
  for (const row of outcomes) {
    const result = predictions(row, 12);
    const learned = new Set([...result.trainingIds, ...result.analogIds, ...result.calibration]);
    assert.ok(learned.size > 0);
    assert.equal(result.answers.size, 8);
    for (const record of [...history.records, ...history.observations]) {
      if (learned.has(record.id)) assert.ok(record.availableAt < row.asOf);
    }
    assert.ok(!learned.has(row.id));
  }
});

test("value of information and investment use economic decision rules", () => {
  const samples = [
    { onTime: true, inBudget: true, effort: 10, signals: { scope: false } },
    { onTime: false, inBudget: true, effort: 30, signals: { scope: true } },
  ];
  const expect = evidence.lossInformation(samples, [{ signal: "scope", cost: 4, sensitivity: 1, specificity: 1 }],
    { reserveCost: 10, lateLoss: 50, budgetLoss: 0, protectedLate: 1, protectedBudget: 0 });
  close(expect.evpi, 5);
  close(expect.studies[0].evsi, 5);
  close(expect.studies[0].net, 1);
  close(expect.studies[0].explainedVariance, 100);
  const plan = evidence.investment(30, { initial: 80, maintenance: 0, discount: 0, annualProjects: 4, years: 1 });
  assert.equal(plan.breakEven, 3);
  close(plan.npv, 40);
});
