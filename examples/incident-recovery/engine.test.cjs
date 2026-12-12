"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { test } = require("node:test");
const { connect, nodeKinds, edgeKinds } = require("../../src/kakudo/js/incident/topology.js");
const { normalize, parseFile, time, utc } = require("../../src/kakudo/js/incident/observations.js");
const { diagnose, informationGain } = require("../../src/kakudo/js/incident/diagnosis.js");
const { assess } = require("../../src/kakudo/js/incident/processing.js");
const { prepare, verifyPlan } = require("../../src/kakudo/js/incident/recovery.js");
const { create } = require("./scenarios.js");
const { evaluate, recordProbe, addObservationFiles, exportInput } = require("./engine.js");
const { truth, calibratedProbeCase } = require("./evaluation-cases.cjs");
const { compareProbes } = require("./benchmark.cjs");

const small = { architecture: false, estimate: false };
const toIds = (rows) => rows.map(({ id }) => id);
const graphOf = (input) => connect(input.topology);
const reportOf = (id) => evaluate(create(id), small);
const selectedPlan = (report) => report.recovery.options.find(({ id }) => id === report.recovery.choices.fastest);

test("Shannon information gain is one bit for 2:2 and 0.811278 bits for 1:3", () => {
  const prior = [0.25, 0.25, 0.25, 0.25];
  assert.equal(informationGain(prior, [[1, 0], [1, 0], [0, 1], [0, 1]]), 1);
  assert.ok(Math.abs(informationGain(prior, [[1, 0], [0, 1], [0, 1], [0, 1]]) - 0.8112781244591328) < 1e-12);
  assert.equal(informationGain(prior, prior.map(() => [0.15, 0.15, 0.7])), 0);
  assert.throws(() => informationGain(prior, prior.map(() => [0.15, 0.1, 0.7])), /合計/);
});

test("topology supports the catalog and retains impact until a redundant path is verified", () => {
  assert.equal(nodeKinds.length, 25);
  assert.equal(edgeKinds.length, 12);
  const nodes = [
    { id: "east", kind: "Site" }, { id: "west", kind: "Site" },
    { id: "first", kind: "VPN Gateway" }, { id: "second", kind: "VPN Gateway" },
    { id: "transport", kind: "External System" },
    { id: "api-east", kind: "API Service", siteId: "east" }, { id: "api-west", kind: "API Service", siteId: "west" },
  ];
  const edges = [
    { from: "transport", to: "first", kind: "routes_through", alternativeGroup: "wan", availability: "verified" },
    { from: "transport", to: "second", kind: "routes_through", alternativeGroup: "wan", availability: "verified" },
    { from: "api-east", to: "transport", kind: "connects_to" }, { from: "transport", to: "api-west", kind: "precedes" },
  ];
  const graph = connect({ nodes, edges });
  assert.deepEqual(graph.impact(["first"]).sites, ["east", "west"]);
  assert.deepEqual(graph.impact(["first"], { healthy: new Set(["second"]) }).sites, []);
  assert.deepEqual(graph.impact(["first", { id: "second", sites: ["east"] }], { healthy: new Set(["second"]) }).sites, ["east"]);
  assert.deepEqual(graph.impact([{ id: "first", sites: ["east"] }]).sites, ["east"]);
  assert.deepEqual(graph.commonDependencies(["api-east", "api-west"]), ["first", "second", "transport"]);
});

test("CSV, JSON, JSONL and text retain provenance with redaction, timezone uncertainty and errors", () => {
  const csv = 'occurredAt,componentId,eventType,source,message,reliability\r\n' +
    '2026-03-09T10:10:00+09:00,gateway-a,peer_session_lost,cloud,"secret=example-key,\r\n mail=user@example.test",0.9\r\n';
  const json = JSON.stringify([{ componentId: "gateway-a", eventType: "credential_notice", value: { password: "example-password" } }]);
  const jsonl = '{"componentId":"gateway-a","eventType":"request_timeout","receivedAt":"2026-03-09T01:10:30Z","transportDelayMaxSeconds":30}\n{bad';
  const log = "2026-03-09T01:10:00Z [db] ERROR too many connections token=example-token\nopaque line";
  const sample = create("s01");
  const files = [csv, json, jsonl, log].map((content, index) => ({ content, filename: ["a.csv", "b.json", "c.jsonl", "d.log"][index] }));
  const input = addObservationFiles({ ...sample, observations: [] }, files);
  const report = evaluate(input, small);
  const events = report.observationSet.events;
  assert.equal(events.length, 5);
  assert.match(JSON.stringify(events), /\[masked\]/);
  assert.doesNotMatch(JSON.stringify(report.observationSet), /example-key|example-password|example-token|user@example/);
  assert.doesNotMatch(JSON.stringify(exportInput(input)), /example-key|example-password|example-token|user@example/);
  assert.ok(input.importIssues.some(({ line }) => line === 2));
  const csvEvent = events.find(({ file }) => file === "a.csv");
  assert.equal(csvEvent.line, 2);
  assert.equal(csvEvent.occurredAt, "2026-03-09T01:10:00.000Z");
  assert.equal(csvEvent.originalTimeZone, "+09:00");
  const delayed = events.find(({ file }) => file === "c.jsonl");
  assert.deepEqual([delayed.occurredAt, delayed.earliestUtc, delayed.latestUtc], [null, "2026-03-09T01:10:00.000Z", "2026-03-09T01:10:30.000Z"]);
  assert.equal(events.find(({ eventType }) => eventType === "connection_limit_reached").line, 1);
  assert.ok(report.timeline.events.some(({ id, orderUncertain }) => id === delayed.id && orderUncertain));
  assert.throws(() => parseFile('componentId,eventType\n"db,healthy', "bad.csv"), /引用符/);
  assert.throws(() => utc("2026-02-30T12:15:00Z"), /範囲/);
  const dst = time("2026-11-01T01:30:00", "America/New_York");
  assert.equal(dst.latest - dst.at, 3600000);
  assert.throws(() => time("2026-03-08T02:15:00", "America/New_York"), /欠落/);
});

test("same event from multiple sources changes neither qualitative weight nor posterior", () => {
  const input = create("s01");
  const sample = reportOf("s01");
  const group = sample.observationSet.groups.find(({ id }) => id === "event:notice-482");
  assert.equal(group.observationIds.length, 2);
  assert.equal(sample.diagnosis.ranked[0].supports.length, 1);
  const single = { ...input, observations: input.observations.filter(({ source }) => source !== "ネットワークイベント転送") };
  assert.equal(evaluate(single, small).diagnosis.ranked[0].score, sample.diagnosis.ranked[0].score);
  const priors = { "VPN_DOWN@gateway-a": 0.5, UNKNOWN_OTHER: 0.5 };
  input.probabilityModel = single.probabilityModel = {
    basis: "合成テスト", exclusive: true, independentGroups: true, priors,
    groupLikelihoods: { [group.id]: { "VPN_DOWN@gateway-a": 0.9, UNKNOWN_OTHER: 0.1 } },
  };
  for (const candidate of [input, single]) {
    const { diagnosis } = evaluate(candidate, small);
    assert.equal(diagnosis.probability.appliedGroups.length, 1);
    assert.ok(Math.abs(diagnosis.ranked[0].probability - 0.9) < 1e-12);
  }
});

test("metrics preserve the raw reading and explicit priors can exist before evidence", () => {
  const input = create("s03");
  input.observations = [{ componentId: "vm/tokyo", eventType: "cpu_sample", occurredAt: input.asOf, value: 97, normalRange: [0, 80] }];
  const observation = evaluate(input, small);
  assert.equal(observation.observationSet.events[0].eventType, "cpu_sample");
  assert.equal(observation.observationSet.events[0].value, 97);
  assert.match(observation.diagnosis.ranked.find(({ id }) => id === "CPU_EXHAUSTION@vm/tokyo").supports[0].reason, /正常範囲/);
  input.observations = [];
  const pair = "CPU_EXHAUSTION@vm/tokyo+DB_CONNECTION_LIMIT@db";
  input.probabilityModel = { basis: "合成テスト", exclusive: true, independentGroups: true,
    priors: { "CPU_EXHAUSTION@vm/tokyo": 0.2, [pair]: 0.3, UNKNOWN_OTHER: 0.5 } };
  const report = evaluate(input, small);
  assert.equal(report.diagnosis.ranked[0].id, "UNKNOWN_OTHER");
  assert.ok(Math.abs(report.diagnosis.ranked.find(({ id }) => id === pair).probability - 0.3) < 1e-12);
  assert.equal(report.diagnosis.probability.appliedGroups.length, 0);
});

test("all 18 labeled fixtures keep truth apart and produce the expected diagnosis and recovery status", () => {
  assert.equal(Object.keys(truth).length, 18);
  for (const [id, expected] of Object.entries(truth)) {
    const input = create(id);
    assert.equal(Object.hasOwn(input, "truth"), false);
    assert.ok(!input.observations.some((item) => expected.causes.includes(item.eventType)));
    const result = evaluate(input, small);
    const top = result.diagnosis.ranked[0];
    assert.equal(top.id, expected.unknownExpected ? "UNKNOWN_OTHER" : expected.causes.slice().sort().join("+"), id);
    assert.equal(Boolean(selectedPlan(result)), expected.feasible, id);
  }
});

test("ambiguous failures, stale health, and unavailable monitoring stay distinguishable from confirmed failures", () => {
  const regional = reportOf("s01");
  assert.equal(regional.diagnosis.observedImpact.sites.length, 8);
  assert.equal(regional.topology.sites.filter(({ health }) => health === "healthy").length, 16);
  assert.ok(regional.diagnosis.commonDependencies.includes("gateway-a"));
  assert.notEqual(regional.diagnosis.ranked.find(({ id }) => id === "EXTERNAL_API_DOWN@partner").strength, "CONTRADICTED");
  assert.equal(reportOf("s15").diagnosis.health.db, "unknown");
  const blind = reportOf("s16");
  assert.equal(blind.diagnosis.health["service/tokyo"], "unknown");
  assert.ok(blind.observability.unavailable.includes("アプリケーションログ"));
  assert.ok(blind.probes.required.some(({ type }) => type === "monitorStatus"));
  const ambiguous = reportOf("s17");
  assert.ok(ambiguous.observability.indistinguishable > 0);
  assert.ok(ambiguous.observability.upgrades.some(({ newDistinguishablePairs }) => newDistinguishablePairs > 0));
});

test("a calibrated, feasible probe updates diagnosis, and unsafe or unauthorized probes cannot be entered", () => {
  const { input, truth: cause } = calibratedProbeCase();
  const report = evaluate(input, small);
  const first = report.probes.recommended[0];
  assert.equal(first.type, "vpnStatus");
  assert.ok(first.informationGainBits > 0.7);
  const result = recordProbe(input, report, first.id, "normal");
  const after = evaluate(result, small);
  assert.ok(after.probes.all.find(({ id }) => id === first.id).done);
  assert.equal(after.probes.recommended[0].type, "firewallHistory");
  const last = evaluate(recordProbe(result, after, after.probes.recommended[0].id, "abnormal"), small);
  assert.equal(last.diagnosis.ranked[0].id, cause);
  assert.ok(last.diagnosis.ranked[0].probability >= 0.7);
  const inaccessible = { ...input, permissions: input.permissions.filter((permission) => permission !== "network:read") };
  assert.throws(() => recordProbe(inaccessible, evaluate(inaccessible, small), first.id, "normal"), /調査・権限/);
  const unsafe = { ...input, probeOverrides: { [first.id]: { sideEffects: "業務停止" } } };
  assert.throws(() => recordProbe(unsafe, evaluate(unsafe, small), first.id, "normal"), /調査・権限/);
  assert.deepEqual([compareProbes(true).count, compareProbes(false).count], [2, 6]);
});

test("1000 transactions give 967 committed and exactly the expected 33 safe records", () => {
  const report = reportOf("s12");
  const data = report.reprocessing;
  assert.deepEqual([data.total, data.confirmedCommitted, data.replayCount, data.heldCount, data.reduction], [1000, 967, 33, 0, 0.967]);
  assert.deepEqual(toIds(data.replay), truth.s12.replay);
  assert.deepEqual(toIds(data.skip), truth.s12.committed);
  assert.deepEqual(data.lookup, { checks: 10, personMinutes: 10, elapsedMinutes: 5, cost: 4, parallelism: 2 });
  assert.deepEqual(selectedPlan(report).steps[0].recordIds, truth.s12.replay);
});

test("unknown, partial, duplicated, running and dependent work cannot be retried without proof", () => {
  const input = create("s12"), graph = graphOf(input), at = utc(input.asOf);
  const base = input.transactions[960];
  const cases = [
    { ...base, id: "unknown", state: "UNKNOWN_OUTCOME", stateVerified: false },
    { ...base, id: "partial", state: "FAILED_PARTIAL" },
    { ...base, id: "late-request", lateRequestsDrained: false },
    { ...base, id: "committed-unverified", state: "COMMITTED", invariantsVerified: false },
    { ...base, id: "running", state: "RUNNING" },
    { ...base, id: "needs-unknown", dependsOn: ["unknown"] },
    { ...base, id: "cycle-1", dependsOn: ["cycle-2"] },
    { ...base, id: "cycle-2", dependsOn: ["cycle-1"] },
  ].map((item) => ({ ...item, idempotencyKey: "key-" + item.id }));
  const partial = { ...base, id: "verified-scope", idempotencyKey: "key-verified-scope", state: "FAILED_PARTIAL",
    expectedUnits: ["a", "b"], committedUnits: ["a"], missingUnits: ["b"], segmentReplayVerified: true };
  const duplicateKeys = [{ ...base, id: "same-1" }, { ...base, id: "same-2" }];
  const result = assess([...cases, partial, ...duplicateKeys], [], graph, at);
  assert.deepEqual(toIds(result.replay), ["verified-scope"]);
  assert.deepEqual(result.replay[0].scope, ["b"]);
  assert.equal(result.unknownCount, 1);
  assert.equal(result.heldCount, 10);
  assert.equal(result.reduction, null);
  assert.equal(reportOf("s11").reprocessing.replayCount, 0);
  assert.equal(reportOf("s11").recovery.status, "MANUAL_REVIEW");
});

test("independent validation rejects unsafe action effects, plan dependencies and excessive RPO", () => {
  const input = create("s05"), graph = graphOf(input), at = utc(input.asOf);
  const evidence = normalize(input.observations, graph, at);
  const { health } = diagnose(graph, evidence);
  const data = assess(input.transactions, evidence.events, graph, at);
  const ctx = prepare(graph, health, data, input);
  const plan = verifyPlan({ steps: [{ id: "restore-db", after: [] }] }, ctx);
  assert.equal(plan.status, "REJECTED");
  assert.ok(plan.excluded.some(({ message }) => /データ欠落/.test(message)));
  assert.ok(plan.excluded.some(({ message }) => /許容RPO/.test(message)));
  const forged = verifyPlan({ steps: [{ id: "missing-in-model", after: [] }] }, ctx);
  assert.equal(forged.status, "REJECTED");
  assert.equal(reportOf("s05").recovery.options.find((item) => item.steps.some(({ id }) => id === "restore-db")).verification.status, "REJECTED");
  const early = create("s13");
  const earlyGraph = graphOf(early);
  const earlyObservations = normalize(early.observations, earlyGraph, at);
  const earlyCtx = prepare(earlyGraph, diagnose(earlyGraph, earlyObservations).health,
    assess([], earlyObservations.events, earlyGraph, at), early);
  assert.equal(verifyPlan({ steps: [{ id: "drain-queue", after: [] }] }, earlyCtx).status, "REJECTED");

  const txn = create("s12"), txnGraph = graphOf(txn), txnObservations = normalize(txn.observations, txnGraph, at);
  const txnCtx = prepare(txnGraph, diagnose(txnGraph, txnObservations).health, assess(txn.transactions, [], txnGraph, at), txn);
  const legitimate = selectedPlan(evaluate(txn, small));
  assert.equal(verifyPlan(legitimate, txnCtx).status, "FEASIBLE");
  const misleading = { ...legitimate, steps: legitimate.steps.map((item) => ({
    ...item, recordScopes: [...item.recordScopes, { id: "order-1", units: null }],
  })) };
  assert.equal(verifyPlan(misleading, txnCtx).status, "REJECTED");
});

test("failover without observed health, capacity, RPO or approval becomes conditional", () => {
  const input = create("s01");
  const standby = input.topology.edges.find(({ kind, from }) => kind === "failover_to" && from === "gateway-a");
  standby.readiness.capacityVerified = false;
  assert.equal(evaluate(input, small).recovery.options.find(({ id }) => id === "standby").verification.status, "CONDITIONAL");
  standby.readiness.capacityVerified = true;
  standby.readiness.rpoMinutes = 9;
  assert.equal(evaluate(input, small).recovery.options.find(({ id }) => id === "standby").verification.status, "CONDITIONAL");
  standby.readiness.rpoMinutes = 0;
  input.recovery.approvals = input.recovery.approvals.filter((id) => id !== "switch-standby");
  assert.equal(evaluate(input, small).recovery.options.find(({ id }) => id === "standby").verification.status, "CONDITIONAL");
  input.recovery.approvals.push("switch-standby");
  input.observations = input.observations.filter(({ componentId }) => componentId !== "gateway-dr");
  assert.equal(evaluate(input, small).recovery.options.find(({ id }) => id === "standby").verification.status, "CONDITIONAL");
});

test("validated temporary recovery is possible while the cause remains unknown", () => {
  const input = create("s01");
  input.observations = input.observations.filter(({ eventType }) => eventType !== "peer_session_lost");
  const report = evaluate(input, small);
  assert.equal(report.diagnosis.status, "UNKNOWN");
  assert.equal(report.recovery.options.find(({ id }) => id === "standby").verification.status, "FEASIBLE");
});

test("a Worker-only restart avoids shared Service downtime and independent restores run in parallel", () => {
  assert.deepEqual(selectedPlan(reportOf("s03")).steps.map(({ id }) => id), ["restart-worker"]);
  const vm = reportOf("s03").recovery.options.find((item) => item.steps.length === 1 && item.steps[0].id === "restart-vm");
  assert.ok(vm.verification.affectedNodes.includes("service/tokyo"));
  assert.deepEqual(selectedPlan(reportOf("s04")).steps.map(({ id }) => id), ["restart-vm"]);
  const independent = selectedPlan(reportOf("s14"));
  assert.deepEqual(independent.steps.map(({ startMinute }) => startMinute), [0, 0]);
  assert.equal(independent.minutes, 11);
});

test("shared database still stops Service and Batch after VM separation", () => {
  const report = evaluate(create("s01"), { estimate: false });
  const byKind = (fault, layout) => report.architecture.rows.find((row) => row.fault === fault && row.layout === layout);
  assert.equal(report.architecture.rows.length, 40);
  for (const layout of Object.keys(report.architecture.layouts)) {
    const result = byKind("database", layout);
    assert.deepEqual([result.apis, result.jobs, result.sites], [24, 24, 24]);
  }
  assert.ok(byKind("oom", "shared").serviceDowntimeMinutes > 0);
  assert.equal(byKind("oom", "dedicated").serviceDowntimeMinutes, 0);
  assert.equal(report.architecture.batchOutage.jobs, 96);
});

test("Monte Carlo uses common repeatable random streams and includes failed trials in RTO", () => {
  const input = create("s01");
  const run = () => evaluate(input, { architecture: false }).recoveryTimeEstimate;
  const first = run();
  assert.deepEqual(run(), first);
  assert.equal(first.trials, 400);
  for (const plan of first.plans) {
    assert.ok(plan.recoveryMinutes.p50 <= plan.recoveryMinutes.p90);
    assert.ok(plan.rtoProbability <= plan.successRate);
    assert.equal(plan.histogram.reduce((sum, { count }) => sum + count, 0), plan.completedTrials);
  }
  input.timing.seed++;
  assert.notDeepEqual(run(), first);
  const backlog = evaluate(create("s13"), { architecture: false });
  assert.equal(backlog.backlog.initial, 96);
  assert.equal(backlog.backlog.scheduledRuns.length, 96);
  assert.ok(backlog.recoveryTimeEstimate.plans[0].backlogPeak.max >= 96);
  assert.ok(backlog.recoveryTimeEstimate.plans[0].clearanceMinutes.p50 > 0);
});

test("CLI emits the same structured diagnosis and reprocessing result as the engine", () => {
  const cli = join(__dirname, "run.cjs");
  const output = execFileSync(process.execPath, [cli, "--preset", "s12", "--trials", "12"], { maxBuffer: 4e6, encoding: "utf8" });
  const report = JSON.parse(output);
  for (const section of ["topology", "observationSet", "timeline", "diagnosis", "probes", "recovery", "reprocessing",
    "recoveryTimeEstimate", "observability", "assumptionLedger"]) assert.ok(report[section], section);
  assert.equal(report.schemaVersion, "kakudo.incident-report.v1");
  assert.equal(report.reprocessing.replayCount, 33);
  assert.equal(report.recoveryTimeEstimate.trials, 12);
  assert.equal(execFileSync(process.execPath, [cli, "--list"], { encoding: "utf8" }).trim().split("\n").length, 18);
});
