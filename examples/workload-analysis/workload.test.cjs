"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const test = require("node:test");
const { mkdtemp, mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createApp } = require("../fermi-estimation/serve.cjs");
const { demoPython } = require("../shared/python-worker.cjs");
const { read: readWorkloadEvidence } = require("../shared/workload-profile-evidence.js");
const CloudSizing = require("../../src/kakudo/js/cloud/engine.js");
const PerformanceSlo = require("../../src/kakudo/js/performance/slo.js");
const { apiRoutes, defaults, simulate } = require("../../src/kakudo/js/workload/simulation.js");
const { parseMeasurements } = require("../../src/kakudo/js/workload/measurements.js");
const WorkloadProfileFile = require("../../src/kakudo/js/workload/profile.js");
const WorkloadSession = require("./session.js");

const origin = "http://127.0.0.1:4178";
const sample = join(__dirname, "sample");
// Selecting a folder records its project; keep those records out of the developer's own data directory.
const records = require("node:fs").mkdtempSync(join(tmpdir(), "kakudo-records-workload-"));
process.env.KAKUDO_DATA_DIR = records;
test.after(() => rm(records, { recursive: true, force: true }));

function post(app, path, body = {}, from = origin) {
  return app(new Request(`${origin}/api/workload/${path}`, { method: "POST",
    headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

const app = createApp({ workload: { pickDirectory: async () => sample } });

test("負荷推定の通信失敗とZIPの未確認結果には操作を続けるためのエラーを返す", async t => {
  const reply = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 500 }));
  await assert.rejects(WorkloadSession.select("browse"), { message: "ローカルアプリとの通信に失敗しました。" });

  reply.mock.mockImplementation(async () => Response.json({ error: "対象を選び直してください。" }, { status: 409 }));
  await assert.rejects(WorkloadSession.select("browse"), { message: "対象を選び直してください。" });

  reply.mock.mockImplementation(async () => new Response(null, { status: 204 }));
  await assert.rejects(WorkloadSession.scan({}, new AbortController().signal, () => {}),
    { message: "スキャン結果を受信できませんでした。" });

  reply.mock.mockImplementation(async () => Response.json({}));
  await assert.rejects(WorkloadSession.releaseZip("test-selection"), { message: "ZIP の処理結果を確認できませんでした。" });
});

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

test("スキャンのJSONは需要を未確認として保存し、元の解析範囲とスキャンIDで試算を再開できる", async () => {
  const { scan: result } = await scanSample();
  const scan = { ...result, scan: { ...result.scan, id: "sample-scan" }, coverage: { ...result.coverage, status: "timeout" } };
  const snapshot = JSON.parse(JSON.stringify(WorkloadProfileFile.fromScan(scan, "一覧API")));
  assert.equal(snapshot.schema_version, PerformanceSlo.PROFILE_VERSION);
  assert.equal(snapshot.estimate_status, "analysis_only");
  assert.equal(snapshot.peakRps, null);
  assert.equal(snapshot.simulation, undefined);
  assert.deepEqual(snapshot.trials, []);
  const restored = WorkloadProfileFile.read(snapshot);
  assert.deepEqual(restored.scan, scan);
  assert.equal(restored.service, "一覧API");
  assert.match(PerformanceSlo.reviewProfile(snapshot, PerformanceSlo.readProfile(snapshot)).pending.join(" "), /需要の推定結果がありません/);
  assert.deepEqual(CloudSizing.evaluateCandidates(snapshot, { entries: [] }).candidates, []);
  const estimated = simulate(restored.scan, { ...fixedInput(scan), deployment_service: restored.service });
  assert.equal(estimated.scan.id, snapshot.scan.id);
  assert.equal(estimated.scan_coverage.status, "timeout");
  assert.equal(estimated.estimate_status, "partial");
  assert.ok(estimated.peakRps > 0);
  assert.throws(() => WorkloadProfileFile.read({ ...snapshot, processes: [{}] }), /スキャン情報/);
  assert.throws(() => WorkloadProfileFile.read({ ...estimated, simulation: { ...estimated.simulation, api_mix: [] } }), /APIの重みの対応/);
});

test("従来の負荷推定JSONから試算条件とメモを復元できる", async () => {
  const { scan } = await scanSample();
  const profile = simulate(scan, { ...fixedInput(scan), note: "保存した試算のメモ" });
  delete profile.simulation.input_basis;
  const saved = WorkloadProfileFile.read(JSON.parse(JSON.stringify(profile)));
  assert.equal(saved.input.note, "保存した試算のメモ");
  const replay = simulate(saved.scan, saved.input);
  assert.deepEqual(replay.trials, profile.trials);
  assert.deepEqual(replay.estimates, profile.estimates);
});

test("試算前に保存した条件JSONは負荷の判定を保留し、復元した値で同じ試算ができる", async () => {
  const { scan } = await scanSample();
  const input = { ...fixedInput(scan), preset: "high", deployment_service: "一覧API", note: "検証環境" };
  const conditions = JSON.parse(JSON.stringify(WorkloadProfileFile.fromConditions(scan, input)));
  assert.equal(conditions.estimate_status, "analysis_only");
  assert.equal(conditions.estimates, undefined);
  assert.deepEqual(conditions.trials, []);
  assert.match(PerformanceSlo.reviewProfile(conditions, PerformanceSlo.readProfile(conditions)).pending.join(" "), /需要の推定結果がありません/);
  assert.deepEqual(CloudSizing.evaluateCandidates(conditions, { entries: [] }).candidates, []);
  const saved = WorkloadProfileFile.read(conditions);
  assert.equal(saved.service, input.deployment_service);
  assert.equal(saved.input.preset, input.preset);
  assert.throws(() => WorkloadProfileFile.fromConditions(scan, { ...input, trials: 0 }), /試行回数/);
  assert.deepEqual(simulate(saved.scan, { ...saved.input, deployment_service: saved.service }), simulate(scan, input));
});

test("外側のディレクトリ付きと直下に展開するZIPは同じ範囲のフォルダ選択と試算が一致する", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-zip-test-"));
  const wrapped = join(temporary, "renamed.zip");
  const flat = join(temporary, "flat.zip");
  try {
    execFileSync(demoPython(), ["-m", "zipfile", "-c", wrapped, sample]);
    execFileSync(demoPython(), ["-m", "zipfile", "-c", flat, "src", "db", "pyproject.toml", "tests"], { cwd: sample });
    let archive;
    const app = createApp({ workload: { pickDirectory: async () => sample, pickZip: async () => archive } });
    async function scan(token, root) {
      const response = await post(app, "scan", { token, root, source: "src", extra_sources: ["db"] });
      assert.equal(response.status, 200);
      return (await response.text()).trim().split("\n").map(JSON.parse).at(-1);
    }

    assert.equal((await post(app, "browse-zip", {}, "https://remote.invalid")).status, 403);
    assert.equal((await post(app, "browse-zip")).status, 204);
    const folder = await (await post(app, "browse")).json();
    const { result: original } = await scan(folder.token);
    const input = fixedInput(original);
    input.limits.daily_users = [7200, 8640, 12000];
    input.limits.input_items = [2, 4, 8];
    const expected = simulate(original, input);
    assert.ok(expected.estimates.peak_rps.p90 > expected.estimates.peak_rps.p50);

    for (const [path, root] of [[wrapped, "sample"], [flat, "."]]) {
      archive = path;
      const response = await post(app, "browse-zip");
      assert.equal(response.status, 200);
      const zip = await response.json();
      assert.ok(zip.roots.some(option => option.root === root && option.default_source === "src"));
      assert.equal(zip.default_root, ".");
      assert.equal(zip.path, undefined);
      assert.equal((await post(app, "scan", { token: zip.token, root: "..", source: "src" })).status, 400);
      const { result } = await scan(zip.token, root);
      const actual = simulate(result, input);
      assert.deepEqual(result.project.source_directories, ["src", "db"]);
      assert.deepEqual(actual.processes, expected.processes);
      assert.deepEqual(actual.scan_coverage, expected.scan_coverage);
      assert.deepEqual(actual.simulation, expected.simulation);
      assert.deepEqual(actual.estimates, expected.estimates);
      assert.deepEqual(actual.trials, expected.trials);
      assert.deepEqual(actual.project.source_snapshot, { kind: "zip", root,
        sha256: createHash("sha256").update(await readFile(path)).digest("hex") });

      await writeFile(path, "changed");
      assert.match((await scan(zip.token, root)).error, /ZIPの内容が変わりました/);
      assert.equal((await post(app, "browse-zip")).status, 422);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("GitHubのブランチと注釈付きタグを固定SHAのZIPで解析し、ローカルZIPと同じ需要を返す", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-github-test-"));
  const archive = join(temporary, "sample.zip");
  const trashed = join(temporary, "trashed.zip");
  const repository = "https://github.com/example/project";
  const api = "https://api.github.com/repos/example/project";
  const commit = "a".repeat(40);
  const tag = "b".repeat(40);
  const location = `https://codeload.github.com/example/project/legacy.zip/${commit}`;
  try {
    execFileSync(demoPython(), ["-m", "zipfile", "-c", archive, sample]);
    const bytes = await readFile(archive);
    const called = [];
    const commitObject = { type: "commit", sha: commit };
    const responses = new Map([
      [`${api}/git/ref/heads/releases/v1`, () => Response.json({ ref: "refs/heads/releases/v1", object: commitObject })],
      [`${api}/git/ref/tags/releases/v1`, () => Response.json({ ref: "refs/tags/releases/v1", object: { type: "tag", sha: tag } })],
      [`${api}/git/tags/${tag}`, () => Response.json({ object: commitObject })],
      [`${api}/zipball/${commit}`, () => new Response(null, { status: 302, headers: { Location: location } })],
      [location, () => new Response(bytes)],
    ]);
    const app = createApp({ workload: { pickZip: async () => archive, trashZip: path => rename(path, trashed),
      fetchGitHub: async (url, options) => {
        called.push(url);
        assert.equal(options.redirect, "manual");
        assert.ok(responses.has(url), url);
        return responses.get(url)();
      } } });
    async function runScan(selection) {
      const response = await post(app, "scan", { token: selection.token, source: "src", extra_sources: ["db"] });
      assert.equal(response.status, 200);
      const report = (await response.text()).trim().split("\n").map(JSON.parse).at(-1);
      assert.ok(report.result, JSON.stringify(report));
      return report.result;
    }
    const local = await (await post(app, "browse-zip")).json();
    assert.equal((await post(app, "finish-zip", { token: local.token })).status, 409);
    const original = await runScan(local);
    // A local ZIP is recorded by its digest, and the scan keeps that digest as its revision.
    assert.match(local.project_record.id, /^[0-9a-f-]{36}$/);
    assert.equal(original.project.source_revision, `zip:${original.project.source_snapshot.sha256}`);
    const githubProjects = new Set();
    const input = fixedInput(original);
    input.trials = 1000;
    input.limits.daily_users = [7200, 8640, 12000];
    input.limits.input_items = [2, 4, 8];
    const expected = simulate(original, input);
    assert.deepEqual(await readFile(archive), bytes);
    assert.equal((await (await post(app, "finish-zip", { token: local.token })).json()).status, "trashed");
    assert.equal((await (await post(app, "finish-zip", { token: local.token })).json()).status, "trashed");
    await assert.rejects(readFile(archive), { code: "ENOENT" });
    assert.deepEqual(await readFile(trashed), bytes);

    for (const kind of ["branch", "tag"]) {
      const response = await post(app, "import-github", { url: repository, kind, ref: "releases/v1" });
      assert.equal(response.status, 200, response.ok ? undefined : await response.text());
      const selection = await response.json();
      const scan = await runScan(selection);
      const profile = simulate(scan, input);
      // GitHub imports are recorded per repository; the commit distinguishes the snapshots.
      assert.equal(selection.project_record.name, "example/project");
      assert.notEqual(selection.project_record.id, local.project_record.id);
      githubProjects.add(selection.project_record.id);
      assert.equal(scan.project.source_revision, `git:${commit}`);
      assert.equal(selection.default_root, "sample");
      assert.deepEqual(profile.project.source_snapshot, { kind: "github", repository, ref_kind: kind, ref: "releases/v1",
        commit_sha: commit, sha256: expected.project.source_snapshot.sha256, root: "sample" });
      assert.deepEqual(profile.processes, expected.processes);
      assert.deepEqual(profile.simulation, expected.simulation);
      assert.deepEqual(profile.estimates, expected.estimates);
      assert.deepEqual(profile.trials, expected.trials);
      assert.equal((await (await post(app, "finish-zip", { token: selection.token })).json()).status, "deleted");
      assert.equal((await post(app, "scan", { token: selection.token, source: "src" })).status, 409);
    }
    assert.equal(githubProjects.size, 1);
    assert.deepEqual(called, [`${api}/git/ref/heads/releases/v1`, `${api}/zipball/${commit}`, location,
      `${api}/git/ref/tags/releases/v1`, `${api}/git/tags/${tag}`, `${api}/zipball/${commit}`, location]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("GitHub取り込みは公開GitHub URLと固定SHAの配布先だけを取得する", async () => {
  const commit = "a".repeat(40);
  const requested = [];
  const app = createApp({ workload: { fetchGitHub: async (url) => {
    requested.push(url);
    return url.endsWith("/commits/HEAD") ? new Response(commit)
      : new Response(null, { status: 302, headers: { Location: `https://example.invalid/zip/${commit}` } });
  } } });
  assert.equal((await post(app, "import-github", { url: "https://github.com.example.invalid/example/project", kind: "branch" })).status, 400);
  assert.equal((await post(app, "import-github", { url: "https://github.com/example/project", kind: "tag" })).status, 400);
  assert.equal((await post(app, "import-github", { url: "https://github.com/example/project", kind: "branch" })).status, 502);
  assert.deepEqual(requested, ["https://api.github.com/repos/example/project/commits/HEAD", `https://api.github.com/repos/example/project/zipball/${commit}`]);
});

test("ZIPの試算後は選択した時点から置き換わったファイルをゴミ箱に移さない", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "kakudo-zip-replaced-"));
  const archive = join(temporary, "sample.zip");
  try {
    execFileSync(demoPython(), ["-m", "zipfile", "-c", archive, sample]);
    const bytes = await readFile(archive);
    let trashCalls = 0;
    const app = createApp({ workload: { pickZip: async () => archive, trashZip: async () => { trashCalls++; } } });
    const { token } = await (await post(app, "browse-zip")).json();
    const response = await post(app, "scan", { token, source: "src" });
    assert.ok(JSON.parse((await response.text()).trim().split("\n").at(-1)).result);
    await rename(archive, join(temporary, "original.zip"));
    await writeFile(archive, bytes);
    assert.equal((await post(app, "finish-zip", { token })).status, 409);
    assert.equal(trashCalls, 0);
    assert.deepEqual(await readFile(archive), bytes);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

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

test("根拠の分類と解析範囲をWorkload Profileに保存し、同じ入力値の試算を変えない", async () => {
  const { scan } = await scanSample();
  const [route, second] = apiRoutes(scan);
  const input = { ...fixedInput(scan), weights: { [route.id]: 2 },
    calibrations: { [route.process]: { cpu_ms: [4, 8, 20] } },
    operations: [{ name: "背景集計", trigger: "background", frequency: [12, 24, 48], calibration: { wait_ms: [20, 40, 60] } }],
    database: { iops: 300, connections: 8 }, note: "監視ログの利用割合と計測環境の記録" };
  const base = simulate(scan, input);
  const tagged = simulate(scan, { ...input, input_basis: {
    distributions: { daily_users: "assumption", cpu_fixed_ms: "default" }, reference_items: "default",
    api_weights: { [route.id]: "measured" }, api_calibrations: { [route.process]: { cpu_ms: "measured" } },
    operations: [{ frequency: "assumption", calibration: { wait_ms: "measured" } }], database: { iops: "measured" },
  } });
  const exported = JSON.parse(JSON.stringify(tagged));
  const basis = exported.simulation.input_basis;
  assert.deepEqual(exported.project.source_directories, ["src"]);
  assert.deepEqual(exported.scan_coverage.outside_directories, [
    { path: "db", reason: "outside_scope", analysed_sql_files: 1 }, { path: "tests", reason: "excluded" },
  ]);
  assert.equal(basis.distributions.daily_users, "assumption");
  assert.equal(basis.distributions.cpu_fixed_ms, "default");
  assert.equal(basis.reference_items, "default");
  assert.equal(basis.api_weights[route.id], "measured");
  assert.equal(basis.api_weights[second.id], "default");
  assert.deepEqual(basis.api_calibrations, { [route.process]: { cpu_ms: "measured" } });
  assert.deepEqual(basis.operations, [{ frequency: "assumption", calibration: { wait_ms: "measured" } }]);
  assert.deepEqual(basis.database, { iops: "measured", connections: "assumption" });
  assert.equal(basis.note, input.note);
  assert.equal(base.simulation.input_basis.api_calibrations[route.process].cpu_ms, "assumption");
  assert.deepEqual(tagged.estimates, base.estimates);
  assert.deepEqual(tagged.trials, base.trials);
});

test("CSVは固定値・範囲・単位を変換し、計測元と複数行の計測条件を保存する", async () => {
  const { scan } = await scanSample();
  const list = scan.processes.find(({ name }) => name === "list_items");
  const [users, cpu, wait, frequency] = parseMeasurements([
    "\uFEFFmetric,target,unit,value,low,base,high,source,conditions",
    'daily_users,,users/day,1200,,,,アクセスログ,"本番, 平日\r\n08:00集計"',
    'cpu_ms,src/api.py#list_items,s,,0.008,0.01,0.014,プロファイラ,"入力100件、""試験環境"""',
    "wait_ms,src/api.py#list_items,us,35000,,,,APM,一覧1リクエスト",
    "frequency,event:夜間集計,回/日,24,,,,スケジューラ,1時間ごと",
  ].join("\r\n"), "measurements.csv", scan.processes, ["夜間集計"]);
  assert.deepEqual(users.values, [1200, 1200, 1200]);
  assert.equal(users.evidence.conditions, "本番, 平日\r\n08:00集計");
  assert.deepEqual(cpu.values, [8, 10, 14]);
  assert.equal(cpu.process, list.id);
  assert.equal(cpu.evidence.csv_line, 4);
  assert.equal(cpu.evidence.conditions, '入力100件、"試験環境"');
  assert.deepEqual(wait.values, [35, 35, 35]);
  assert.equal(frequency.event, 0);

  const manual = { ...fixedInput(scan, { daily_users: 1200 }),
    calibrations: { [list.id]: { cpu_ms: [8, 10, 14], wait_ms: [35, 35, 35] } } };
  const imported = simulate(scan, { ...manual, limits: { ...manual.limits, daily_users: users.values },
    calibrations: { [list.id]: { cpu_ms: cpu.values, wait_ms: wait.values } }, input_basis: {
      distributions: { daily_users: "measured" }, api_calibrations: { [list.id]: { cpu_ms: "measured", wait_ms: "measured" } },
      measurements: { "distributions.daily_users": users.evidence, [`api_calibrations.${list.id}.cpu_ms`]: cpu.evidence,
        [`api_calibrations.${list.id}.wait_ms`]: wait.evidence, "distributions.cpu_fixed_ms": cpu.evidence },
    } });
  const exported = JSON.parse(JSON.stringify(imported));
  assert.deepEqual(exported.simulation.input_basis.measurements, { "distributions.daily_users": users.evidence,
    [`api_calibrations.${list.id}.cpu_ms`]: cpu.evidence, [`api_calibrations.${list.id}.wait_ms`]: wait.evidence });
  const expected = simulate(scan, manual);
  assert.deepEqual(imported.estimates, expected.estimates);
  assert.deepEqual(imported.trials, expected.trials);
});

test("CSVは根拠や単位に不備のある行、曖昧な処理、同じ入力への重複を拒否する", () => {
  const process = { id: "p1", name: "run", file: "src/api.py", line: 10, routes: [{ method: "GET", line: 9 }] };
  const header = "metric,target,unit,value,source,conditions\n";
  const read = (contents, processes = [process]) => parseMeasurements(header + contents, "measurements.csv", processes);
  assert.throws(() => read("daily_users,,人,12,ログ,\n"), /CSV 2行目.*計測条件/);
  assert.throws(() => read("cpu_ms,src/api.py#run,MiB,12,APM,本番\n"), /CSV 2行目.*単位/);
  assert.throws(() => read("cpu_ms,src/api.py#run,ms,-12,APM,本番\n"), /CSV 2行目.*範囲/);
  assert.throws(() => read("cpu_ms,src/api.py#other,ms,12,APM,本番\n"), /CSV 2行目.*target/);
  assert.throws(() => read("cpu_ms,src/api.py#run,ms,12,APM,本番\n", [process, { ...process, id: "p2", line: 30 }]), /複数の処理/);
  assert.throws(() => read("cpu_ms,src/api.py#run,ms,12,APM,本番\ncpu_ms,src/api.py#run:10,ms,10,APM,本番"), /CSV 3行目.*複数の行/);
});

test("件数別CSVの各点を試行ごとに補間・外挿し、計測範囲と根拠を保存する", async () => {
  const { scan } = await scanSample();
  const { id } = scan.processes.find(({ name }) => name === "list_items");
  const csv = ["metric,target,input_items,unit,value,source,conditions",
    "cpu_ms,src/api.py#list_items,80,ms,15,プロファイラ,入力80件",
    "wait_ms,src/api.py#list_items,40,us,5000,APM,入力40件",
    "cpu_ms,src/api.py#list_items,20,s,0.006,プロファイラ,入力20件",
    "wait_ms,src/api.py#list_items,10,ms,2,APM,入力10件",
    "cpu_ms,src/api.py#list_items,50,ms,12,プロファイラ,入力50件"].join("\n");
  const series = parseMeasurements(csv, "size.csv", scan.processes);
  const calibrations = { [id]: Object.fromEntries(series.map(({ metric, points }) => [metric, { points }])) };
  const path = `api_calibrations.${id}`;
  const measurements = Object.fromEntries(series.flatMap(({ metric, points }) =>
    points.map(({ input_items, evidence }) => [`${path}.${metric}.${input_items}`, evidence])));
  const input_basis = { api_calibrations: { [id]: { cpu_ms: "measured", wait_ms: "measured" } }, measurements };
  assert.deepEqual(series[0].points.map(({ input_items, values }) => [input_items, values[1]]), [[20, 6], [50, 12], [80, 15]]);

  for (const [n, cpu, wait] of [[0, 2, 1], [20, 6, 3], [35, 9, 4.5], [80, 15, 9], [200, 27, 21]]) {
    const profile = simulate(scan, { ...fixedInput(scan, { input_items: n }), calibrations, input_basis });
    close(profile.estimates.peak_cpu_cores.p50, 0.6 * cpu / 1000);
    close(profile.estimates.elapsed_ms_per_request.p50, cpu + wait);
    close(profile.db.qpsAtPeak, 0.6 * (1 + n));
    const output = JSON.parse(JSON.stringify(profile)).simulation;
    assert.deepEqual(output.input_basis.measurements, measurements);
    const { cpu_ms, wait_ms } = output.api_mix.find(({ process }) => process === id).calibration;
    assert.deepEqual([cpu_ms.base, wait_ms.base], [cpu, wait]);
    assert.deepEqual(output.input_size_calibrations.map(({ measured_input_items, evaluated_input_items, extrapolated, method }) =>
      [measured_input_items, evaluated_input_items, extrapolated, method]), [
      [{ min: 20, max: 80 }, { min: n, max: n }, n < 20 || n > 80, "piecewise_linear"],
      [{ min: 10, max: 40 }, { min: n, max: n }, n < 10 || n > 40, "piecewise_linear"],
    ]);
  }

  const input = { ...fixedInput(scan), calibrations, input_basis };
  input.limits.input_items = [5, 35, 100];
  const varying = simulate(scan, input);
  const sizes = varying.trials.map(({ dbQps }) => Math.round(dbQps / 0.6 - 1));
  assert.equal(varying.simulation.input_size_calibrations[0].extrapolated, true);
  assert.deepEqual(varying.simulation.input_size_calibrations[0].evaluated_input_items, { min: Math.min(...sizes), max: Math.max(...sizes) });
  for (const [index, n] of sizes.entries()) {
    const cpu = n <= 50 ? 6 + (n - 20) * 0.2 : 12 + (n - 50) * 0.1;
    close(varying.trials[index].cpuSec, cpu / 1000);
  }
  const zeroTraffic = simulate(scan, { ...input, limits: { ...input.limits, daily_users: [0, 0, 0] } });
  assert.ok(zeroTraffic.simulation.input_size_calibrations.every(item => item.evaluated_input_items === null && !item.extrapolated));

  const bounded = { [id]: { cpu_ms: { points: [{ input_items: 20, values: [1, 2, 10] }, { input_items: 80, values: [5, 5, 7] }] } } };
  const upper = simulate(scan, { ...fixedInput(scan, { input_items: 200 }), calibrations: bounded });
  const cost = upper.simulation.api_mix.find(({ process }) => process === id).calibration.cpu_ms;
  assert.deepEqual([cost.low, cost.base, cost.high], [11, 11, 11]);
  const lower = simulate(scan, { ...fixedInput(scan, { input_items: 0 }), calibrations: bounded });
  assert.equal(lower.simulation.api_mix.find(({ process }) => process === id).calibration.cpu_ms.low, 0);
});

test("件数別CSVは単一点、重複、固定値との混在、未対応の項目を拒否する", () => {
  const process = { id: "p1", name: "run", file: "src/api.py", line: 10, routes: [{ method: "GET", line: 9 }] };
  const header = "metric,target,input_items,unit,value,source,conditions\n";
  const read = (...rows) => parseMeasurements(header + rows.join("\n"), "size.csv", [process], ["集計"]);
  const cpu = (count, target = "src/api.py#run") => `cpu_ms,${target},${count},ms,5,APM,平日`;
  assert.throws(() => read(cpu(20)), /CSV 2行目.*2つ以上/);
  assert.throws(() => read(cpu(20), cpu(20, "src/api.py#run:10")), /CSV 3行目.*同じ入力件数/);
  assert.throws(() => read(cpu(20), cpu("")), /CSV 3行目.*混在/);
  assert.throws(() => read(cpu(""), cpu(20)), /CSV 3行目.*混在/);
  for (const count of [-1, 1.2, 1e9 + 1]) assert.throws(() => read(cpu(count)), /CSV 2行目.*整数/);
  assert.throws(() => read("daily_users,,20,人,5,APM,平日"), /検出済みAPI/);
  assert.throws(() => read(cpu(20, "event:集計")), /検出済みAPI/);
  const [fixed, series] = read("daily_users,,,人,5,ログ,平日", cpu(25), cpu(0));
  assert.deepEqual(fixed.values, [5, 5, 5]);
  assert.deepEqual(series.points.map(({ input_items }) => input_items), [0, 25]);
});

test("API別の遅延分布を度数と計測条件から保存し、件数で分ける", async () => {
  const { scan } = await scanSample();
  const header = "metric,target,input_items,unit,value,count,source,conditions\n";
  const [list, totals] = parseMeasurements(header + [
    "latency_ms,src/api.py#list_items,80,ms,5,12,APM,一覧80件",
    "latency_ms,src/api.py#list_items,20,s,0.002,9,APM,一覧20件",
    "latency_ms,src/api.py#list_items,20,ms,6,,APM,一覧20件",
    "latency_ms,src/api.py#totals,,us,100,3,APM,集計",
  ].join("\n"), "latency.csv", scan.processes);
  assert.deepEqual(list.distributions.map(({ input_items, bins }) => [input_items, bins]),
    [[20, [{ ms: 2, count: 9 }, { ms: 6, count: 1 }]], [80, [{ ms: 5, count: 12 }]]]);
  assert.deepEqual(list.distributions[0].measurements.map(({ input_unit, csv_line }) => [input_unit, csv_line]), [["s", 3], ["ms", 4]]);
  assert.equal(totals.distributions[0].input_items, null);
  const input = fixedInput(scan);
  const before = simulate(scan, input);
  const after = simulate(scan, { ...input, api_latency: { [list.route]: list.distributions, [totals.route]: totals.distributions } });
  assert.deepEqual(after.estimates, before.estimates);
  assert.deepEqual(after.trials, before.trials);
  const { api_latency: latency } = JSON.parse(JSON.stringify(after)).simulation;
  const api = latency.find(({ route }) => route === list.route);
  assert.equal(api.label, "GET list_items");
  assert.deepEqual(api.distributions, list.distributions);
  assert.equal(api.distributions[0].measurements[0].source, "APM");
  assert.equal(api.distributions[0].measurements[0].conditions, "一覧20件");

  const read = (...rows) => parseMeasurements(header + rows.join("\n"), "latency.csv", scan.processes, ["集計"]);
  assert.throws(() => read("latency_ms,src/api.py#list_items,,ms,3,0,APM,計測"), /CSV 2行目.*count/);
  assert.throws(() => read("latency_ms,event:集計,,ms,3,10,APM,計測"), /CSV 2行目.*検出済みのAPI/);
  assert.throws(() => read("cpu_ms,src/api.py#list_items,,ms,3,10,APM,計測"), /CSV 2行目.*count/);
  assert.throws(() => read("latency_ms,src/api.py#list_items,,ms,3,10,APM,計測",
    "latency_ms,src/api.py#list_items,20,ms,3,10,APM,計測"), /CSV 3行目.*混在/);

  const handler = scan.processes.find(({ name }) => name === "list_items");
  const [get] = handler.routes;
  const multiroute = { ...scan, api_count: scan.api_count + 1, processes: scan.processes.map(process => process === handler
    ? { ...handler, routes: [get, { method: "POST", line: get.line }] } : process) };
  const readRoutes = (...rows) => parseMeasurements(header + rows.join("\n"), "latency.csv", multiroute.processes);
  assert.throws(() => readRoutes("latency_ms,src/api.py#list_items,,ms,3,10,APM,計測"), /複数のAPI/);
  const routes = readRoutes(...["GET", "POST"].map((method, i) =>
    `latency_ms,src/api.py#list_items@${method}:${get.line},,ms,${i + 1},10,APM,計測`));
  const api_latency = Object.fromEntries(routes.map(({ route, distributions }) => [route, distributions]));
  const routeProfile = simulate(multiroute, { ...fixedInput(multiroute), api_latency });
  assert.deepEqual(routeProfile.simulation.api_latency.map(({ route, process, label }) => [route, process, label]),
    [[routes[0].route, handler.id, "GET list_items"], [routes[1].route, handler.id, "POST list_items"]]);
});

test("CSVの到着間隔を記録順で保存し、負荷推定の試行を保持する", async () => {
  const { scan } = await scanSample();
  const header = "metric,target,unit,value,source,conditions\n";
  const [arrivals, users] = parseMeasurements(header + [
    "arrival_interval_ms,,us,1000,アクセスログ,平日ピーク",
    "arrival_interval_ms,,us,0,アクセスログ,平日ピーク",
    "daily_users,,人,8640,アクセスログ,平日",
    "arrival_interval_ms,,s,0.005,アクセスログ,平日ピーク",
    "arrival_interval_ms,,us,2000,アクセスログ,平日ピーク",
  ].join("\n"), "arrivals.csv", scan.processes);
  assert.deepEqual(arrivals.intervals_ms, [1, 0, 5, 2]);
  assert.equal(arrivals.measured_rps, 500);
  assert.equal(users.metric, "daily_users");
  assert.deepEqual(arrivals.measurements.map(({ csv_line, input_unit }) => [csv_line, input_unit]), [[2, "us"], [5, "s"]]);
  const input = fixedInput(scan);
  const original = simulate(scan, input);
  const profile = simulate(scan, { ...input, arrival_intervals: arrivals });
  assert.deepEqual(JSON.parse(JSON.stringify(profile)).simulation.arrival_intervals, {
    intervals_ms: [1, 0, 5, 2], measured_rps: 500, measurements: arrivals.measurements,
  });
  assert.equal(profile.simulation.arrival_intervals.measurements[0].conditions, "平日ピーク");
  assert.deepEqual(profile.trials, original.trials);
  assert.deepEqual(profile.estimates, original.estimates);

  const row = "arrival_interval_ms,,ms,1,アクセスログ,平日ピーク\n";
  const large = parseMeasurements(header + row.repeat(1000), "arrivals.csv", scan.processes);
  assert.equal(large[0].intervals_ms.length, 1000);
  assert.throws(() => parseMeasurements(header + row.replace(",1,", ",0,"), "arrivals.csv", []), /平均が0より大きく/);
  assert.throws(() => parseMeasurements(header + row.replace(",1,", ",-1,"), "arrivals.csv", []), /CSV 2行目.*到着間隔/);
  assert.throws(() => parseMeasurements(header + row.replace(",,", ",src\/api.py#list_items,"), "arrivals.csv", scan.processes), /target.*空欄/);
  assert.throws(() => simulate(scan, { ...input, arrival_intervals: { intervals_ms: [0] } }), /到着間隔の計測値/);
});

test("同じリクエストの到着間隔と処理時間をCSVから読み込み、試算と保存を経ても対応を保つ", async () => {
  const { scan } = await scanSample();
  const csv = "metric,unit,value,processing_ms,source,conditions\n";
  const rows = ["arrival_interval_ms,ms,20,100,APM,連続記録", "arrival_interval_ms,ms,20,1,APM,連続記録"];
  const [arrival_intervals] = parseMeasurements(csv + rows.join("\n"), "trace.csv", scan.processes);
  const profile = simulate(scan, { ...fixedInput(scan), arrival_intervals });
  assert.deepEqual(profile.simulation.arrival_intervals.processing_ms, [100, 1]);
  const restored = WorkloadProfileFile.read(JSON.parse(JSON.stringify(profile)));
  assert.deepEqual(restored.input.arrival_intervals.processing_ms, [100, 1]);
  assert.equal(PerformanceSlo.readProfile(profile).arrivals.meanProcessingMs, 50.5);
  assert.throws(() => parseMeasurements(csv + [rows[0], rows[1].replace(",1,", ",,")].join("\n"), "trace.csv", []), /混在/);

  const routes = apiRoutes(scan).slice(0, 2);
  const labeledCsv = csv.trimEnd() + ",target\n" + rows.map((row, i) => `${row},${routes[i].csvTarget}`).join("\n");
  const [labeled] = parseMeasurements(labeledCsv, "labeled.csv", scan.processes);
  const withTargets = simulate(scan, { ...fixedInput(scan), arrival_intervals: labeled });
  const reopened = WorkloadProfileFile.read(JSON.parse(JSON.stringify(withTargets)));
  assert.deepEqual(reopened.input.arrival_intervals.route_ids, routes.map(route => route.id));
  assert.deepEqual(reopened.input.arrival_intervals.processing_ms, [100, 1]);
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

test("一部のSQL発行数だけが分かるときはピークDB需要を保留し、既知分をクラウド推奨に使わない", async () => {
  const root = await mkdtemp(join(tmpdir(), "kakudo-mixed-db-"));
  try {
    const src = join(root, "src");
    await mkdir(src);
    await writeFile(join(src, "api.py"), `from fastapi import FastAPI
from store import fetch_many
app = FastAPI()
@app.get('/known')
def known():
    return conn.execute('SELECT 1').fetchone()
@app.get('/indirect')
def indirect():
    return fetch_many(conn)
`);
    await writeFile(join(src, "store.py"), `def fetch_many(conn):
    return [conn.execute('SELECT 1').fetchone() for i in range(20)]
`);
    const app = createApp({ workload: { pickDirectory: async () => root } });
    const selection = await (await post(app, "browse")).json();
    const run = await post(app, "scan", { token: selection.token, source: selection.default_source });
    const { result: scan } = (await run.text()).trim().split("\n").map(JSON.parse).at(-1);
    const routes = apiRoutes(scan);
    const indirect = routes.find(route => route.label === "GET indirect");
    const input = { ...fixedInput(scan, { peak_multiplier: 5 }),
      weights: Object.fromEntries(routes.map(({ id }) => [id, 1])),
      database: { mode: "managed", engine: "postgres", iops: 10, connections: 1, complexity: "observed" } };
    const profile = simulate(scan, input);
    assert.equal(scan.coverage.status, "complete");
    close(profile.peakRps, 1);
    close(profile.db.knownCallsQpsAtPeak, 0.5);
    assert.equal(profile.db.qpsCoverage, "partial");
    assert.equal(profile.db.qpsAtPeak, null);
    assert.equal(profile.estimates.peak_db_qps, null);
    assert.ok(profile.trials.every(trial => trial.dbQps === null));
    const catalog = require("../cloud-architecture/catalog.json");
    const stored = JSON.parse(JSON.stringify(profile));
    const legacy = { ...stored, db: { ...stored.db, qpsCoverage: undefined, qpsAtPeak: 0.5 },
      unknowns: ["DB件数は、検出または指定できた発行分の概算です。"], trials: [] };
    for (const imported of [stored, legacy]) {
      const result = CloudSizing.evaluateCandidates(imported, catalog, { trialCount: 64 });
      assert.match(result.profileReview.pending.join(" "), /確認できた発行分だけ/);
      assert.equal(CloudSizing.selectForTarget(result.candidates, 0.8), null);
    }
    const calibrated = simulate(scan, { ...input, calibrations: { [indirect.process]: {
      sql_reads: [20, 20, 20], sql_writes: [0, 0, 0],
    } } });
    close(calibrated.db.qpsAtPeak, 10.5);
    const result = CloudSizing.evaluateCandidates(calibrated, catalog);
    assert.ok(result.candidates.some(candidate => candidate.dbStatus === "FIT"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("FastAPIの明示的なルート登録を負荷に含め、処理を解決できない場合は構成の推奨を保留する", async () => {
  const root = await mkdtemp(join(tmpdir(), "kakudo-registered-api-"));
  try {
    const src = join(root, "src");
    await mkdir(src);
    const path = join(src, "api.py");
    const source = `from fastapi import FastAPI
app = FastAPI()
@app.get('/known')
def known():
    return conn.execute('SELECT 1').fetchone()
def high():
    return [conn.execute('SELECT 1').fetchone() for i in range(20)]
app.add_api_route('/high', high, methods=['GET'])
`;
    const app = createApp({ workload: { pickDirectory: async () => root } });
    const makeProfile = async (code) => {
      await writeFile(path, code);
      const selection = await (await post(app, "browse")).json();
      const run = await post(app, "scan", { token: selection.token, source: selection.default_source });
      const { result: scan } = (await run.text()).trim().split("\n").map(JSON.parse).at(-1);
      const routes = apiRoutes(scan);
      return { scan, routes, profile: simulate(scan, { ...fixedInput(scan, { peak_multiplier: 5 }),
        weights: Object.fromEntries(routes.map(({ id }) => [id, 1])),
        database: { mode: "managed", engine: "postgres", iops: 10, connections: 1, complexity: "observed" } }) };
    };
    const complete = await makeProfile(source);
    assert.equal(complete.scan.coverage.status, "complete");
    assert.deepEqual(complete.routes.map(({ label }) => label), ["GET known", "GET high"]);
    assert.equal(complete.routes[1].line, 8);
    close(complete.profile.db.qpsAtPeak, 10.5);
    const uncertain = await makeProfile(source.replace("'/high', high", "'/high', external.high"));
    assert.equal(uncertain.scan.coverage.unresolved_http_registrations, 1);
    assert.equal(uncertain.profile.db.qpsAtPeak, null);
    const catalog = require("../cloud-architecture/catalog.json");
    const evaluation = CloudSizing.evaluateCandidates(uncertain.profile, catalog, { trialCount: 32 });
    assert.match(evaluation.profileReview.pending.join(" "), /登録先の処理を解決できないAPI/);
    assert.equal(CloudSizing.selectForTarget(evaluation.candidates, 0.8), null);
  } finally { await rm(root, { recursive: true, force: true }); }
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

test("大きなソース範囲でも後方のJavaScriptのAPIとCLIを保持して試算する", async () => {
  const folder = await mkdtemp(join(tmpdir(), "kakudo-entry-points-"));
  try {
    const src = join(folder, "src");
    await mkdir(src);
    for (let index = 0; index < 199; index++) {
      await writeFile(join(src, `helper-${index}.js`), "export function format(value) { return String(value); }\n");
    }
    await writeFile(join(src, "z_main.js"), `
export function runCli() { process.stdin.resume(); }
Bun.serve({ fetch: () => db.query("SELECT 1").get() });
`);
    const app = createApp({ workload: { pickDirectory: async () => folder } });
    const { token } = await (await post(app, "browse")).json();
    const run = await post(app, "scan", { token, source: "src" });
    const { result: scan } = (await run.text()).trim().split("\n").map(JSON.parse).at(-1);
    assert.equal(scan.coverage.status, "complete");
    assert.equal(scan.coverage.analysed_source_files, 200);
    assert.equal(scan.coverage.analysis_detail, "entry_points");
    assert.equal(scan.coverage.omitted_processes, 199);
    assert.ok(scan.processes.some(({ kind, name }) => kind === "cli" && name === "runCli"));
    const [route] = apiRoutes(scan);
    const profile = simulate(scan, { ...fixedInput(scan), weights: { [route.id]: 1 } });
    close(profile.db.queriesPerRequest, 1);
    assert.equal(profile.estimate_status, "scenario");
    assert.equal(profile.scan_coverage.omitted_processes, 199);
    assert.match(readWorkloadEvidence(profile).conditions.join(" "), /入口に絞った詳細解析/);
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
