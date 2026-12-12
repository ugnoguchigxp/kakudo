"use strict"; const assert = require("node:assert/strict"); const fs = require("node:fs"); const E = require("../../src/kakudo/js/cloud/engine.js");
const catalog = JSON.parse(fs.readFileSync(__dirname + "/catalog.json", "utf8"));
const profile = require("./profile-high-load.json");
const lightSample = require("./profile.json");
const near = (a, b) => Math.abs(a - b) < 1e-9;

// 軽量の初期値は単一AZの小型VMで評価できる。
assert.equal(lightSample.monthlyRequests, 100_000);
assert.equal(lightSample.peakRps, Math.ceil(lightSample.monthlyRequests * 10 / (20 * 8 * 3_600)));
assert.ok(near(lightSample.avgRps, lightSample.monthlyRequests / (lightSample.hoursPerMonth * 3_600)));
assert.equal(lightSample.runtime, "bun");
assert.equal(lightSample.db.engine, "sqlite");
const lightOptions = { dr: "single", ingress: "auto" };
const light = E.evaluateCandidates(lightSample, catalog, lightOptions);
const lightBest = E.selectForTarget(light.candidates, 0.8, lightOptions);
assert.equal(lightBest.sku, "t4g.small (burst)");
assert.equal(lightBest.replicas, 1);
assert.equal(lightBest.vcpuTotal, 0.4);
assert.equal(lightBest.dbSku, "EBS gp3 20 GiB");
assert.equal(lightBest.fitness, "CONDITIONAL");
assert.equal(lightBest.satisfaction.rate, 1);
assert.deepEqual(lightBest.items, { compute: 14.6, egress: 0.09, storage: 2 });
assert.match(lightBest.reasons[0], /0\.00057/);

// 読み込み: JSON と平坦YAML
assert.equal(E.parseProfile(JSON.stringify(profile)).name, profile.name);
const yaml = "name: 手入力\nruntime: node\nusers: 100\npeakRps: 10\nmonthlyRequests: 1000000\ncpuSecondsPerRequest:\n  low: 0.02\n  base: 0.05\n  high: 0.12\n";
const yp = E.parseProfile(yaml); assert.equal(yp.users, 100); assert.equal(yp.cpuSecondsPerRequest.base, 0.05);

// CPU換算: D=40*0.05=2, 必要=2/(0.7*1)
const req = E.requiredVcpu(profile, { targetCpuUtilization: 0.7, perfFactor: 1 });
assert.ok(near(req.demandVcpu, 2) && near(req.requiredVcpu, 2 / 0.7));
// メモリ単位: 1GB = 0.9313GiB、往復
assert.ok(Math.abs(E.gbToGib(1) - 0.9313225746) < 1e-9 && near(E.gibToGb(E.gbToGib(2.5)), 2.5));

// 制約判定
const lambda = catalog.entries.find(e => e.sku === "lambda-1024");
assert.equal(E.judgeFitness(lambda, { ...profile, needsResident: true }).status, "NOT_FIT");
assert.equal(E.judgeFitness(lambda, { ...profile, longestExecutionSec: 1000 }).status, "NOT_FIT");
const fargate = catalog.entries.find(e => e.sku === "fargate-1-2");
assert.equal(E.judgeFitness(fargate, { ...profile, containerized: false }).status, "CONDITIONAL");
const dbEntry = catalog.entries.find(e => e.sku === "rds-pg-small");
assert.equal(E.judgeFitness(dbEntry, profile).status, "FIT");
assert.equal(E.judgeFitness(dbEntry, { ...profile, db: { ...profile.db, requiredIops: null, complexity: "unknown" } }).status, "UNKNOWN");
assert.equal(E.judgeFitness(dbEntry, { ...profile, db: { ...profile.db, engine: "mysql" } }).status, "NOT_FIT");

// 需要充足率: 供給試行を手計算（cpu上限=1*1*0.7=0.7vCPU, mem=2GiB）
const trials = [
  { cpuVcpu: 0.5, memFixedGB: 0.4, memConcurrentGB: 0.5, dbQps: 1, elapsedSec: 0.2, cpuSec: 0.05, memPerInvocationGB: 0.02 },
  { cpuVcpu: 0.9, memFixedGB: 0.4, memConcurrentGB: 0.5, dbQps: 1, elapsedSec: 0.2, cpuSec: 0.05, memPerInvocationGB: 0.02 },
  { cpuVcpu: 0.5, memFixedGB: 0.4, memConcurrentGB: 5, dbQps: 1, elapsedSec: 0.2, cpuSec: 0.05, memPerInvocationGB: 0.02 },
  { cpuVcpu: 0.5, memFixedGB: 0.4, memConcurrentGB: 0.5, dbQps: 1, elapsedSec: 0.2, cpuSec: 0.05, memPerInvocationGB: 0.02 },
];
const sat = E.satisfaction(trials, fargate, 1, { targetCpuUtilization: 0.7 });
assert.equal(sat.rate, 0.5); assert.equal(sat.cpuRate, 0.75); assert.equal(sat.memoryRate, 0.75); // 個別Pでなく同時充足
const dbDemand = [trials[0], { ...trials[0], dbQps: 5 }];
assert.equal(E.satisfaction(dbDemand, fargate, 1, { database: { status: "FIT", maxQps: 2 } }).rate, 0.5);
assert.equal(E.satisfaction(dbDemand, fargate, 1, { database: { status: "UNKNOWN" } }).rate, null);

// OS予約は1台ごとに引き、台数見積もりと各試行の判定に同じ容量を使う。
const smallEc2 = catalog.entries.find(e => e.sku === "t4g.small (burst)");
const memoryTrial = gib => ({ ...trials[0], cpuVcpu: 0.1, memFixedGB: E.gibToGb(0.25), memConcurrentGB: E.gibToGb(gib - 0.25) });
const oneVmTrials = [memoryTrial(1.5), memoryTrial(1.75)];
assert.equal(E.satisfaction(oneVmTrials, smallEc2, 1).memoryRate, 0.5);
assert.equal(E.satisfaction(oneVmTrials, smallEc2, 1, { vmOsMemoryGB: 0 }).memoryRate, 1);
assert.equal(E.satisfaction([memoryTrial(3), memoryTrial(3.5)], smallEc2, 2).memoryRate, 0.5);
const zeroMemoryTrial = { ...oneVmTrials[0], memFixedGB: 0, memConcurrentGB: 0 };
assert.equal(E.satisfaction([zeroMemoryTrial], smallEc2, 1, { vmOsMemoryGB: 3 }).memoryRate, 0);
assert.equal(E.satisfaction(oneVmTrials, fargate, 1, { vmOsMemoryGB: 3 }).memoryRate, 1);
assert.equal(E.satisfaction(oneVmTrials, lambda, 1, { vmOsMemoryGB: 3 }).memoryRate, 1);
for (const webapp of catalog.entries.filter(e => e.kind === "webapp")) {
  assert.equal(E.satisfaction([memoryTrial(webapp.memoryGB - 0.25)], webapp, 1).memoryRate, 0);
}

const memoryBoundSqlite = { ...lightSample, memory: { baseGB: 1.8, perConcurrentGB: 0 } };
const reservedCandidates = E.evaluateCandidates(memoryBoundSqlite, catalog, lightOptions).candidates;
const reservedSmall = reservedCandidates.find(c => c.sku === smallEc2.sku && c.replicas === 1);
assert.equal(reservedSmall.memoryGBTotal, 2);
assert.ok(near(reservedSmall.usableMemoryGiBTotal, 2 - E.gbToGib(0.5)));
assert.equal(reservedSmall.satisfaction.cpuRate, 1);
assert.equal(reservedSmall.satisfaction.memoryRate, 0);
assert.equal(E.selectForTarget(reservedCandidates, 0.8).sku, "m7g.large");
const noReserve = E.evaluateCandidates(memoryBoundSqlite, catalog, { ...lightOptions, vmOsMemoryGB: 0 });
assert.equal(E.selectForTarget(noReserve.candidates, 0.8).sku, smallEc2.sku);

const pooledProfile = { ...lightSample, db: { mode: "none" }, memory: { ...lightSample.memory, alreadyIncludesOverhead: true },
  trials: [memoryTrial(1.75)] };
const pooledCatalog = { ...catalog, entries: [smallEc2, catalog.entries.find(e => e.sku === "s3-standard")] };
const pooledFirst = E.evaluateCandidates(pooledProfile, pooledCatalog, lightOptions).candidates[0];
assert.equal(pooledFirst.replicas, 2);
assert.ok(near(pooledFirst.usableMemoryGiBTotal, 2 * (2 - E.gbToGib(0.5))));
assert.equal(pooledFirst.satisfaction.rate, 1);
const pooledMap = E.heatmap(pooledProfile, pooledCatalog, { ...lightOptions, vmOsMemoryGB: 0, userFactors: [1], cpuFactors: [1] });
assert.equal(pooledMap.cells[0].replicas, 1);

// 相関保持: 提供試行はそのまま使われ、再現性がある
const t1 = E.generateTrials(profile, 500, 42), t2 = E.generateTrials(profile, 500, 42);
assert.deepEqual(t1, t2);
const supplied = E.generateTrials({ ...profile, trials }, 999, 1); assert.equal(supplied.length, 4);
const xs = t1.map(t => t.cpuSec), ys = t1.map(t => t.dbQps);
const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
const corr = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / Math.sqrt(xs.reduce((s, x) => s + (x - mx) ** 2, 0) * ys.reduce((s, y) => s + (y - my) ** 2, 0));
assert.ok(corr > 0.9, `dbQpsはCPU試行と連動するはず: ${corr}`);

// 費用: 固定費 EC2 0.09*730、従量費 Lambda は経過時間で課金（CPU時間と分離）
const ec2 = catalog.entries.find(e => e.sku === "m7g.large");
assert.ok(near(E.computeCost(ec2, profile, 2).compute, 0.09 * 730 * 2));
const lamCost = E.computeCost(lambda, profile, 1).compute;
assert.ok(near(lamCost, 20000000 * (0.2 * 1 * 0.0000166667 + 0.20 / 1e6)));

// 価格不明: 0円とみなさず未算出・順位付け除外
const mini = { entries: [
  { provider: "AWS", service: "EC2", sku: "unknown-price", kind: "vm", region: "ap-northeast-1", vcpu: 64, memoryGB: 128, resident: true, persistentLocal: true, scaling: "fixed", minReplicas: 1, maxReplicas: 2, billing: "perHour", price: { amount: null, unit: "USD/hour", status: "unknown", source: null, checkedOn: null }, perfFactor: 1 },
  { provider: "AWS", service: "RDS", sku: "db1", kind: "db", engine: "postgres", region: "ap-northeast-1", vcpu: 2, memoryGB: 4, storageGB: 100, maxConnections: 500, iops: 3000, price: { amount: 0.06, unit: "USD/hour", status: "synthetic", source: "synthetic", checkedOn: "2026-12-05" } },
  { provider: "AWS", service: "S3", sku: "s3", kind: "storage", region: "ap-northeast-1", price: { amount: 0.025, unit: "USD/GB-month", status: "synthetic", source: "synthetic", checkedOn: "2026-12-05" } },
], sharedCosts: catalog.sharedCosts };
const evUnknown = E.evaluateCandidates(profile, mini, { trialCount: 200, seed: 7 });
assert.ok(evUnknown.candidates.every(c => c.monthlyCost === null && c.incomplete));
assert.equal(E.selectForTarget(evUnknown.candidates, 0.5), null);

// 小規模候補集合での最小費用選定・利用者増での変化
const ev = E.evaluateCandidates(profile, catalog, { trialCount: 2000, seed: 42 });
const best80 = E.selectForTarget(ev.candidates, 0.8);
assert.ok(best80 && best80.satisfaction.rate >= 0.8);
const feasible = ev.candidates.filter(c => c.fitness !== "NOT_FIT" && !c.incomplete && c.satisfaction.rate >= 0.8);
assert.equal(best80.monthlyCost, Math.min(...feasible.map(c => c.monthlyCost)));
const oversized = { ...profile, db: { ...profile.db, qpsAtPeak: 1_000_000, dataGB: 1_000_000 } };
assert.equal(E.selectForTarget(E.evaluateCandidates(oversized, catalog).candidates, 0.8), null);
const unknownDatabase = { ...profile, db: { ...profile.db, requiredIops: null } };
const withheld = E.evaluateCandidates(unknownDatabase, catalog).candidates;
assert.equal(E.selectForTarget(withheld, 0.8), null);
assert.ok(withheld.some(c => c.dbStatus === "UNKNOWN" && c.satisfaction.rate === null && c.satisfaction.computeRate > 0));
assert.equal(E.evaluateCandidates({ name: "empty", estimate_status: "analysis_only" }, catalog).candidates.length, 0);
const doubledTrials = E.generateTrials(E.scaleProfile({ ...profile, trials: t1 }, { userFactor: 2 }));
assert.equal(doubledTrials.length, t1.length);
assert.ok(doubledTrials.every((item, i) => item.cpuVcpu === t1[i].cpuVcpu * 2 &&
  item.dbQps === t1[i].dbQps * 2 && item.memFixedGB === t1[i].memFixedGB && item.elapsedSec === t1[i].elapsedSec));
const presets = E.presets(ev.candidates); assert.deepEqual(presets.map(p => p.target), [0.5, 0.8, 0.9]);
const evBig = E.evaluateCandidates(E.scaleProfile(profile, { userFactor: 8 }), catalog, { trialCount: 2000, seed: 42 });
const bestBig = E.selectForTarget(evBig.candidates, 0.8);
assert.ok(!bestBig || bestBig.monthlyCost >= best80.monthlyCost || bestBig.replicas >= best80.replicas, "利用者増で費用か台数が増えるはず");
// 基礎メモリは利用者倍率で増えない
const scaled = E.scaleProfile(profile, { userFactor: 4 }); assert.equal(scaled.memory.baseGB, profile.memory.baseGB); assert.equal(scaled.peakRps, profile.peakRps * 4);

// 適合構成なし
const evGpu = E.evaluateCandidates({ ...profile, needsGpu: true }, catalog, { trialCount: 200, seed: 1 });
assert.equal(E.selectForTarget(evGpu.candidates, 0.5), null);
assert.equal(E.presets(evGpu.candidates)[1].candidate, null);

// ヒートマップ
const map = E.heatmap(profile, catalog, { trialCount: 500, seed: 42, userFactors: [0.5, 1], cpuFactors: [1, 2] });
assert.equal(map.cells.length, 4); assert.ok(map.cells.every(c => c.family));
const workerCatalog = { ...mini, entries: [fargate, { ...dbEntry, maxQps: 10 }, mini.entries[2]] };
const workerProfile = { ...profile, monthlyRequests: 0, peakRps: 0, db: { ...profile.db, qpsAtPeak: 9 },
  trials: [{ ...trials[0], cpuVcpu: 3, dbQps: 9, independent: { cpuVcpu: 3, memConcurrentGB: 0.5, dbQps: 9, operationsPerDay: 50 } }] };
const workerMap = E.heatmap(workerProfile, workerCatalog, { userFactors: [1, 8], cpuFactors: [1] });
assert.deepEqual(workerMap.cells.map(cell => [cell.replicas, cell.satisfaction]), [[5, 1], [5, 1]]);
const sqliteCatalog = { ...mini, entries: [{ ...ec2, embeddedStorage: undefined, vcpu: 8, localDbQps: 10, localIops: 2000 }, mini.entries[2]] };
const sqlite = { ...workerProfile, db: { ...workerProfile.db, mode: "embedded", engine: "sqlite", dataGB: 1 } };
const sqliteCandidates = E.evaluateCandidates(sqlite, sqliteCatalog).candidates;
assert.ok(sqliteCandidates.some(candidate => candidate.replicas === 1 && candidate.dbStatus === "FIT"));
assert.ok(sqliteCandidates.some(candidate => candidate.replicas > 1 && candidate.dbStatus === "UNKNOWN"));
const measuredStorage = { label: "data disk 32 GiB", capacityGiB: 32, instanceIops: 1000, volumeIops: 600,
  instanceMiBPerSecond: 40, volumeMiBPerSecond: 25, monthlyAmount: 3 };
const capacityRow = { provider: ec2.provider, service: ec2.service, sku: ec2.sku, region: ec2.region, embeddedStorage: measuredStorage };
const supplementalCatalog = E.applyPriceTable(sqliteCatalog, { entries: [capacityRow] });
assert.equal(supplementalCatalog.applied, 0);
assert.equal(supplementalCatalog.storageApplied, 1);
assert.deepEqual(supplementalCatalog.catalog.entries[0].price, sqliteCatalog.entries[0].price);
assert.throws(() => E.applyPriceTable(sqliteCatalog, { entries: [{ ...capacityRow, embeddedStorage: { ...measuredStorage, instanceIops: -1 } }] }));
const measuredProfile = { ...sqlite, db: { ...sqlite.db, requiredIops: 500, requiredMiBPerSecond: 10,
  ioUnitsPerStatement: 20, referenceQps: 11 } };
const measuredCandidates = E.evaluateCandidates(measuredProfile, supplementalCatalog.catalog).candidates;
const measuredBest = E.selectForTarget(measuredCandidates, 0.8);
assert.equal(measuredBest.fitness, "CONDITIONAL");
assert.equal(measuredBest.dbStatus, "CONDITIONAL");
assert.equal(measuredBest.satisfaction.rate, 1);
assert.equal(measuredBest.items.storage, 3);
assert.equal(measuredBest.dbSku, measuredStorage.label);
assert.match(measuredBest.fitnessReasons.join(" "), /11\.00 QPS/);
const estimateOnlyProfile = { ...sqlite, db: { ...sqlite.db, qpsAtPeak: 25, requiredIops: 500, requiredMiBPerSecond: 10,
  ioUnitsPerStatement: 20, capacityBasis: "disk-io-estimate" } };
const estimatedBest = E.selectForTarget(E.evaluateCandidates(estimateOnlyProfile, supplementalCatalog.catalog).candidates, 0.8);
assert.equal(estimatedBest.fitness, "CONDITIONAL");
assert.match(estimatedBest.fitnessReasons.join(" "), /30\.00 QPSまでを暫定評価（4 KiB換算のI\/O仮定/);
const excessiveQps = { ...estimateOnlyProfile, db: { ...estimateOnlyProfile.db, qpsAtPeak: 31 } };
assert.equal(E.selectForTarget(E.evaluateCandidates(excessiveQps, supplementalCatalog.catalog).candidates, 0.8), null);
const inadequate = { ...measuredProfile, db: { ...measuredProfile.db, requiredIops: 601 } };
assert.equal(E.selectForTarget(E.evaluateCandidates(inadequate, supplementalCatalog.catalog).candidates, 0.8), null);
const slowStorage = { ...measuredProfile, db: { ...measuredProfile.db, requiredMiBPerSecond: 26 } };
assert.equal(E.selectForTarget(E.evaluateCandidates(slowStorage, supplementalCatalog.catalog).candidates, 0.8), null);
const multiAz = E.evaluateCandidates(measuredProfile, supplementalCatalog.catalog, { dr: "multiaz" }).candidates;
assert.equal(E.selectForTarget(multiAz, 0.8), null);

// 高負荷サンプルをBun・SQLiteに切り替えた場合も、需要と可用性の条件を適用する。
const sampleIo = E.estimateSqliteIo(profile.db.qpsAtPeak, profile.db.requiredIops);
assert.deepEqual(sampleIo, { capacityBasis: "disk-io-estimate", ioUnitsPerStatement: 10, requiredMiBPerSecond: 4.6875 });
assert.deepEqual(E.estimateSqliteIo(profile.db.qpsAtPeak, null), {});
const bunSqlite = { ...profile, runtime: "bun", db: { ...profile.db, mode: "embedded", engine: "sqlite", ...sampleIo } };
const singleAzSqlite = E.evaluateCandidates(bunSqlite, catalog, { dr: "single" }).candidates;
const singleAzBest = E.selectForTarget(singleAzSqlite, 0.8);
assert.equal(singleAzBest.sku, "c7g.2xlarge");
assert.equal(singleAzBest.replicas, 1);
assert.equal(singleAzBest.dbSku, "EBS gp3 100 GiB");
assert.equal(singleAzBest.fitness, "CONDITIONAL");
assert.equal(singleAzBest.monthlyCost, 364);
assert.equal(singleAzBest.satisfaction.rate, 1);
const directVmOptions = { dr: "single", ingress: "auto" };
const directVmCandidates = E.evaluateCandidates(bunSqlite, catalog, directVmOptions).candidates;
const directVmBest = E.selectForTarget(directVmCandidates, 0.8, directVmOptions);
assert.equal(directVmBest.sku, singleAzBest.sku);
assert.equal(directVmBest.replicas, 1);
assert.deepEqual(directVmBest.items, { compute: 219, egress: 45, storage: 10 });
assert.equal(directVmBest.monthlyCost, 274);
assert.equal(directVmBest.satisfaction.rate, singleAzBest.satisfaction.rate);
for (const [ingress, loadBalancer, apiGateway, cost] of [
  ["direct", undefined, undefined, 274], ["load-balancer", 20, undefined, 294], ["api-gateway", undefined, 70, 344], ["both", 20, 70, 364],
]) {
  const options = { dr: "single", ingress };
  const candidate = E.selectForTarget(E.evaluateCandidates(bunSqlite, catalog, options).candidates, 0.8, options);
  assert.equal(candidate.items.loadBalancer, loadBalancer);
  assert.equal(candidate.items.apiGateway, apiGateway);
  assert.equal(candidate.monthlyCost, cost);
}
const smallVm = directVmCandidates.find(candidate => candidate.sku === "m7g.large" && candidate.replicas === 1);
assert.equal(smallVm.satisfaction.cpuRate, 0.0755);
assert.equal(smallVm.satisfaction.rate, 0.0755);
assert.equal(smallVm.monthlyCost, 120.7);
const mediumVm = E.selectForTarget(directVmCandidates, 0.5, directVmOptions);
assert.equal(mediumVm.sku, "m7g.xlarge");
assert.equal(mediumVm.satisfaction.cpuRate, 0.6445);
assert.equal(mediumVm.satisfaction.memoryRate, 1);
assert.equal(mediumVm.satisfaction.dbRate, 1);
assert.equal(mediumVm.monthlyCost, 186.4);
const unconfiguredDisk = singleAzSqlite.find(candidate => candidate.sku === "D4s_v5" && candidate.replicas === 1);
assert.equal(unconfiguredDisk.dbStatus, "UNKNOWN");
assert.match(unconfiguredDisk.unknowns.join(" "), /DB容量の需要または容量が未確認/);
const multiAzSqlite = E.evaluateCandidates(bunSqlite, catalog, { dr: "multiaz" }).candidates;
assert.equal(E.selectForTarget(multiAzSqlite, 0.8), null);
assert.match(multiAzSqlite.find(candidate => candidate.sku === singleAzBest.sku).unknowns.join(" "), /複数ノード間のデータ同期/);
const highAvailability = { dr: "single", availabilityTarget: 0.999 };
assert.equal(E.selectForTarget(E.evaluateCandidates(bunSqlite, catalog, highAvailability).candidates, 0.8, highAvailability), null);

// 再現性: 同一入力で同一候補
const ev2 = E.evaluateCandidates(profile, catalog, { trialCount: 2000, seed: 42 });
assert.deepEqual(ev.candidates.map(c => [c.sku, c.replicas, c.satisfaction.rate, c.monthlyCost]), ev2.candidates.map(c => [c.sku, c.replicas, c.satisfaction.rate, c.monthlyCost]));
console.log("cloud-architecture engine: all ok", { best80: `${best80.provider}/${best80.sku}x${best80.replicas} $${best80.monthlyCost.toFixed(2)} sat=${best80.satisfaction.rate.toFixed(3)}`, candidates: ev.candidates.length, corr: corr.toFixed(3) });

// --- 拡張: 可用性・DR・K8s・価格表・サービス切替 ---
const av1 = E.availabilityOf({ kind: "vm" }, 1, "single"); const av3 = E.availabilityOf({ kind: "vm" }, 3, "multiaz");
assert.ok(av3.availability > av1.availability && av3.downtimeMinPerMonth < av1.downtimeMinPerMonth);
assert.equal(E.replicasForAvailability({ kind: "vm" }, 0.9999, "single"), null); // 単一AZ上限で99.99%は届かない
assert.ok(E.replicasForAvailability({ kind: "vm" }, 0.999, "multiaz") >= 2);
assert.ok(E.availabilityOf({ kind: "vm" }, 2, "multiregion").availability >= E.availabilityOf({ kind: "vm" }, 2, "multiaz").availability);
// 可用性目標を満たす候補だけが選定される
const evAvail = E.evaluateCandidates(profile, catalog, { trialCount: 500, seed: 3, availabilityTarget: 0.999, dr: "multiaz" });
const selAvail = E.selectForTarget(evAvail.candidates, 0.5, { availabilityTarget: 0.999 });
assert.ok(selAvail && selAvail.availability.availability >= 0.999);
assert.ok(evAvail.candidates.filter(c => c.kind === "vm").every(c => Number(c.replicas) >= 2)); // マルチAZは最低2台
// DRでDB費用が増える（マルチAZ dbFactor=2）
const evSingle = E.evaluateCandidates(profile, catalog, { trialCount: 200, seed: 3, dr: "single" });
const fSingle = evSingle.candidates.find(c => c.sku === "fargate-1-2" && c.replicas === evSingle.candidates.find(x => x.sku === "fargate-1-2").replicas);
const fAz = evAvail.candidates.find(c => c.sku === "fargate-1-2");
assert.ok(fAz && fSingle && fAz.items.database > fSingle.items.database);
// K8sノード配置: 需要に対して3ノード以上、予約を差し引く
const eks = catalog.entries.find(e => e.kind === "k8s" && e.provider === "AWS");
const kn = E.k8sNodes(eks, profile, { dr: "multiaz" }); assert.ok(kn.nodes >= 3 && kn.usableCpuPerNode < eks.vcpu);
const evK = E.evaluateCandidates(profile, catalog, { trialCount: 200, seed: 3, services: ["EKS"], dr: "multiaz" });
assert.ok(evK.candidates.length >= 1 && evK.candidates.every(c => c.kind === "k8s" && c.k8s && Number(c.replicas) >= 3));
const nodeDemand = { ...pooledProfile, trials: [memoryTrial(11), memoryTrial(12.25)] };
const firstNodeCandidate = E.evaluateCandidates(nodeDemand, catalog, { services: ["EKS"], nodeReserve: 0.25, vmOsMemoryGB: 20 }).candidates[0];
assert.equal(firstNodeCandidate.replicas, 2);
assert.equal(firstNodeCandidate.k8s.usableMemPerNode, 6);
assert.equal(firstNodeCandidate.usableMemoryGiBTotal, 12);
assert.equal(firstNodeCandidate.satisfaction.memoryRate, 0.5);
// サービス切替: Lambdaだけに絞る
const evFn = E.evaluateCandidates(profile, catalog, { trialCount: 200, seed: 3, services: ["Lambda"] });
assert.ok(evFn.candidates.length >= 1 && evFn.candidates.every(c => c.service === "Lambda"));
assert.equal(E.selectForTarget(evFn.candidates, 0.8), null);
assert.ok(evFn.candidates.every(c => c.fitness === "UNKNOWN" && c.satisfaction.rate === null));

const functionLimits = { maxConcurrentExecutions: 100, maxRequestsPerSecond: 500 };
const limitsRow = { provider: lambda.provider, service: lambda.service, sku: lambda.sku, region: lambda.region, functionLimits };
const withLimits = E.applyPriceTable(catalog, { entries: [limitsRow] });
assert.equal(withLimits.functionLimitsApplied, 1);
assert.throws(() => E.applyPriceTable(catalog, { entries: [{ ...limitsRow, functionLimits: { ...functionLimits, maxConcurrentExecutions: -1 } }] }), /同時実行枠/);
const fnScenario = { ...profile, db: { mode: "none" }, monthlyRequests: 10_000_000,
  peakRps: 5, cpuSecondsPerRequest: 0.001, elapsedSecondsPerRequest: 0.2 };
const sizeFunction = (input, listed = withLimits.catalog) => E.evaluateCandidates(input, listed,
  { provider: "AWS", services: ["Lambda"], trialCount: 50 }).candidates.find(c => c.sku === lambda.sku);
assert.equal(sizeFunction(fnScenario).satisfaction.rate, 1);
assert.equal(sizeFunction(fnScenario).fitness, "CONDITIONAL");
const spike = sizeFunction({ ...fnScenario, peakRps: 1_000_000 });
assert.equal(spike.satisfaction.peakConcurrency, 200_000);
assert.equal(spike.satisfaction.rate, 0);
assert.equal(spike.fitness, "NOT_FIT");
const rateBound = sizeFunction({ ...fnScenario, peakRps: 501, elapsedSecondsPerRequest: 0.1 });
assert.equal(rateBound.satisfaction.peakConcurrency, 51);
assert.equal(rateBound.satisfaction.rate, 0);
const concurrencyBound = sizeFunction({ ...fnScenario, peakRps: 400, elapsedSecondsPerRequest: 0.26 });
assert.equal(concurrencyBound.satisfaction.peakConcurrency, 104);
assert.equal(concurrencyBound.satisfaction.rate, 0);
const missingLimit = sizeFunction({ ...fnScenario, peakRps: 1_000_000 }, catalog);
assert.equal(missingLimit.satisfaction.rate, null);
assert.equal(missingLimit.fitness, "UNKNOWN");
const burstLimits = E.applyPriceTable(catalog, { entries: [{ ...limitsRow,
  functionLimits: { maxConcurrentExecutions: 20, maxRequestsPerSecond: 200 } }] }).catalog;
const traceScenario = { ...fnScenario, peakRps: 100, elapsedSecondsPerRequest: 0.1 };
const evenlySpaced = { intervals_ms: Array(100).fill(10), processing_ms: Array(100).fill(100) };
const simultaneous = { ...evenlySpaced, intervals_ms: [1000, ...Array(99).fill(0)] };
const uniformTrace = { ...traceScenario, simulation: { arrival_intervals: evenlySpaced } };
const uniformFunction = sizeFunction(uniformTrace, burstLimits);
assert.equal(uniformFunction.satisfaction.peakConcurrency, 10);
assert.equal(uniformFunction.satisfaction.rate, 1);
assert.equal(uniformFunction.satisfaction.concurrencyFromTrace, true);
const burstFunction = sizeFunction({ ...traceScenario, simulation: { arrival_intervals: simultaneous } }, burstLimits);
assert.equal(burstFunction.satisfaction.peakConcurrency, 100);
assert.equal(burstFunction.satisfaction.rate, 0);
assert.equal(burstFunction.fitness, "NOT_FIT");
const [traceTrial] = E.generateTrials(uniformTrace, 1);
const variableFunction = sizeFunction({ ...uniformTrace, trials: [0.09, 0.1, 0.21].map(elapsedSec => ({ ...traceTrial, elapsedSec })) }, burstLimits);
assert.equal(variableFunction.satisfaction.invocationRate, 2 / 3);
assert.equal(variableFunction.satisfaction.peakConcurrency, 21);
assert.equal(E.scaleProfile({ ...fnScenario, trials: E.generateTrials(fnScenario, 1) }, { userFactor: 2 }).trials[0].peakRps, 10);
// 価格表: 一致SKUだけ official-import、未一致は合成のまま、見積に反映
const priceTable = JSON.parse(fs.readFileSync(__dirname + "/price-table.sample.json", "utf8"));
const applied = E.applyPriceTable(catalog, priceTable);
assert.equal(applied.applied, 4); assert.deepEqual(applied.unmatched, []);
const imp = applied.catalog.entries.find(e => e.sku === "fargate-1-2");
assert.equal(imp.price.status, "official-import"); assert.equal(imp.price.source.includes("サンプル"), true);
assert.equal(applied.catalog.entries.find(e => e.sku === "m7g.xlarge").price.status, "synthetic");
const evImp = E.evaluateCandidates(profile, applied.catalog, { trialCount: 200, seed: 3, services: ["ECS on Fargate"] });
assert.ok(evImp.candidates.filter(c => c.sku === "fargate-1-2").every(c => c.priceStatus === "official-import")); assert.ok(evImp.candidates.filter(c => c.sku !== "fargate-1-2").every(c => c.priceStatus === "synthetic"));

const reviewedProfile = { ...profile, schema_version: "kakudo.workload-profile.v1", deployment_service: "注文API",
  project: { source_directories: ["src"] }, scan_coverage: { status: "complete" } };
const conditionalProfile = E.evaluateCandidates(reviewedProfile, catalog, { trialCount: 200 });
assert.match(conditionalProfile.profileReview.conditions.join(" "), /計測条件が記録されていません/);
assert.equal(E.selectForTarget(conditionalProfile.candidates, 0.8)?.fitness, "CONDITIONAL");
const incompleteProfile = E.evaluateCandidates({ ...reviewedProfile, scan_coverage: { status: "timeout" } }, catalog, { trialCount: 200 });
assert.match(incompleteProfile.profileReview.pending.join(" "), /解析が完了していない/);
assert.equal(E.selectForTarget(incompleteProfile.candidates, 0.8), null);
const missingDemand = E.evaluateCandidates(E.scaleProfile({ ...reviewedProfile, peakRps: null, cpuSecondsPerRequest: null },
  { userFactor: 2 }), catalog, { trialCount: 200 });
assert.deepEqual(missingDemand.candidates, []);
assert.match(missingDemand.profileReview.pending.join(" "), /CPU処理時間.*ピーク負荷/);
console.log("cloud-architecture extensions: all ok", { k8sNodes: kn.nodes, appliedPrices: applied.applied });
