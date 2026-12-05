"use strict";
/* Data Architecture Optimization エンジン（合成単価・概算モデル）。
   データ配置（正本/複製/移動）と処理の実行先を分け、有限候補 A–F を
   Hard Constraint・負荷・費用・鮮度で比較する。ブラウザと Node の両方で動く。
   製品名は論理役割に結び付けない。単価は合成値であり実価格ではない。 */
(function () {

/* ---------- 乱数・分布（shared/probability.js と同じ方式を内蔵） ---------- */
function mulberry32(seed) { let a = (seed >>> 0) || 1; return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function triangularFromU(d, u) {
  if (d == null) return 1;
  if (typeof d === "number") return d;
  const { low, base, high } = d; if (low === high) return low;
  const split = (base - low) / (high - low);
  return u < split ? low + (high - low) * Math.sqrt(u * split) : high - (high - low) * Math.sqrt((1 - u) * (1 - split));
}
function quantile(sorted, p) {
  if (!sorted.length) return null;
  const o = (sorted.length - 1) * p, i = Math.floor(o);
  return sorted[i] + (sorted[Math.ceil(o)] - sorted[i]) * (o - i);
}
function percentiles(values) {
  const s = [...values].sort((a, b) => a - b);
  return { p50: quantile(s, 0.5), p80: quantile(s, 0.8), p90: quantile(s, 0.9) };
}
const dist = (low, base, high) => ({ low, base, high });

/* ---------- 合成単価（変更可能。実製品の価格ではない） ---------- */
const DEFAULT_PRICES = {
  currencyNote: "合成単価（費用単位）。Snowflake/AWS/Azure 等の実価格ではない。",
  liveStoragePerGBMonth: 0.20, lakeStoragePerGBMonth: 0.02, warehouseStoragePerGBMonth: 0.08,
  martStoragePerGBMonth: 0.15, replicaStoragePerGBMonth: 0.20, cacheStoragePerGBMonth: 0.50,
  archiveStoragePerGBMonth: 0.005,
  computePerVcpuMonth: 30,           // 1 vCPU を1か月専有する合成費用
  replicaFixedPerMonth: 120, cacheFixedPerMonth: 80, lakehouseFixedPerMonth: 150,
  liveFixedPerMonth: 200,            // 固定容量型DBの契約費。負荷が下がっても直ちには減らない
  syncPerGB: 0.05, syncFixedCdcPerMonth: 90, syncFixedBatchPerMonth: 20,
  networkPerGB: 0.02, operationPerComponentMonth: 50, backupPerGBMonth: 0.03,
  lakeQueryPerTBScanned: 5, warehouseQueryPerTBScanned: 3,
};
const DAYS_PER_MONTH = 30;

/* ---------- 論理基盤と構成候補 ---------- */
const COMPONENTS = {
  live: "Live DB / OLTP", replica: "Read Replica", cache: "Cache", lake: "Data Lake",
  warehouse: "Data Warehouse", mart: "Data Mart", lakehouse: "Lakehouse", archive: "Archive",
  sync: "同期処理", lakeQuery: "Lake用クエリエンジン",
};
const ARCHITECTURES = [
  { id: "A", name: "Live DBのみ", components: ["live"] },
  { id: "B", name: "Live DB＋Read Replica", components: ["live", "replica"] },
  { id: "C", name: "Live DB＋Data Lake", components: ["live", "lake", "lakeQuery", "sync"] },
  { id: "D", name: "Live DB＋Data Warehouse", components: ["live", "warehouse", "sync"] },
  { id: "E", name: "Live DB＋Data Warehouse＋Data Mart", components: ["live", "warehouse", "mart", "sync"] },
  { id: "F", name: "Live DB＋Lakehouse＋Data Mart", components: ["live", "lakehouse", "mart", "sync"] },
];
const RETENTION_CANDIDATES = [7, 30, 90, 180, 365, Infinity];

/* 同期方式。定期同期の最大鮮度遅延は I + L（正常動作前提の簡易モデル）。 */
const SYNC_OPTIONS = [
  { id: "cdc", name: "CDC（リアルタイム近傍）", intervalSec: 0, lagSec: 5, liveCpuPerGB: 2, fixedKey: "syncFixedCdcPerMonth", supportsDelete: true },
  { id: "event", name: "イベント駆動", intervalSec: 0, lagSec: 30, liveCpuPerGB: 1.5, fixedKey: "syncFixedCdcPerMonth", supportsDelete: true },
  { id: "1m", name: "1分間隔", intervalSec: 60, lagSec: 20, liveCpuPerGB: 1, fixedKey: "syncFixedBatchPerMonth", supportsDelete: true },
  { id: "5m", name: "5分間隔", intervalSec: 300, lagSec: 60, liveCpuPerGB: 0.8, fixedKey: "syncFixedBatchPerMonth", supportsDelete: true },
  { id: "15m", name: "15分間隔", intervalSec: 900, lagSec: 120, liveCpuPerGB: 0.6, fixedKey: "syncFixedBatchPerMonth", supportsDelete: false },
  { id: "1h", name: "1時間間隔", intervalSec: 3600, lagSec: 300, liveCpuPerGB: 0.5, fixedKey: "syncFixedBatchPerMonth", supportsDelete: false },
  { id: "daily", name: "日次バッチ", intervalSec: 86400, lagSec: 1800, liveCpuPerGB: 0.4, fixedKey: "syncFixedBatchPerMonth", supportsDelete: false },
];
function freshnessDelaySec(sync) { return sync.intervalSec + sync.lagSec; }
function syncCostPerMonth(sync, gbPerDay, prices) {
  return (prices[sync.fixedKey] || 0) + gbPerDay * DAYS_PER_MONTH * prices.syncPerGB;
}
/* 鮮度要求（秒）を満たす最小費用の同期方式。要求が null（UNKNOWN）なら確定しない。 */
function chooseSync(requiredFreshnessSec, gbPerDay, prices = DEFAULT_PRICES) {
  if (requiredFreshnessSec == null) return { sync: null, reason: "鮮度要求が未確認（UNKNOWN）のため同期方式を確定しない" };
  const ok = SYNC_OPTIONS.filter((s) => freshnessDelaySec(s) <= requiredFreshnessSec);
  if (!ok.length) return { sync: null, reason: `鮮度要求 ${requiredFreshnessSec} 秒を満たす同期方式がない` };
  const best = ok.reduce((a, b) => (syncCostPerMonth(a, gbPerDay, prices) <= syncCostPerMonth(b, gbPerDay, prices) ? a : b));
  return { sync: best, reason: `鮮度要求 ${requiredFreshnessSec} 秒以内を満たす最小費用` };
}

/* ---------- 入力 ---------- */
function parseProfile(text) {
  const trimmed = String(text).trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  throw new Error("Data Architecture Profile は JSON 形式で入力してください。");
}
function validateProfile(p) {
  const errors = [];
  if (!p || typeof p !== "object") errors.push("プロファイルがオブジェクトではない");
  if (!Array.isArray(p?.datasets) || !p.datasets.length) errors.push("datasets が空。テーブル別実測値がない場合は合成/仮定として明示すること");
  if (!Array.isArray(p?.queries) || !p.queries.length) errors.push("queries が空");
  for (const d of p?.datasets || []) for (const k of ["id", "table"]) if (d[k] == null) errors.push(`dataset に ${k} がない`);
  for (const q of p?.queries || []) for (const k of ["id", "operation"]) if (q[k] == null) errors.push(`query に ${k} がない`);
  return errors;
}
/* 不足情報の洗い出し。存在しない実測値を生成せず UNKNOWN として残す。 */
function collectUnknowns(p) {
  const unknowns = [...(p.unknowns || [])];
  for (const d of p.datasets || []) {
    if (d.dailyGrowthGB == null) unknowns.push(`${d.table}: 1日あたり増加量が未確認`);
    if (d.retentionDays == null) unknowns.push(`${d.table}: 保存期間が未確認`);
    if (d.replicable == null) unknowns.push(`${d.table}: 複製可否が未確認`);
  }
  for (const q of p.queries || []) {
    if (q.freshnessSec == null) unknowns.push(`${q.id}: 必要なデータ鮮度が未確認のため、複製先への移動を確定しない`);
    if (q.cpuSecPerExec == null) unknowns.push(`${q.id}: クエリあたりCPU需要が未確認（仮定係数を使用）`);
    if (!q.consistency || q.consistency === "unknown") unknowns.push(`${q.id}: 必要な整合性が未確認`);
  }
  return [...new Set(unknowns)];
}

/* ---------- 分類（SQL種別だけで決めない） ---------- */
const DS_KEYWORDS = [
  ["log", /log|ログ|監査|audit/i], ["timeseries", /時系列|sensor|metric|推移/i],
  ["aggregate", /集計|agg|summary|mart|kpi/i], ["master", /マスタ|master|店舗|商品|顧客台帳/i],
  ["history", /履歴|history|完了|アーカイブ|archive/i], ["ml", /学習|ml|feature/i],
];
function classifyDataset(d) {
  if (d.kind) return { kind: d.kind, basis: "入力で明示" };
  const text = `${d.table} ${d.meaning || ""}`;
  for (const [kind, re] of DS_KEYWORDS) if (re.test(text)) return { kind, basis: `名称・意味からの推定: ${re}` };
  if ((d.updatePerDay || 0) > 0) return { kind: "transaction_active", basis: "更新が発生する取引データ" };
  return { kind: "current_state", basis: "現在の業務状態（既定）" };
}
function classifyQuery(q) {
  const op = String(q.operation).toUpperCase();
  if (["INSERT", "UPDATE", "DELETE", "MERGE"].includes(op)) return { kind: "oltp_write", basis: "書込み処理。正本（Live DB）でのみ実行" };
  if (q.transactionDependent || q.consistency === "strong")
    return { kind: "txn_read", basis: "トランザクション依存または強整合が必要。SELECTでも古い複製へ移動しない" };
  const purpose = `${q.purpose || ""} ${q.id}`;
  if (/ETL|ELT|連携|抽出/i.test(purpose)) return { kind: "etl", basis: "ETL・ELT" };
  if (/学習|ML|機械学習/i.test(purpose)) return { kind: "ml_fetch", basis: "AI・機械学習用データ取得" };
  if (/ダッシュボード|dashboard/i.test(purpose)) return { kind: "dashboard", basis: "ダッシュボード" };
  if (/レポート|報告|月次|日次集計/i.test(purpose)) return { kind: "report", basis: "定期レポート" };
  if (q.groupBy || q.joins >= 2 || (q.scanRecords || 0) >= 1e6) {
    return q.preAggregatable
      ? { kind: "large_aggregation", basis: "大規模集計（事前集計の利用可）" }
      : { kind: "analytics", basis: "分析クエリ（大量スキャン/JOIN/GROUP BY）" };
  }
  if ((q.scanRecords || 0) >= 1e5) return { kind: "large_search", basis: "大量データ検索" };
  return { kind: "simple_read", basis: "単純な参照" };
}
const ANALYTICS_KINDS = new Set(["analytics", "large_aggregation", "large_search", "report", "dashboard", "ml_fetch", "etl"]);

/* ---------- Hot/Warm/Cold 容量（圧縮・インデックス除外の簡易モデル） ---------- */
function hotColdVolume({ dailyGrowthGB = 0, retentionDays = 0, liveRetentionDays = 0 }) {
  const live = Math.min(liveRetentionDays, retentionDays);
  return { hotGB: dailyGrowthGB * live, coldGB: dailyGrowthGB * Math.max(0, retentionDays - live), liveDays: live };
}
/* 手計算検証用: 件数×バイト数から容量を求める */
function volumeGB(recordsPerDay, bytesPerRecord, days) { return recordsPerDay * bytesPerRecord * days / 1e9; }
function aggregateVolumeGB(dimensions, bytesPerRecord, days) {
  const combos = dimensions.reduce((a, b) => a * b, 1);
  return combos * bytesPerRecord * days / 1e9;
}

/* ---------- Data Mart 損益分岐（費用単位/日） ---------- */
function martBreakEven({ cDirect, cRead, refreshPerDay, cRefresh, extraPerDay = 0, queriesPerDay }) {
  const directCost = queriesPerDay * cDirect;
  const martCost = queriesPerDay * cRead + refreshPerDay * cRefresh + extraPerDay;
  const savingRate = directCost > 0 ? (directCost - martCost) / directCost : 0;
  /* 厳密に有利になる最小の整数クエリ数: Q*(cDirect-cRead) > refresh*cost + extra */
  const breakEvenQueries = cDirect > cRead ? Math.floor((refreshPerDay * cRefresh + extraPerDay) / (cDirect - cRead)) + 1 : Infinity;
  return { directCost, martCost, savingRate, breakEvenQueries, worthwhile: martCost < directCost };
}

/* Mart候補の選定。重複するクエリの削減効果は二重計上しない。
   候補が12以下なら全探索、それ以上は貪欲法。storage/refresh 予算を制約とする。 */
function selectMarts(candidates, { storageBudgetGB = Infinity, refreshBudgetCpuSecPerDay = Infinity } = {}) {
  const evalSet = (set) => {
    const covered = new Set(); let benefit = 0, storage = 0, refreshCpu = 0;
    for (const m of set) {
      storage += m.storageGB || 0; refreshCpu += (m.refreshPerDay || 0) * (m.refreshCpuSec || 0);
      for (const qid of m.queries || []) if (!covered.has(qid)) {
        covered.add(qid);
        const q = (m.queryCosts || {})[qid];
        if (q) benefit += q.savedPerDay; // 費用単位/日
      }
    }
    const cost = set.reduce((s, m) => s + (m.dailyCost || 0), 0);
    return { set, benefit, cost, net: benefit - cost, storage, refreshCpu, ok: storage <= storageBudgetGB && refreshCpu <= refreshBudgetCpuSecPerDay };
  };
  let best = evalSet([]);
  if (candidates.length <= 12) {
    for (let mask = 1; mask < (1 << candidates.length); mask++) {
      const r = evalSet(candidates.filter((_, i) => mask & (1 << i)));
      if (r.ok && r.net > best.net) best = r;
    }
    return { ...best, method: "全探索" };
  }
  const sorted = [...candidates].sort((a, b) => ((b.queryCosts ? Object.values(b.queryCosts).reduce((s, q) => s + q.savedPerDay, 0) : 0) - (b.dailyCost || 0)) - ((a.queryCosts ? Object.values(a.queryCosts).reduce((s, q) => s + q.savedPerDay, 0) : 0) - (a.dailyCost || 0)));
  let cur = [];
  for (const m of sorted) { const r = evalSet([...cur, m]); if (r.ok && r.net > evalSet(cur).net) cur = [...cur, m]; }
  return { ...evalSet(cur), method: "貪欲法" };
}

/* ---------- 構成評価 ---------- */
const HISTORY_KINDS = new Set(["history", "log", "audit", "timeseries", "archive", "ml"]);
const DEFAULT_CPU_SEC = { oltp_write: 0.01, txn_read: 0.01, simple_read: 0.005, large_search: 0.5, analytics: 2, large_aggregation: 5, report: 3, dashboard: 3, etl: 5, ml_fetch: 5 };
function blankLoad() { return { queriesPerDay: 0, cpuSecPerDay: 0, readGBPerDay: 0, writeGBPerDay: 0, storageGB: 0, scanGBPerDay: 0, networkGBPerDay: 0 }; }
function datasetGB(d) { return d.currentGB != null ? d.currentGB : (d.records || 0) * (d.bytesPerRecord || 0) / 1e9; }

function evaluate(profile, archId, opts = {}, factors = {}) {
  const arch = ARCHITECTURES.find((a) => a.id === archId);
  if (!arch) throw new Error(`未知の構成候補: ${archId}`);
  const prices = { ...DEFAULT_PRICES, ...(profile.prices || {}), ...(opts.prices || {}) };
  const liveRetentionDays = opts.liveRetentionDays ?? 90;
  const f = { queryFreq: 1, growth: 1, cpu: 1, compression: 1, cacheHit: opts.cacheHitRate ?? 0.7, ...factors };
  const has = (c) => arch.components.includes(c);
  const analyticsDest = has("lakehouse") ? "lakehouse" : has("warehouse") ? "warehouse" : has("lake") ? "lakeQuery" : "live";
  const historyDest = has("lakehouse") ? "lakehouse" : has("warehouse") ? "warehouse" : has("lake") ? "lake" : null;
  const loads = {}; for (const c of [...arch.components, "live"]) loads[c] = blankLoad();
  const violations = [], warnings = [];

  /* データ配置: 正本は常に Live DB。履歴系は保持期間を超えた分を移動/複製する。 */
  const placements = [];
  let syncGBPerDay = 0;
  for (const d of profile.datasets) {
    const { kind } = classifyDataset(d);
    const totalGB = datasetGB(d);
    const growthGB = (d.dailyGrowthGB || 0) * f.growth;
    const p = { id: d.id, table: d.table, kind, sourceOfTruth: "live", copies: [], movedTo: null, liveGB: totalGB, offGB: 0, reasons: [], retentionDays: d.retentionDays ?? null };
    if (HISTORY_KINDS.has(kind) && historyDest) {
      const vol = hotColdVolume({ dailyGrowthGB: growthGB, retentionDays: d.retentionDays || 0, liveRetentionDays });
      // 現有量を上限として Hot/Cold に配分する（将来の増加はモンテカルロ側で扱う）
      const hotGB = Math.min(totalGB, vol.hotGB), coldGB = Math.max(0, totalGB - hotGB);
      if (d.archivable === false) {
        p.reasons.push("アーカイブ不可のため移動せず、Live に全量保持し複製のみ作る");
        p.copies.push(historyDest); p.offGB = coldGB * f.compression;
      } else {
        p.liveGB = hotGB; p.offGB = coldGB * f.compression; p.movedTo = historyDest;
        p.reasons.push(`Live 保持 ${vol.liveDays} 日を超えた履歴を ${COMPONENTS[historyDest]} へ移動（Live から削除）。復元は再取込が必要で取得に時間を要する`);
      }
      if (d.replicable !== false) syncGBPerDay += growthGB + (d.updatePerDay || 0) * (d.bytesPerRecord || 0) / 1e9;
    } else if (historyDest && !HISTORY_KINDS.has(kind)) {
      p.reasons.push("現在の業務状態・マスター・更新中の取引は正本として Live に保持");
    }
    if (has("replica")) p.copies.push("replica");
    placements.push(p);
    loads.live.storageGB += p.liveGB;
    if (p.movedTo || p.copies.includes(historyDest)) { const c = p.movedTo || historyDest; if (loads[c]) loads[c].storageGB += p.offGB; }
    if (has("replica")) loads.replica.storageGB += totalGB;
  }

  /* 同期方式: 移動対象クエリの最も厳しい鮮度要求から自動選定する */
  const analyticsQueries = profile.queries.filter((q) => ANALYTICS_KINDS.has(classifyQuery(q).kind));
  const knownFresh = analyticsQueries.map((q) => q.freshnessSec).filter((v) => v != null);
  let sync = null, syncReason = "分離先がないため同期なし";
  if (analyticsDest !== "live" || historyDest) {
    if (opts.syncId) { sync = SYNC_OPTIONS.find((s) => s.id === opts.syncId); syncReason = "ユーザーが同期方式を指定"; }
    else {
      const chosen = chooseSync(knownFresh.length ? Math.min(...knownFresh) : null, syncGBPerDay, prices);
      sync = chosen.sync; syncReason = chosen.reason;
      if (!sync && knownFresh.length) violations.push(`同期: ${chosen.reason}`);
      if (!sync && !knownFresh.length) warnings.push(`同期: ${chosen.reason}。分離先の鮮度は未確定として扱う`);
    }
  }
  const syncDelay = sync ? freshnessDelaySec(sync) * (f.syncLag || 1) : Infinity;
  /* replica の遅延2秒と cache の即時性は仮定（台帳 H-005）。cache は書込み透過を前提とする */
  const REPLICA_LAG_SEC = 2;
  const destLag = { live: 0, replica: REPLICA_LAG_SEC, cache: 0, warehouse: syncDelay, lakeQuery: syncDelay, lakehouse: syncDelay, lake: syncDelay, mart: syncDelay };

  /* Data Mart 候補の損益（CPU秒/日を費用単位とする簡易モデル） */
  const martEvals = [];
  if (has("mart")) {
    for (const m of profile.martCandidates || []) {
      let direct = 0, read = 0; const queryCosts = {};
      for (const qid of m.queries || []) {
        const q = profile.queries.find((x) => x.id === qid); if (!q) continue;
        const cDirect = (q.cpuSecPerExec ?? DEFAULT_CPU_SEC[classifyQuery(q).kind] ?? 1) * f.cpu;
        const cRead = m.type === "view" ? cDirect : cDirect * 0.05; // 通常Viewは事前計算でないため削減効果なし
        const exec = (q.execPerDay || 0) * f.queryFreq;
        queryCosts[qid] = { savedPerDay: exec * (cDirect - cRead) };
        direct += exec * cDirect; read += exec * cRead;
      }
      const refreshCpu = (m.refreshPerDay || 0) * (m.refreshCpuSec || 0) * f.cpu;
      martEvals.push({ ...m, queryCosts, dailyCost: refreshCpu, directCpuPerDay: direct, readCpuPerDay: read, refreshCpuPerDay: refreshCpu,
        note: m.type === "view" ? "通常View（事前計算なし）のため負荷削減効果を与えない" : "事前集計による削減と更新費用を比較" });
    }
  }
  const martSel = has("mart") ? selectMarts(martEvals, { storageBudgetGB: opts.martStorageBudgetGB ?? Infinity }) : { set: [], net: 0, method: "-" };
  const selectedMartQueries = new Map(), martReadCpu = new Map();
  for (const m of martSel.set) for (const qid of m.queries || []) if (!selectedMartQueries.has(qid)) {
    selectedMartQueries.set(qid, m.id);
    const src = profile.queries.find((x) => x.id === qid);
    if (src) martReadCpu.set(qid, (src.cpuSecPerExec ?? DEFAULT_CPU_SEC[classifyQuery(src).kind] ?? 0.01) * 0.05); // Mart参照時の計算費用（事前集計済み）
  }
  if (has("mart")) { loads.mart.storageGB = martSel.set.reduce((s, m) => s + (m.storageGB || 0), 0); loads.mart.cpuSecPerDay += martSel.set.reduce((s, m) => s + (m.refreshCpuPerDay || 0), 0); }

  /* クエリ実行先の決定 */
  const liveBefore = blankLoad(), queryPlans = [];
  for (const q of profile.queries) {
    const { kind } = classifyQuery(q);
    const exec = (q.execPerDay || 0) * f.queryFreq;
    const cpuPer = (q.cpuSecPerExec ?? DEFAULT_CPU_SEC[kind] ?? 0.01) * f.cpu;
    const readGBPer = q.readGBPerExec != null ? q.readGBPerExec : (q.scanRecords || 0) * 1000 / 1e9;
    const writeGBPer = q.writeGBPerExec || 0;
    // 分離前は全て Live
    liveBefore.queriesPerDay += exec; liveBefore.cpuSecPerDay += exec * cpuPer;
    liveBefore.readGBPerDay += exec * readGBPer; liveBefore.writeGBPerDay += exec * writeGBPer;

    let dest = "live"; const reasons = []; let confirmed = true, freshnessFailed = false;
    if (kind === "oltp_write") reasons.push("書込みは正本（Live DB）でのみ実行する");
    else if (kind === "txn_read") reasons.push("トランザクション依存/強整合のため Live の最新状態を参照する");
    else if (ANALYTICS_KINDS.has(kind)) {
      const tables = q.tables || [];
      const blocked = tables.map((t) => profile.datasets.find((d) => d.table === t)).filter((d) => d && (d.replicable === false || d.sensitivity === "confidential"));
      if (blocked.length && analyticsDest !== "live") { warnings.push(`${q.id}: 複製禁止/機密データ（${blocked.map((d) => d.table).join(",")}）を含むため ${COMPONENTS[analyticsDest]} へ移動しない（要確認。この分析は分離できない）`); reasons.push("機密・複製禁止のため Live に残す"); }
      else if (selectedMartQueries.has(q.id) && q.granularity !== "detail") dest = "mart";
      else if (selectedMartQueries.has(q.id) && q.granularity === "detail") { dest = analyticsDest; reasons.push("明細粒度が必要なため集計済み Data Mart へは移動せず分析基盤で実行する"); }
      else dest = analyticsDest;
      if (dest === "mart") reasons.push(`Data Mart ${selectedMartQueries.get(q.id)} で事前集計済み結果を参照する`);
      else if (dest !== "live") reasons.push(`分析処理を ${COMPONENTS[dest]} へ分離する`);
    } else if (kind === "simple_read") {
      if (opts.useCache && exec >= 1000) dest = "cache";
      else if (has("replica")) dest = "replica";
      if (dest !== "live") reasons.push("鮮度に余裕のある単純参照を分離する");
    }
    // 鮮度 Hard Constraint: 満たせない配置は行わず Live に残す（構成全体は落とさず要確認として警告する）
    if (dest !== "live" && dest !== "cache") {
      if (q.freshnessSec == null) { warnings.push(`${q.id}: 鮮度要求が未確認のため ${COMPONENTS[dest]} への移動を確定しない`); reasons.push("鮮度要求 UNKNOWN のため Live に残し、移動は提案に留める"); dest = "live"; confirmed = false; }
      else if (q.freshnessSec < (destLag[dest] ?? Infinity)) { warnings.push(`${q.id}: 鮮度要求 ${q.freshnessSec} 秒に対し ${COMPONENTS[dest]} の遅延 ${Math.round(destLag[dest])} 秒が超過するため分離しない（要確認）`); reasons.push("鮮度要求を満たせないため Live に残す"); dest = "live"; freshnessFailed = true; }
    }
    const effDest = dest; // Cache は構成候補とは独立したオプションとして loads に追加される
    const effCpuPer = effDest === "mart" && martReadCpu.has(q.id) ? martReadCpu.get(q.id) * f.cpu : cpuPer;
    const hit = effDest === "cache" ? f.cacheHit : 0;
    const addTo = (c, scale) => { const L = loads[c] || (loads[c] = blankLoad()); L.queriesPerDay += exec * scale; L.cpuSecPerDay += exec * effCpuPer * scale; L.readGBPerDay += exec * readGBPer * scale; L.writeGBPerDay += exec * writeGBPer * scale; L.scanGBPerDay += effDest === "mart" ? 0 : exec * readGBPer * scale; };
    if (hit > 0) { addTo("cache", hit); addTo("live", 1 - hit); }
    else addTo(effDest, 1);
    queryPlans.push({ id: q.id, kind, purpose: q.purpose || "", from: "live", to: effDest, confirmed, freshnessFailed, execPerDay: exec, cpuSecPerDay: exec * cpuPer, reasons });
  }

  /* 同期による追加負荷（削減だけでなく新規負荷も計上する） */
  let syncCpuOnLive = 0;
  if (sync && (analyticsDest !== "live" || historyDest)) {
    syncCpuOnLive = syncGBPerDay * sync.liveCpuPerGB;
    loads.live.cpuSecPerDay += syncCpuOnLive; loads.live.readGBPerDay += syncGBPerDay;
    const S = loads.sync || (loads.sync = blankLoad());
    S.cpuSecPerDay += syncCpuOnLive; S.networkGBPerDay += syncGBPerDay; S.writeGBPerDay += syncGBPerDay; S.queriesPerDay += sync.intervalSec ? 86400 / sync.intervalSec : 0; // CDC/イベント駆動は連続同期のため回数を数えない
  }
  if (opts.useCache && !loads.cache) loads.cache = blankLoad();
  if (opts.useCache) loads.cache.storageGB = Math.max(0.1, loads.live.storageGB * 0.02);

  /* 費用（月額、合成単価）。固定容量費は負荷が下がっても直ちに減らない。 */
  const cpuMonth = (c) => (loads[c]?.cpuSecPerDay || 0) * DAYS_PER_MONTH / 86400 * prices.computePerVcpuMonth;
  const stor = (c, per) => (loads[c]?.storageGB || 0) * per;
  const totalStorage = Object.values(loads).reduce((s, L) => s + L.storageGB, 0);
  const compList = Object.keys(loads).filter((c) => c !== "sync");
  const costs = {
    liveCompute: cpuMonth("live"), liveStorage: stor("live", prices.liveStoragePerGBMonth), liveFixed: prices.liveFixedPerMonth,
    replica: has("replica") ? prices.replicaFixedPerMonth + stor("replica", prices.replicaStoragePerGBMonth) + cpuMonth("replica") : 0,
    cache: opts.useCache ? prices.cacheFixedPerMonth + stor("cache", prices.cacheStoragePerGBMonth) + cpuMonth("cache") : 0,
    lakeStorage: stor("lake", prices.lakeStoragePerGBMonth) + stor("lakehouse", prices.lakeStoragePerGBMonth) + (has("lakehouse") ? prices.lakehouseFixedPerMonth : 0),
    warehouseCompute: cpuMonth("warehouse") + cpuMonth("lakehouse") + cpuMonth("lakeQuery"),
    warehouseStorage: stor("warehouse", prices.warehouseStoragePerGBMonth),
    martStorage: stor("mart", prices.martStoragePerGBMonth) + cpuMonth("mart"),
    scanFees: (loads.lakeQuery?.scanGBPerDay || 0) * DAYS_PER_MONTH / 1000 * prices.lakeQueryPerTBScanned + (loads.warehouse?.scanGBPerDay || 0) * DAYS_PER_MONTH / 1000 * prices.warehouseQueryPerTBScanned,
    sync: sync ? syncCostPerMonth(sync, syncGBPerDay, prices) : 0,
    network: syncGBPerDay * DAYS_PER_MONTH * prices.networkPerGB,
    backup: totalStorage * prices.backupPerGBMonth,
    operation: compList.length * prices.operationPerComponentMonth,
  };
  costs.totalMonthly = Object.values(costs).reduce((a, b) => a + b, 0);

  const capacity = profile.liveCapacityCpuSecPerDay;
  if (capacity != null && loads.live.cpuSecPerDay > capacity) violations.push(`Live DB 負荷 ${Math.round(loads.live.cpuSecPerDay)} CPU秒/日 が処理能力 ${capacity} を超過`);
  /* 鮮度達成率: 鮮度要求が判明している分析系クエリのうち、要求を満たす実行先に置けた割合。
     鮮度未達で Live に戻したものは未達として数え、要求 UNKNOWN のものは分母に入れない */
  const freshTargets = queryPlans.filter((pl) => { const src = profile.queries.find((x) => x.id === pl.id); return ANALYTICS_KINDS.has(pl.kind) && src && src.freshnessSec != null; });
  const freshOk = freshTargets.filter((pl) => !pl.freshnessFailed).length; // Live 実行も鮮度は満たす。未達は鮮度超過で分離できなかったもの
  return {
    archId, name: arch.name, components: compList, placements, queryPlans, loads,
    liveBefore, liveAfter: loads.live, syncGBPerDay, syncCpuOnLivePerDay: syncCpuOnLive,
    sync: sync ? { ...sync, delaySec: syncDelay, monthlyCost: syncCostPerMonth(sync, syncGBPerDay, prices) } : null, syncReason,
    marts: { selected: martSel.set.map((m) => m.id), rejected: martEvals.filter((m) => !martSel.set.includes(m)).map((m) => m.id), evaluations: martEvals, method: martSel.method, netCpuSecPerDay: martSel.net },
    costs, feasible: violations.length === 0, violations, warnings,
    freshnessAchievement: freshTargets.length ? freshOk / freshTargets.length : 1,
    liveRetentionDays, pricesNote: prices.currencyNote,
  };
}

/* 保持期間候補の比較（履歴系データセットについて） */
function retentionComparison(profile, archId, opts = {}) {
  return RETENTION_CANDIDATES.map((days) => {
    const r = evaluate(profile, archId, { ...opts, liveRetentionDays: days === Infinity ? 36500 : days });
    return { days: days === Infinity ? "全期間" : days, liveStorageGB: r.loads.live.storageGB, totalMonthly: r.costs.totalMonthly, feasible: r.feasible };
  });
}

/* ---------- モンテカルロ（共通乱数を全構成で共有する） ---------- */
function generateFactors(profile, trials, seed) {
  const rng = mulberry32(seed); const u = profile.uncertainty || {};
  const rows = [];
  for (let i = 0; i < trials; i++) {
    const users = triangularFromU(u.users, rng());
    rows.push({
      users, queryFreq: users * triangularFromU(u.queryFreq, rng()),
      growth: triangularFromU(u.growth, rng()), cpu: triangularFromU(u.cpuPerQuery, rng()),
      compression: triangularFromU(u.compression, rng()), cacheHit: Math.min(0.99, Math.max(0, triangularFromU(u.cacheHit, rng()))),
      syncLag: triangularFromU(u.syncLag, rng()),
    });
  }
  return rows;
}
function monteCarlo(profile, archIds, { trials = 10000, seed = 42, opts = {} } = {}) {
  const factorsList = generateFactors(profile, trials, seed);
  return archIds.map((archId) => {
    const costs = [], liveCpus = [], storages = [];
    let fresh = 0, budget = 0, joint = 0, resource = 0;
    const capacity = profile.liveCapacityCpuSecPerDay, budgetLimit = profile.budgetMonthly;
    for (const f of factorsList) {
      const r = evaluate(profile, archId, opts, f); // 同じ試行を全構成に適用し、試行ごとに合計してから分位を取る
      costs.push(r.costs.totalMonthly); liveCpus.push(r.liveAfter.cpuSecPerDay);
      storages.push(Object.values(r.loads).reduce((s, L) => s + L.storageGB, 0));
      const freshOk = r.freshnessAchievement >= 1, capOk = capacity == null || r.liveAfter.cpuSecPerDay <= capacity;
      const budOk = budgetLimit == null || r.costs.totalMonthly <= budgetLimit;
      if (freshOk) fresh++; if (!budOk) budget++; if (capOk) resource++;
      if (r.feasible && freshOk && capOk && budOk) joint++;
    }
    return { archId, trials, seed, cost: percentiles(costs), liveCpu: percentiles(liveCpus), storage: percentiles(storages),
      freshnessRate: fresh / trials, budgetExceedRate: budgetLimit == null ? null : budget / trials,
      resourceRate: capacity == null ? null : resource / trials, jointRate: joint / trials };
  });
}

/* ---------- 分離後の Workload Profile（Cloud Resource Matching へ渡す） ---------- */
function splitWorkloads(profile, evaluation, mc = null) {
  const mcArch = mc?.find((m) => m.archId === evaluation.archId);
  return evaluation.components.map((c) => {
    const L = evaluation.loads[c] || blankLoad();
    return {
      component: c, role: COMPONENTS[c] || c,
      cpuSecPerDay: Math.round(L.cpuSecPerDay), cpuVcpuAvg: +(L.cpuSecPerDay / 86400).toFixed(3),
      queriesPerDay: Math.round(L.queriesPerDay), qpsPeakApprox: +(L.queriesPerDay / 86400 * 3).toFixed(2),
      readGBPerDay: +L.readGBPerDay.toFixed(2), writeGBPerDay: +L.writeGBPerDay.toFixed(2),
      scanGBPerDay: +L.scanGBPerDay.toFixed(2), storageGB: +L.storageGB.toFixed(2),
      networkGBPerDay: +L.networkGBPerDay.toFixed(2),
      syncIntervalSec: c === "sync" ? (evaluation.sync?.intervalSec ?? null) : null,
      freshnessSec: c === "live" ? 0 : (evaluation.sync?.delaySec ?? null),
      persistence: c === "cache" ? "揮発（正本は Live DB）" : "永続",
      distribution: mcArch ? { costP90: mcArch.cost.p90, liveCpuP90: mcArch.liveCpu.p90, storageP90: mcArch.storage.p90 } : null,
      assumptions: [evaluation.pricesNote, "クエリあたりCPU係数は仮定または実測値（プロファイル参照）"],
      unknowns: collectUnknowns(profile),
    };
  });
}

/* 目的別ランキング */
function rankPurposes(profile, results, opts = {}) {
  const feas = results.filter((r) => r.feasible);
  const pick = (list, key, min = true) => list.length ? list.reduce((a, b) => ((min ? key(a) < key(b) : key(a) > key(b)) ? a : b)).archId : null;
  // 将来の増加に備える構成: 増加倍率3で再評価した最安適合
  let growth = null, bestGrowthCost = Infinity;
  for (const r of feas) {
    const g = evaluate(profile, r.archId, opts, { growth: 3, queryFreq: 2 });
    if (g.feasible && g.costs.totalMonthly < bestGrowthCost) { bestGrowthCost = g.costs.totalMonthly; growth = r.archId; }
  }
  return {
    costMin: pick(feas, (r) => r.costs.totalMonthly),
    liveLoadMin: pick(feas, (r) => r.liveAfter.cpuSecPerDay),
    freshness: pick(feas, (r) => r.sync?.delaySec ?? 0),
    simplicity: pick(feas, (r) => r.components.length),
    growthReady: growth,
    noFeasible: feas.length === 0,
  };
}
/* 選定マップ用: セルごとのプロファイル変形を受け取り最安適合構成を返す */
function evaluateCell(profile, opts = {}) {
  const results = ARCHITECTURES.map((a) => evaluate(profile, a.id, opts));
  const feas = results.filter((r) => r.feasible);
  if (!feas.length) return { archId: null, label: "適合なし", cost: null, results };
  const best = feas.reduce((a, b) => (a.costs.totalMonthly <= b.costs.totalMonthly ? a : b));
  return { archId: best.archId, label: best.archId, cost: best.costs.totalMonthly, results };
}

const api = { DEFAULT_PRICES, COMPONENTS, ARCHITECTURES, SYNC_OPTIONS, RETENTION_CANDIDATES, mulberry32, triangularFromU, percentiles,
  parseProfile, validateProfile, collectUnknowns, classifyDataset, classifyQuery, freshnessDelaySec, chooseSync, syncCostPerMonth,
  hotColdVolume, volumeGB, aggregateVolumeGB, martBreakEven, selectMarts, evaluate, retentionComparison, generateFactors, monteCarlo,
  splitWorkloads, rankPurposes, evaluateCell, dist };
if (typeof module === "object" && module.exports) module.exports = api;
else globalThis.DataArch = api;
})();
