"use strict";
const $ = id => document.getElementById(id);
const yen = v => v == null ? "未算出" : `$${v.toFixed(2)}`;
const pct = v => v == null ? "未評価" : `${(v * 100).toFixed(1)}%`;
const formatGiB = value => `${value.toLocaleString("ja-JP", { maximumFractionDigits: 2 })} GiB`;
const escaped = text => String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const profileNumbers = ["users", "peakRps", "hoursPerMonth", "longestExecutionSec", "correlation", "storageGB", "egressGBPerMonth"];
const profileFlags = ["containerized", "needsResident", "needsPersistentLocalStorage", "needsGpu", "scheduledBatch"];
const memoryNumbers = ["baseGB", "perConcurrentGB", "overheadGB"];
const dbNumbers = ["qpsAtPeak", "dataGB", "requiredIops"];
const rangePoints = ["low", "base", "high"];
const tabs = [$("tab-manual"), $("tab-import")];
let catalog;
let lastRun;
let lastResult;
let records;
let openedText = null;

async function loadDefaults() {
  catalog = globalThis.CloudCatalog || await (await fetch("catalog.json")).json();
  $("vmOsMemoryGB").value = CloudSizing.DEFAULT_VM_OS_MEMORY_GB;
  fillSample();
  $("profileText").value = JSON.stringify(CloudProfile, null, 2);
  buildServiceToggles();
  $("run").disabled = false;
  runSizing();
}

function fillSample() {
  for (const key of profileNumbers) $(key).value = CloudProfile[key];
  for (const key of memoryNumbers) $(key).value = CloudProfile.memory[key];
  for (const key of dbNumbers) $(key).value = CloudProfile.db[key];
  for (const key of profileFlags) $(key).checked = CloudProfile[key];
  for (const point of rangePoints) {
    $("cpu-" + point).value = CloudProfile.cpuSecondsPerRequest[point] * 1000;
    $("elapsed-" + point).value = CloudProfile.elapsedSecondsPerRequest[point] * 1000;
  }
  $("monthlyRequests").value = CloudProfile.monthlyRequests / 10000;
  $("runtime").value = CloudProfile.runtime;
  $("database").value = CloudProfile.db.engine;
  $("connections").value = CloudProfile.db.connections ?? "";
  $("complexity").value = CloudProfile.db.complexity;
  updateDbFields();
}

function updateDbFields() {
  const engine = $("database").value;
  $("db-details").hidden = engine === "none" || engine === "unknown";
  $("db-connections").hidden = engine === "sqlite";
  $("sqlite-io-note").hidden = engine !== "sqlite";
}

function readNumber(id) {
  const value = $(id).valueAsNumber;
  return Number.isFinite(value) ? value : null;
}

function readNumbers(keys) {
  return Object.fromEntries(keys.map(key => [key, readNumber(key)]));
}

function readTimeRange(prefix) {
  const [low, base, high] = rangePoints.map(point => $(prefix + "-" + point).valueAsNumber / 1000);
  return { type: "triangular", low, base, high };
}

function manualDatabase() {
  const engine = $("database").value;
  if (engine === "none" || engine === "unknown") return { mode: engine };
  const demand = { engine, ...readNumbers(dbNumbers), complexity: $("complexity").value };
  if (engine === "sqlite") {
    const io = CloudSizing.estimateSqliteIo(demand.qpsAtPeak, demand.requiredIops);
    return { mode: "embedded", ...demand, ...io };
  }
  return { mode: "managed", ...demand, connections: readNumber("connections") };
}

function manualProfile() {
  const numbers = readNumbers(profileNumbers);
  const monthlyRequests = Math.round($("monthlyRequests").valueAsNumber * 10000);
  return {
    name: "画面入力",
    source: "manual",
    ...numbers,
    ...Object.fromEntries(profileFlags.map(key => [key, $(key).checked])),
    monthlyRequests,
    avgRps: monthlyRequests / (numbers.hoursPerMonth * 3600),
    runtime: $("runtime").value || null,
    cpuSecondsPerRequest: readTimeRange("cpu"),
    elapsedSecondsPerRequest: readTimeRange("elapsed"),
    memory: readNumbers(memoryNumbers),
    db: manualDatabase(),
  };
}

function importedProfile() {
  const text = $("profileText").value.trim();
  if (!text) throw new Error("プロファイルのファイルを選ぶか、本文を貼り付けてください。");
  const profile = CloudSizing.parseProfile(text);
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) throw new Error("プロファイルはオブジェクトで指定してください。");
  return profile;
}

function comparisonOptions() {
  return {
    targetCpuUtilization: $("util").valueAsNumber / 100,
    vmOsMemoryGB: $("vmOsMemoryGB").valueAsNumber,
    trialCount: $("trials").valueAsNumber,
    seed: $("seed").valueAsNumber,
    provider: $("provider").value || undefined,
    services: Array.from(document.querySelectorAll("#serviceToggles input:checked"), input => input.value),
    availabilityTarget: Number($("availTarget").value) || undefined,
    dr: $("dr").value,
    ingress: $("ingress").value,
  };
}

function buildServiceToggles() {
  const names = new Map();
  for (const { kind, provider, service } of catalog.entries) {
    if (["vm", "container", "function", "webapp", "k8s"].includes(kind)) names.set(`${provider} ${service}`, service);
  }
  for (const [name, service] of names) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = service;
    input.checked = true;
    label.append(input, name);
    $("serviceToggles").append(label);
  }
}

function showPending() {
  $("input-error").textContent = "";
  if (lastRun) $("result-status").textContent = "前回の試算結果を表示中です。「試算する」で更新できます。";
}

function showInputError(message) {
  showPending();
  $("input-error").textContent = message;
}

function showTab(tab) {
  if (tab.getAttribute("aria-selected") === "true") return;
  for (const candidate of tabs) {
    const selected = candidate === tab;
    candidate.setAttribute("aria-selected", String(selected));
    candidate.tabIndex = selected ? 0 : -1;
    $(candidate.getAttribute("aria-controls")).hidden = !selected;
  }
  showPending();
}

function revealField(field) {
  const details = field.closest("details");
  if (details) details.open = true;
  field.focus();
}

function validForm() {
  const invalid = Array.from($("sizing-form").elements).find(field =>
    field.willValidate && !field.closest("[hidden]") && !field.validity.valid);
  if (invalid) {
    showInputError("入力欄の値を確認してください。");
    revealField(invalid);
    invalid.reportValidity();
    return false;
  }
  if ($("input-manual").hidden) return true;
  for (const [prefix, label] of [["cpu", "CPU処理時間"], ["elapsed", "経過時間"]]) {
    const { low, base, high } = readTimeRange(prefix);
    if (low > base || base > high) {
      showInputError(`${label}は下限、代表値、上限の順で入力してください。同じ値も指定できます。`);
      revealField($(prefix + (low > base ? "-low" : "-high")));
      return false;
    }
  }
  return true;
}

function runSizing() {
  if (!catalog || !validForm()) return false;
  const useImport = $("input-manual").hidden;
  try {
    const input = useImport ? importedProfile() : manualProfile();
    const factors = {
      userFactor: $("userFactor").valueAsNumber,
      cpuTimeFactor: $("cpuFactor").valueAsNumber,
      memoryFactor: $("memFactor").valueAsNumber,
    };
    const profile = CloudSizing.scaleProfile(input, factors);
    const options = { ...comparisonOptions(), profileImported: useImport,
      profileAdjusted: useImport && Object.values(factors).some(value => value !== 1) };
    const { profileReview, summary } = render(profile, options);
    // Keep the saved result and the conditions it came from in step.
    lastRun = { profile, options, catalog, profileReview, factors,
      fromRecord: useImport && openedText !== null && $("profileText").value === openedText };
    lastResult = summary;
  } catch (error) {
    showInputError(`${useImport ? "プロファイルを確認してください" : "試算に失敗しました"}。${error.message}`);
    return false;
  }
  $("input-error").textContent = "";
  $("result-status").textContent = "";
  records?.sync();
  return true;
}

const COST_COLORS = { compute: "#0078d4", database: "#2f7d32", storage: "#8d6e00", egress: "#c2185b", loadBalancer: "#5e35b1", apiGateway: "#ef6c00" };
const COST_LABELS = { compute: "コンピュート", database: "データベース", storage: "ストレージ", egress: "インターネット向け通信", loadBalancer: "ロードバランサー", apiGateway: "API Gateway" };
function costBar(items) {
  const parts = Object.entries(items).filter(([, v]) => v != null && v > 0); const total = parts.reduce((a, [, v]) => a + v, 0) || 1;
  return `<div class="costbar" role="img" aria-label="費用内訳">${parts.map(([k, v]) => `<span style="width:${(v / total * 100).toFixed(1)}%;background:${COST_COLORS[k] || "#666"}" title="${COST_LABELS[k] || k} ${yen(v)}"></span>`).join("")}</div><p class="legend">${parts.map(([k, v]) => `<span><i style="background:${COST_COLORS[k] || "#666"}"></i>${COST_LABELS[k] || k} ${yen(v)}</span>`).join(" ")}</p>`;
}
function satBar(rate) { return rate == null ? pct(rate) : `<span class="satbar"><span style="width:${(rate * 100).toFixed(0)}%"></span></span> ${pct(rate)}`; }
function badge(text, cls) { return `<span class="badge ${cls}">${text}</span>`; }
function drawScatter(candidates, front, recommended) {
  const cv = $("scatter"); if (!cv) return; const ctx = cv.getContext("2d"); const W = cv.width, H = cv.height, pad = 48;
  ctx.clearRect(0, 0, W, H); const pool = candidates.filter(c => c.monthlyCost != null && c.satisfaction.rate != null);
  if (!pool.length) { ctx.fillText("費用が算出できた候補がありません", pad, H / 2); return; }
  const maxCost = Math.max(...pool.map(c => c.monthlyCost)) * 1.1;
  const X = v => pad + (v / maxCost) * (W - pad * 1.5), Y = v => H - pad - v * (H - pad * 1.6);
  ctx.strokeStyle = "#bbb"; ctx.beginPath(); ctx.moveTo(pad, 8); ctx.lineTo(pad, H - pad); ctx.lineTo(W - 8, H - pad); ctx.stroke();
  ctx.fillStyle = "#333"; ctx.font = "12px sans-serif";
  for (const t of [0.5, 0.8, 0.9, 1.0]) { ctx.fillText(`${t * 100}%`, 8, Y(t) + 4); ctx.strokeStyle = "#eee"; ctx.beginPath(); ctx.moveTo(pad, Y(t)); ctx.lineTo(W - 8, Y(t)); ctx.stroke(); }
  for (const c of pool) { ctx.fillStyle = c.fitness === "NOT_FIT" ? "#ccc" : "#9db8d2"; ctx.beginPath(); ctx.arc(X(c.monthlyCost), Y(c.satisfaction.rate), 5, 0, 7); ctx.fill(); }
  ctx.strokeStyle = "#2f7d32"; ctx.lineWidth = 2; ctx.beginPath(); front.forEach((c, i) => i ? ctx.lineTo(X(c.monthlyCost), Y(c.satisfaction.rate)) : ctx.moveTo(X(c.monthlyCost), Y(c.satisfaction.rate))); ctx.stroke();
  for (const c of front) { ctx.fillStyle = "#2f7d32"; ctx.beginPath(); ctx.arc(X(c.monthlyCost), Y(c.satisfaction.rate), 6, 0, 7); ctx.fill(); }
  if (recommended) { ctx.fillStyle = "#ef6c00"; ctx.font = "22px sans-serif"; ctx.fillText("★", X(recommended.monthlyCost) - 8, Y(recommended.satisfaction.rate) - 10); }
  ctx.fillStyle = "#333"; ctx.font = "12px sans-serif"; ctx.fillText(`$${maxCost.toFixed(0)}`, W - 90, H - 28);
}

function table(el, head, rows) {
  el.innerHTML = `<table><thead><tr>${head.map(h => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function summarizeProfile(profile) {
  const basis = { analysis_only: "需要未確認", partial: "確認できた処理の部分推定", scenario: "条件付きの試算", estimated: "スキャンに基づく試算" };
  const format = value => Number.isFinite(value) ? value.toLocaleString("ja-JP", { maximumFractionDigits: 2 }) : "未確認";
  const list = values => Array.isArray(values) && values.length ? values.join("、") : "なし";
  $("profileSummary").textContent = `${profile.name || "名称未設定"} / 利用者 ${format(profile.users)} / 平均 ${format(profile.avgRps)} RPS / ピーク ${format(profile.peakRps)} RPS / 月間 ${format(profile.monthlyRequests)} req / 処理イベント ${format(profile.monthlyOperations)} 件/月 / ${basis[profile.estimate_status] ?? "入力プロファイル"} / 出典 ${profile.source || "UNKNOWN"} / カバレッジ ${profile.coverage ?? "UNKNOWN"} / 仮定 ${list(profile.assumptions)} / 未確認 ${list(profile.unknowns)}`;
  if (profile.source === "data-architecture" && Number.isFinite(profile.dataPlacement?.cpuSecPerDay)) {
    const { cpuSecPerDay, queriesPerDay, storageGB } = profile.dataPlacement;
    $("profileSummary").append(` / 分離後の需要 ${format(cpuSecPerDay)} CPU秒/日・${format(queriesPerDay)} クエリ/日・保存 ${format(storageGB)} GB`);
  }
}

function memoryCapacityLabel(candidate) {
  const usable = formatGiB(candidate.usableMemoryGiBTotal);
  return candidate.usableMemoryGiBTotal < candidate.memoryGBTotal ? `${usable}（公称 ${formatGiB(candidate.memoryGBTotal)}）` : usable;
}

function resultMetrics(candidate) {
  return `<dl class="result-metrics">
    <div><dt>月額見積</dt><dd>${yen(candidate.monthlyCost)}</dd></div>
    <div><dt>需要充足率</dt><dd>${pct(candidate.satisfaction.rate)}</dd></div>
  </dl>`;
}

function costDetails(items) {
  const rows = Object.entries(COST_LABELS).filter(([key]) => Object.hasOwn(items, key));
  return `<details class="sizing-details cost-details"><summary>月額費用の内訳</summary><dl>${rows.map(([key, label]) =>
    `<div><dt>${label}</dt><dd>${yen(items[key])}</dd></div>`).join("")}</dl></details>`;
}

function renderSummary({ candidate, target }, candidates, ranked, { waiting, embeddedDb, pendingDr, profileReview }) {
  const supplemented = catalog.entries.some(entry => entry.price?.status === "official-import") ||
    Object.values(catalog.sharedCosts || {}).some(price => price.status === "official-import");
  $("price-basis").textContent = supplemented ? "価格補足あり" : "合成価格";
  $("candidate-preview").hidden = !candidate;
  $("candidate-link").hidden = candidates.length === 0;
  const conditions = profileReview?.conditions ?? [];
  if (!candidate) {
    let title = conditions.length ? "条件付きの試算" : "推奨構成なし";
    let reason = "目標を満たす候補がありません。";
    if (profileReview?.pending.length) {
      title = "判定保留";
      reason = profileReview.pending.join(" ");
    } else if (pendingDr) {
      title = `${pendingDr}の推奨は保留`;
      reason = "組み込みDBを複数ノードで使うためのデータ同期と切り替えは、このカタログの評価範囲外です。";
    } else if (waiting) {
      title = "判定保留";
      const unknowns = [...new Set(candidates.filter(c => c.fitness === "UNKNOWN").flatMap(c => c.unknowns))];
      reason = unknowns.length ? unknowns.slice(0, 4).join("。 ") : "需要・容量または料金の確認が必要です。";
    }
    $("summaryCards").innerHTML = `<div class="summary-hero"><strong>${escaped(title)}</strong><p>${escaped(reason)}</p>${conditions.length ? `<p>${escaped(conditions.join(" "))}</p>` : ""}</div>`;
    return;
  }
  const threshold = (target * 100).toFixed(0) + "%";
  const deployment = candidate.replicas === "auto" ? "自動スケール" :
    `${candidate.replicas}${candidate.kind === "k8s" ? "ノード" : "台"}`;
  const disk = embeddedDb && candidate.dbSku ? ` · ${escaped(candidate.dbSku)}` : "";
  const dbNote = embeddedDb && candidate.dbStatus === "CONDITIONAL" ?
    "<p>組み込みDBはディスクI/Oをもとに概算しています。</p>" : "";
  const memoryNote = candidate.usableMemoryGiBTotal < candidate.memoryGBTotal ?
    `<p>利用可能メモリ ${memoryCapacityLabel(candidate)}</p>` : "";
  $("summaryCards").innerHTML = `
    <div class="summary-hero">
      <p>${candidate.fitness === "CONDITIONAL" ? "条件付き推奨 · " : ""}需要充足率${threshold}以上で最小費用</p>
      <strong>${escaped(candidate.provider)} ${escaped(candidate.service)}</strong>
      <p>${escaped(candidate.sku)} · ${deployment}${disk}</p>
      ${memoryNote}
      ${conditions.length ? `<p>${escaped(conditions.join(" "))}</p>` : ""}
      ${dbNote}
    </div>
    ${resultMetrics(candidate)}
    ${costDetails(candidate.items)}`;
  const alternative = ranked.find(other => other.meetsAvailability && other.satisfaction.rate >= target &&
    (other.provider !== candidate.provider || other.service !== candidate.service));
  const shortlist = alternative ? [candidate, alternative] : [candidate];
  table($("shortlist"), ["サービス", "月額", "需要充足率"], shortlist.map(row =>
    `<tr><td>${escaped(row.provider)} ${escaped(row.service)}</td><td>${yen(row.monthlyCost)}</td><td>${pct(row.satisfaction.rate)}</td></tr>`));
}

function renderSingleAzReference(candidate) {
  $("single-az-reference").hidden = !candidate;
  $("single-az-config").innerHTML = candidate ? `
    <strong>${escaped(candidate.provider)} ${escaped(candidate.service)} ${escaped(candidate.sku)} × 1台</strong>
    <p class="note">${escaped(candidate.dbSku)}</p>
    ${resultMetrics(candidate)}
    ${costDetails(candidate.items)}
    <p class="note">実運用の前に、同じクエリでDBの処理性能を確認してください。</p>` : "";
}

function renderPresets(presets, pendingDr) {
  const unavailable = pendingDr ? `${pendingDr}の組み込みDB同期は評価範囲外です。` :
    "充足率の目標を満たし、費用を算出できる候補がありません。";
  $("presetCards").innerHTML = presets.map(({ label, target, candidate }, index) => {
    const preferred = index === 1;
    const content = candidate ? `
      <p class="cfg">${badge(candidate.provider, candidate.provider === "AWS" ? "aws" : "azure")} ${candidate.service} ${candidate.sku} × ${candidate.replicas}</p>
      <p class="money-big">${yen(candidate.monthlyCost)}<span> / 月（年額 ${yen(candidate.yearlyCost)}）</span></p>
      <p>充足率 ${satBar(candidate.satisfaction.rate)}</p>
      ${costBar(candidate.items)}
      <p>ボトルネック: ${candidate.bottleneck} / DB: ${escaped(candidate.dbSku)}</p>
      <p>可用性 ${(candidate.availability.availability * 100).toFixed(2)}%（停止 ${candidate.availability.downtimeMinPerMonth.toFixed(1)}分/月）/ ${candidate.availability.drLabel} / RTO ${candidate.availability.rto} / RPO ${candidate.availability.rpo}</p>` :
      `<p>${escaped(unavailable)}</p>`;
    return `<div class="card${preferred ? " recommend" : ""}"><h3>${label}（目標 ${pct(target)}）${preferred ? " ★" : ""}</h3>${content}</div>`;
  }).join("");
}

function renderRecommendationConditions(options, target, trials) {
  const conditions = $("recommendation-help").shadowRoot?.getElementById("recommendation-conditions");
  if (!conditions) return;
  const percent = value => value.toLocaleString("ja-JP", { style: "percent", maximumFractionDigits: 2 });
  const values = {
    "recommendation-demand-target": percent(target),
    "recommendation-cpu-target": percent(options.targetCpuUtilization),
    "recommendation-os-memory": `${options.vmOsMemoryGB} GB/台`,
    "recommendation-availability": options.availabilityTarget ? percent(options.availabilityTarget) : "指定なし",
    "recommendation-dr": (CloudSizing.DR_LEVELS[options.dr] || CloudSizing.DR_LEVELS.single).label,
    "recommendation-trials": `${trials.toLocaleString("ja-JP")}回`,
  };
  for (const [id, value] of Object.entries(values)) conditions.querySelector(`#${id}`).textContent = value;
  conditions.hidden = false;
}

function candidateSummary(c) {
  return { provider: c.provider, service: c.service, sku: c.sku, replicas: c.replicas, fitness: c.fitness,
    satisfaction: c.satisfaction.rate, monthlyCost: c.monthlyCost, availability: c.availability.availability };
}

function render(profile, options) {
  const { candidates, evaluatedScope, trials, profileReview } = CloudSizing.evaluateCandidates(profile, catalog, options);
  const map = selectionMap(profile, options, catalog, profileReview);
  const sorted = [...candidates].sort((a, b) => (a.monthlyCost ?? Infinity) - (b.monthlyCost ?? Infinity));
  const presetList = CloudSizing.presets(candidates, [0.5, 0.8, 0.9], { availabilityTarget: options.availabilityTarget });
  const { candidate: recommended, target } = presetList[1];
  const waiting = profile.estimate_status === "analysis_only" || candidates.some(c => c.fitness === "UNKNOWN" || c.incomplete);
  const ranked = sorted.filter(c => ["FIT", "CONDITIONAL"].includes(c.fitness) && !c.incomplete && c.satisfaction.rate != null);
  const summary = { target, recommended: recommended ? candidateSummary(recommended) : null, candidates: candidates.length,
    ranked: ranked.slice(0, 5).map(candidateSummary), waiting, pending: profileReview?.pending ?? [],
    conditions: profileReview?.conditions ?? [] };
  const embeddedDb = CloudSizing.databaseMode(profile) === "embedded";
  const dr = CloudSizing.DR_LEVELS[options.dr];
  let pendingDr;
  let reference;
  if (!recommended && !profileReview?.pending.length && candidates.length && embeddedDb && dr?.minReplicas > 1) {
    pendingDr = dr.label;
    const singleAz = { ...options, dr: "single" };
    const singleNode = CloudSizing.evaluateCandidates(profile, catalog, singleAz).candidates.filter(c => c.replicas === 1);
    reference = CloudSizing.selectForTarget(singleNode, target, singleAz);
  }
  summarizeProfile(profile);
  WorkloadProfileEvidence.render($("workload-evidence"), profileReview);
  $("scopeNote").textContent = `構成候補 ${candidates.length}件。評価範囲は${evaluatedScope}です。性能係数が1のSKUは同等性能と仮定します。`;
  renderSummary(presetList[1], candidates, ranked, { waiting, embeddedDb, pendingDr, profileReview });
  renderSingleAzReference(reference);
  const rankOf = new Map(ranked.map((c, i) => [c, i + 1]));
  const columns = ["順位", "Provider", "サービス / SKU × 台数", "有効vCPU / 利用可能メモリ", "適合", "需要充足率", "可用性 / DR", "月額", "DB", "理由・未確認"];
  table($("candidates"), columns, sorted.map(c => {
    const { rate, cpuRate, memoryRate, dbRate } = c.satisfaction;
    const belowTarget = rankOf.has(c) && rate < target;
    return `<tr class="${c.fitness === "NOT_FIT" ? "ng" : ""} ${recommended === c ? "best" : ""}">
      <td>${rankOf.get(c) ? `${rankOf.get(c)}位` : "-"}${recommended === c ? "<br>★推奨" : ""}</td>
      <td>${badge(c.provider, c.provider === "AWS" ? "aws" : "azure")}</td>
      <td>${c.service}<br>${c.sku} × ${c.replicas}${c.kind === "k8s" ? "ノード" : ""}</td>
      <td>${c.vcpuTotal} / ${memoryCapacityLabel(c)}</td>
      <td>${c.fitness}</td>
      <td>${satBar(rate)}（CPU ${pct(cpuRate)}・メモリ ${pct(memoryRate)}${dbRate == null ? "" : `・DB ${pct(dbRate)}`}）${belowTarget ? `<br>推奨目標${target * 100}%未達` : ""}</td>
      <td>${(c.availability.availability * 100).toFixed(2)}%（停止 ${c.availability.downtimeMinPerMonth.toFixed(1)}分/月）<br>${c.availability.drLabel} / RTO ${c.availability.rto} / RPO ${c.availability.rpo}${c.meetsAvailability ? "" : "<br>可用性目標未達"}</td>
      <td>${yen(c.monthlyCost)}${c.incomplete ? "（一部未算出）" : ""}<br>価格: ${c.priceStatus}</td>
      <td>${escaped(c.dbSku || "-")}（${c.dbStatus}）</td>
      <td>${escaped(c.reasons.join(" / "))}${c.k8s ? `<br>K8s: 必要CPU ${c.k8s.reqCpu} / メモリ ${c.k8s.reqMemGib}GiB、ノード予約 ${(c.k8s.reserve * 100)}%` : ""}${c.unknowns.length ? `<br>未確認: ${escaped(c.unknowns.join("、"))}` : ""}${c.fitnessReasons.length ? `<br>${escaped(c.fitnessReasons.join("、"))}` : ""}</td>
    </tr>`;
  }));
  renderPresets(presetList, pendingDr);
  const front = CloudSizing.paretoFront(candidates);
  drawScatter(candidates, front, recommended);
  table($("pareto"), ["月額", "需要充足率", "構成"], front.map(c => `<tr><td>${yen(c.monthlyCost)}</td><td>${pct(c.satisfaction.rate)}</td><td>${c.provider} ${c.service} ${c.sku} × ${c.replicas}</td></tr>`));
  renderMap(map);
  renderRecommendationConditions(options, target, trials);
  return { profileReview, summary };
}

function selectionMap(profile, options, evaluatedCatalog, profileReview) {
  if (profile.estimate_status === "analysis_only" || profileReview?.pending.length) return null;
  return CloudSizing.heatmap(profile, evaluatedCatalog, { ...options, provider: $("mapProvider").value || undefined, trialCount: 2000 });
}

function renderMap(map) {
  if (!map) { $("heatmap").textContent = "需要が未確認です。"; return; }
  const cell = (uf, cf) => map.cells.find(c => c.userFactor === uf && c.cpuFactor === cf);
  const cls = f => f.includes("Lambda") ? "fn" : f.includes("Fargate") || f.includes("Container") ? "ct" : f.includes("EC2") || f.includes("Virtual") ? "vm" : f.includes("Beanstalk") || f.includes("App Service") ? "web" : f.includes("EKS") || f.includes("AKS") ? "k8s" : "none";
  $("heatmap").innerHTML = `<table><thead><tr><th>CPU時間倍率 ＼ 利用者倍率</th>${map.userFactors.map(u => `<th>×${u}（${cell(u, map.cpuFactors[0]).users}人）</th>`).join("")}</tr></thead><tbody>${map.cpuFactors.map(cf => `<tr><th>×${cf}</th>${map.userFactors.map(uf => { const c = cell(uf, cf); return `<td class="cell ${cls(c.family)}">${c.family}<br>${c.sku ? `${c.sku} × ${c.replicas}<br>${yen(c.monthlyCost)} / ${pct(c.satisfaction)}` : ""}</td>`; }).join("")}</tr>`).join("")}</tbody></table>`;
}
function refreshMap() {
  if (lastRun) renderMap(selectionMap(lastRun.profile, lastRun.options, lastRun.catalog, lastRun.profileReview));
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => showTab(tab));
  tab.addEventListener("keydown", event => {
    const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    showTab(tabs[next]);
    tabs[next].focus();
  });
}

$("file").addEventListener("change", async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  showTab($("tab-import"));
  const previousText = $("profileText").value;
  try {
    const text = await file.text();
    if (input.files[0] !== file) return;
    input.value = "";
    if ($("profileText").value !== previousText) return;
    $("profileText").value = text;
    openedText = null;
    records?.clearOpened();
    $("file-status").textContent = `選択したファイル ${file.name}`;
    if (!$("input-import").hidden) runSizing();
  } catch (error) {
    if (input.files[0] !== file) return;
    input.value = "";
    $("file-status").textContent = `ファイルを開けませんでした。${error.message}`;
  }
});

$("priceFile").addEventListener("change", async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    if (input.files[0] !== file) return;
    const result = CloudSizing.applyPriceTable(catalog, JSON.parse(text));
    catalog = result.catalog;
    const unmatched = result.unmatched.length ? ` / 未一致 ${result.unmatched.join("、")}` : "";
    $("priceStatus").textContent = `取り込み済み　価格 ${result.applied}件 / ストレージ性能 ${result.storageApplied}件 / 関数の呼び出し枠 ${result.functionLimitsApplied}件${unmatched}`;
    runSizing();
  } catch (error) {
    if (input.files[0] === file) $("priceStatus").textContent = `カタログ補足の読み込みエラー　${error.message}`;
  } finally {
    if (input.files[0] === file) input.value = "";
  }
});

$("sizing-form").addEventListener("input", event => {
  if (event.target.type === "file") return;
  if (event.target === $("profileText")) $("file-status").textContent = "";
  showPending();
});
$("database").addEventListener("change", updateDbFields);
$("sizing-form").addEventListener("submit", event => {
  event.preventDefault();
  if (runSizing()) $("result-title").focus();
});
$("reset-sample").addEventListener("click", () => {
  fillSample();
  runSizing();
});
$("try-single-az").addEventListener("click", () => {
  $("dr").value = "single";
  $("sizing-form").requestSubmit($("run"));
});
$("runMap").addEventListener("click", refreshMap);
$("mapProvider").addEventListener("change", refreshMap);
records = ProjectRecords.mount($("project-records"), {
  producer: "cloud-architecture",
  open: {
    kinds: ["workload_profile"],
    label: "Profileを読み込む",
    onOpen(artifact) {
      showTab($("tab-import"));
      openedText = JSON.stringify(artifact.payload, null, 2);
      $("profileText").value = openedText;
      $("file-status").textContent = "プロジェクトの記録から読み込みました。";
      if (!runSizing()) throw new Error("読み込んだプロファイルで試算できませんでした。入力欄のメッセージを確認してください。");
    },
  },
  save: [{
    kind: "cloud_sizing", label: "試算を記録", ready: () => Boolean(lastRun && lastResult),
    build: ({ opened }) => ({
      payload: { schema_version: "kakudo.cloud-sizing.v1", source: "cloud-architecture",
        profile_name: lastRun.profile.name || null,
        input: { options: lastRun.options, factors: lastRun.factors }, result: structuredClone(lastResult) },
      inputs: opened?.kind === "workload_profile" && lastRun.fromRecord ? [opened.id] : [],
    }),
  }],
});
loadDefaults().catch(error => showInputError(`初期データを読み込めませんでした。${error.message}`));
