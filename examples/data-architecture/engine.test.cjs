"use strict";
const assert = require("node:assert/strict");
const E = require("./engine.js");
const { scenarios } = require("./scenarios.js");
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
assert.equal(E.evaluate(noArch, "C").placements.find((p) => p.id === "D2").movedTo, null);
assert.equal(E.evaluate(get("E"), "C").placements.find((p) => p.id === "D2").movedTo, "lake");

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
