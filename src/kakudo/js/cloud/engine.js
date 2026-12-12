"use strict";
const workloadEvidence = typeof module === "object" && module.exports ? require("../workload/evidence.js") : globalThis.Kakudo.workload.evidence;
const arrivalEvidence = typeof module === "object" && module.exports ? require("../workload/arrival-intervals.js") : globalThis.Kakudo.workload.arrivalIntervals;
const { erf, normalCdf, makeNormal: makeGauss } = typeof module === "object" && module.exports ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability;
/* クラウド構成サイジングエンジン（合成データ対応）。ブラウザと Node の両方で動く。
   候補集合は catalog.json の有限集合のみ。大域的最適解は主張しない。 */
function mulberry32(seed) { let a = (seed >>> 0) || 1; return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function triangularFromU(d, u) { if (typeof d === "number") return d; const { low, base, high } = d; if (low === high) return low; const split = (base - low) / (high - low); return u < split ? low + (high - low) * Math.sqrt(u * split) : high - (high - low) * Math.sqrt((1 - u) * (1 - split)); }
function distBase(d) { return typeof d === "number" ? d : d.base; }
const GB_IN_GIB = 1e9 / 2 ** 30;
function gbToGib(gb) { return gb * GB_IN_GIB; }
function gibToGb(gib) { return gib / GB_IN_GIB; }

/* 試行生成。相関はガウス・コピュラで保持する。profile.trials があれば相関を保ったままそのまま使う。 */
function generateTrials(profile, n = 10000, seed = 42) {
  const { db } = profile;
  const dbDemandUnknown = db?.qpsAtPeak === null || (db?.mode === "unknown" && db.qpsAtPeak === undefined);
  const peakDbQps = db?.qpsAtPeak ?? 0;
  if (Array.isArray(profile.trials) && profile.trials.length) {
    return profile.trials.map(t => ({
      ...t, memFixedGB: t.memFixedGB ?? profile.memory?.baseGB ?? 0,
      memConcurrentGB: t.memConcurrentGB ?? t.memoryGB ?? 0,
      peakRps: t.peakRps === undefined ? profile.peakRps : t.peakRps,
      dbQps: dbDemandUnknown ? null : (t.dbQps === undefined ? peakDbQps : t.dbQps),
      elapsedSec: t.elapsedSec ?? distBase(profile.elapsedSecondsPerRequest ?? 0),
      cpuSec: t.cpuSec ?? distBase(profile.cpuSecondsPerRequest ?? 0),
      memPerInvocationGB: t.memPerInvocationGB ?? profile.memory?.perConcurrentGB ?? 0,
      ...(dbDemandUnknown && t.independent ? { independent: { ...t.independent, dbQps: null } } : {}),
    }));
  }
  const rng = mulberry32(seed); const gauss = makeGauss(rng);
  const rho = Math.max(-0.95, Math.min(0.95, profile.correlation ?? 0));
  const cpuBase = distBase(profile.cpuSecondsPerRequest), elBase = distBase(profile.elapsedSecondsPerRequest ?? cpuBase);
  const mem = profile.memory || {};
  const trials = [];
  for (let i = 0; i < n; i++) {
    const z1 = gauss(); const z2 = rho * z1 + Math.sqrt(1 - rho * rho) * gauss();
    const cpuSec = triangularFromU(profile.cpuSecondsPerRequest, normalCdf(z1));
    const elapsed = triangularFromU(profile.elapsedSecondsPerRequest ?? profile.cpuSecondsPerRequest, normalCdf(z2));
    const concurrency = profile.peakRps * elapsed;
    trials.push({
      cpuVcpu: profile.peakRps * cpuSec, peakRps: profile.peakRps,
      memFixedGB: (mem.baseGB || 0) + (mem.alreadyIncludesOverhead ? 0 : (mem.overheadGB || 0)),
      memConcurrentGB: concurrency * (mem.perConcurrentGB || 0),
      dbQps: dbDemandUnknown ? null : peakDbQps * (cpuBase ? cpuSec / cpuBase : 1),
      elapsedSec: elapsed, cpuSec, memPerInvocationGB: mem.perConcurrentGB || 0,
    });
  }
  return trials;
}

/* 必要vCPU = D / (U × S)。D はピーク時の vCPU 需要（peakRps × CPU秒/req）。 */
function trialMedian(trials, value) {
  const sorted = trials.map(value).sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2;
}
function requiredVcpu(profile, { targetCpuUtilization = 0.7, perfFactor = 1 } = {}) {
  const demand = profile.trials?.length ? trialMedian(profile.trials, t => t.cpuVcpu) : profile.peakRps * distBase(profile.cpuSecondsPerRequest);
  return { demandVcpu: demand, requiredVcpu: demand / (targetCpuUtilization * (perfFactor || 1)), perfAssumedEqual: !perfFactor || perfFactor === 1 };
}
function pointMemoryGB(profile) {
  if (profile.trials?.length) return trialMedian(generateTrials(profile), t => t.memFixedGB + t.memConcurrentGB);
  const mem = profile.memory || {};
  const concurrency = profile.peakRps * distBase(profile.elapsedSecondsPerRequest ?? profile.cpuSecondsPerRequest);
  return (mem.baseGB || 0) + (mem.alreadyIncludesOverhead ? 0 : (mem.overheadGB || 0)) + concurrency * (mem.perConcurrentGB || 0);
}

const SEVERITY = { FIT: 0, CONDITIONAL: 1, UNKNOWN: 2, NOT_FIT: 3 };
const known = (value) => Number.isFinite(value) && value >= 0;
const validFunctionLimits = (limits) => Number.isSafeInteger(limits?.maxConcurrentExecutions) &&
  limits.maxConcurrentExecutions >= 0 && known(limits.maxRequestsPerSecond);
const medianDbQps = (trials) => trials.every(({ dbQps }) => known(dbQps)) ? trialMedian(trials, ({ dbQps }) => dbQps) : null;
const databaseMode = (profile) => profile.db?.mode ?? (profile.db ? (profile.db.engine === "sqlite" ? "embedded" : "managed") : "none");
const IO_UNITS_PER_MIB = 256; // 1 MiB = 256 I/O × 4 KiB

function estimateSqliteIo(qpsAtPeak, requiredIops) {
  if (!known(qpsAtPeak) || qpsAtPeak === 0 || !known(requiredIops) || requiredIops === 0) return {};
  return {
    capacityBasis: "disk-io-estimate",
    ioUnitsPerStatement: requiredIops / qpsAtPeak,
    requiredMiBPerSecond: requiredIops / IO_UNITS_PER_MIB,
  };
}

function databaseFitness(entry, profile, embedded = false) {
  const db = profile.db ?? {};
  const disk = embedded ? entry.embeddedStorage : null;
  const diskIops = disk ? Math.min(disk.instanceIops, disk.volumeIops) : null;
  const diskMiBPerSecond = disk ? Math.min(disk.instanceMiBPerSecond, disk.volumeMiBPerSecond) : null;
  const hasIoModel = disk && known(db.ioUnitsPerStatement) && db.ioUnitsPerStatement > 0;
  const estimateOnly = hasIoModel && db.capacityBasis === "disk-io-estimate";
  const projected = hasIoModel && (estimateOnly || known(db.referenceQps));
  const diskQps = projected ? Math.min(diskIops, diskMiBPerSecond * IO_UNITS_PER_MIB) / db.ioUnitsPerStatement : null;
  const maxQps = embedded ? (projected ? (estimateOnly ? diskQps : Math.min(db.referenceQps, diskQps)) : entry.localDbQps) : entry.maxQps;
  const exceeded = [];
  const missing = [];
  if (!embedded) {
    if (!db.engine || !entry.engine) missing.push("DBエンジン");
    else if (db.engine !== entry.engine) exceeded.push(`DBエンジン不一致 ${entry.engine} / ${db.engine}`);
  }
  let capacityGB = entry.storageGB;
  if (disk) capacityGB = gibToGb(disk.capacityGiB);
  // 旧形式では、組み込みDBの性能値が併記された構成の storageGB をDB容量として扱う。
  else if (embedded && !known(entry.localDbQps) && !known(entry.localIops)) capacityGB = null;
  const checks = [
    [db.dataGB, capacityGB, "DB容量"],
    [db.qpsAtPeak, maxQps, "ピークDB QPS"],
    [db.requiredIops, disk ? diskIops : embedded ? entry.localIops : entry.iops, "DB IOPS"],
  ];
  if (disk || db.requiredMiBPerSecond != null && embedded) checks.push([db.requiredMiBPerSecond, diskMiBPerSecond, "DB転送量 (MiB/s)"]);
  if (!embedded) checks.push([db.connections, entry.maxConnections, "DB接続数"]);
  for (const [demand, capacity, label] of checks) {
    if (!known(demand) || !known(capacity)) missing.push(label);
    else if (demand > capacity) exceeded.push(`${label}の需要 ${demand} が容量 ${capacity} を超過`);
  }
  if (!db.complexity || db.complexity === "unknown") missing.push("DBクエリの特性");
  const status = exceeded.length ? "NOT_FIT" : missing.length ? "UNKNOWN" : projected ? "CONDITIONAL" : "FIT";
  const reasons = [...exceeded];
  if (disk) reasons.push(`${disk.label}の構成上限は ${diskIops} IOPS、${diskMiBPerSecond.toFixed(2)} MiB/s`);
  if (projected) {
    const basis = estimateOnly ? "4 KiB換算のI/O仮定とストレージ公開仕様" : "ローカル同一処理の計測とストレージ上限";
    reasons.push(`SQLiteは ${maxQps.toFixed(2)} QPSまでを暫定評価（${basis}）`);
  }
  return { status, reasons, unknowns: missing.map((label) => `${label}の需要または容量が未確認`), maxQps };
}

function judgeFitness(entry, profile, opts = {}) {
  const reasons = [], unknowns = [];
  let status = "FIT";
  const bump = (s, msg, unknown) => { if (SEVERITY[s] > SEVERITY[status]) status = s; (unknown ? unknowns : reasons).push(msg); };
  if (opts.region && entry.region && entry.region !== opts.region) bump("NOT_FIT", `リージョン不一致: ${entry.region} ≠ ${opts.region}`);
  if (profile.needsGpu) bump("NOT_FIT", "GPUが必要だがカタログSKUにGPUなし（対象外）");
  if (profile.needsResident && entry.resident === false) bump("NOT_FIT", "常駐プロセスが必要だが非対応");
  if (profile.needsPersistentLocalStorage && entry.persistentLocal === false) bump("NOT_FIT", "ローカル永続ストレージが必要だが非対応");
  if (entry.maxExecutionSec != null && (profile.longestExecutionSec ?? distBase(profile.elapsedSecondsPerRequest ?? 0)) > entry.maxExecutionSec) bump("NOT_FIT", `最大実行時間 ${entry.maxExecutionSec}s を超過`);
  if (entry.kind === "db") {
    const db = databaseFitness(entry, profile);
    for (const reason of db.reasons) bump("NOT_FIT", reason);
    for (const unknown of db.unknowns) bump("UNKNOWN", unknown, true);
  }
  if ((entry.kind === "container" || entry.kind === "k8s") && profile.containerized === false) bump("CONDITIONAL", "コンテナ化が必要（未対応なら改修が条件）");
  if (entry.kind === "function" && profile.scheduledBatch) bump("CONDITIONAL", "定期バッチはスケジューラ連携が条件");
  if (!profile.runtime) bump("UNKNOWN", "ランタイム未確認", true);
  if (profile.estimate_status === "partial") bump("UNKNOWN", "未解析の処理を含むため、構成全体の評価は保留", true);
  if (entry.perfFactor == null && entry.kind !== "db") bump("CONDITIONAL", "SKU性能係数不明のため同等性能の仮定");
  return { status, reasons, unknowns };
}

function effectiveVcpu(entry) { return Math.min(entry.vcpu || 0, entry.vcpuSustained ?? Infinity) * (entry.perfFactor ?? 1); }
function formatVcpu(value) { return value > 0 && value < 0.01 ? value.toPrecision(2) : value.toFixed(2); }

const DEFAULT_VM_OS_MEMORY_GB = 0.5;
const DEFAULT_NODE_RESERVE = 0.15;

function usableMemoryGiB(entry, opts) {
  const nominalGiB = entry.memoryGB || 0;
  if (entry.kind === "k8s") return Math.max(0, nominalGiB * (1 - (opts.nodeReserve ?? DEFAULT_NODE_RESERVE)));
  if (entry.kind === "vm" || entry.kind === "webapp") {
    const reservedGB = opts.vmOsMemoryGB ?? DEFAULT_VM_OS_MEMORY_GB;
    if (!known(reservedGB)) throw new RangeError("VM・WebアプリのOS予約は0以上の数値で指定してください。");
    return Math.max(0, nominalGiB - gbToGib(reservedGB));
  }
  return nominalGiB;
}

function tracePeakConcurrency(trace) {
  const summary = arrivalEvidence?.summarizeIntervals(trace?.intervals_ms, trace?.processing_ms, trace?.route_ids);
  const recordedLoad = summary?.measuredRps * (summary?.meanProcessingMs / 1000);
  if (!Number.isFinite(recordedLoad) || recordedLoad <= 0) return null;
  const arrivals = [], durations = [];
  let arrival = 0;
  for (let i = 0; i < trace.intervals_ms.length; i++) {
    arrival += trace.intervals_ms[i];
    if (trace.processing_ms[i] > 0) {
      arrivals.push(arrival);
      durations.push(trace.processing_ms[i]);
    }
  }
  return (load) => {
    if (load === 0) return 0;
    const factor = load / recordedLoad;
    const finishes = Float64Array.from(arrivals, (start, i) => start + durations[i] * factor).sort();
    let completed = 0, peak = 0;
    for (let i = 0; i < arrivals.length; i++) {
      while (finishes[completed] <= arrivals[i]) completed++;
      peak = Math.max(peak, i + 1 - completed);
    }
    // A finite trace can contain fewer arrivals than the sustained load implies.
    return Math.max(peak, Math.ceil(load));
  };
}

function functionTrafficDemand(trials, trace) {
  const knownTraffic = trials.length > 0 && trials.every(({ peakRps, elapsedSec }) =>
    known(peakRps) && known(elapsedSec) && (peakRps === 0 || elapsedSec > 0) && Number.isFinite(peakRps * elapsedSec));
  if (!knownTraffic) return { peakConcurrency: null, peakRps: null, traced: false };
  const peakRps = trials.reduce((maximum, trial) => Math.max(maximum, trial.peakRps), 0);
  const loads = trials.map(trial => trial.peakRps * trial.elapsedSec);
  const maxLoad = loads.reduce((maximum, load) => Math.max(maximum, load), 0);
  const peakAt = tracePeakConcurrency(trace);
  if (!peakAt) return { peakConcurrency: Math.ceil(maxLoad), peakRps, traced: false, loadLimit: limit => limit };

  const sorted = [...new Set(loads)].sort((a, b) => a - b);
  const peaks = new Map([[maxLoad, peakAt(maxLoad)]]), limits = new Map();
  const peakConcurrency = peaks.get(maxLoad);
  function loadLimit(limit) {
    if (peakConcurrency <= limit) return maxLoad;
    if (limits.has(limit)) return limits.get(limit);
    // Stretching all service times relative to the gaps can only increase overlap.
    let low = 0, high = sorted.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1, load = sorted[mid];
      if (!peaks.has(load)) peaks.set(load, peakAt(load));
      if (peaks.get(load) <= limit) low = mid + 1;
      else high = mid;
    }
    const bound = sorted[low - 1] ?? -Infinity;
    limits.set(limit, bound);
    return bound;
  }
  return { peakConcurrency, peakRps, traced: true, loadLimit };
}

/* 需要充足率: 全リソースを同時に満たした試行の割合。SLA・可用性とは別物。 */
function satisfaction(trials, entry, replicas, opts = {}) {
  const { targetCpuUtilization = 0.7, database } = opts;
  let ok = 0, cpuOk = 0, memOk = 0, computeOk = 0, dbOk = 0, invocationOk = 0;
  const cpuCap = effectiveVcpu(entry) * replicas * targetCpuUtilization;
  const memCapGib = usableMemoryGiB(entry, opts) * replicas;
  const dbEvaluated = database?.status === "FIT" || database?.status === "CONDITIONAL";
  const isFunction = entry.kind === "function";
  const limits = entry.functionLimits;
  const traffic = isFunction ? opts.functionTraffic ?? functionTrafficDemand(trials) : null;
  const capacityKnown = traffic?.loadLimit && validFunctionLimits(limits);
  const loadLimit = capacityKnown ? traffic.loadLimit(limits.maxConcurrentExecutions) : null;
  for (const t of trials) {
    let c, m, invocation = true;
    if (isFunction) {
      c = t.cpuSec <= (entry.vcpu || 0) * Math.max(t.elapsedSec, 1e-9) && t.elapsedSec <= (entry.maxExecutionSec ?? Infinity);
      m = t.memPerInvocationGB <= (entry.memoryGB || 0);
      invocation = capacityKnown && t.peakRps * t.elapsedSec <= loadLimit && t.peakRps <= limits.maxRequestsPerSecond;
    } else {
      c = t.cpuVcpu <= cpuCap;
      m = memCapGib > 0 && gbToGib(t.memFixedGB + t.memConcurrentGB) <= memCapGib;
    }
    const db = !database || database.status === "NONE" || (dbEvaluated && known(t.dbQps) && t.dbQps <= database.maxQps);
    if (c) cpuOk++; if (m) memOk++; if (db) dbOk++;
    if (c && m) computeOk++;
    if (invocation) invocationOk++;
    if (c && m && db && invocation) ok++;
  }
  const n = trials.length || 1;
  return { rate: database?.status === "UNKNOWN" || (isFunction && !capacityKnown) ? null : ok / n, computeRate: computeOk / n,
    cpuRate: cpuOk / n, memoryRate: memOk / n, dbRate: dbEvaluated ? dbOk / n : null, trials: trials.length,
    ...(isFunction ? { invocationRate: capacityKnown ? invocationOk / n : null,
      peakConcurrency: traffic.peakConcurrency, peakRps: traffic.peakRps, concurrencyFromTrace: traffic.traced } : {}) };
}

function priceState(p) { if (!p || p.status === "unknown" || p.amount == null) return "unknown"; return p.status || "manual"; }
/* 月額費用。価格不明は 0 とみなさず null（未算出）にする。CPU処理時間と課金対象の経過時間を分ける。 */
function computeCost(entry, profile, replicas, catalog) {
  const items = {};
  const hours = profile.hoursPerMonth || 730;
  const st = priceState(entry.price);
  if (st === "unknown") items.compute = null;
  else if (entry.kind === "function") {
    const elapsed = distBase(profile.elapsedSecondsPerRequest ?? profile.cpuSecondsPerRequest); // 課金は経過時間
    items.compute = profile.monthlyRequests * (elapsed * entry.memoryGB * entry.price.amount + 0.20 / 1e6);
  } else items.compute = entry.price.amount * hours * replicas;
  return items;
}
function sharedCostItems(profile, catalog, dbEntry, ingress) {
  const sc = catalog.sharedCosts || {};
  const items = {};
  const put = (key, price, qty) => { items[key] = priceState(price) === "unknown" ? null : price.amount * qty; };
  if (dbEntry) items.database = priceState(dbEntry.price) === "unknown" ? null : dbEntry.price.amount * (profile.hoursPerMonth || 730);
  put("egress", sc.egressPerGB, profile.egressGBPerMonth || 0); // インターネット向けのみ。サービス間通信は無料として区別
  if (ingress === "load-balancer" || ingress === "both") put("loadBalancer", sc.loadBalancerMonthly, 1);
  if (profile.monthlyRequests > 0 && (ingress === "api-gateway" || ingress === "both")) {
    put("apiGateway", sc.apiGatewayPerMillion, profile.monthlyRequests / 1e6);
  }
  return items;
}
function storageCost(profile, catalog, provider) {
  const e = catalog.entries.find(x => x.kind === "storage" && x.provider === provider);
  if (!e || priceState(e.price) === "unknown") return null;
  const months = Math.max(1, profile.retentionMonths || 1);
  void months; // 保有量は storageGB を現在保有量として月額化（増加分は別途注記）
  return e.price.amount * (profile.storageGB || 0);
}


/* --- 可用性・災害対策（DR）・Kubernetes・価格表 --- */
/* 単体可用性は種類別の仮定値。並列化で 1-(1-a)^n、ただしAZ共通障害の上限を DR レベルで変える。
   これは需要充足率とは別の、構成上の可用性概算であり実SLAの保証ではない。 */
const UNIT_AVAILABILITY = { function: 0.9995, container: 0.999, webapp: 0.999, vm: 0.995, k8s: 0.999 };
const DR_LEVELS = {
  single:     { label: "単一AZ", azCap: 0.999,  minReplicas: 1, computeFactor: 1,   dbFactor: 1,   rto: "数時間〜（再構築）", rpo: "バックアップ時点" },
  multiaz:    { label: "マルチAZ", azCap: 0.9999, minReplicas: 2, computeFactor: 1,   dbFactor: 2,   rto: "数分（自動フェイルオーバー想定）", rpo: "ほぼ0（同期レプリカ想定）" },
  multiregion:{ label: "マルチリージョン（待機系）", azCap: 0.99995, minReplicas: 2, computeFactor: 1.3, dbFactor: 2.5, rto: "数十分（切替手順想定）", rpo: "数分（非同期レプリカ想定）" },
};
function availabilityOf(entry, replicas, dr = "single") {
  const level = DR_LEVELS[dr] || DR_LEVELS.single;
  const a = UNIT_AVAILABILITY[entry.kind] ?? 0.999;
  const n = entry.kind === "function" ? 3 : Math.max(1, replicas); // 関数はマネージド冗長を3相当と仮定
  const parallel = 1 - (1 - a) ** n;
  const availability = Math.min(parallel, level.azCap);
  return { availability, downtimeMinPerMonth: (1 - availability) * 43800, drLabel: level.label, rto: level.rto, rpo: level.rpo };
}
function replicasForAvailability(entry, target, dr = "single", maxReplicas = 10) {
  for (let n = 1; n <= maxReplicas; n++) if (availabilityOf(entry, n, dr).availability >= target) return n;
  return null; // 上限台数でも目標に届かない
}
/* Kubernetes: ノードのシステム予約15%を差し引き、CPU/メモリの大きい方でノード数を決める（簡易ビンパッキング）。 */
function k8sNodes(entry, profile, opts = {}) {
  const reserve = opts.nodeReserve ?? DEFAULT_NODE_RESERVE;
  const U = opts.targetCpuUtilization ?? 0.7;
  const reqCpu = requiredVcpu(profile, { targetCpuUtilization: U, perfFactor: entry.perfFactor ?? 1 }).requiredVcpu;
  const reqMemGib = gbToGib(pointMemoryGB(profile));
  const usableCpu = effectiveVcpu(entry) * (1 - reserve);
  const usableMem = usableMemoryGiB(entry, opts);
  const minNodes = (DR_LEVELS[opts.dr] || DR_LEVELS.single).minReplicas >= 2 ? 3 : 2; // HAは3ノード以上を仮定
  const nodes = Math.max(minNodes, Math.ceil(Math.max(reqCpu / usableCpu, reqMemGib / usableMem)));
  return { nodes, reqCpu: +reqCpu.toFixed(2), reqMemGib: +reqMemGib.toFixed(2), usableCpuPerNode: +usableCpu.toFixed(2), usableMemPerNode: +usableMem.toFixed(2), reserve };
}
/* 公式価格と構成別の永続ディスク性能をカタログに反映する。 */
function applyPriceTable(catalog, table) {
  const next = JSON.parse(JSON.stringify(catalog));
  let applied = 0, storageApplied = 0, functionLimitsApplied = 0; const unmatched = [];
  for (const row of table.entries || []) {
    const e = next.entries.find(x => x.provider === row.provider && x.service === row.service && x.sku === row.sku && (!row.region || x.region === row.region));
    if (!e) { unmatched.push(`${row.provider}/${row.service}/${row.sku}`); continue; }
    if (Object.hasOwn(row, "amount")) {
      e.price = { amount: row.amount, unit: row.unit || e.price?.unit, status: "official-import", source: row.source || "price-table", checkedOn: row.checkedOn || null };
      applied++;
    }
    if (row.embeddedStorage != null) {
      const disk = row.embeddedStorage;
      const fields = ["capacityGiB", "instanceIops", "volumeIops", "instanceMiBPerSecond", "volumeMiBPerSecond"];
      if (!e.persistentLocal || !row.region || typeof disk.label !== "string" || !disk.label.trim() ||
        fields.some(key => !known(disk[key]) || disk[key] === 0) ||
        (disk.monthlyAmount != null && !known(disk.monthlyAmount))) {
        throw new Error(`${row.sku} のストレージ性能または費用を確認してください。`);
      }
      e.embeddedStorage = { ...disk };
      storageApplied++;
    }
    if (row.functionLimits != null) {
      if (e.kind !== "function" || !row.region || !validFunctionLimits(row.functionLimits)) {
        throw new Error(`${row.sku} のリージョン、同時実行枠とピーク処理上限を確認してください。`);
      }
      e.functionLimits = { ...row.functionLimits };
      functionLimitsApplied++;
    }
  }
  for (const [k, v] of Object.entries(table.sharedCosts || {})) if (next.sharedCosts?.[k]) { next.sharedCosts[k] = { ...next.sharedCosts[k], amount: v.amount, status: "official-import", source: v.source || "price-table", checkedOn: v.checkedOn || null }; applied++; }
  return { catalog: next, applied, storageApplied, functionLimitsApplied, unmatched };
}

function evaluateCandidates(profile, catalog, opts = {}) {
  const partialDbDemand = databaseMode(profile) !== "none" && workloadEvidence?.hasPartialDbDemand(profile);
  if (partialDbDemand) {
    profile = { ...profile, db: { ...profile.db, qpsAtPeak: null } };
  }
  const imported = workloadEvidence && (opts.profileImported || profile.schema_version === workloadEvidence.VERSION || profile.source === "workload-analysis");
  const profileReview = imported ? workloadEvidence.read(profile) : null;
  if (partialDbDemand) profileReview?.pending.push("ピークDB QPSは確認できた発行分だけです。全処理のSQL発行回数を確認してください。");
  else if (profile.db?.qpsCoverage === "assumed") {
    profileReview?.conditions.push("ピークDB QPSに、未確認のSQL発行回数の仮定を含めています。");
  }
  const missingDemand = [];
  if (profileReview && profile.estimate_status !== "analysis_only" && !(opts.trials?.length || profile.trials?.length)) {
    const cpu = profile.cpuSecondsPerRequest;
    if (!(known(cpu) || cpu && [cpu.low, cpu.base, cpu.high].every(known) && cpu.low <= cpu.base && cpu.base <= cpu.high)) {
      missingDemand.push("CPU処理時間が未確認です。");
    }
    if (!known(profile.peakRps)) missingDemand.push("ピーク負荷が未確認です。");
    if (!known(profile.memory?.baseGB) || !known(profile.memory?.perConcurrentGB)) {
      profileReview.conditions.push("基礎メモリまたは同時処理あたりのメモリ需要が未確認です。");
    }
  }
  if (opts.profileAdjusted && profileReview) profileReview.conditions.push("入力プロファイルの需要に画面で指定した倍率を適用しています。");
  if (profile.estimate_status === "analysis_only" || missingDemand.length) {
    profileReview?.pending.push(...missingDemand);
    return { candidates: [], trials: 0, requiredVcpu: null, evaluatedScope: "需要が未確認のため構成の評価を保留", profileReview };
  }
  const trials = opts.trials ? opts.trials.map(t => t.peakRps === undefined ? { ...t, peakRps: profile.peakRps } : t) :
    generateTrials(profile, opts.trialCount || 10000, opts.seed || 42);
  const demand = opts.trials?.length ? { ...profile, trials } : profile;
  if (opts.trials?.length && known(demand.db?.qpsAtPeak)) {
    demand.db = { ...demand.db, qpsAtPeak: medianDbQps(trials) };
  }
  const U = opts.targetCpuUtilization ?? 0.7;
  const req = requiredVcpu(demand, { targetCpuUtilization: U, perfFactor: 1 });
  const memPoint = pointMemoryGB(demand);
  const out = [];
  const dbMode = databaseMode(profile);
  let functionTraffic;
  for (const entry of catalog.entries.filter(e => ["vm", "container", "function", "webapp", "k8s"].includes(e.kind))) {
    if (opts.provider && entry.provider !== opts.provider) continue;
    if (opts.services && !opts.services.includes(entry.service)) continue; // 使うサービスの切替
    const drLevel = DR_LEVELS[opts.dr] || DR_LEVELS.single;
    const fitness = judgeFitness(entry, profile, opts);
    if (profileReview?.pending.length && fitness.status !== "NOT_FIT") fitness.status = "UNKNOWN";
    else if (profileReview?.conditions.length && fitness.status === "FIT") fitness.status = "CONDITIONAL";
    const isFn = entry.kind === "function";
    if (isFn) functionTraffic ??= functionTrafficDemand(trials, profile.simulation?.arrival_intervals);
    const usableGiB = usableMemoryGiB(entry, opts);
    let repList; let k8s = null;
    if (entry.kind === "k8s") { k8s = k8sNodes(entry, demand, opts); repList = [k8s.nodes, k8s.nodes + 1].filter(r => r <= (entry.maxReplicas || 10) + 5); }
    else if (isFn) repList = [1];
    else {
      const byCpu = effectiveVcpu(entry) ? req.requiredVcpu / effectiveVcpu(entry) : Infinity;
      const byMem = usableGiB > 0 ? gbToGib(memPoint) / usableGiB : Infinity;
      const availNeed = opts.availabilityTarget ? (replicasForAvailability(entry, opts.availabilityTarget, opts.dr || "single", entry.maxReplicas || 10) ?? Infinity) : 1;
      const start = Math.max(entry.minReplicas || 1, drLevel.minReplicas, availNeed === Infinity ? (entry.maxReplicas || 1) : availNeed, Math.ceil(Math.min(Math.max(byCpu, byMem), entry.maxReplicas || 1)));
      repList = [start, start + 1, start + 2].filter(r => r <= (entry.maxReplicas || 1));
      if (!repList.length) repList = [entry.maxReplicas || 1];
      // SQLiteの単一ノード候補は、代表負荷に足りない場合も充足率を比較できるよう残す。
      if (dbMode === "embedded" && entry.kind === "vm" && drLevel.minReplicas === 1 &&
          (entry.minReplicas ?? 1) === 1 && repList[0] > 1) repList.unshift(1);
    }
    let databaseOptions;
    if (dbMode === "managed") {
      const matching = catalog.entries.filter(e => e.kind === "db" && e.provider === entry.provider)
        .map(e => ({ entry: e, ...databaseFitness(e, demand) }));
      const verified = matching.filter(db => db.status === "FIT");
      databaseOptions = verified.length ? verified : matching.filter(db => db.status === "UNKNOWN");
      if (!databaseOptions.length) databaseOptions = [{ status: "NOT_FIT", reasons: matching.length ?
        matching.flatMap(db => db.reasons) : ["このプロバイダーの外部DBがカタログにありません"], unknowns: [] }];
    } else if (dbMode === "embedded") {
      const local = databaseFitness(entry, demand, true);
      if (entry.persistentLocal === false) {
        local.status = "NOT_FIT";
        local.reasons.push("組み込みDBの永続データを保存できない");
      } else if (entry.persistentLocal !== true) {
        if (local.status !== "NOT_FIT") local.status = "UNKNOWN";
        local.unknowns.push("組み込みDBの永続ストレージ対応が未確認");
      }
      databaseOptions = [local];
    } else {
      databaseOptions = [dbMode === "none" ? { status: "NONE", reasons: [], unknowns: [] } :
        { status: "UNKNOWN", reasons: [], unknowns: ["DBの利用と需要が未確認"] }];
    }
    for (const replicas of repList) for (const db of databaseOptions) {
      const needsDbSync = dbMode === "embedded" && (replicas > 1 || drLevel.minReplicas > 1);
      const database = needsDbSync ? {
        ...db,
        status: db.status === "NOT_FIT" ? "NOT_FIT" : "UNKNOWN",
        unknowns: [...db.unknowns, "組み込みDBの複数ノード間のデータ同期が未確認"],
      } : db;
      const sat = satisfaction(trials, entry, replicas, { ...opts, targetCpuUtilization: U, database, functionTraffic });
      let computeStatus = fitness.status;
      const fitReasons = [...fitness.reasons];
      const fitUnknowns = [...fitness.unknowns];
      if (isFn) {
        if (!validFunctionLimits(entry.functionLimits)) {
          fitUnknowns.push("関数に割り当てる同時実行枠とピーク処理上限が未確認");
        }
        if (sat.peakConcurrency === null) fitUnknowns.push("同時実行需要を確認するためのピークRPSまたは処理時間が未確認");
        if (sat.invocationRate === null && computeStatus !== "NOT_FIT") computeStatus = "UNKNOWN";
        if (sat.invocationRate === 0) {
          computeStatus = "NOT_FIT";
          fitReasons.push("全試行で関数の同時実行枠またはピーク処理上限を超過");
        } else if (sat.invocationRate !== null && !sat.concurrencyFromTrace) {
          if (computeStatus === "FIT") computeStatus = "CONDITIONAL";
          fitUnknowns.push("到着と処理時間の対応が未確認のため、短時間の同時到着は同時実行需要に含めていません");
        }
      }
      const avail = availabilityOf(entry, replicas, opts.dr || "single");
      const items = computeCost(entry, profile, replicas, catalog);
      if (items.compute != null) items.compute *= drLevel.computeFactor; // 待機系などのDR追加分
      let ingress = opts.ingress;
      if (ingress == null || ingress === "auto") {
        const directVm = ingress === "auto" && entry.kind === "vm" && replicas === 1 && drLevel.minReplicas === 1;
        ingress = profile.monthlyRequests > 0 && !directVm ? "both" : "direct";
      }
      Object.assign(items, sharedCostItems(profile, catalog, database.entry, ingress));
      const status = SEVERITY[database.status] > SEVERITY[computeStatus] ? database.status : computeStatus;
      if (items.database != null) items.database *= drLevel.dbFactor; // マルチAZ/リージョンレプリカ分
      const disk = dbMode === "embedded" ? entry.embeddedStorage : null;
      items.storage = disk ? (disk.monthlyAmount == null ? null : disk.monthlyAmount * replicas) : storageCost(profile, catalog, entry.provider);
      const incomplete = Object.values(items).some(v => v === null);
      const total = incomplete ? null : Object.values(items).reduce((a, b) => a + b, 0);
      const resources = [["CPU", sat.cpuRate], ["メモリ", sat.memoryRate], ["DB", sat.dbRate], ["関数の呼び出し枠", sat.invocationRate]];
      const bottleneck = resources.filter(([, rate]) => rate != null).reduce((a, b) => a[1] <= b[1] ? a : b)[0];
      out.push({
        provider: entry.provider, service: entry.service, sku: entry.sku, kind: entry.kind, replicas: isFn ? "auto" : replicas,
        vcpuTotal: isFn ? entry.vcpu : +(effectiveVcpu(entry) * replicas).toFixed(2), memoryGBTotal: isFn ? entry.memoryGB : entry.memoryGB * replicas,
        usableMemoryGiBTotal: usableGiB * replicas,
        fitness: status, fitnessReasons: [...fitReasons, ...database.reasons], unknowns: [...fitUnknowns, ...database.unknowns, ...(profile.unknowns || [])],
        satisfaction: sat, bottleneck,
        dbSku: database.entry?.sku ?? (dbMode === "embedded" ? disk?.label ?? "組み込みDB" : null), dbStatus: database.status,
        availability: avail, meetsAvailability: !opts.availabilityTarget || avail.availability >= opts.availabilityTarget,
        dr: opts.dr || "single", k8s,
        items, incomplete, monthlyCost: total, yearlyCost: total == null ? null : total * 12,
        priceStatus: priceState(entry.price),
        reasons: [`必要vCPU概算 ${formatVcpu(req.requiredVcpu)}（D=${formatVcpu(req.demandVcpu)}, U=${U}）`, `充足率 CPU ${(sat.cpuRate * 100).toFixed(1)}% / メモリ ${(sat.memoryRate * 100).toFixed(1)}%`,
          ...(isFn && sat.peakConcurrency !== null ? [`${sat.concurrencyFromTrace ? "トレースを反映した最大同時実行需要" : "平均同時実行需要の概算"} ${sat.peakConcurrency}、ピーク ${sat.peakRps}件/秒`] : []),
          ...(isFn && validFunctionLimits(entry.functionLimits) ? [`同時実行枠 ${entry.functionLimits.maxConcurrentExecutions}、処理上限 ${entry.functionLimits.maxRequestsPerSecond}件/秒`] : [])],
      });
    }
  }
  return { candidates: out, trials: trials.length, requiredVcpu: req, profileReview,
    evaluatedScope: `${catalog.entries.filter(e => ["vm", "container", "function", "webapp", "k8s"].includes(e.kind)).length} SKU × レプリカ候補（カタログ有限集合）` };
}

function selectable(c) { return ["FIT", "CONDITIONAL"].includes(c.fitness) && !c.incomplete && c.monthlyCost != null && c.satisfaction.rate !== null; }
function selectForTarget(candidates, target, opts = {}) {
  const ok = candidates.filter(c => selectable(c) && c.satisfaction.rate >= target && (!opts.availabilityTarget || c.meetsAvailability));
  return ok.length ? ok.reduce((a, b) => a.monthlyCost < b.monthlyCost ? a : b) : null;
}
function presets(candidates, targets = [0.5, 0.8, 0.9], opts = {}) {
  const labels = ["最小構成", "推奨構成", "余裕構成"];
  return targets.map((t, i) => ({ label: labels[i] || `目標${t}`, target: t, candidate: selectForTarget(candidates, t, opts) }));
}
function assessSizing(profile, catalog, options = {}, { target = 0.8, presetTargets = [0.5, 0.8, 0.9] } = {}) {
  const evaluated = evaluateCandidates(profile, catalog, options);
  const { candidates, profileReview } = evaluated;
  const presetList = presets(candidates, presetTargets, { availabilityTarget: options.availabilityTarget });
  const recommended = selectForTarget(candidates, target, { availabilityTarget: options.availabilityTarget });
  const waiting = profile.estimate_status === "analysis_only" || candidates.some(c => c.fitness === "UNKNOWN" || c.incomplete);
  const ranked = candidates.filter(c => ["FIT", "CONDITIONAL"].includes(c.fitness) && !c.incomplete && c.satisfaction.rate != null)
    .sort((a, b) => (a.monthlyCost ?? Infinity) - (b.monthlyCost ?? Infinity));
  const embeddedDb = databaseMode(profile) === "embedded";
  const dr = DR_LEVELS[options.dr];
  let pendingDr, reference;
  if (!recommended && !profileReview?.pending.length && candidates.length && embeddedDb && dr?.minReplicas > 1) {
    pendingDr = dr.label;
    const singleAz = { ...options, dr: "single" };
    const singleNode = evaluateCandidates(profile, catalog, singleAz).candidates.filter(c => c.replicas === 1);
    reference = selectForTarget(singleNode, target, singleAz);
  }
  return { ...evaluated, presetList, recommended, target, waiting, ranked, embeddedDb, pendingDr, reference };
}

function paretoFront(candidates) {
  const pool = candidates.filter(selectable);
  return pool.filter(c => !pool.some(o => o !== c && o.monthlyCost <= c.monthlyCost && o.satisfaction.rate >= c.satisfaction.rate && (o.monthlyCost < c.monthlyCost || o.satisfaction.rate > c.satisfaction.rate))).sort((a, b) => a.monthlyCost - b.monthlyCost);
}

/* 利用者・負荷の変化。基礎メモリなど固定分は利用者数に比例させない。 */
function scaleProfile(profile, f = {}, { includeTrials = true } = {}) {
  const { trials, ...summary } = profile;
  const p = structuredClone(summary);
  if (profile.estimate_status === "analysis_only") return { ...p, trials: [] };
  const user = f.userFactor ?? 1, peak = f.peakFactor ?? 1;
  if (includeTrials && Object.values(f).every(factor => factor == null || factor === 1)) return structuredClone(profile);
  p.users = Math.round((p.users || 0) * user);
  if (known(p.avgRps)) p.avgRps *= user;
  if (known(p.peakRps)) p.peakRps *= user * peak;
  if (known(p.monthlyRequests)) p.monthlyRequests *= user;
  const scaleDist = (d, k) => typeof d === "number" ? d * k : { ...d, low: d.low * k, base: d.base * k, high: d.high * k };
  if (f.cpuTimeFactor && p.cpuSecondsPerRequest != null) p.cpuSecondsPerRequest = scaleDist(p.cpuSecondsPerRequest, f.cpuTimeFactor);
  if (f.elapsedFactor && p.elapsedSecondsPerRequest != null) p.elapsedSecondsPerRequest = scaleDist(p.elapsedSecondsPerRequest, f.elapsedFactor);
  if (f.memoryFactor && known(p.memory?.perConcurrentGB)) p.memory.perConcurrentGB *= f.memoryFactor; // baseGB は不変
  if (known(p.db?.qpsAtPeak)) p.db.qpsAtPeak *= user * peak * (f.dbQueryFactor ?? 1);
  if (f.dataFactor) {
    if (known(p.storageGB)) p.storageGB *= f.dataFactor;
    if (known(p.egressGBPerMonth)) p.egressGBPerMonth *= f.dataFactor;
    if (known(p.db?.dataGB)) p.db.dataGB *= f.dataFactor;
  }
  if (f.hoursFactor) p.hoursPerMonth *= f.hoursFactor;
  if (includeTrials && trials?.length) {
    const scaled = scaleTrials(generateTrials(profile), profile, f);
    p.trials = scaled;
    if (known(p.db?.qpsAtPeak)) p.db.qpsAtPeak = medianDbQps(scaled);
    if (known(p.monthlyOperations) && scaled.every(t => known(t.operationsPerDay))) {
      p.monthlyOperations = trialMedian(scaled, t => t.operationsPerDay) * (p.simulation?.days_per_month ?? 30);
    }
  }
  return p;
}
function scaleTrials(trials, _profile, f = {}) {
  const user = f.userFactor ?? 1, peak = f.peakFactor ?? 1, cpu = f.cpuTimeFactor ?? 1;
  const db = f.dbQueryFactor ?? 1;
  const wait = f.elapsedFactor ?? 1;
  const memory = f.memoryFactor ?? 1;
  return trials.map(t => {
    const cpuSec = t.cpuSec * cpu;
    const elapsedSec = cpu === 1 && wait === 1 ? t.elapsedSec : cpuSec + Math.max(0, t.elapsedSec - t.cpuSec) * wait;
    const fixed = t.independent ?? { cpuVcpu: 0, memConcurrentGB: 0, dbQps: 0, operationsPerDay: 0 };
    const traffic = user * peak;
    const ratio = t.elapsedSec > 0 ? elapsedSec / t.elapsedSec : 1;
    const dbQps = known(t.dbQps) && known(fixed.dbQps) ? ((t.dbQps - fixed.dbQps) * traffic + fixed.dbQps) * db : null;
    return { ...t, cpuVcpu: ((t.cpuVcpu - fixed.cpuVcpu) * traffic + fixed.cpuVcpu) * cpu,
      cpuSec, elapsedSec, peakRps: known(t.peakRps) ? t.peakRps * traffic : t.peakRps,
      memPerInvocationGB: t.memPerInvocationGB * memory,
      memConcurrentGB: ((t.memConcurrentGB - fixed.memConcurrentGB) * traffic * ratio + fixed.memConcurrentGB) * memory,
      dbQps,
      ...(known(t.operationsPerDay) ? { operationsPerDay: (t.operationsPerDay - fixed.operationsPerDay) * user + fixed.operationsPerDay } : {}),
      ...(t.independent ? { independent: { ...fixed, cpuVcpu: fixed.cpuVcpu * cpu, memConcurrentGB: fixed.memConcurrentGB * memory,
        dbQps: known(fixed.dbQps) ? fixed.dbQps * db : null } } : {}),
    };
  });
}

/* サービス選定マップ: 共通試行を変換して再利用し、セルごとに最小費用構成のサービス系統を返す。 */
function heatmap(profile, catalog, opts = {}) {
  const userFactors = opts.userFactors || [0.25, 0.5, 1, 2, 4, 8];
  const cpuFactors = opts.cpuFactors || [0.25, 0.5, 1, 2, 4, 8];
  const target = opts.target ?? 0.8;
  const baseTrials = generateTrials(profile, opts.trialCount || 2000, opts.seed || 42);
  const family = c => !c ? "適合構成なし" : c.kind === "function" ? "Lambda / Functions" : c.kind === "container" ? "ECS Fargate / Container Apps" : c.kind === "vm" ? "EC2 / Virtual Machines" : c.kind === "webapp" ? "Elastic Beanstalk / App Service" : "EKS / AKS";
  const cells = [];
  for (const cf of cpuFactors) for (const uf of userFactors) {
    const factors = { userFactor: uf, cpuTimeFactor: cf };
    const scaled = scaleProfile(profile, factors, { includeTrials: false });
    const trials = scaleTrials(baseTrials, profile, factors);
    const { candidates } = evaluateCandidates(scaled, catalog, { ...opts, trials });
    const best = selectForTarget(candidates, target, opts);
    const anyUnknown = candidates.some(c => c.fitness === "UNKNOWN");
    cells.push({ userFactor: uf, cpuFactor: cf, users: scaled.users, family: best ? family(best) : (candidates.every(c => c.fitness === "NOT_FIT") ? "適合構成なし" : (anyUnknown && !candidates.some(selectable) ? "判断不能" : "適合構成なし")), sku: best?.sku || null, replicas: best?.replicas ?? null, monthlyCost: best?.monthlyCost ?? null, satisfaction: best?.satisfaction.rate ?? null });
  }
  return { userFactors, cpuFactors, cells, target };
}

/* Workload Profile の読み込み。JSON は完全対応。YAML は本ドメインの平坦な記法（1段ネスト・文字列配列）のみ。 */
function parseProfile(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const root = {}; let currentMap = null, currentList = null;
  for (const raw of trimmed.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (line.startsWith("- ") && indent >= 2 && currentList) { currentList.push(line.slice(2).replace(/^["']|["']$/g, "")); continue; }
    const m = line.match(/^([\w.-]+):\s*(.*)$/);
    if (!m) throw new Error(`YAMLの未対応行: ${line}`);
    const [, key, val] = m;
    const parsed = val === "" ? null : (/^-?\d+(\.\d+)?$/.test(val) ? Number(val) : val === "true" ? true : val === "false" ? false : val.replace(/^["']|["']$/g, ""));
    if (indent === 0) {
      if (val === "") { root[key] = {}; currentMap = root[key]; currentList = null; }
      else { root[key] = parsed; currentMap = null; currentList = null; if (val === "") {} }
      if (val === "" ) { /* 次行で map/list を判定するため保持 */ root[key] = {}; currentMap = root[key]; }
    } else if (currentMap) {
      if (val === "" && line.endsWith(":")) { currentMap[key] = []; currentList = currentMap[key]; }
      else currentMap[key] = parsed;
    }
  }
  // 文字列配列だけのトップレベルキー（assumptions等）は YAML 例では "- " 記法を使うため簡易対応
  return root;
}

const api = { UNIT_AVAILABILITY, DR_LEVELS, DEFAULT_VM_OS_MEMORY_GB, availabilityOf, replicasForAvailability, k8sNodes, applyPriceTable, mulberry32, generateTrials, requiredVcpu, pointMemoryGB, gbToGib, gibToGb, databaseMode, estimateSqliteIo, judgeFitness, satisfaction, computeCost, evaluateCandidates, assessSizing, selectForTarget, presets, paretoFront, scaleProfile, scaleTrials, heatmap, parseProfile, priceState, distBase };
if (typeof module === "object" && module.exports) module.exports = api; else ((globalThis.Kakudo ??= {}).cloud ??= {}).engine = api;
