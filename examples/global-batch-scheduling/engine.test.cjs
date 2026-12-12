"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { loadFixture } = require("./test-fixture.cjs");
const { normalize, day, clock, DAY, SECOND } = require("../../src/kakudo/js/batch/model.js");
const { toUtc, prepare } = require("../../src/kakudo/js/batch/calendar.js");
const { dispatch, offsetVariants } = require("../../src/kakudo/js/batch/scheduler.js");
const { collect, verify, rolling } = require("../../src/kakudo/js/batch/loads.js");
const { evaluate, run } = require("./analysis.js");
const { fluid } = require("../../src/kakudo/js/batch/recovery.js");
const { create, presets } = require("./presets.js");
const { project, clusterSites } = require("./site-map.js");
const { importWorkload } = require("../../src/kakudo/js/batch/profiles.js");
const cloud = require("../../src/kakudo/js/cloud/engine.js");
const workloadEngine = require("../../src/kakudo/js/workload/simulation.js");

const iso = (value) => new Date(value).toISOString();
const options = { map: false };
const close = (actual, expected, epsilon = 1e-8) => assert.ok(Math.abs(actual - expected) < epsilon, actual + " ≠ " + expected);

function checkInput(input, overrides = {}) {
  const model = normalize(input), calendar = prepare(model);
  const offsets = offsetVariants(model).current;
  return { model, calendar, offsets, ...run(model, calendar, offsets, overrides) };
}

test("Serviceの応答時間目標を持つ場合、容量がすべて満たされても配置判断は条件付きになる", () => {
  const { input, job, catalog } = loadFixture();
  input.jobs = [job("periodic")];
  input.trials = 20;
  const service = { cpu: 1, baseMemoryGb: 1, requestsPerSecond: 100, users: 200 };
  input.sites[0].service = service;
  const capacity = evaluate(input, { ...options, catalog });
  assert.equal(capacity.decision.status, "fit");
  input.sites[0].service = { ...service, latencyTargetMs: 1 };
  const withTarget = evaluate(input, { ...options, catalog });
  assert.equal(withTarget.simulation.selected.jointSatisfaction, 1);
  assert.equal(withTarget.decision.recommendation, capacity.decision.recommendation);
  assert.equal(withTarget.decision.status, "conditional");
  assert.match(withTarget.decision.conditions.join(" "), /応答時間は未評価/);
  assert.deepEqual(withTarget.decision.risks.find(risk => risk.id === "unmeasured-latency").targets, [{ siteId: "a", targetMs: 1 }]);
});

test("case A: 24 UTC schedules preserve 3.2 core average and achieve the four-core lower bound", () => {
  const input = create("stagger");
  input.trials = 0;
  const report = evaluate(input, options);
  assert.equal(new Set(input.sites.map(({ id }) => id)).size, 24);
  assert.ok(new Set(input.sites.map(({ timeZone }) => timeZone)).size >= 18);
  assert.equal(Object.keys(presets).length, 16);
  assert.equal(report.search.candidates.length, 5);
  assert.equal(report.validation.target, 24 * 96);
  assert.equal(report.concurrency.lowerBound, 4);
  assert.equal(report.concurrency.excessSlots, 0);
  assert.equal(report.baseline.peaks.batch.peaks.cpu, 24);
  close(report.baseline.peaks.batch.means.cpu, 3.2);
  const batch = report.workload.assessment.peaks.batch;
  close(batch.peaks.cpu, 4);
  close(batch.means.cpu, 3.2);
  close(batch.integrals.cpu, report.baseline.peaks.batch.integrals.cpu);
  close(1 - batch.peaks.cpu / report.baseline.peaks.batch.peaks.cpu, 5 / 6);
  const offsets = report.search.candidates.find(({ id }) => id === "uniform").offsets;
  assert.deepEqual(Object.values(offsets).sort((a, b) => a - b), Array.from({ length: 24 }, (_, index) => 37.5 * index));
  assert.ok(report.search.candidates.find(({ id }) => id === "greedy").peaks.batch.peaks.cpu < 24);
  assert.ok(report.schedule.occurrences.some(({ carryIn }) => carryIn));
  assert.ok(report.schedule.occurrences.some(({ carryOut }) => carryOut));
  assert.equal(report.decision.recommendation, "shared");
});

test("hash offsets depend on job identity and the search returns a verified incumbent at zero budget", () => {
  const input = create("stagger");
  input.trials = 0;
  const a = offsetVariants(normalize(input)).hash;
  input.jobs.reverse();
  input.seed++;
  assert.deepEqual(offsetVariants(normalize(input)).hash, a);
  input.timeLimitMs = 0;
  const report = evaluate(input, options);
  assert.deepEqual(report.search.candidates.map(({ id }) => id), ["current"]);
  assert.equal(report.search.complete, false);
  assert.equal(report.validation.target, 2304);
});

test("the international preset rebalances an already staggered plan within each site's real time zone", () => {
  const input = create();
  const report = evaluate(input, options);
  const inPeriod = (plan) => new Map(plan.occurrences.filter(({ carryIn }) => !carryIn).map((row) => [row.siteId, row]));
  const before = inPeriod(report.currentSchedule), after = inPeriod(report.schedule);
  assert.equal(before.size, 24);
  assert.equal(after.size, 24);
  assert.ok(new Set([...before.values()].map(({ startUtc }) => startUtc)).size >= 22);
  assert.deepEqual([report.concurrency.before, report.concurrency.after], [6, 4]);
  for (const job of report.schedule.jobs) {
    const old = before.get(job.siteId), next = after.get(job.siteId);
    assert.equal(old.releaseUtc, next.releaseUtc);
    assert.equal(old.deadlineUtc, next.deadlineUtc);
    assert.equal(old.freshnessUtc, next.freshnessUtc);
    assert.equal(next.meetsDeadline, true);
    const elapsed = (Date.parse(next.startUtc) - Date.parse(next.releaseUtc)) / SECOND;
    assert.ok(elapsed >= job.earliestStartSeconds && elapsed <= job.latestStartSeconds, job.id);
  }
  for (const id of ["bengaluru", "sydney"]) assert.equal(before.get(id).startUtc, after.get(id).startUtc);
  assert.match(before.get("toronto").startUtc, /^2026-10-21T00:07/);
  assert.match(before.get("toronto").startLocal, /^2026-10-20T20:07/);
  const window = (resources) => Object.values(resources).find(({ kind }) => kind === "api").checks.find(({ kind }) => kind === "window");
  assert.equal(Math.round(window(report.search.candidates[0].resources).observed), 912);
  assert.equal(Math.round(window(report.workload.resources).observed), 678);
  assert.ok(report.simulation.selected.apiExceedanceProbability > 0);
  assert.ok(report.simulation.selected.jointSatisfaction >= input.architecture.targetReliability);

  input.sites.find(({ id }) => id === "tokyo").timeZone = "Asia/Taipei";
  input.trials = 0;
  const changed = inPeriod(evaluate(input, options).currentSchedule).get("tokyo");
  assert.equal(changed.startLocal, before.get("tokyo").startLocal);
  assert.equal(Date.parse(changed.startUtc) - Date.parse(before.get("tokyo").startUtc), 3600 * SECOND);
});

test("map clusters retain each site and keep nearby markers selectable on a narrow viewport", () => {
  const sites = create().sites, width = 336, height = 168;
  assert.equal(sites.filter(({ location }) => location).length, 24);
  const groups = clusterSites(sites, width, height);
  assert.deepEqual(groups.flatMap((group) => group.sites.map(({ id }) => id)).sort(), sites.map(({ id }) => id).sort());
  const tokyo = groups.find(({ sites }) => sites.some(({ id }) => id === "tokyo"));
  assert.ok(tokyo.sites.some(({ id }) => id === "osaka"));
  assert.ok(tokyo.x > project(0, 0, width, height).x);
  assert.deepEqual(project(0, 0, width, height), { x: width / 2, y: height / 2 });
  for (const [index, group] of groups.entries()) {
    assert.ok(group.x >= 16 && group.x <= width - 16 && group.y >= 16 && group.y <= height - 16);
    for (const other of groups.slice(index + 1)) assert.ok(Math.hypot(group.x - other.x, group.y - other.y) >= 34);
  }
});

test("map coordinates are optional and validated independently of the site's time zone", () => {
  const { input, job } = loadFixture();
  input.jobs = [job("map")];
  assert.equal(evaluate(input, options).sites[0].location, null);
  const location = { latitude: -33.8714, longitude: 151.2125 };
  input.sites[0].location = location;
  const report = evaluate(input, options);
  assert.deepEqual(report.sites[0].location, location);
  assert.equal(report.sites[0].timeZone, "UTC");
  input.sites[0].location = { latitude: -91, longitude: 0 };
  assert.throws(() => normalize(input), /緯度/);
  input.sites[0].location = { latitude: 0, longitude: 181 };
  assert.throws(() => normalize(input), /経度/);
});

test("IANA conversion handles half-hour offsets, missing times and both folds of autumn DST", () => {
  const policy = { gap: "skip", fold: "earlier" }, zone = "America/New_York";
  const spring = day("2026-03-08"), fall = day("2026-11-01");
  assert.equal(toUtc(spring + clock("02:30"), zone, policy), null);
  assert.equal(iso(toUtc(spring + clock("02:30"), zone, { ...policy, gap: "forward" })), "2026-03-08T07:30:00.000Z");
  assert.equal(iso(toUtc(fall + clock("01:30"), zone, policy)), "2026-11-01T05:30:00.000Z");
  assert.equal(iso(toUtc(fall + clock("01:30"), zone, { ...policy, fold: "later" })), "2026-11-01T06:30:00.000Z");
  assert.equal((toUtc(spring + DAY, zone, policy) - toUtc(spring, zone, policy)) / SECOND / 3600, 23);
  assert.equal((toUtc(fall + DAY, zone, policy) - toUtc(fall, zone, policy)) / SECOND / 3600, 25);
  assert.equal(iso(toUtc(day("2026-03-09") + clock("01:15"), "Asia/Kolkata", policy)), "2026-03-08T19:45:00.000Z");
});

test("calendar schedules keep local time while elapsed schedules retain 24-hour spacing across DST", () => {
  const { input, job } = loadFixture();
  input.start = "2026-03-07T12:00:00Z";
  input.end = "2026-03-10T12:00:00Z";
  input.sites[0].timeZone = "America/New_York";
  input.jobs = [
    job("wall", { schedule: { kind: "local", times: ["12:15"] } }),
    job("elapsed", { schedule: { kind: "elapsed", periodSeconds: 86400, anchor: "2026-03-07T17:15:00Z" } }),
  ];
  const actual = evaluate(input, options).currentSchedule.occurrences;
  const outputs = (id) => actual.filter(({ jobId }) => id === jobId).map(({ startUtc, startLocal }) => [startUtc, startLocal]);
  assert.deepEqual(outputs("wall").map(([time]) => time), ["2026-03-07T17:15:00.000Z", "2026-03-08T16:15:00.000Z", "2026-03-09T16:15:00.000Z"]);
  assert.deepEqual(outputs("elapsed").map(([, time]) => time.slice(11, 16)), ["12:15", "13:15", "13:15"]);
  input.jobs[0].schedule.times = ["02:30"];
  const skipped = evaluate(input, options).currentSchedule.calendarOmissions;
  assert.deepEqual(skipped.map(({ localTime, wouldShiftToUtc }) => [localTime, wouldShiftToUtc]),
    [["2026-03-08T02:30:00.000", "2026-03-08T07:30:00.000Z"]]);
});

test("weekly and cross-midnight work windows honor shifts, holidays and maintenance", () => {
  const { input, job } = loadFixture();
  input.start = "2026-03-08T00:00:00Z";
  input.end = "2026-03-16T00:00:00Z";
  Object.assign(input.sites[0], { timeZone: "UTC", shifts: [{ start: "22:00", end: "04:00", days: [1] }],
    holidays: ["2026-03-09"] });
  input.jobs = [job("weekly", { schedule: { kind: "local", weekdays: [1], times: ["23:50"] }, availability: "shift" }),
    job("overnight", { schedule: { kind: "once", times: ["2026-03-10T23:55:00Z"] },
      windows: [["23:00", "01:00"]], durationSeconds: 900, deadlineSeconds: 1000 })];
  const report = evaluate(input, options).currentSchedule.occurrences;
  assert.equal(report.find(({ jobId }) => jobId === "weekly").status, "unplaced");
  assert.equal(report.find(({ jobId }) => jobId === "overnight").endUtc, "2026-03-11T00:10:00.000Z");
  input.sites[0].holidays = [];
  input.sites[0].maintenance = [{ start: "23:30", end: "23:55", days: [1] }];
  const deferred = evaluate(input, options).currentSchedule.occurrences.find(({ jobId }) => jobId === "weekly");
  assert.equal(deferred.startUtc, "2026-03-09T23:55:00.000Z");
});

test("dependency-triggered jobs wait for the parent and retain their original data deadline", () => {
  const { input, job } = loadFixture();
  input.jobs = [
    job("first", { durationSeconds: 120, currentOffsetSeconds: 300 }),
    job("after", { schedule: { kind: "after", jobId: "first" }, currentOffsetSeconds: 10, durationSeconds: 60, deadlineSeconds: 500 }),
    job("mutex", { currentOffsetSeconds: 300, exclusionGroup: "file", durationSeconds: 30 }),
  ];
  input.jobs[0].exclusionGroup = "file";
  const { calendar, execution, check } = checkInput(input);
  const byId = (id) => calendar.byJob.get(id).find(({ release }) => release >= Date.parse(input.start));
  const first = byId("first"), after = byId("after"), mutex = byId("mutex");
  const finish = execution.results[first.index].end;
  assert.equal(execution.results[after.index].start, finish + 10000);
  assert.equal(execution.results[mutex.index].start, finish);
  assert.equal(after.release, first.release);
  assert.equal(check.deadlineRate, 1);
  input.jobs[1].deadlineSeconds = 440;
  assert.ok(checkInput(input).check.counts.deadline > 0);
  input.jobs[0].dependencies = ["after"];
  assert.throws(() => normalize(input), /循環依存/);
});

test("independent validation detects forged starts, dependencies, exclusions and deadlines", () => {
  const { input, job } = loadFixture();
  input.jobs = [job("a", { exclusionGroup: "file" }),
    job("b", { dependencies: ["a"], exclusionGroup: "file", deadlineSeconds: 260 })];
  const { model, calendar, offsets } = checkInput(input);
  const execution = dispatch(model, calendar, offsets);
  const first = calendar.byJob.get("b").find(({ release }) => release >= model.start);
  const index = first.index;
  const run = execution.runs.find((run) => run.index === index);
  run.start = first.release - 1000;
  run.end += 300000;
  Object.assign(execution.results[index], { start: run.start, end: run.end });
  const loads = collect(model, calendar, execution);
  const check = verify(model, calendar, execution, loads, { offsets });
  for (const code of ["start", "dependency", "concurrency", "deadline", "freshness", "offset"]) assert.ok(check.counts[code] > 0, code);
});

test("Queue, Skip, opt-in Merge and explicit Overlap use different execution results", () => {
  const { input, job } = loadFixture();
  input.jobs = [job("work", { schedule: { kind: "elapsed", periodSeconds: 60, anchor: input.start },
    durationSeconds: 100, deadlineSeconds: 3000, latestStartSeconds: 2400, policy: "skip" })];
  assert.throws(() => normalize(input), /Skip\/Merge/);
  input.jobs[0].acceptResultChange = true;
  const skipped = checkInput(input).check;
  assert.ok(skipped.skipped > 0);
  assert.ok(skipped.deadlineRate < 1);
  input.jobs[0].policy = "merge";
  const merged = checkInput(input);
  assert.ok(merged.check.merged > 0);
  for (const attempt of merged.execution.runs.filter((run) => run.members.length > 1)) {
    assert.equal(attempt.work, attempt.members.length * 100000);
  }
  input.jobs[0].policy = "queue";
  assert.equal(checkInput(input).loads.peaks.batch.peaks.concurrency, 1);
  input.jobs[0].policy = "overlap";
  input.jobs[0].maxConcurrency = 2;
  assert.equal(checkInput(input).loads.peaks.batch.peaks.concurrency, 2);
});

test("batch and service loads share an exact axis and DB constraints survive VM separation", () => {
  const { input, job } = loadFixture();
  input.sites[0].service = { cpu: 2, baseMemoryGb: 1, requestMemoryGb: 0.25, usage: { db: 3 } };
  input.sites[0].businessHours = [["00:00", "24:00"]];
  input.resources = [{ id: "db", kind: "db", scope: "global", capacity: 4, unit: "connections" }];
  input.jobs = [job("load", { usage: { db: 2 } })];
  const report = evaluate(input, options);
  close(report.workload.assessment.peaks.shared.peaks.cpu, 3);
  close(report.workload.assessment.peaks.shared.peaks.memory, 1.75);
  assert.equal(report.workload.resources.db.checks[0].observed, 5);
  assert.equal(report.workload.db.connections, 5);
  assert.ok(report.decision.compared.every(({ protection }) => protection.dbExceeded));
  assert.equal(report.decision.recommendation, null);
  input.resources[0].capacity = null;
  assert.equal(evaluate(input, options).decision.status, "unknown");
});

test("system-scoped capacities are shared only by callers of the same system", () => {
  const { input, job } = loadFixture();
  input.sites[0].systems = { database: "one" };
  input.sites.push({ ...input.sites[0], id: "b", systems: { database: "two" } });
  input.resources = [{ id: "db", kind: "db", scope: "system", system: "database", capacity: 3, unit: "connections" }];
  input.jobs = [job("a", { usage: { db: 2 } }), job("b", { siteId: "b", usage: { db: 2 } })];
  let check = checkInput(input);
  assert.equal(check.loads.dbConnections, 4);
  assert.deepEqual(Object.keys(check.loads.resources).sort(), ["db:one", "db:two"]);
  assert.equal(check.check.resourceViolations, 0);
  input.sites[1].systems.database = "one";
  check = checkInput(input);
  assert.equal(check.loads.resources["db:one"].checks[0].observed, 4);
  assert.equal(check.check.resourceViolations, 1);
});

test("rolling API limits detect bursts and include carry-in without double counting endpoints", () => {
  const { input, job } = loadFixture();
  input.resources = [{ id: "api", kind: "api", mode: "rate", capacity: 1, windowSeconds: 60,
    windowLimit: 12, burstSeconds: 1, burstLimit: 6 }];
  input.jobs = [job("a", { schedule: { kind: "once", times: ["2026-03-08T23:59:30Z", input.start] },
    usage: { api: { total: 8, bursts: [{ atSeconds: 0, count: 8 }] } }, policy: "overlap", maxConcurrency: 2 })];
  const { loads } = checkInput(input);
  const api = loads.resources.api;
  assert.equal(api.peak, 0);
  assert.equal(api.total, 8);
  assert.deepEqual(api.checks.map(({ kind, observed }) => [kind, observed]), [["capacity", 0], ["window", 16], ["burst", 8]]);
  assert.equal(rolling([[0, 150, 0]], [[0, 5], [60, 5]], 60, 0, 150).observed, 5);
});

test("carry-out attempts are checked past the horizon and a shorter successful run keeps its call count", () => {
  const { input, job } = loadFixture();
  input.resources = [{ id: "api", kind: "api", mode: "rate", capacity: 10, burstLimit: 5 }];
  input.jobs = [job("tail", { schedule: { kind: "once", times: ["2026-03-09T00:29:55Z"] },
    usage: { api: { total: 8, bursts: [{ atSeconds: 15, count: 8 }] } }, durationSeconds: 20 })];
  const { loads, check } = checkInput(input);
  assert.equal(loads.resources.api.total, 0);
  assert.equal(loads.resources.api.checks[1].observed, 8);
  assert.equal(check.resourceViolations, 1);
  assert.ok(loads.verifiedTo > Date.parse(input.end));
  input.jobs[0].schedule.times = [input.start];
  assert.equal(checkInput(input, { durations: [4000] }).loads.resources.api.total, 8);
});

for (const overlap of [false, true]) {
  test("case " + (overlap ? "C: coincident" : "B: staggered") + " peaks round up to real SKU capacities", () => {
    const { input, job, catalog } = loadFixture();
    input.architecture.maxReplicas = 1;
    const pivot = "2026-03-09T00:15:00Z";
    input.sites[0].service = { timeline: [
      { start: input.start, end: pivot, cpu: overlap ? 4 : 1, baseMemoryGb: 1 },
      { start: pivot, end: input.end, cpu: overlap ? 1 : 4, baseMemoryGb: 1 },
    ] };
    input.jobs = [job("batch", { schedule: { kind: "once", times: [input.start] }, cpu: 4,
      latestStartSeconds: 0, durationSeconds: 120 })];
    const result = evaluate(input, { ...options, catalog });
    close(result.pooling.sharedPeak, overlap ? 8 : 5);
    close(result.pooling.separatedPeak, 8);
    close(result.pooling.benefit, overlap ? 0 : 0.375);
    const shared = result.decision.compared.find(({ key }) => key === "shared");
    const separate = result.decision.compared.find(({ key }) => key === "dedicated");
    close(shared.requiredVcpuAtReference, (overlap ? 8 : 5) / 0.7);
    assert.equal(shared.vcpu, overlap ? 16 : 8);
    assert.deepEqual(separate.pools.map(({ vcpu }) => vcpu), [8, 8]);
    for (const pool of separate.pools) close(pool.requiredVcpu, 4 / 0.7);
  });
}

test("on-demand fixed costs, minimum billing and startup lateness are evaluated separately", () => {
  const { input, job, catalog } = loadFixture();
  input.architecture.onDemand = { startupSeconds: 12, minBillingSeconds: 60, prewarmSeconds: 0 };
  input.architecture.costs.stoppedStorageGb = 7;
  input.jobs = [job("batch", { schedule: { kind: "once", times: [input.start] }, latestStartSeconds: 0,
    deadlineSeconds: 12, durationSeconds: 5 })];
  let report = evaluate(input, { ...options, catalog });
  let candidate = report.decision.compared.find(({ id }) => id === "onDemand");
  assert.equal(candidate.status, "infeasible");
  assert.equal(candidate.startupDelaySeconds, 12);
  assert.equal(candidate.protection.deadlineRate, 0);
  assert.equal(report.validation.deadlineRate, 1);
  input.jobs[0].latestStartSeconds = 30;
  input.jobs[0].deadlineSeconds = 60;
  report = evaluate(input, { ...options, catalog });
  candidate = report.decision.compared.find(({ id }) => id === "onDemand");
  close(candidate.paidHours, 60 / 1800 * 730);
  assert.ok(candidate.costs.onDemandCompute < report.decision.compared.find(({ id }) => id === "dedicated").costs.batchCompute);
  close(candidate.costs.temporaryStorage, 7 * 0.02);
});

test("a CPU quota can protect Service and exclude Batch completion under fixed capacity", () => {
  const { input, job, catalog } = loadFixture();
  input.architecture.controls = { batchCpu: 0.5 };
  input.jobs = [job("bounded", { deadlineSeconds: 121 })];
  const report = evaluate(input, { ...options, catalog });
  const controlled = report.decision.compared.find(({ id }) => id === "controlled");
  assert.equal(controlled.status, "infeasible");
  assert.equal(controlled.protection.serviceSeconds, 0);
  assert.ok(controlled.protection.projectedAdditionalMisses > 0);
});

test("case D: the recovery model retains 96 jobs and clears only when service exceeds arrivals", () => {
  close(fluid(96, 1.6, 3), 68.57142857142857);
  assert.equal(fluid(96, 1.6, 1.6), null);
  assert.equal(fluid(96, 1.6, 1.2), null);
  const input = create("retry-storm");
  input.trials = 0;
  input.jobs[0].retry.idempotent = null;
  const { recovery } = evaluate(input, options);
  assert.equal(recovery.backlog, 96);
  assert.equal(recovery.carryIn, 0);
  assert.equal(recovery.policies.find(({ id }) => id === "roundRobin").held, 4);
  assert.equal(recovery.policies.find(({ id }) => id === "roundRobin").recovered, 92);
  assert.ok(recovery.policies.find(({ id }) => id === "fixed").retryPeakPerMinute >
    recovery.policies.find(({ id }) => id === "roundRobin").retryPeakPerMinute);
});

test("runtime retries respect timeouts, outage windows and the idempotency gate", () => {
  const { input, job } = loadFixture();
  input.resources = [{ id: "partner", kind: "api", capacity: 10 }];
  input.jobs = [job("retry", { schedule: { kind: "once", times: [input.start] }, usage: { partner: 1 },
    durationSeconds: 10, retry: { limit: 2, intervalSeconds: 12, idempotent: true, policy: "fixed" } })];
  const start = Date.parse(input.start);
  const outage = { start, end: start + 12000, resource: "partner" };
  const run = checkInput(input, { outage });
  assert.deepEqual(run.execution.runs.map(({ start: at, status }) => [(at - start) / SECOND, status]), [[0, "outage"], [13, "completed"]]);
  input.jobs[0].retry.idempotent = null;
  assert.equal(checkInput(input, { outage }).check.counts.idempotency, 1);
  input.jobs[0].retry.timeoutSeconds = 4;
  assert.ok(checkInput(input).execution.runs.some(({ status }) => status === "timeout"));
});

test("reproducible empirical durations and shared trials flow through the cloud-sizing input", () => {
  const { input, job, catalog } = loadFixture();
  input.jobs = [job("sampled", { schedule: { kind: "once", times: [input.start] }, deadlineSeconds: 700 })];
  input.history = [
    { jobId: "sampled", durationSeconds: 60, source: "observed" },
    { jobId: "sampled", durationSeconds: 100, source: "observed" },
  ];
  input.trials = 40;
  const a = evaluate(input, { ...options, catalog }), b = evaluate(input, { ...options, catalog });
  assert.deepEqual(a.simulation, b.simulation);
  assert.deepEqual(a.workload.trials, b.workload.trials);
  assert.deepEqual(new Set(a.simulation.perTrial.shared.map(({ duration }) => duration)), new Set([60, 100]));
  assert.deepEqual(a.simulation.perTrial.shared.map(({ cpu }) => cpu), a.simulation.perTrial.dedicated.map(({ cpu }) => cpu));
  assert.equal(a.workload.schema_version, "kakudo.workload-profile.v1");
  assert.equal(cloud.generateTrials(a.workload).length, 40);
  close(cloud.requiredVcpu(a.workload).requiredVcpu, 1 / 0.7);
  const scaled = cloud.scaleProfile(a.workload, { userFactor: 2 });
  assert.ok(scaled.trials.every(({ dbQps }) => Number.isFinite(dbQps)));
  close(cloud.requiredVcpu(scaled).demandVcpu, 1);
  assert.equal(a.schedule.schema_version, "kakudo.schedule-profile.v1");
  assert.ok(a.schedule.occurrences[0].startJst.startsWith("2026-03-09T09:"));
});

test("Workload Profile bindings reuse Service and per-batch estimates without inventing a calendar", () => {
  const { input, job, catalog } = loadFixture();
  input.jobs = [job("profile-batch")];
  input.resources = [{ id: "api", kind: "api", mode: "rate", capacity: 500, unit: "calls/s" }];
  input.workloadBinding = { siteId: "a", batchJobs: { sync: "profile-batch" } };
  const workload = {
    schema_version: "kakudo.workload-profile.v1", source: "workload-analysis", runtime: "python",
    memory: { baseGB: 4, perConcurrentGB: 0.04 }, peakRps: 10, users: 180,
    cpuSecondsPerRequest: { low: 0.07, base: 0.1, high: 0.2 }, elapsedSecondsPerRequest: 0.5,
    batchJobs: [{ id: "sync", durationSeconds: 81, cpu: 2, memoryGb: 1.3, usage: { api: 9 } }],
  };
  const mapped = importWorkload(input, workload);
  assert.equal(mapped.jobs[0].durationSeconds, 81);
  assert.equal(mapped.jobs[0].schedule.anchor, input.jobs[0].schedule.anchor);
  close(mapped.sites[0].service.cpu, 1);
  close(mapped.sites[0].service.requestMemoryGb, 0.2);
  const report = evaluate({ ...input, workloadProfile: workload }, { ...options, catalog });
  assert.equal(report.workload.workloadSource.source, "workload-analysis");
  assert.equal(report.workload.assessment.peaks.batch.peaks.cpu, 2);
  assert.ok(report.workload.resources.api.total > 0);
});

test("batch placement distinguishes a conditional profile from one without an application target", () => {
  const { input, job, catalog } = loadFixture();
  input.jobs = [job("summary")];
  const workloadProfile = { schema_version: "kakudo.workload-profile.v1", deployment_service: "参照API",
    project: { source_directories: ["src"] }, scan_coverage: { status: "complete" }, peakRps: 2, users: 20,
    memory: { baseGB: 1, perConcurrentGB: 0.1 }, cpuSecondsPerRequest: 0.02, elapsedSecondsPerRequest: 0.1,
    db: { mode: "none", qpsAtPeak: 0 } };
  const read = { ...input, workloadProfile };
  const held = evaluate(read, { ...options, catalog }).decision;
  assert.equal(held.status, "unknown");
  assert.equal(held.recommendation, null);
  assert.match(held.reasons.join(" "), /取込先|拠点またはBatchジョブが未指定/);

  const bound = { ...read, workloadBinding: { siteId: "a" } };
  const conditional = evaluate(bound, { ...options, catalog }).decision;
  assert.equal(conditional.status, "conditional");
  assert.ok(conditional.recommendation);
  assert.equal(conditional.workloadReview.destination, "Service a");
  assert.match(conditional.workloadReview.conditions.join(" "), /計測条件が記録されていません/);

  const complete = { ...workloadProfile, simulation: { input_basis: { note: "検証環境の平日負荷" } } };
  assert.equal(evaluate({ ...bound, workloadProfile: complete }, { ...options, catalog }).decision.status, "fit");
  const partial = { ...complete, scan_coverage: { status: "incomplete" } };
  assert.equal(evaluate({ ...bound, workloadProfile: partial }, { ...options, catalog }).decision.recommendation, null);
});

test("負荷推定の注意事項を保持したまま必要な容量を満たす配置を推奨する", () => {
  const { input, job, catalog } = loadFixture();
  input.jobs = [job("periodic")];
  input.trials = 20;
  input.workloadBinding = { siteId: "a" };
  const scan = { project: { name: "ready-api", primary_language: "Python", runtime: [], source_directories: ["src"] },
    coverage: { status: "complete", analysed_fraction: 1 }, manifest_evidence: [], processes: [{
      id: "ready", file: "src/api.py", name: "ready", line: 3, kind: "api", inputs: {},
      routes: [{ method: "GET", line: 3 }], events: [], time: { terms: [[]] }, space: { terms: [[]] },
    }] };
  const profile = workloadEngine.simulate(scan, { limits: { ...workloadEngine.defaults(), batch_runs_per_day: [0, 0, 0] },
    reference_items: 100, trials: 32, seed: 42, deployment_service: "Ready", note: "検証環境の昼間ピーク" });
  const advisory = "最大実行時間、SLAと必要な冗長化は未確認です。";
  assert.deepEqual(profile.unknowns, [advisory]);
  const result = evaluate({ ...input, workloadProfile: profile }, { ...options, catalog });
  assert.equal(result.simulation.selected.jointSatisfaction, 1);
  assert.equal(result.decision.status, "fit");
  assert.equal(result.decision.recommendation, "shared");
  assert.ok(result.decision.unknowns.includes(advisory));
  assert.ok(result.workload.unknowns.includes(advisory));

  input.workloadBinding.dbQueriesResource = "db";
  input.resources = [{ id: "db", kind: "db", mode: "rate", capacity: 1 }];
  const legacy = { ...profile, db: { mode: "managed", engine: "postgres", qpsAtPeak: 0.5, queriesPerRequest: 0.5 }, trials: [],
    unknowns: ["DB件数は、検出または指定できた発行分の概算です。"] };
  const held = evaluate({ ...input, workloadProfile: legacy }, { ...options, catalog });
  assert.equal(held.decision.recommendation, null);
  assert.match(held.decision.workloadReview.pending.join(" "), /DBクエリ需要/);
});

test("Workload Profile import preserves configured DB usage for unknown demand and accepts verified zero", () => {
  const { input, job } = loadFixture();
  input.sites[0].service = { offHoursFactor: 1, usage: { queries: 25 } };
  input.jobs = [job("batch", { usage: { queries: 120 } })];
  input.resources = [{ id: "queries", kind: "db", mode: "rate", capacity: 100, unit: "queries/s" }];
  input.workloadBinding = { siteId: "a", dbQueriesResource: "queries", aggregateBatchJobId: "batch" };
  const scan = { project: { name: "db-fixture", runtime: [], primary_language: null },
    coverage: { status: "complete", analysed_fraction: 1 }, manifest_evidence: [], processes: [] };
  const settings = { trials: 3, seed: 42, reference_items: 100, limits: workloadEngine.defaults(),
    operations: [{ name: "HTTP処理", trigger: "http", frequency: [1, 1, 1] }] };

  for (const database of [{ mode: "auto" }, { mode: "managed", engine: "postgres" }]) {
    const unknown = JSON.parse(JSON.stringify(workloadEngine.simulate(scan, { ...settings, database })));
    const mapped = importWorkload(input, unknown);
    assert.equal(mapped.sites[0].service.usage.queries, 25);
    assert.equal(mapped.jobs[0].usage.queries, 120);
    assert.equal(checkInput(mapped).loads.resources.queries.peak, 26);
    assert.ok(mapped.unknowns.includes("a のDBクエリ需要を確認してください。"));
    assert.equal(unknown.db.qpsAtPeak, null);
    assert.equal(unknown.db.queriesPerRequest, null);
    assert.ok(unknown.trials.every(({ dbQps, independent }) => dbQps === null && independent.dbQps === null));

    const legacy = { ...unknown, db: { ...unknown.db, queriesPerRequest: 0 },
      trials: unknown.trials.map(trial => ({ ...trial, dbQps: 0, independent: { ...trial.independent, dbQps: 0 } })) };
    const mappedLegacy = importWorkload(input, legacy);
    assert.equal(mappedLegacy.sites[0].service.usage.queries, 25);
    assert.equal(mappedLegacy.jobs[0].usage.queries, 120);
    assert.deepEqual(cloud.generateTrials(legacy), unknown.trials);
    const scaled = cloud.scaleProfile(unknown, { userFactor: 2 });
    assert.equal(scaled.db.qpsAtPeak, null);
    assert.ok(scaled.trials.every(({ dbQps, independent }) => dbQps === null && independent.dbQps === null));
  }

  const zero = workloadEngine.simulate(scan, { ...settings, database: { mode: "managed", engine: "postgres" },
    operations: [{ ...settings.operations[0], calibration: { sql_reads: [0, 0, 0], sql_writes: [0, 0, 0] } }],
    input_basis: { operations: [{ calibration: { sql_reads: "measured", sql_writes: "measured" } }] } });
  assert.equal(zero.db.qpsAtPeak, 0);
  assert.equal(zero.db.queriesPerRequest, 0);
  assert.ok(zero.trials.every(({ dbQps, independent }) => dbQps === 0 && independent.dbQps === 0));
  const mapped = importWorkload(input, zero);
  assert.equal(mapped.sites[0].service.usage.queries, 0);
  assert.equal(mapped.jobs[0].usage.queries, 0);
  assert.equal(checkInput(mapped).loads.resources.queries.peak, 0);
  assert.ok(!mapped.unknowns.includes("a のDBクエリ需要を確認してください。"));
  const summaryOnly = importWorkload(input, { ...zero, trials: [], db: { mode: "none", qpsAtPeak: 0 } });
  assert.equal(summaryOnly.sites[0].service.usage.queries, 0);
  assert.equal(summaryOnly.jobs[0].usage.queries, 0);
  assert.equal(input.sites[0].service.usage.queries, 25);
});

test("Workload Analysis per-run estimates reach the scheduler and the existing cloud matcher", () => {
  const { input, job } = loadFixture();
  const scan = { project: { name: "batch-fixture", runtime: [{ name: "Python" }], primary_language: "Python" },
    coverage: { status: "complete", analysed_fraction: 1 }, manifest_evidence: [], processes: [{
      id: "sync", name: "sync", file: "worker.py", line: 12, kind: "batch", inputs: {}, routes: [],
      time: { terms: [[]], category: "constant" }, space: { terms: [[]], category: "constant" },
      events: [{ kind: "read", factors: [], multiplier: 2, tags: [] }, { kind: "external", factors: [], multiplier: 3, tags: [] }],
    }] };
  const nominal = { ...Object.fromEntries(Object.entries(workloadEngine.defaults()).map(([key, [, base]]) => [key, base])),
    batch_runs_per_day: 1, cpu_fixed_ms: 50, cpu_at_reference_ms: 50, sql_factor: 1 };
  const workload = workloadEngine.simulate(scan, { trials: 3, seed: 42, reference_items: 1,
    limits: Object.fromEntries(Object.entries(nominal).map(([key, value]) => [key, [value, value, value]])),
    database: { mode: "managed", engine: "postgres", connections: 4, iops: 5, complexity: "observed" } });
  const basis = workload.batchJobs[0];
  close(basis.cpuSeconds, 0.1);
  assert.equal(basis.dbQueries, 2);
  assert.equal(basis.externalCalls, 3);
  input.jobs = [job("batch", { durationSeconds: 20 })];
  input.resources = [{ id: "queries", kind: "db", mode: "rate", capacity: 10, unit: "queries/s" },
    { id: "api", kind: "api", mode: "rate", capacity: 10 }];
  input.workloadBinding = { batchJobs: { sync: "batch" }, dbQueriesResource: "queries", apiCallsResource: "api" };
  const report = evaluate({ ...input, workloadProfile: workload }, options);
  close(report.workload.assessment.peaks.batch.peaks.cpu, 0.005);
  close(report.workload.resources.queries.total, 4);
  close(report.workload.resources.api.total, 6);
  assert.equal(report.schedule.jobs[0].workloadSource.file, "worker.py");
  const cloudResults = cloud.evaluateCandidates(report.workload, require("../cloud-architecture/catalog.json"), { provider: "AWS" });
  assert.ok(cloudResults.candidates.some((candidate) => candidate.satisfaction.rate === 1));
});

test("map cells recalculate constrained layouts and missing prices stay unranked", () => {
  const { input, job, catalog } = loadFixture();
  input.architecture.maxReplicas = 1;
  input.architecture.controls = { batchCpu: 1 };
  input.jobs = [job("test", { cpu: 6 })];
  const report = evaluate(input, { catalog, schedules: false });
  const center = report.map.cells.find(({ batchFactor, serviceFactor }) => batchFactor === 1 && serviceFactor === 1);
  close(center.batchCpu, 6);
  assert.ok(report.map.cells.some(({ status }) => status === "infeasible"));
  assert.ok(report.map.cells.some(({ status }) => status === "fit"));
  for (const sku of catalog.entries) if (sku.kind === "vm") sku.price.status = "unknown";
  const unknown = evaluate(input, { ...options, catalog });
  assert.equal(unknown.decision.status, "unknown");
  assert.ok(unknown.decision.compared.every(({ monthlyCost }) => monthlyCost === null));
});
