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

const PRICE_FIELDS = [
  "liveStoragePerGBMonth", "lakeStoragePerGBMonth", "warehouseStoragePerGBMonth",
  "martStoragePerGBMonth", "replicaStoragePerGBMonth", "cacheStoragePerGBMonth",
  "archiveStoragePerGBMonth", "computePerVcpuMonth", "replicaFixedPerMonth",
  "cacheFixedPerMonth", "lakehouseFixedPerMonth", "liveFixedPerMonth",
  "syncPerGB", "syncFixedCdcPerMonth", "syncFixedBatchPerMonth",
  "networkPerGB", "operationPerComponentMonth", "backupPerGBMonth",
  "lakeQueryPerTBScanned", "warehouseQueryPerTBScanned",
];
const DAYS_PER_MONTH = 30;
const WORKLOAD_PROFILE_VERSION = "kakudo.workload-profile.v1";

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
function chooseSync(requiredFreshnessSec, gbPerDay, prices) {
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
  if (!p || typeof p !== "object" || Array.isArray(p)) return ["プロファイルがオブジェクトではない"];
  const errors = [];
  if (p.schema_version != null && p.schema_version !== WORKLOAD_PROFILE_VERSION) errors.push("未対応の Workload Profile バージョン");
  if (!Array.isArray(p.datasets) || !p.datasets.length) errors.push("配置の判定にはテーブル別の datasets が必要");
  if (!Array.isArray(p.queries) || !p.queries.length) errors.push("配置の判定にはクエリ別の queries が必要");
  const tables = new Set(), datasetIds = new Set();
  for (const d of Array.isArray(p.datasets) ? p.datasets : []) {
    if (d?.id == null || typeof d.table !== "string" || !d.table.trim()) errors.push("dataset に id とテーブル名 table が必要");
    else if (tables.has(d.table)) errors.push(`${d.table}: テーブル名が重複している`);
    else if (datasetIds.has(d.id)) errors.push(`${d.id}: データセット ID が重複している`);
    else { tables.add(d.table); datasetIds.add(d.id); }
  }
  const queries = new Set();
  for (const q of Array.isArray(p.queries) ? p.queries : []) {
    if (q?.id == null || typeof q.operation !== "string" || !q.operation.trim()) errors.push("query に id と操作種別 operation が必要");
    else if (queries.has(q.id)) errors.push(`${q.id}: クエリ ID が重複している`);
    else queries.add(q.id);
    if (q?.tables != null && (!Array.isArray(q.tables) || q.tables.some((name) => typeof name !== "string" || !name.trim()))) {
      errors.push(`${q.id}: tables にはテーブル名の配列が必要`);
    }
  }
  if (p.martCandidates != null && (!Array.isArray(p.martCandidates) || p.martCandidates.some((m) =>
    m?.id == null || (m.queries != null && !Array.isArray(m.queries))))) errors.push("martCandidates には id と参照クエリを持つ候補の配列が必要");
  if (p.cache != null && (typeof p.cache !== "object" || Array.isArray(p.cache) ||
    (p.cache.ttlSec != null && (!Number.isFinite(p.cache.ttlSec) || p.cache.ttlSec <= 0)) ||
    (p.cache.refreshDelaySec != null && (!Number.isFinite(p.cache.refreshDelaySec) || p.cache.refreshDelaySec < 0)))) {
    errors.push("Cache の TTL は正の秒数、更新反映遅延は0以上の秒数で指定してください");
  }
  for (const key of ["assumptions", "unknowns"]) {
    if (p[key] != null && !Array.isArray(p[key])) errors.push(`${key} は配列で入力する`);
  }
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
    if (!Number.isFinite(q.freshnessSec)) unknowns.push(`${q.id}: 必要なデータ鮮度が未確認のため、複製先への移動を確定しない`);
    if (q.cpuSecPerExec == null) unknowns.push(`${q.id}: クエリあたりCPU需要が未確認（仮定係数を使用）`);
    if (!q.transactionDependent && !["strong", "eventual"].includes(q.consistency)) unknowns.push(`${q.id}: 必要な整合性が未確認`);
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
  const op = String(q.operation).trim().toUpperCase();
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
// Read Replica の遅延と書込み透過 Cache の即時性は仮定（台帳 H-005）。
const REPLICA_LAG_SEC = 2;
function blankLoad() { return { queriesPerDay: 0, cpuSecPerDay: 0, readGBPerDay: 0, writeGBPerDay: 0, storageGB: 0, scanGBPerDay: 0, networkGBPerDay: 0 }; }
function datasetGB(d) { return d.currentGB != null ? d.currentGB : (d.records || 0) * (d.bytesPerRecord || 0) / 1e9; }

function offLiveRestriction(dataset) {
  const sensitivity = dataset.sensitivity;
  if (dataset.replicable === false || (typeof sensitivity === "string" && sensitivity.trim().toLowerCase() === "confidential")) return "複製禁止または機密";
  if (sensitivity != null && typeof sensitivity !== "string") return "機密区分が未確認";
  if (dataset.replicable !== true) return "複製可否が未確認";
  return null;
}

function queryDataRestriction(query, datasets) {
  if (!Array.isArray(query.tables) || !query.tables.length) return "参照テーブルが未確認";
  for (const name of query.tables) {
    const dataset = datasets.get(name);
    const restriction = dataset ? offLiveRestriction(dataset) : "データセットが未登録";
    if (restriction) return `${name}: ${restriction}`;
  }
  return null;
}

function storageDestination(components) {
  return ["lakehouse", "warehouse", "lake"].find((component) => components.includes(component)) ?? null;
}

function hasDataAt(placement, destination) {
  return Boolean(placement && (placement.movedTo === destination || placement.copies.includes(destination)));
}

function canMoveHistory(dataset, kind) {
  return HISTORY_KINDS.has(kind) && dataset.archivable !== false &&
    Number.isFinite(dataset.retentionDays) && Number.isFinite(dataset.dailyGrowthGB);
}

function cacheStaleness(profile, opts) {
  const { ttlSec, refreshDelaySec } = opts.cache ?? profile.cache ?? {};
  const total = ttlSec + refreshDelaySec;
  return Number.isFinite(ttlSec) && ttlSec > 0 && Number.isFinite(refreshDelaySec) && refreshDelaySec >= 0 &&
    Number.isFinite(total) ? total : null;
}

function queryDestinationIssue(query, kind, destination, { datasets, placements, historyDest, syncDelay, cacheDelay }) {
  if (destination === "live") return null;
  if (kind === "oltp_write" || kind === "txn_read") return { reason: "書込み・強整合の処理は Live DB が必要" };
  if (query.consistency !== "eventual") {
    return { reason: "必要な整合性が未確認", code: "unknown_consistency" };
  }
  if (destination === "mart" && (query.granularity === "detail" || query.preAggregatable === false)) {
    return { reason: "集計済みの Data Mart では必要な明細粒度・事前集計条件を満たせない" };
  }
  const restriction = queryDataRestriction(query, datasets);
  if (restriction) return { reason: restriction };
  const storage = ["lakeQuery", "mart"].includes(destination) ? historyDest : destination;
  if (destination !== "cache") {
    const missing = query.tables.find((table) => !storage || !hasDataAt(placements.get(table), storage));
    if (missing !== undefined) return { reason: `${missing}: ${COMPONENTS[destination]} に参照データがない` };
  }
  if (!Number.isFinite(query.freshnessSec)) return { reason: "鮮度要求が未確認", code: "unknown_freshness" };
  if (destination === "cache" && cacheDelay === null) {
    return { reason: "Cache の TTL または更新反映遅延が未確認", code: "unknown_freshness" };
  }
  const delay = destination === "replica" ? REPLICA_LAG_SEC : destination === "cache" ? cacheDelay : syncDelay;
  if (query.freshnessSec + Number.EPSILON * Math.max(1, query.freshnessSec) < delay) {
    return { reason: `鮮度要求 ${query.freshnessSec} 秒に対し ${COMPONENTS[destination]} の遅延 ${delay} 秒が超過`, code: "freshness" };
  }
  return null;
}

function martRestriction(mart, queries, context) {
  if (!mart.queries?.length) return "参照クエリが未確認";
  for (const id of mart.queries) {
    const query = queries.get(id);
    if (!query) return `${id}: クエリが未登録`;
    const { kind } = classifyQuery(query);
    const issue = queryDestinationIssue(query, kind, "mart", context);
    if (issue) return `${id}: ${issue.reason}`;
    if (!ANALYTICS_KINDS.has(kind)) return `${id}: Data Mart の対象となる分析クエリではない`;
  }
  return null;
}

/* 候補の生成時の判断に頼らず、入力と確定した配置・実行先を照合する。 */
function validateCandidate(profile, candidate, opts = {}) {
  const violations = [];
  const { loads, marts } = candidate;
  const datasets = new Map(profile.datasets.map((dataset) => [dataset.table, dataset]));
  const placements = new Map(candidate.placements.map((placement) => [placement.table, placement]));
  const queries = new Map(profile.queries.map((query) => [query.id, query]));
  const queryPlans = new Map(candidate.queryPlans.map((plan) => [plan.id, plan]));
  const context = { datasets, placements, historyDest: storageDestination(Object.keys(loads)),
    syncDelay: candidate.sync?.delaySec ?? Infinity, cacheDelay: cacheStaleness(profile, opts) };

  if (placements.size !== profile.datasets.length || placements.size !== candidate.placements.length) {
    violations.push("データセットと配置計画が一対一に対応していない");
  }
  if (queryPlans.size !== profile.queries.length || queryPlans.size !== candidate.queryPlans.length) {
    violations.push("クエリと実行計画が一対一に対応していない");
  }
  for (const dataset of profile.datasets) {
    const p = placements.get(dataset.table);
    if (p?.id !== dataset.id || p.sourceOfTruth !== "live") {
      violations.push(`${dataset.table}: Live DB の正本が確認できない`);
      continue;
    }
    const destinations = new Set(p.copies);
    if (p.movedTo) destinations.add(p.movedTo);
    const restriction = offLiveRestriction(dataset);
    if (destinations.size && restriction) violations.push(`${dataset.table}: ${restriction}のため Live DB 外に配置できない`);
    for (const destination of destinations) {
      if (destination === "live" || !Object.hasOwn(loads, destination)) violations.push(`${dataset.table}: 配置先 ${destination} が構成にない`);
    }
    if (p.movedTo && (p.movedTo !== context.historyDest || !canMoveHistory(dataset, classifyDataset(dataset).kind))) {
      violations.push(`${dataset.table}: 履歴を移動するためのアーカイブ・保持条件を満たさない`);
    }
    if (!p.movedTo && p.liveGB !== datasetGB(dataset)) violations.push(`${dataset.table}: Live DB で全量を保持していない`);
  }
  if (loads.replica) {
    const missing = profile.datasets.filter((dataset) => !placements.get(dataset.table)?.copies.includes("replica"));
    const blocked = missing.filter((dataset) => offLiveRestriction(dataset));
    if (blocked.length) {
      violations.push(`Read Replica: 全テーブルの複製が必要。${blocked.map((dataset) => `${dataset.table}（${offLiveRestriction(dataset)}）`).join("、")} は複製できない`);
    } else if (missing.length) {
      violations.push(`Read Replica: ${missing.map((dataset) => dataset.table).join("、")} の複製がない`);
    }
  }

  const selectedMartQueries = new Set();
  for (const id of marts.selected) {
    const mart = (profile.martCandidates || []).find((item) => item.id === id);
    const restriction = mart ? martRestriction(mart, queries, context) : "候補が未登録";
    if (!loads.mart || restriction) violations.push(`Data Mart ${id}: ${restriction ?? "構成に存在しない"}`);
    else for (const id of mart.queries) selectedMartQueries.add(id);
  }
  for (const query of profile.queries) {
    const plan = queryPlans.get(query.id);
    if (!plan || !Object.hasOwn(loads, plan.to)) {
      violations.push(`${query.id}: 実行先を構成内に確保できない`);
      continue;
    }
    const issue = queryDestinationIssue(query, classifyQuery(query).kind, plan.to, context);
    if (issue) violations.push(`${query.id}: ${issue.reason}`);
    if (plan.to === "mart" && !selectedMartQueries.has(query.id)) violations.push(`${query.id}: 対応する Data Mart がない`);
  }

  const capacity = profile.liveCapacityCpuSecPerDay;
  if (capacity != null && loads.live.cpuSecPerDay > capacity) {
    violations.push(`Live DB 負荷 ${Math.round(loads.live.cpuSecPerDay)} CPU秒/日 が処理能力 ${capacity} を超過`);
  }
  return violations;
}

function evaluate(profile, archId, opts = {}, factors = {}) {
  const arch = ARCHITECTURES.find((a) => a.id === archId);
  if (!arch) throw new Error(`未知の構成候補: ${archId}`);
  const prices = { ...opts.basePrices, ...profile.prices, ...opts.prices };
  const missingPrice = PRICE_FIELDS.find(key => !Number.isFinite(prices[key]) || prices[key] < 0);
  if (missingPrice) throw new RangeError("有効な単価を指定してください: " + missingPrice);
  const liveRetentionDays = opts.liveRetentionDays ?? 90;
  const f = { queryFreq: 1, growth: 1, cpu: 1, compression: 1, cacheHit: opts.cacheHitRate ?? 0.7, ...factors };
  const has = (c) => arch.components.includes(c);
  const historyDest = storageDestination(arch.components);
  const analyticsDest = historyDest === "lake" ? "lakeQuery" : historyDest ?? "live";
  const loads = {}; for (const c of [...arch.components, "live"]) loads[c] = blankLoad();
  const violations = [], warnings = [];
  const datasets = new Map(profile.datasets.map((dataset) => [dataset.table, dataset]));
  const queries = new Map(profile.queries.map((query) => [query.id, query]));
  const analyticsQueries = profile.queries.filter((query) => ANALYTICS_KINDS.has(classifyQuery(query).kind));
  const analyticsTables = new Set(analyticsQueries.filter((query) => Number.isFinite(query.freshnessSec) && !queryDataRestriction(query, datasets)).flatMap((query) => query.tables));
  const canReplicate = has("replica") && profile.datasets.every((dataset) => !offLiveRestriction(dataset));

  /* データ配置: 正本は常に Live DB。履歴系は保持期間を超えた分を移動/複製する。 */
  const placements = [];
  let syncGBPerDay = 0;
  for (const d of profile.datasets) {
    const { kind } = classifyDataset(d);
    const totalGB = datasetGB(d);
    const growthGB = (d.dailyGrowthGB || 0) * f.growth;
    const p = { id: d.id, table: d.table, kind, sourceOfTruth: "live", copies: [], movedTo: null, liveGB: totalGB, offGB: 0, reasons: [], retentionDays: d.retentionDays ?? null };
    const restriction = offLiveRestriction(d);
    if (restriction && (historyDest || has("replica"))) {
      p.reasons.push(`${restriction}のため Live DB に全量保持`);
    } else if (historyDest && HISTORY_KINDS.has(kind)) {
      const vol = hotColdVolume({ dailyGrowthGB: growthGB, retentionDays: d.retentionDays || 0, liveRetentionDays });
      // 現有量を上限として Hot/Cold に配分する（将来の増加はモンテカルロ側で扱う）
      const hotGB = Math.min(totalGB, vol.hotGB), coldGB = Math.max(0, totalGB - hotGB);
      if (!canMoveHistory(d, kind)) {
        p.reasons.push("アーカイブ不可、または保持条件が未確認のため、Live に全量保持し複製のみ作る");
        p.copies.push(historyDest); p.offGB = coldGB * f.compression;
      } else {
        p.liveGB = hotGB; p.offGB = coldGB * f.compression; p.movedTo = historyDest;
        p.reasons.push(`Live 保持 ${vol.liveDays} 日を超えた履歴を ${COMPONENTS[historyDest]} へ移動（Live から削除）。復元は再取込が必要で取得に時間を要する`);
      }
    } else if (historyDest && analyticsTables.has(d.table)) {
      p.copies.push(historyDest); p.offGB = totalGB * f.compression;
      p.reasons.push("Live DB に正本を保持し、分析に必要なデータを複製する");
    } else if (historyDest) {
      p.reasons.push("現在の業務状態・マスター・更新中の取引は正本として Live に保持");
    }
    if (canReplicate) p.copies.push("replica");
    placements.push(p);
    loads.live.storageGB += p.liveGB;
    if (historyDest && hasDataAt(p, historyDest)) {
      loads[historyDest].storageGB += p.offGB;
      syncGBPerDay += growthGB + (d.updatePerDay || 0) * (d.bytesPerRecord || 0) / 1e9;
    }
    if (canReplicate) loads.replica.storageGB += totalGB;
  }

  /* 同期方式: 移動対象クエリの最も厳しい鮮度要求から自動選定する */
  const context = { datasets, placements: new Map(placements.map((p) => [p.table, p])), historyDest, syncDelay: 0,
    cacheDelay: cacheStaleness(profile, opts) };
  let sync = null, syncReason = "分離先がないため同期なし";
  if (historyDest && placements.some((p) => hasDataAt(p, historyDest))) {
    const knownFresh = analyticsQueries.filter((q) => !queryDestinationIssue(q, classifyQuery(q).kind, analyticsDest, context)).map((q) => q.freshnessSec);
    if (opts.syncId) { sync = SYNC_OPTIONS.find((s) => s.id === opts.syncId); syncReason = "ユーザーが同期方式を指定"; }
    else {
      const chosen = chooseSync(knownFresh.length ? Math.min(...knownFresh) : null, syncGBPerDay, prices);
      sync = chosen.sync; syncReason = chosen.reason;
      if (!sync && knownFresh.length) violations.push(`同期: ${chosen.reason}`);
      if (!sync && !knownFresh.length) warnings.push(`同期: ${chosen.reason}。分離先の鮮度は未確定として扱う`);
    }
  }
  const syncDelay = sync ? freshnessDelaySec(sync) * (f.syncLag || 1) : Infinity;
  context.syncDelay = syncDelay;

  /* Data Mart 候補の損益（CPU秒/日を費用単位とする簡易モデル） */
  const martEvals = [];
  if (has("mart")) {
    for (const m of profile.martCandidates || []) {
      const restriction = martRestriction(m, queries, context);
      let direct = 0, read = 0; const queryCosts = Object.create(null);
      for (const qid of m.queries || []) {
        const q = queries.get(qid); if (!q) continue;
        const cDirect = (q.cpuSecPerExec ?? DEFAULT_CPU_SEC[classifyQuery(q).kind] ?? 1) * f.cpu;
        const cRead = m.type === "view" ? cDirect : cDirect * 0.05; // 通常Viewは事前計算でないため削減効果なし
        const exec = (q.execPerDay || 0) * f.queryFreq;
        queryCosts[qid] = { savedPerDay: exec * (cDirect - cRead) };
        direct += exec * cDirect; read += exec * cRead;
      }
      const refreshCpu = (m.refreshPerDay || 0) * (m.refreshCpuSec || 0) * f.cpu;
      martEvals.push({ ...m, queryCosts, dailyCost: refreshCpu, directCpuPerDay: direct, readCpuPerDay: read, refreshCpuPerDay: refreshCpu, restriction,
        note: restriction ?? (m.type === "view" ? "通常View（事前計算なし）のため負荷削減効果を与えない" : "事前集計による削減と更新費用を比較") });
    }
  }
  const martSel = has("mart") ? selectMarts(martEvals.filter((mart) => !mart.restriction), { storageBudgetGB: opts.martStorageBudgetGB ?? Infinity }) : { set: [], net: 0, method: "-" };
  const selectedMartQueries = new Map(), martReadCpu = new Map();
  for (const m of martSel.set) for (const qid of m.queries || []) if (!selectedMartQueries.has(qid)) {
    selectedMartQueries.set(qid, m.id);
    const src = queries.get(qid);
    if (src) martReadCpu.set(qid, (src.cpuSecPerExec ?? DEFAULT_CPU_SEC[classifyQuery(src).kind] ?? 0.01) * 0.05); // Mart参照時の計算費用（事前集計済み）
  }
  if (has("mart")) { loads.mart.storageGB = martSel.set.reduce((s, m) => s + (m.storageGB || 0), 0); loads.mart.cpuSecPerDay += martSel.set.reduce((s, m) => s + (m.refreshCpuPerDay || 0), 0); }

  /* クエリ実行先の決定 */
  const liveBefore = blankLoad(), queryPlans = [], cachedTables = new Set();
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
    else if (ANALYTICS_KINDS.has(kind)) dest = selectedMartQueries.has(q.id) ? "mart" : analyticsDest;
    else if (kind === "simple_read") {
      if (opts.useCache && exec >= 1000) dest = "cache";
      else if (canReplicate) dest = "replica";
    }
    const issue = queryDestinationIssue(q, kind, dest, context);
    if (issue) {
      warnings.push(`${q.id}: ${issue.reason}のため ${COMPONENTS[dest]} へ分離しない`);
      reasons.push(`${issue.reason}のため Live DB に残す`);
      dest = "live";
      confirmed = !["unknown_freshness", "unknown_consistency"].includes(issue.code);
      freshnessFailed = issue.code === "freshness";
    } else if (dest === "mart") {
      reasons.push(`Data Mart ${selectedMartQueries.get(q.id)} で事前集計済み結果を参照する`);
    } else if (dest !== "live") {
      reasons.push(`${COMPONENTS[dest]} へ処理を分離する`);
    }
    const effDest = dest; // Cache は構成候補とは独立したオプションとして loads に追加される
    const effCpuPer = effDest === "mart" && martReadCpu.has(q.id) ? martReadCpu.get(q.id) * f.cpu : cpuPer;
    const hit = effDest === "cache" ? f.cacheHit : 0;
    const addTo = (c, scale) => { const L = loads[c] || (loads[c] = blankLoad()); L.queriesPerDay += exec * scale; L.cpuSecPerDay += exec * effCpuPer * scale; L.readGBPerDay += exec * readGBPer * scale; L.writeGBPerDay += exec * writeGBPer * scale; L.scanGBPerDay += effDest === "mart" ? 0 : exec * readGBPer * scale; };
    if (effDest === "cache") {
      addTo("cache", hit); addTo("live", 1 - hit);
      if (hit > 0) for (const table of q.tables) cachedTables.add(table);
    }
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
  if (cachedTables.size) {
    const cacheableGB = [...cachedTables].reduce((sum, table) => sum + context.placements.get(table).liveGB, 0);
    loads.cache.storageGB = Math.max(0.1, cacheableGB * 0.02);
  }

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

  /* 鮮度達成率: 鮮度要求が判明している分析系クエリのうち、要求を満たす実行先に置けた割合。
     鮮度未達で Live に戻したものは未達として数え、要求 UNKNOWN のものは分母に入れない */
  const freshTargets = queryPlans.filter((pl) => ANALYTICS_KINDS.has(pl.kind) && Number.isFinite(queries.get(pl.id).freshnessSec));
  const freshOk = freshTargets.filter((pl) => !pl.freshnessFailed).length; // Live 実行も鮮度は満たす。未達は鮮度超過で分離できなかったもの
  const candidate = {
    archId, name: arch.name, components: compList, placements, queryPlans, loads,
    liveBefore, liveAfter: loads.live, syncGBPerDay, syncCpuOnLivePerDay: syncCpuOnLive,
    cacheDelaySec: opts.useCache ? context.cacheDelay : null,
    sync: sync ? { ...sync, delaySec: syncDelay, monthlyCost: syncCostPerMonth(sync, syncGBPerDay, prices) } : null, syncReason,
    marts: { selected: martSel.set.map((m) => m.id), rejected: martEvals.filter((m) => !martSel.set.includes(m)).map((m) => m.id), evaluations: martEvals, method: martSel.method, netCpuSecPerDay: martSel.net },
    costs, warnings,
    freshnessAchievement: freshTargets.length ? freshOk / freshTargets.length : 1,
    liveRetentionDays, pricesNote: prices.currencyNote,
  };
  violations.push(...validateCandidate(profile, candidate, opts));
  return { ...candidate, feasible: violations.length === 0, violations };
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
      freshnessSec: c === "live" ? 0 : c === "cache" ? evaluation.cacheDelaySec : (evaluation.sync?.delaySec ?? null),
      persistence: c === "cache" ? "揮発（正本は Live DB）" : "永続",
      distribution: mcArch ? { costP90: mcArch.cost.p90, liveCpuP90: mcArch.liveCpu.p90, storageP90: mcArch.storage.p90 } : null,
      assumptions: [evaluation.pricesNote, "クエリあたりCPU係数は仮定または実測値（プロファイル参照）"],
      unknowns: collectUnknowns(profile),
    };
  });
}

function exportWorkloadProfile(profile, evaluation, component) {
  if (!evaluation.feasible || !evaluation.components.includes(component)) {
    throw new Error("適合構成で使うコンポーネントを指定してください。");
  }
  const load = evaluation.loads[component];
  const role = COMPONENTS[component];
  return {
    schema_version: WORKLOAD_PROFILE_VERSION,
    source: "data-architecture",
    name: `${profile.name ?? "データ配置"} / ${role}`,
    estimate_status: "analysis_only",
    runtime: null, avgRps: null, peakRps: null, monthlyRequests: null,
    monthlyOperations: load.queriesPerDay * DAYS_PER_MONTH, hoursPerMonth: DAYS_PER_MONTH * 24,
    cpuSecondsPerRequest: null, elapsedSecondsPerRequest: null, memory: null,
    db: { mode: "unknown" }, storageGB: load.storageGB, egressGBPerMonth: null, trials: [],
    dataPlacement: {
      architecture: evaluation.archId, component, role, ...load,
      sync: component === "live" && evaluation.sync ? {
        intervalSec: evaluation.sync.intervalSec, delaySec: evaluation.sync.delaySec,
        liveCpuSecPerDay: evaluation.syncCpuOnLivePerDay, networkGBPerDay: evaluation.syncGBPerDay,
      } : null,
    },
    assumptions: [...new Set([...(profile.assumptions || []), evaluation.pricesNote,
      "月間処理イベント数は SQL 実行回数の日次推定を30日換算した値"])],
    unknowns: [...new Set([...collectUnknowns(profile), "ピーク時のCPU・メモリ需要、DBと実行基盤の仕様が未確認"])],
  };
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
function recommend(results) {
  const eligible = results.filter(r => r.feasible);
  return eligible.reduce((best, result) =>
    !best || result.costs.totalMonthly < best.costs.totalMonthly ? result : best, null);
}

/* 選定マップ用: セルごとのプロファイル変形を受け取り最安適合構成を返す */
function evaluateCell(profile, opts = {}) {
  const results = ARCHITECTURES.map(a => evaluate(profile, a.id, opts));
  const best = recommend(results);
  return best ? { archId: best.archId, label: best.archId, cost: best.costs.totalMonthly, results }
    : { archId: null, label: "適合なし", cost: null, results };
}

const api = { PRICE_FIELDS, COMPONENTS, ARCHITECTURES, SYNC_OPTIONS, RETENTION_CANDIDATES, mulberry32, triangularFromU, percentiles,
  parseProfile, validateProfile, collectUnknowns, classifyDataset, classifyQuery, freshnessDelaySec, chooseSync, syncCostPerMonth,
  hotColdVolume, volumeGB, aggregateVolumeGB, martBreakEven, selectMarts, evaluate, validateCandidate, retentionComparison, generateFactors, monteCarlo,
  splitWorkloads, exportWorkloadProfile, rankPurposes, recommend, evaluateCell, dist };
if (typeof module === "object" && module.exports) module.exports = api;
else ((globalThis.Kakudo ??= {}).dataArchitecture ??= {}).engine = api;
})();
