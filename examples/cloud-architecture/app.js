"use strict";
const $ = id => document.getElementById(id);
const yen = v => v == null ? "未算出" : `$${v.toFixed(2)}`;
const pct = v => v == null ? "未評価" : `${(v * 100).toFixed(1)}%`;
const escaped = text => String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
let catalog = null, baseProfile = null;
let profileImported = false;

function demandFactors() {
  return { userFactor: +$("userFactor").value || 1, cpuTimeFactor: +$("cpuFactor").value || 1,
    memoryFactor: +$("memFactor").value || 1 };
}

async function loadDefaults() {
  catalog = globalThis.CloudCatalog || await (await fetch("catalog.json")).json();
  baseProfile = globalThis.CloudProfile || await (await fetch("profile.json")).json();
  $("profileText").value = JSON.stringify(baseProfile, null, 2);
  buildServiceToggles();
  render();
}
function currentProfile() {
  let p;
  try { p = CloudSizing.parseProfile($("profileText").value); baseProfile = p; }
  catch (e) { $("profileSummary").textContent = `読み込みエラー: ${e.message}`; return null; }
  return CloudSizing.scaleProfile(p, demandFactors());
}
function enabledServices() { const boxes = [...document.querySelectorAll("#serviceToggles input:checked")]; return boxes.length ? boxes.map(b => b.value) : undefined; }
function opts() { return { targetCpuUtilization: +$("util").value || 0.7, trialCount: +$("trials").value || 10000, seed: +$("seed").value || 42, provider: $("provider").value || undefined, services: enabledServices(), availabilityTarget: +$("availTarget").value || undefined, dr: $("dr").value,
  profileImported, profileAdjusted: Object.values(demandFactors()).some(value => value !== 1) }; }
function buildServiceToggles() { const names = [...new Set(catalog.entries.filter(e => ["vm","container","function","webapp","k8s"].includes(e.kind)).map(e => `${e.provider}::${e.service}`))]; $("serviceToggles").innerHTML = names.map(n => { const [pr, sv] = n.split("::"); return `<label><input type="checkbox" value="${sv}" data-provider="${pr}" checked> ${pr} ${sv}</label>`; }).join(""); document.querySelectorAll("#serviceToggles input").forEach(b => b.addEventListener("change", render)); }


const COST_COLORS = { compute: "#0078d4", database: "#2f7d32", storage: "#8d6e00", egress: "#c2185b", loadBalancer: "#5e35b1", apiGateway: "#ef6c00" };
const COST_LABELS = { compute: "Compute", database: "DB", storage: "Storage", egress: "Egress", loadBalancer: "LB", apiGateway: "API GW" };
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
  el.innerHTML = `<table><thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}
function render() {
  const profile = currentProfile();
  if (!profile || !catalog) {
    WorkloadProfileEvidence.render($("workload-evidence"), null);
    $("workload-review").hidden = true;
    return;
  }
  const basis = { analysis_only: "需要未確認", partial: "確認できた処理の部分推定", scenario: "条件付きの試算", estimated: "スキャンに基づく試算" };
  $("profileSummary").textContent = `${profile.name || "名称未設定"} / 利用者 ${profile.users ?? "未確認"} / 平均 ${profile.avgRps ?? "未確認"} RPS / ピーク ${profile.peakRps ?? "未確認"} RPS / 月間 ${profile.monthlyRequests?.toLocaleString() ?? "未確認"} req / 処理イベント ${profile.monthlyOperations?.toLocaleString() ?? "未確認"} 件/月 / ${basis[profile.estimate_status] ?? "入力プロファイル"} / 出典 ${profile.source || "UNKNOWN"} / カバレッジ ${profile.coverage ?? "UNKNOWN"} / 仮定: ${(profile.assumptions || []).join("、") || "なし"} / 未確認: ${(profile.unknowns || []).join("、") || "なし"}`;
  if (profile.source === "data-architecture" && Number.isFinite(profile.dataPlacement?.cpuSecPerDay)) {
    const { cpuSecPerDay, queriesPerDay, storageGB } = profile.dataPlacement;
    const format = (value) => Number.isFinite(value) ? value.toLocaleString("ja-JP", { maximumFractionDigits: 2 }) : "未確認";
    $("profileSummary").append(` / 分離後の需要 ${format(cpuSecPerDay)} CPU秒/日・${format(queriesPerDay)} クエリ/日・保存 ${format(storageGB)} GB`);
  }
  const { candidates, evaluatedScope, profileReview } = CloudSizing.evaluateCandidates(profile, catalog, opts());
  WorkloadProfileEvidence.render($("workload-evidence"), profileReview);
  const reasons = [...(profileReview?.pending ?? []), ...(profileReview?.conditions ?? [])];
  $("workload-review").textContent = reasons.join(" ");
  $("workload-review").hidden = reasons.length === 0;
  $("scopeNote").textContent = `評価範囲: ${evaluatedScope}。全クラウドサービスの最適解ではありません。性能係数が1のSKUは同等性能の仮定です。`;
  const sorted = [...candidates].sort((a, b) => (a.monthlyCost ?? Infinity) - (b.monthlyCost ?? Infinity));
  const presetList = CloudSizing.presets(candidates, [0.5, 0.8, 0.9], { availabilityTarget: +$("availTarget").value || undefined });
  const recommended = presetList[1].candidate;
  const waiting = profileReview?.pending.length || profile.estimate_status === "analysis_only" || candidates.some(c => c.fitness === "UNKNOWN");
  $("summaryCards").innerHTML = recommended ? `
    <div class="kpi hero"><span class="kpi-label">${recommended.fitness === "CONDITIONAL" ? "条件付き推奨" : "推奨構成"}（充足率80%目標・最小費用）</span><strong>${recommended.provider} ${recommended.service}</strong><span>${recommended.sku} × ${recommended.replicas}${recommended.kind === "k8s" ? "ノード" : ""}</span></div>
    <div class="kpi"><span class="kpi-label">月額見積</span><strong class="money">${yen(recommended.monthlyCost)}</strong><span>年額 ${yen(recommended.yearlyCost)}</span></div>
    <div class="kpi"><span class="kpi-label">需要充足率</span><strong>${pct(recommended.satisfaction.rate)}</strong><span>ボトルネック: ${recommended.bottleneck}</span></div>
    <div class="kpi"><span class="kpi-label">可用性（概算）</span><strong>${(recommended.availability.availability * 100).toFixed(2)}%</strong><span>停止 ${recommended.availability.downtimeMinPerMonth.toFixed(1)}分/月・${recommended.availability.drLabel}</span></div>
    <div class="kpi"><span class="kpi-label">評価候補</span><strong>${candidates.length}件</strong><span>価格: ${recommended.priceStatus} / DB: ${escaped(recommended.dbSku)}</span></div>`
  : `<div class="kpi hero"><span class="kpi-label">推奨構成</span><strong>${waiting ? "判定保留" : "推奨構成なし"}</strong><span>${waiting ? "需要・容量の確認が必要です。" : "目標を満たす候補がありません。"}</span></div>`;
  const rankOf = new Map(sorted.filter(c => ["FIT", "CONDITIONAL"].includes(c.fitness) && !c.incomplete && c.satisfaction.rate != null).map((c, i) => [c, i + 1]));
  table($("candidates"), ["順位", "Provider", "サービス / SKU × 台数", "vCPU/メモリ", "適合", "需要充足率", "可用性 / DR", "月額", "DB", "理由・未確認"], sorted.map(c => `<tr class="${c.fitness === "NOT_FIT" ? "ng" : ""} ${recommended === c ? "best" : ""}"><td>${rankOf.get(c) ? `${rankOf.get(c)}位` : "-"}${recommended === c ? "<br>★推奨" : ""}</td><td>${badge(c.provider, c.provider === "AWS" ? "aws" : "azure")}</td><td>${c.service}<br>${c.sku} × ${c.replicas}${c.kind === "k8s" ? "ノード" : ""}</td><td>${c.vcpuTotal} / ${c.memoryGBTotal}GB</td><td>${c.fitness}</td><td>${satBar(c.satisfaction.rate)}（CPU ${pct(c.satisfaction.cpuRate)}・メモリ ${pct(c.satisfaction.memoryRate)}${c.satisfaction.dbRate == null ? "" : `・DB ${pct(c.satisfaction.dbRate)}`}）</td><td>${(c.availability.availability * 100).toFixed(2)}%（停止 ${c.availability.downtimeMinPerMonth.toFixed(1)}分/月）<br>${c.availability.drLabel} / RTO ${c.availability.rto} / RPO ${c.availability.rpo}${c.meetsAvailability ? "" : "<br>可用性目標未達"}</td><td>${yen(c.monthlyCost)}${c.incomplete ? "（一部未算出）" : ""}<br>価格: ${c.priceStatus}</td><td>${escaped(c.dbSku || "-")}（${c.dbStatus}）</td><td>${escaped(c.reasons.join(" / "))}${c.k8s ? `<br>K8s: 必要CPU ${c.k8s.reqCpu} / メモリ ${c.k8s.reqMemGib}GiB、ノード予約 ${(c.k8s.reserve * 100)}%` : ""}${c.unknowns.length ? `<br>未確認: ${escaped(c.unknowns.join("、"))}` : ""}${c.fitnessReasons.length ? `<br>${escaped(c.fitnessReasons.join("、"))}` : ""}</td></tr>`));
  const cards = presetList;
  $("presetCards").innerHTML = cards.map((x, i) => `<div class="card ${i === 1 ? "recommend" : ""}"><h3>${x.label}（目標 ${pct(x.target)}）${i === 1 ? " ★" : ""}</h3>${x.candidate ? `<p class="cfg">${badge(x.candidate.provider, x.candidate.provider === "AWS" ? "aws" : "azure")} ${x.candidate.service} ${x.candidate.sku} × ${x.candidate.replicas}</p><p class="money-big">${yen(x.candidate.monthlyCost)}<span> / 月（年額 ${yen(x.candidate.yearlyCost)}）</span></p><p>充足率 ${satBar(x.candidate.satisfaction.rate)}</p>${costBar(x.candidate.items)}<p>ボトルネック: ${x.candidate.bottleneck} / DB: ${escaped(x.candidate.dbSku)}</p><p>可用性 ${(x.candidate.availability.availability * 100).toFixed(2)}%（停止 ${x.candidate.availability.downtimeMinPerMonth.toFixed(1)}分/月）/ ${x.candidate.availability.drLabel} / RTO ${x.candidate.availability.rto} / RPO ${x.candidate.availability.rpo}</p>` : "<p>推奨構成なし（目標を満たす完全な費用の候補がありません）</p>"}</div>`).join("");
  const front = CloudSizing.paretoFront(candidates);
  drawScatter(candidates, front, recommended);
  table($("pareto"), ["月額", "需要充足率", "構成"], front.map(c => `<tr><td>${yen(c.monthlyCost)}</td><td>${pct(c.satisfaction.rate)}</td><td>${c.provider} ${c.service} ${c.sku} × ${c.replicas}</td></tr>`));
  renderMap(profile, profileReview);
}
function renderMap(p, profileReview) {
  if (profileReview?.pending.length || p.estimate_status === "analysis_only") {
    $("heatmap").textContent = profileReview?.pending.join(" ") || "需要が未確認です。";
    return;
  }
  const map = CloudSizing.heatmap(p, catalog, { ...opts(), provider: $("mapProvider").value || undefined, trialCount: 2000 });
  const cell = (uf, cf) => map.cells.find(c => c.userFactor === uf && c.cpuFactor === cf);
  const cls = f => f.includes("Lambda") ? "fn" : f.includes("Fargate") || f.includes("Container") ? "ct" : f.includes("EC2") || f.includes("Virtual") ? "vm" : f.includes("Beanstalk") || f.includes("App Service") ? "web" : f.includes("EKS") || f.includes("AKS") ? "k8s" : "none";
  $("heatmap").innerHTML = `<table><thead><tr><th>CPU時間倍率 ＼ 利用者倍率</th>${map.userFactors.map(u => `<th>×${u}（${cell(u, map.cpuFactors[0]).users}人）</th>`).join("")}</tr></thead><tbody>${map.cpuFactors.map(cf => `<tr><th>×${cf}</th>${map.userFactors.map(uf => { const c = cell(uf, cf); return `<td class="cell ${cls(c.family)}">${c.family}<br>${c.sku ? `${c.sku} × ${c.replicas}<br>${yen(c.monthlyCost)} / ${pct(c.satisfaction)}` : ""}</td>`; }).join("")}</tr>`).join("")}</tbody></table>`;
}
$("file").addEventListener("change", async e => {
  const file = e.target.files[0];
  if (!file) return;
  $("profileText").value = await file.text();
  profileImported = true;
  render();
});
$("profileText").addEventListener("input", () => { profileImported = true; });
$("priceFile").addEventListener("change", async e => {
  const file = e.target.files[0]; if (!file) return;
  try {
    const result = CloudSizing.applyPriceTable(catalog, JSON.parse(await file.text()));
    catalog = result.catalog;
    const unmatched = result.unmatched.length ? ` / 未一致 ${result.unmatched.join("、")}` : "";
    $("priceStatus").textContent = `取り込み済み　価格 ${result.applied}件 / ストレージ性能 ${result.storageApplied}件${unmatched}`;
    render();
  } catch (error) {
    $("priceStatus").textContent = `カタログ補足の読み込みエラー　${error.message}`;
  }
});
$("availTarget").addEventListener("change", render); $("dr").addEventListener("change", render);
$("run").addEventListener("click", render);
$("runMap").addEventListener("click", render);
$("mapProvider").addEventListener("change", render);
loadDefaults().catch(e => { $("profileSummary").textContent = `初期データ読み込み失敗: ${e.message}（file:// の場合はJSONを貼り付けて再計算してください）`; });
