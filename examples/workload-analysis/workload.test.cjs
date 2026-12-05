"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createApp } = require("../fermi-estimation/serve.cjs");
const CloudSizing = require("../cloud-architecture/engine.js");
const { apiRoutes, defaults, simulate } = require("./simulation.js");

const origin = "http://127.0.0.1:4178";
const sample = join(__dirname, "sample");

function post(app, path, body = {}, from = origin) {
  return app(new Request(`${origin}/api/workload/${path}`, { method: "POST",
    headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

const app = createApp({ workload: { pickDirectory: async () => sample } });

async function scanSample() {
  const response = await post(app, "browse");
  assert.equal(response.status, 200);
  const selection = await response.json();
  const run = await post(app, "scan", { token: selection.token, source: selection.default_source });
  assert.equal(run.status, 200);
  const events = (await run.text()).trim().split("\n").map(JSON.parse);
  return { selection, events, scan: events.at(-1).result };
}

test("Kakudoのローカルルートが選択・進捗・ASTスキャン結果を返す", async () => {
  assert.equal((await post(app, "browse", {}, "https://remote.invalid")).status, 403);
  assert.equal((await post(app, "scan", { source: sample, token: "unknown" })).status, 400);
  const { selection, events, scan } = await scanSample();
  assert.equal(selection.name, "sample");
  assert.equal(selection.default_source, "src");
  assert.equal(selection.path, undefined);
  assert.equal((await post(app, "scan", { source: "../", token: selection.token })).status, 400);
  assert.ok(events.some((event) => event.progress?.phase === "inventory"));
  assert.ok(events.some((event) => event.progress?.phase === "analysis" && event.progress.found === 3));
  assert.equal(scan.api_count, 3);
  assert.equal(scan.coverage.analysed_files, 3);
  assert.equal((await post(createApp({ workload: { pickDirectory: async () => null } }), "browse")).status, 204);
});

function fixedInput(scan, overrides = {}) {
  const standard = Object.fromEntries(Object.entries(defaults()).map(([key, [, base]]) => [key, base]));
  const values = { ...standard, daily_users: 8640, operations_per_user: 2, api_calls_per_operation: 1,
    peak_multiplier: 3, input_items: 4, cpu_fixed_ms: 2, cpu_at_reference_ms: 8,
    base_memory_mib: 128, fixed_memory_kib: 32, memory_at_reference_kib: 96,
    sql_factor: 1, db_wait_ms: 5, request_kib: 8, database_rows: 10000, database_row_kib: 2, storage_factor: 1.5,
    batch_runs_per_day: 0, ...overrides };
  return { trials: 64, seed: 82931, reference_items: 4,
    weights: Object.fromEntries(apiRoutes(scan).map(({ id, label }) => [id, Number(label === "GET list_items")])),
    limits: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, [value, value, value]])) };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= Math.max(Math.abs(expected), 0.000001) * 1e-10,
    `expected ${expected}; got ${actual}`);
}

test("固定入力のWorkload Profileは手計算と合い、待ち時間はCPUに加わらない", async () => {
  const { scan } = await scanSample();
  const profile = simulate(scan, fixedInput(scan));
  const estimates = profile.estimates;
  const expected = {
    average_rps: 0.2, peak_rps: 0.6, monthly_requests: 518400, cpu_ms_per_request: 10,
    cpu_seconds_per_day: 172.8, average_cpu_cores: 0.002, peak_cpu_cores: 0.006,
    peak_concurrent_operations: 0.021, peak_memory_mib: 128 + 0.021 * 128 / 1024,
    db_queries_per_day: 86400, db_reads_per_day: 86400, db_writes_per_day: 0, peak_db_qps: 3,
    network_gib_per_month: 518400 * 8 / 1024 ** 2, storage_gib: 30000 / 1024 ** 2,
  };
  for (const [key, value] of Object.entries(expected)) {
    for (const statistic of ["mean", "p50", "p80", "p90"]) close(estimates[key][statistic], value);
  }
  assert.equal(profile.schema_version, "kakudo.workload-profile.v1");
  assert.equal(profile.simulation.seed, 82931);
  assert.equal(profile.requirements.persistent_storage.status, "candidate");
  assert.equal(profile.requirements.scheduled_batch.status, "candidate");
  assert.equal(profile.requirements.gpu.status, "unknown");
  assert.equal(profile.requirements.persistent_storage.evidence[0].file, "src/api.py");
  const cloud = CloudSizing.scaleProfile(CloudSizing.parseProfile(JSON.stringify(profile)), {
    userFactor: 1, cpuTimeFactor: 1, memoryFactor: 1,
  });
  assert.deepEqual(CloudSizing.generateTrials(cloud, 21, 1), profile.trials);
  close(CloudSizing.requiredVcpu(cloud).demandVcpu, 0.006);
  close(CloudSizing.gbToGib(CloudSizing.pointMemoryGB(cloud)) * 1024, expected.peak_memory_mib);
  close(cloud.db.queriesPerRequest, 5);
  close(cloud.db.qpsAtPeak, 3);
  close(cloud.db.dataGB, expected.storage_gib * 1024 ** 3 / 1e9);
  close(cloud.egressGBPerMonth, expected.network_gib_per_month * 0.5 * 1024 ** 3 / 1e9);
  assert.equal(cloud.db.requiredIops, null);

  const larger = simulate(scan, fixedInput(scan, { daily_users: 17280 })).estimates;
  close(larger.peak_cpu_cores.p90, 2 * estimates.peak_cpu_cores.p90);
  close(larger.db_queries_per_day.p90, 2 * estimates.db_queries_per_day.p90);
  const moreData = simulate(scan, fixedInput(scan, { input_items: 8 })).estimates;
  close(moreData.cpu_ms_per_request.p90, 18);
  close(moreData.db_queries_per_day.p90, 17280 * 9);
  const slowerDb = simulate(scan, fixedInput(scan, { db_wait_ms: 25 })).estimates;
  close(slowerDb.peak_cpu_cores.p90, estimates.peak_cpu_cores.p90);
  assert.ok(slowerDb.peak_memory_mib.p90 > estimates.peak_memory_mib.p90);
  const batch = simulate(scan, fixedInput(scan, { batch_runs_per_day: 2, batch_window_seconds: 100 })).estimates;
  close(batch.db_writes_per_day.p90, 2);
  close(batch.peak_cpu_cores.p90, 0.006 + 0.01 / 100);
});

test("モンテカルロ試行は再現でき、APIを合算してから分位点を取る", async () => {
  const { scan } = await scanSample();
  const first = scan.processes.find(({ name }) => name === "list_items");
  const second = { ...structuredClone(first), id: "second", name: "other_items", inputs: { m: "other" } };
  for (const complexity of [second.time, second.space]) complexity.terms = complexity.terms.map((term) => term.map(() => "m"));
  for (const event of second.events) event.factors = event.factors?.map(() => "m") ?? null;
  const two = { ...scan, api_count: 2, processes: [first, second] };
  const input = { ...fixedInput(two), trials: 10000, weights: {} };
  input.limits.input_items = input.limits.secondary_items = [1, 20, 60];
  const combined = simulate(two, input);
  assert.deepEqual(combined, simulate(two, input));
  const firstOnly = simulate(two, { ...input, weights: { "second:1": 0 } });
  const secondOnly = simulate(two, { ...input, weights: { [`${first.id}:1`]: 0 } });
  assert.ok(combined.estimates.peak_cpu_cores.p90 <
    (firstOnly.estimates.peak_cpu_cores.p90 + secondOnly.estimates.peak_cpu_cores.p90) / 2);
  assert.notDeepEqual(simulate(two, { ...input, seed: 19 }).trials, combined.trials);
  assert.equal(combined.estimates.db_queries_per_day.histogram.reduce((total, bin) => total + bin.count, 0), input.trials);
});

test("根拠のない需要を未確認にし、CLIと背景処理をHTTPとは別に計算する", async () => {
  const { scan } = await scanSample();
  const noEvidence = { ...scan, api_count: 0, processes: [], manifest_evidence: [],
    coverage: { ...scan.coverage, status: "incomplete", analysed_source_files: 0 } };
  const empty = simulate(noEvidence, fixedInput(noEvidence));
  assert.equal(empty.estimate_status, "analysis_only");
  assert.equal(empty.estimates.monthly_requests, null);
  assert.equal(empty.estimates.db_queries_per_day, null);
  assert.deepEqual(empty.trials, []);

  const fixed = n => [n, n, n];
  const input = { ...fixedInput(noEvidence, { daily_users: 1, peak_multiplier: 2 }), database: { mode: "embedded" },
    operations: [
      { name: "対話", trigger: "cli", frequency: fixed(20), calibration: { cpu_ms: fixed(10), memory_kib: fixed(256),
        wait_ms: fixed(100), sql_reads: fixed(0), sql_writes: fixed(0), external_calls: fixed(2) } },
      { name: "背景", trigger: "background", frequency: fixed(24), calibration: { cpu_ms: fixed(20), memory_kib: fixed(512),
        wait_ms: fixed(500), sql_reads: fixed(1), sql_writes: fixed(1), external_calls: fixed(1) } },
    ] };
  const manual = { ...noEvidence, coverage: { ...noEvidence.coverage, status: "complete" } };
  const modeled = simulate(manual, input);
  assert.equal(modeled.estimate_status, "scenario");
  assert.equal(modeled.monthlyRequests, 0);
  assert.equal(modeled.monthlyOperations, 44 * 30);
  assert.equal(modeled.db.engine, "sqlite");
  assert.equal(modeled.db.queriesPerRequest, null);
  assert.equal(modeled.needsResident, true);
  close(modeled.estimates.cpu_seconds_per_day.p90, 0.68);
  close(modeled.estimates.db_queries_per_day.p90, 48);
  close(modeled.estimates.external_calls_per_day.p90, 64);
  const larger = CloudSizing.scaleProfile(modeled, { userFactor: 2 });
  assert.equal(larger.monthlyOperations, 64 * 30);
  close(larger.trials[0].dbQps, modeled.trials[0].dbQps);
  assert.ok(larger.trials[0].cpuVcpu > modeled.trials[0].cpuVcpu);
  const partial = simulate(noEvidence, { ...input, database: { mode: "none" } });
  assert.equal(partial.estimate_status, "partial");
  const catalog = require("../cloud-architecture/catalog.json");
  const evaluation = CloudSizing.evaluateCandidates(partial, catalog);
  assert.ok(evaluation.candidates.some(candidate => candidate.fitness === "UNKNOWN"));
  assert.equal(CloudSizing.selectForTarget(evaluation.candidates, 0.8), null);
});

test("Bunの選択範囲からCLI・並列待ち・SQLiteを解析して試算する", async () => {
  const folder = await mkdtemp(join(tmpdir(), "kakudo-typescript-"));
  try {
    for (const dir of ["src", "runtime"]) await mkdir(join(folder, dir));
    await writeFile(join(folder, "package.json"), '{"packageManager":"bun@1.4.4"}');
    await writeFile(join(folder, "src", "api.ts"), `
app.get('/fetch', async () => Promise.all([fetch('/one'), fetch('/two')]));
app.get('/query', () => {
  if (flag) { db.query('SELECT 1').get(); return; }
  db.query('SELECT 0').get();
});
`);
    await writeFile(join(folder, "runtime", "agenda.ts"), `
import { Database } from "bun:sqlite";
export function main() { createInterface({input:process.stdin}); setTimeout(run, 200); }
`);
    const app = createApp({ workload: { pickDirectory: async () => folder } });
    const selection = await (await post(app, "browse")).json();
    const run = await post(app, "scan", { token: selection.token, source: "src", extra_sources: ["runtime"] });
    const { result: scan } = (await run.text()).trim().split("\n").map(JSON.parse).at(-1);
    assert.deepEqual(scan.project.source_directories, ["src", "runtime"]);
    assert.equal(scan.project.runtime[0].name, "Bun");
    assert.equal(scan.coverage.analysed_source_files, 2);
    assert.equal(scan.api_count, 2);
    assert.equal(scan.sql_sites, 2);
    assert.ok(scan.processes.some(p => p.kind === "cli"));
    assert.ok(scan.manifest_evidence.some(e => e.tag === "組み込みSQLite"));
    const [fetchRoute, queryRoute] = apiRoutes(scan);
    const input = fixedInput(scan, { external_wait_ms: 200, cpu_fixed_ms: 0, cpu_at_reference_ms: 0 });
    const parallel = simulate(scan, { ...input, weights: { [fetchRoute.id]: 1, [queryRoute.id]: 0 } });
    close(parallel.estimates.elapsed_ms_per_request.p90, 200);
    const queries = simulate(scan, { ...input, weights: { [fetchRoute.id]: 0, [queryRoute.id]: 1 } });
    const statements = scan.processes.find(p => p.id === queryRoute.process).events.filter(e => e.kind === "read");
    assert.deepEqual(statements.map(statement => statement.path[0][1]), [true, false]);
    assert.equal(statements[0].path[0][0], statements[1].path[0][0]);
    close(queries.db.queriesPerRequest, 1);
    close(queries.estimates.db_queries_per_day.p90, 17280);
    assert.equal(queries.db.mode, "embedded");
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("ワーカーの期限到達では最後のチェックポイントを返す", async () => {
  const folder = await mkdtemp(join(tmpdir(), "kakudo-checkpoint-"));
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  const scanTimeout = 123456;
  const checkpoint = { coverage: { status: "timeout", analysed_files: 1 }, scan: { elapsed_ms: 0 }, unanalysed: [] };
  try {
    const worker = join(folder, "worker");
    await writeFile(worker, `#!${process.execPath}\nprocess.stdin.resume();
process.stdin.on('end',()=>{
  if (process.argv.at(-1)==='inspect') console.log(JSON.stringify({name:'test',sources:['src'],default_source:'src'}));
  else { console.log(JSON.stringify({checkpoint:${JSON.stringify(checkpoint)}}));
    console.log(JSON.stringify({progress:{done:1,found:3}})); setTimeout(()=>{},30000); }
});\n`, { mode: 0o700 });
    AbortSignal.timeout = (ms) => ms === scanTimeout ? deadline.signal : timeout.call(AbortSignal, ms);
    const app = createApp({ workload: { python: worker, scanTimeout, pickDirectory: async () => folder } });
    const { token } = await (await post(app, "browse")).json();
    const run = await post(app, "scan", { token, source: "src" });
    const stream = run.body.pipeThrough(new TextDecoderStream());
    const messages = [];
    for await (const part of stream) {
      for (const line of part.trim().split("\n")) messages.push(JSON.parse(line));
      deadline.abort();
    }
    assert.equal(messages[0].progress.done, 1);
    assert.equal(messages[1].result.coverage.analysed_files, 1);
    assert.equal(messages[1].result.coverage.status, "timeout");
  } finally {
    AbortSignal.timeout = timeout;
    await rm(folder, { recursive: true, force: true });
  }
});

test("AI補足は匿名の検出情報から根拠と計測手順を返し、タイムアウトは独立して扱う", async () => {
  const calls = [];
  const finding = { id: 0, concern: "db_queries", reason: "ループ内SQLが1箇所ある。", measure: "10件と100件の入力で、処理1回のSQL発行数を比較する。" };
  const provider = createApp({ run: async ({ input, search }) => {
    calls.push({ input, search });
    return { finalResponse: JSON.stringify({ findings: [finding] }), queries: [] };
  } });
  const response = await post(provider, "review", { signals: [{ kind: "api", flags: ["n_plus_one"], source: "private-source-value",
    counts: { repeated_sql: 1, private: "private-value" } }] });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).findings, [finding]);
  assert.deepEqual(calls, [{ input: { signals: [{ id: 0, kind: "api", flags: ["n_plus_one"], counts: { repeated_sql: 1 } }] }, search: false }]);
  assert.equal((await post(provider, "review", { signals: [{ kind: "api", flags: ["unexpected-data"] }] })).status, 400);
  assert.equal(calls.length, 1);
  const slow = createApp({ workload: { reviewTimeout: 15 }, run: async () => delay(100) });
  assert.equal((await post(slow, "review", { signals: [{ kind: "api", flags: ["sql"] }] })).status, 504);
});
