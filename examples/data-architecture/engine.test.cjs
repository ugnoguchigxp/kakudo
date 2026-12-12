"use strict";
const assert = require("node:assert/strict");
const E = require("./engine.js");
const { scenarios } = require("./scenarios.js");
const CloudSizing = require("../../src/kakudo/js/cloud/engine.js");
const cloudCatalog = require("../cloud-architecture/catalog.json");
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
const get = (id) => scenarios.find((s) => s.id === id).profile;

// 読み込み・不足情報
assert.equal(E.parseProfile(JSON.stringify(get("A"))).name, get("A").name);
assert.deepEqual(E.validateProfile(get("A")), []);
assert.ok(E.collectUnknowns({ datasets: [{ id: "D", table: "t" }], queries: [{ id: "Q", operation: "SELECT" }] }).length >= 4);
const unknownProfile = JSON.parse(JSON.stringify(get("B")));
unknownProfile.queries.find((x) => x.id === "Q3").freshnessSec = null;
const unknownEval = E.evaluate(unknownProfile, "D");
assert.equal(unknownEval.queryPlans.find((x) => x.id === "Q3").to, "live"); // 鮮度不明なら移動を確定しない
assert.ok(unknownEval.warnings.some((w) => w.includes("Q3")));

// 分類: SELECTでもトランザクション読み取りは txn_read
assert.equal(E.classifyQuery(get("B").queries.find((x) => x.id === "Q2")).kind, "txn_read");
assert.equal(E.classifyQuery(get("B").queries.find((x) => x.id === "Q1")).kind, "oltp_write");
assert.equal(E.classifyDataset(get("E").datasets.find((x) => x.id === "D2")).kind, "log");

// 正本維持・トランザクション制約（全候補で書込み/トランザクション読み取りは Live）
for (const arch of E.ARCHITECTURES) {
  const r = E.evaluate(get("B"), arch.id);
  assert.ok(r.placements.every((p) => p.sourceOfTruth === "live"), arch.id);
  assert.equal(r.queryPlans.find((x) => x.id === "Q1").to, "live", arch.id);
  assert.equal(r.queryPlans.find((x) => x.id === "Q2").to, "live", arch.id);
}

// 鮮度要件: 30秒要求は日次バッチでは満たせず、CDCでは満たす
assert.equal(E.chooseSync(30, 1).sync.id, "cdc");
assert.ok(E.freshnessDelaySec(E.SYNC_OPTIONS.find((s) => s.id === "daily")) > 30);
// 鮮度を満たせない配置は行わず Live に残し、要確認の警告とする（構成全体は落とさない）
const freshEval = E.evaluate(get("D"), "D", { syncId: "daily" });
assert.equal(freshEval.queryPlans.find((x) => x.id === "Q2").to, "live");
assert.ok(freshEval.warnings.some((v) => v.includes("Q2")));
assert.ok(!freshEval.feasible && freshEval.violations.some((v) => v.includes("処理能力"))); // 分離できない分析が Live に残り容量超過で落ちる
assert.ok(freshEval.freshnessAchievement < 1); // 鮮度未達は達成率に反映される
assert.ok(E.evaluate(get("D"), "D").feasible && E.evaluate(get("D"), "D").freshnessAchievement === 1);

// Hot/Cold 容量
assert.deepEqual(E.hotColdVolume({ dailyGrowthGB: 1, retentionDays: 365, liveRetentionDays: 90 }), { hotGB: 90, coldGB: 275, liveDays: 90 });

// 複製と移動の区別: アーカイブ不可なら移動しない
const noArch = JSON.parse(JSON.stringify(get("E")));
noArch.datasets.find((x) => x.id === "D2").archivable = false;
const copyOnly = E.evaluate(noArch, "C").placements.find((p) => p.id === "D2");
assert.equal(copyOnly.movedTo, null);
assert.deepEqual(copyOnly.copies, ["lake"]);
assert.equal(E.evaluate(get("E"), "C").placements.find((p) => p.id === "D2").movedTo, "lake");

// 複製禁止・機密・複製可否未確認を、各構成のデータ配置と派生データに適用する。
for (const restriction of [{ replicable: false }, { sensitivity: "confidential", archivable: false }, { replicable: null }]) {
  const restricted = structuredClone(get("C"));
  const history = restricted.datasets.find((d) => d.id === "D2");
  Object.assign(history, restriction);
  restricted.queries.push({ id: "read", purpose: "売上参照", operation: "SELECT", tables: [history.table],
    execPerDay: 2000, freshnessSec: 3600, consistency: "eventual" });
  for (const arch of E.ARCHITECTURES) {
    const result = E.evaluate(restricted, arch.id, { useCache: true });
    const placement = result.placements.find((p) => p.id === history.id);
    assert.deepEqual([placement.copies, placement.movedTo, placement.liveGB, placement.offGB], [[], null, history.currentGB, 0], arch.id);
    assert.ok(result.queryPlans.every((q) => q.to === "live"), arch.id);
    assert.deepEqual(result.marts.selected, [], arch.id);
    assert.equal(result.syncGBPerDay, 0, arch.id);
    assert.equal(result.loads.cache.storageGB, 0, arch.id);
    if (arch.id === "B") {
      assert.equal(result.feasible, false);
      assert.equal(result.loads.replica.storageGB, 0);
      assert.ok(result.violations.some((message) => message.includes("Read Replica") && message.includes(history.table)));
    }
  }
  assert.equal(E.evaluateCell(restricted).archId, null); // 全案で容量超過。違反を黙認した分離案は推奨しない。
}
const permittedReplica = E.evaluate(get("A"), "B");
assert.ok(permittedReplica.feasible && permittedReplica.placements.every((p) => p.copies.includes("replica")));
assert.equal(permittedReplica.queryPlans.find((q) => q.id === "Q3").to, "replica");
const cacheOptions = { useCache: true, cache: { ttlSec: 0.5, refreshDelaySec: 0.5 } };
assert.equal(E.evaluate(get("A"), "A", cacheOptions).queryPlans.find((q) => q.id === "Q3").to, "cache");
const cacheMiss = E.evaluate(get("A"), "A", { ...cacheOptions, cacheHitRate: 0 });
assert.equal(cacheMiss.loads.cache.queriesPerDay, 0);
assert.equal(cacheMiss.liveAfter.queriesPerDay, cacheMiss.liveBefore.queriesPerDay);

const stock = { datasets: [{ id: "d", table: "products", currentGB: 2, replicable: true, updatePerDay: 86400 }],
  queries: [{ id: "stock", operation: "SELECT", tables: ["products"], execPerDay: 60_000, cpuSecPerExec: 0.05,
    freshnessSec: 1, consistency: "eventual" }] };
assert.equal(E.evaluate(stock, "A", { useCache: true }).queryPlans[0].to, "live");
assert.equal(E.evaluate(stock, "A", { useCache: true, cache: { ttlSec: 1, refreshDelaySec: 0.1 } }).queryPlans[0].to, "live");
const freshCache = E.evaluate(stock, "A", cacheOptions);
assert.equal(freshCache.queryPlans[0].to, "cache");
assert.equal(freshCache.cacheDelaySec, 1);
assert.deepEqual(E.validateCandidate(stock, freshCache, cacheOptions), []);
const unknownConsistency = { ...stock, queries: [{ ...stock.queries[0], consistency: "unknown" }] };
const heldCache = E.evaluate(unknownConsistency, "A", cacheOptions);
assert.equal(heldCache.queryPlans[0].to, "live");
assert.equal(heldCache.queryPlans[0].confirmed, false);
assert.match(heldCache.queryPlans[0].reasons.join(" "), /整合性が未確認/);
assert.equal(heldCache.loads.cache.queriesPerDay, 0);
assert.equal(heldCache.liveAfter.queriesPerDay, 60_000);
assert.match(E.validateCandidate(unknownConsistency, freshCache, cacheOptions).join(" "), /整合性が未確認/);
assert.match(E.validateCandidate(stock, freshCache).join(" "), /更新反映遅延が未確認/);

const missingTable = structuredClone(get("C"));
missingTable.queries.find((q) => q.id === "Q3").tables = ["unlisted_sales"];
const incompleteSources = E.evaluate(missingTable, "E");
assert.equal(incompleteSources.queryPlans.find((q) => q.id === "Q3").to, "live");
assert.equal(incompleteSources.queryPlans.find((q) => q.id === "Q2").to, "warehouse");
assert.ok(!incompleteSources.marts.selected.includes("M1"));

// 最終検証は入力と構成だけを照合し、制約違反のある配置や Mart を検出する。
const forbidden = structuredClone(get("C"));
forbidden.datasets.find((d) => d.id === "D2").replicable = false;
const candidate = structuredClone(E.evaluate(get("C"), "E"));
assert.deepEqual(E.validateCandidate(get("C"), candidate), []);
const violations = E.validateCandidate(forbidden, candidate);
assert.ok(violations.some((v) => v.includes("sales_history") && v.includes("Live DB 外に配置できない")));
assert.ok(violations.some((v) => v.startsWith("Data Mart M1") && v.includes("複製禁止")));
assert.ok(violations.some((v) => v.startsWith("Q2") && v.includes("複製禁止")));

// Data Mart 損益分岐（手計算ケース）
const be = E.martBreakEven({ cDirect: 5, cRead: 0.25, refreshPerDay: 24, cRefresh: 100, extraPerDay: 0, queriesPerDay: 1000 });
assert.ok(near(be.directCost, 5000) && near(be.martCost, 2650) && near(be.savingRate, 0.47));
assert.equal(be.breakEvenQueries, 506);
// 通常Viewは削減効果なし、低頻度Martは選定されない
assert.ok(E.evaluate(get("C"), "E").marts.selected.includes("M1"));
assert.ok(!E.evaluate(get("C"), "E").marts.selected.includes("M2"));
const fEval = E.evaluate(get("F"), "E");
assert.deepEqual(fEval.marts.selected, []);
assert.equal(E.evaluate(get("C"), "E").marts.evaluations.find((m) => m.id === "M2").queryCosts.Q2.savedPerDay, 0);

// データ容量（手計算ケース: 圧縮・インデックス除外）
assert.ok(near(E.volumeGB(1_000_000, 1000, 365), 365));
assert.ok(near(E.aggregateVolumeGB([100, 100], 200, 365), 0.73));
assert.ok(near(E.volumeGB(1_000_000, 1000, 365) / E.aggregateVolumeGB([100, 100], 200, 365), 500));

// 同期の追加負荷・分離前後の負荷（二重計上しない）
const before = E.evaluate(get("B"), "A"), after = E.evaluate(get("B"), "D");
assert.ok(after.syncCpuOnLivePerDay > 0);
assert.ok(after.liveAfter.cpuSecPerDay < before.liveAfter.cpuSecPerDay);
const totalQueries = Object.values(after.loads).filter((_, i) => Object.keys(after.loads)[i] !== "sync").reduce((s, L) => s + L.queriesPerDay, 0);
assert.ok(near(totalQueries, before.liveBefore.queriesPerDay, 1e-6));

// モンテカルロ再現性・分位は試行ごとの合計から取る
const mc1 = E.monteCarlo(get("B"), ["A", "D"], { trials: 200, seed: 7 });
const mc2 = E.monteCarlo(get("B"), ["A", "D"], { trials: 200, seed: 7 });
assert.deepEqual(mc1, mc2);
assert.ok(mc1[0].cost.p50 <= mc1[0].cost.p80 && mc1[0].cost.p80 <= mc1[0].cost.p90);
assert.ok(mc1.every((m) => m.jointRate >= 0 && m.jointRate <= 1));

// 不適合構成の除外・目的別ランキング
const all = E.ARCHITECTURES.map((a) => E.evaluate(get("D"), a.id, { syncId: "daily" }));
const rank = E.rankPurposes(get("D"), all);
assert.ok(rank.costMin === null || all.find((r) => r.archId === rank.costMin).feasible);
assert.ok(E.evaluate(get("A"), "A").feasible); // 小規模は Live のみが成立し得る

// 貪欲法（候補13件で全探索の上限を超える）
const manyMarts = Array.from({ length: 13 }, (_, i) => ({ id: `X${i}`, queries: [`q${i}`], storageGB: 1, refreshPerDay: 1, refreshCpuSec: 10, dailyCost: 10, queryCosts: { [`q${i}`]: { savedPerDay: 100 - i } } }));
const greedy = E.selectMarts(manyMarts, {});
assert.equal(greedy.method, "貪欲法"); assert.ok(greedy.set.length >= 1 && greedy.net > 0);

// 分離後の Workload Profile 生成と保持期間比較
const split = E.splitWorkloads(get("B"), after, mc1);
assert.ok(split.some((w) => w.component === "warehouse") && split.every((w) => w.role != null));
assert.ok(split.filter((w) => w.syncIntervalSec != null).every((w) => w.component === "sync")); // 同期間隔は同期コンポーネントだけに付く
const ret = E.retentionComparison(get("B"), "C");
assert.ok(ret.find((r) => r.days === 7).liveStorageGB <= ret.find((r) => r.days === "全期間").liveStorageGB);

// Workload Analysis の集約値はそのまま保ち、明細を補った v1 を従来と同様に評価する。
const aggregate = { schema_version: "kakudo.workload-profile.v1", source: "workload-analysis",
  db: { qpsAtPeak: 42 }, unknowns: ["クエリ頻度は未計測"] };
assert.ok(E.validateProfile(aggregate).some((error) => error.includes("datasets")));
assert.ok(E.validateProfile(aggregate).some((error) => error.includes("queries")));
const enriched = E.parseProfile(JSON.stringify({ ...get("B"), ...aggregate }));
assert.deepEqual(E.validateProfile(enriched), []);
assert.deepEqual(E.evaluate(enriched, "D"), after);
assert.ok(E.validateProfile({ ...enriched, schema_version: "kakudo.workload-profile.v2" }).length);
assert.ok(E.validateProfile({ ...enriched, datasets: [null] }).length);
assert.ok(E.validateProfile({ ...enriched, queries: [enriched.queries[0], enriched.queries[0]] }).length);

const exported = E.exportWorkloadProfile(enriched, after, "warehouse");
const imported = CloudSizing.parseProfile(JSON.stringify(exported));
assert.equal(imported.schema_version, aggregate.schema_version);
assert.equal(imported.dataPlacement.cpuSecPerDay, after.loads.warehouse.cpuSecPerDay);
assert.equal(imported.storageGB, after.loads.warehouse.storageGB);
assert.equal(imported.monthlyOperations, after.loads.warehouse.queriesPerDay * 30);
assert.equal(imported.monthlyRequests, null);
assert.equal(imported.memory, null);
assert.ok(imported.unknowns.includes(aggregate.unknowns[0]));
const liveWorkload = E.exportWorkloadProfile(enriched, after, "live");
assert.equal(liveWorkload.dataPlacement.cpuSecPerDay, after.liveAfter.cpuSecPerDay);
assert.equal(liveWorkload.dataPlacement.sync.liveCpuSecPerDay, after.syncCpuOnLivePerDay);
assert.equal(liveWorkload.dataPlacement.sync.networkGBPerDay, after.syncGBPerDay);
const sizing = CloudSizing.evaluateCandidates(imported, cloudCatalog);
assert.equal(sizing.requiredVcpu, null);
assert.deepEqual(sizing.candidates, []);
assert.throws(() => E.exportWorkloadProfile(enriched, { ...after, feasible: false }, "warehouse"), /適合構成/);

// 全シナリオが評価でき、特定構成に全勝しない
const winners = new Set();
for (const s of scenarios) {
  const rs = E.ARCHITECTURES.map((a) => E.evaluate(s.profile, a.id));
  const feas = rs.filter((r) => r.feasible);
  assert.ok(feas.length >= 1, s.id);
  winners.add(feas.reduce((a, b) => (a.costs.totalMonthly <= b.costs.totalMonthly ? a : b)).archId);
  E.evaluateCell(s.profile);
}
assert.ok(winners.size >= 2, `勝者が1構成に偏っている: ${[...winners]}`);
console.log("data-architecture engine tests: OK", "winners=", [...winners].join(","));
