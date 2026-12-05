"use strict";
const E = globalThis.DataArch, SC = globalThis.DataArchScenarios;
const $ = (id) => document.getElementById(id);
const fmt = (n, d = 0) => n == null || !isFinite(n) ? "—" : Number(n).toLocaleString("ja-JP", { maximumFractionDigits: d });
let profile = null, results = [], mc = null, currentOpts = {};

function opts() {
  return { liveRetentionDays: Number($("retention").value), syncId: $("sync").value || null, useCache: $("cache").checked };
}
function loadProfile(p) {
  const errors = E.validateProfile(p);
  profile = p; $("profileText").value = JSON.stringify(p, null, 1);
  if (errors.length) { $("profileSummary").textContent = `入力エラー: ${errors.join(" / ")}`; return; }
  $("profileSummary").textContent = `${p.name} / データセット ${p.datasets.length} 件 / クエリ ${p.queries.length} 件 / 単価は合成単価（実価格ではない）`;
  run();
}
function table(headers, rows, rowClasses = []) {
  const wrap = document.createElement("div"); wrap.className = "table-scroll";
  const t = document.createElement("table");
  t.innerHTML = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
  const tb = document.createElement("tbody");
  rows.forEach((r, i) => { const tr = document.createElement("tr"); if (rowClasses[i]) tr.className = rowClasses[i]; tr.innerHTML = r.map((c) => `<td>${c}</td>`).join(""); tb.append(tr); });
  t.append(tb); wrap.append(t); return wrap;
}
function renderSummary(best, feas) {
  const host = $("summaryCards"); host.replaceChildren();
  const card = (label, value, sub, hero = false, accent = false) => {
    const d = document.createElement("div"); d.className = "kpi" + (hero ? " hero" : "");
    d.innerHTML = `<span class="kpi-label">${label}</span><strong class="${accent ? "accent" : ""}">${value}</strong><span>${sub}</span>`;
    return d;
  };
  if (!feas.length) {
    host.append(card("推奨構成", "適合構成なし", "制約を満たす候補がありません。判断不能として扱います。", true));
    $("summaryNote").textContent = "鮮度・整合性・保存期間などの Hard Constraint を満たす構成が存在しません。未確認事項を確認してから再評価してください。";
    return;
  }
  const mcBest = mc?.find((m) => m.archId === best.archId);
  const reduction = best.liveBefore.cpuSecPerDay > 0 ? (1 - best.liveAfter.cpuSecPerDay / best.liveBefore.cpuSecPerDay) * 100 : 0;
  host.append(
    card("推奨構成（費用最小の適合構成）", `${best.archId}: ${best.name}`, best.components.map((c) => E.COMPONENTS[c] || c).join("＋"), true, true),
    card("月額費用（合成単価）", fmt(best.costs.totalMonthly), mcBest ? `モンテカルロ P50 ${fmt(mcBest.cost.p50)} / P90 ${fmt(mcBest.cost.p90)}` : "単価は合成値で実価格ではない"),
    card("Live DB 負荷", `${fmt(best.liveAfter.cpuSecPerDay)} CPU秒/日`, `分離前 ${fmt(best.liveBefore.cpuSecPerDay)} から ${fmt(reduction, 0)}% 削減（同期の追加負荷を含む）`),
    card("同期方式", best.sync ? best.sync.name : "なし", best.sync ? `最大鮮度遅延 約${fmt(best.sync.delaySec)}秒` : best.syncReason),
    card("作成する Data Mart", best.marts.selected.join(", ") || "なし", best.marts.selected.length ? "損益分岐を満たした候補のみ" : "直接集計の方が安い、または候補なし"),
  );
  $("summaryNote").textContent = "負荷削減と費用削減は別物です。固定容量型DBの契約費は、負荷が下がっても契約容量や台数が変わらなければ直ちには減りません。";
}
function renderClassification(best) {
  const host = $("classTables"); host.replaceChildren();
  host.append(table(["テーブル", "分類", "容量GB", "増加GB/日", "現在の配置", "推奨配置", "配置理由", "未確認事項"],
    best.placements.map((p) => {
      const d = profile.datasets.find((x) => x.id === p.id);
      const unk = [d.dailyGrowthGB == null ? "増加量" : "", d.retentionDays == null ? "保存期間" : "", d.replicable == null ? "複製可否" : ""].filter(Boolean).join("・") || "—";
      return [p.table, p.kind, fmt(p.liveGB + p.offGB, 1), fmt(d.dailyGrowthGB, 3), "Live DB（正本）",
        p.movedTo ? `${E.COMPONENTS[p.movedTo]}へ移動（保持超過分）` : p.copies.length ? `${p.copies.map((c) => E.COMPONENTS[c]).join("、")}へ複製` : "Live DB",
        p.reasons.join(" ") || "—", unk];
    })));
  host.append(table(["クエリ", "業務目的", "分類", "実行回数/日", "鮮度要求", "現在の実行先", "推奨実行先", "理由"],
    best.queryPlans.map((pl) => {
      const src = profile.queries.find((x) => x.id === pl.id);
      return [pl.id, pl.purpose, pl.kind, fmt(pl.execPerDay), src.freshnessSec == null ? "UNKNOWN" : `${src.freshnessSec}秒`, "Live DB",
        `${E.COMPONENTS[pl.to] || pl.to}${pl.confirmed ? "" : "（未確定）"}`, pl.reasons.join(" ")];
    })));
}
function diagram(best) {
  const boxes = { live: [10, 120], replica: [10, 240], cache: [240, 240], sync: [240, 120], lake: [480, 20], lakeQuery: [480, 120], warehouse: [480, 120], lakehouse: [480, 120], mart: [480, 230] };
  const present = Object.keys(boxes).filter((c) => best.loads[c]);
  let svg = `<svg viewBox="0 0 760 320" width="100%" role="img" aria-label="データアーキテクチャ構成図">`;
  for (const c of present) {
    const [x, y] = boxes[c], L = best.loads[c];
    const truth = c === "live" ? "【正本】" : c === "cache" ? "【揮発・複製】" : c === "sync" || c === "lakeQuery" ? "【処理】" : "【複製/移動先】";
    const cls = c === "live" ? "box truth" : c === "sync" || c === "lakeQuery" ? "box process" : "box copy";
    const onTruth = c === "live" ? ` class="on-truth"` : "";
    const detail = c === "sync" ? `転送 ${fmt(best.syncGBPerDay, 2)}GB/日` : `${fmt(L.storageGB, 1)}GB / CPU ${fmt(L.cpuSecPerDay)}秒/日`;
    svg += `<rect x="${x}" y="${y}" width="180" height="58" rx="6" class="${cls}"/><text x="${x + 8}" y="${y + 20}"${onTruth}>${E.COMPONENTS[c] || c} ${truth}</text><text x="${x + 8}" y="${y + 40}" class="small${c === "live" ? " on-truth" : ""}">${detail}</text>`;
  }
  const lines = [["live", best.sync ? "sync" : null], ["sync", best.components.find((c) => ["warehouse", "lakehouse", "lake", "mart"].includes(c))], ["live", "replica"], ["live", "cache"], ["warehouse", "mart"], ["lakehouse", "mart"], ["lake", "lakeQuery"]];
  for (const [a, b] of lines) if (a && b && best.loads[a] && best.loads[b]) {
    const [x1, y1] = boxes[a], [x2, y2] = boxes[b];
    if (y1 === y2) svg += `<line x1="${x1 + 180}" y1="${y1 + 29}" x2="${x2}" y2="${y2 + 29}" class="edge"/>`;
    else if (x1 === x2) svg += `<line x1="${x1 + 90}" y1="${y1 + 58}" x2="${x2 + 90}" y2="${y2}" class="edge"/>`;
    else svg += `<line x1="${x1 + 180}" y1="${y1 + 29}" x2="${x2}" y2="${y2 + 29}" class="edge"/>`;
  }
  const byDest = {};
  for (const pl of best.queryPlans.filter((p) => p.to !== "live")) {
    if (!boxes[pl.to] || !best.loads[pl.to]) continue;
    (byDest[pl.to] ||= []).push(pl);
  }
  for (const [dest, plans] of Object.entries(byDest)) {
    const [x, y] = boxes[dest];
    const total = plans.reduce((s, p) => s + p.execPerDay, 0);
    svg += `<text x="${x + 8}" y="${y + 74}" class="small">← ${plans.map((p) => p.id).join(", ")}（計${fmt(total)}回/日）</text>`;
  }
  $("diagram").innerHTML = svg + "</svg>";
}
function renderArchTable(best) {
  const feasBest = results.filter((r) => r.feasible).reduce((a, r) => (a == null || r.costs.totalMonthly < a.costs.totalMonthly ? r : a), null);
  $("archTable").replaceWith(Object.assign(table(["構成", "適合", "月額費用（合成単価）", "Live CPU秒/日", "Live容量GB", "同期", "選定Mart", "除外・警告理由"],
    results.map((r) => [`${r.archId}: ${r.name}`, `<span class="badge ${r.feasible ? "ok" : "ng"}">${r.feasible ? "適合" : "不適合"}</span>`, fmt(r.costs.totalMonthly), fmt(r.liveAfter.cpuSecPerDay), fmt(r.loads.live.storageGB, 1),
      r.sync ? `${r.sync.name}（遅延${fmt(r.sync.delaySec)}秒）` : r.syncReason, r.marts.selected.join(",") || "—",
      [...r.violations, ...r.warnings].join(" / ") || "—"]),
    results.map((r) => (!r.feasible ? "ng" : r === feasBest ? "best" : ""))), { id: "archTable", className: "table-scroll" }));
  const rank = E.rankPurposes(profile, results, opts());
  $("purposeRank").textContent = rank.noFeasible ? "適合構成なし（判断不能）: 制約を満たす候補がありません。"
    : `目的別: 費用最小=${rank.costMin} / Live負荷最小=${rank.liveLoadMin} / 鮮度重視=${rank.freshness} / 単純さ=${rank.simplicity} / 将来の増加に備える=${rank.growthReady}（構成ID）。負荷削減と費用削減は別物で、固定容量型DBの契約費は負荷が下がっても直ちには減りません。`;
}
function bar(label, before, after, unit) {
  const max = Math.max(before, after, 1e-9), d = document.createElement("div"); d.className = "bar-row";
  d.innerHTML = `<span>${label}</span><div class="bar before" style="width:${before / max * 100}%"></div><b>${fmt(before)}${unit}（分離前）</b>` +
    `<div class="bar after" style="width:${after / max * 100}%"></div><b>${fmt(after)}${unit}（分離後）</b>`;
  return d;
}
function renderLoads() {
  const r = results.find((x) => x.archId === $("loadArch").value) || results[0]; if (!r) return;
  const host = $("loadCompare"); host.replaceChildren();
  host.append(bar("Live CPU秒/日", r.liveBefore.cpuSecPerDay, r.liveAfter.cpuSecPerDay, ""), bar("Live クエリ数/日", r.liveBefore.queriesPerDay, r.liveAfter.queriesPerDay, ""), bar("Live 読取GB/日", r.liveBefore.readGBPerDay, r.liveAfter.readGBPerDay, ""));
  const note = document.createElement("p"); note.className = "note";
  note.textContent = `同期による追加負荷: Live CPU ${fmt(r.syncCpuOnLivePerDay)}秒/日、転送 ${fmt(r.syncGBPerDay, 2)}GB/日。分析の移動による削減から差し引いて表示しています。`;
  host.append(note);
  if (mc) {
    const rows = mc.map((m) => { const src = results.find((x) => x.archId === m.archId); return [src.name, `${fmt(m.cost.p50)}/${fmt(m.cost.p80)}/${fmt(m.cost.p90)}`, `${fmt(m.liveCpu.p50)}/${fmt(m.liveCpu.p90)}`, `${fmt(m.storage.p50, 1)}/${fmt(m.storage.p90, 1)}`, fmt(m.freshnessRate * 100, 1) + "%", m.budgetExceedRate == null ? "—" : fmt(m.budgetExceedRate * 100, 1) + "%", fmt(m.jointRate * 100, 1) + "%"]; });
    $("mcResult").replaceChildren(Object.assign(document.createElement("h3"), { textContent: `モンテカルロ（試行 ${fmt(mc[0].trials)} 回、シード ${mc[0].seed}、共通乱数を全構成で共有）` }),
      table(["構成", "月額費用 P50/P80/P90", "Live CPU P50/P90", "容量GB P50/P90", "鮮度達成率", "予算超過確率", "同時充足率"], rows),
      Object.assign(document.createElement("p"), { className: "note", textContent: "各分位は試行ごとに合計した分布から算出し、コンポーネント別の P90 を加算していません。達成率はサービス可用性・SLA ではありません。" }));
  }
}
function renderMarts(best) {
  const rows = [];
  for (const r of results) for (const m of r.marts.evaluations) {
    const src = (profile.martCandidates || []).find((x) => x.id === m.id); if (!src) continue;
    const q0 = profile.queries.find((x) => x.id === (m.queries || [])[0]); if (!q0) continue;
    const be = E.martBreakEven({ cDirect: q0.cpuSecPerExec || 5, cRead: (q0.cpuSecPerExec || 5) * (m.type === "view" ? 1 : 0.05), refreshPerDay: m.refreshPerDay || 0, cRefresh: m.refreshCpuSec || 0, queriesPerDay: q0.execPerDay || 0 });
    // 費用は対象クエリ全体の合算。損益分岐クエリ数だけは式の定義上、先頭クエリ基準の参考値
    rows.push([`${r.archId}: ${m.name}`, m.type || "materialized", fmt(m.directCpuPerDay), fmt(m.readCpuPerDay + m.refreshCpuPerDay), be.breakEvenQueries === Infinity ? "—" : fmt(be.breakEvenQueries), r.marts.selected.includes(m.id) ? "作成する" : "作成しない", m.note]);
  }
  $("martTable").replaceChildren(table(["候補（構成: Mart）", "種別", "直接集計CPU秒/日（対象全体）", "Mart費用CPU秒/日（参照+更新）", "損益分岐クエリ数/日（先頭クエリ基準）", "判定", "備考"], rows));
  // 損益分岐図: 最初の材料化Mart候補について Q を横軸に2直線を描く
  const m0 = (profile.martCandidates || []).find((m) => m.type !== "view"), q0 = m0 && profile.queries.find((x) => x.id === (m0.queries || [])[0]);
  if (!m0 || !q0) { $("martChart").innerHTML = "<p class='note'>Data Mart候補がありません。</p>"; return; }
  const cD = q0.cpuSecPerExec || 5, cR = cD * 0.05, fixed = (m0.refreshPerDay || 0) * (m0.refreshCpuSec || 0);
  const be = E.martBreakEven({ cDirect: cD, cRead: cR, refreshPerDay: m0.refreshPerDay || 0, cRefresh: m0.refreshCpuSec || 0, queriesPerDay: q0.execPerDay || 0 });
  const qMax = Math.max((q0.execPerDay || 0) * 1.5, be.breakEvenQueries === Infinity ? 1000 : be.breakEvenQueries * 1.5);
  const yMax = qMax * cD * 1.1, X = (v) => 50 + v / qMax * 640, Y = (v) => 210 - v / yMax * 180;
  $("martChart").innerHTML = `<svg viewBox="0 0 720 240" width="100%" role="img" aria-label="Data Mart損益分岐図"><line x1="50" y1="210" x2="690" y2="210" class="axis"/><line x1="50" y1="210" x2="50" y2="20" class="axis"/>` +
    `<line x1="${X(0)}" y1="${Y(0)}" x2="${X(qMax)}" y2="${Y(qMax * cD)}" class="direct"/><line x1="${X(0)}" y1="${Y(fixed)}" x2="${X(qMax)}" y2="${Y(fixed + qMax * cR)}" class="mart"/>` +
    (be.breakEvenQueries !== Infinity ? `<line x1="${X(be.breakEvenQueries)}" y1="210" x2="${X(be.breakEvenQueries)}" y2="${Y(be.breakEvenQueries * cD)}" class="be"/><text x="${X(be.breakEvenQueries) + 4}" y="200" class="small">損益分岐 ${fmt(be.breakEvenQueries)}回/日</text>` : "") +
    `<text x="520" y="${Y(qMax * cD) - 4}" class="small">直接集計 Q×${cD}</text><text x="520" y="${Y(fixed + qMax * cR) - 4}" class="small">Mart Q×${cR}+更新${fmt(fixed)}</text></svg>`;
}
function run() {
  if (!profile) return;
  currentOpts = opts();
  results = E.ARCHITECTURES.map((a) => E.evaluate(profile, a.id, currentOpts));
  const feas = results.filter((r) => r.feasible);
  const best = feas.length ? feas.reduce((a, b) => (a.costs.totalMonthly <= b.costs.totalMonthly ? a : b)) : results[0];
  mc = E.monteCarlo(profile, E.ARCHITECTURES.map((a) => a.id), { trials: Math.min(100000, Math.max(100, Number($("trials").value) || 10000)), seed: Number($("seed").value) || 42, opts: currentOpts });
  renderSummary(best, feas); renderClassification(best); diagram(best); renderArchTable(best);
  const sel = $("loadArch");
  sel.replaceChildren(...E.ARCHITECTURES.map((a) => Object.assign(document.createElement("option"), { value: a.id, textContent: `${a.id}: ${a.name}` })));
  sel.value = best.archId; renderLoads(); renderMarts(best);
  $("splitOut").replaceChildren(table(["コンポーネント", "役割", "CPU秒/日", "クエリ/日", "読取GB/日", "保存GB", "同期間隔秒", "鮮度秒", "永続性"],
    E.splitWorkloads(profile, best, mc).map((w) => [w.component, w.role, fmt(w.cpuSecPerDay), fmt(w.queriesPerDay), fmt(w.readGBPerDay, 1), fmt(w.storageGB, 1), w.syncIntervalSec ?? "—", w.freshnessSec ?? "—", w.persistence])));
  const ret = E.retentionComparison(profile, best.archId, currentOpts);
  $("evidence").replaceChildren(
    table(["Live保持期間", "Live容量GB", "月額費用", "適合"], ret.map((r) => [r.days, fmt(r.liveStorageGB, 1), fmt(r.totalMonthly), r.feasible ? "適合" : "不適合"])),
    Object.assign(document.createElement("p"), { className: "note", textContent: `仮定: ${(profile.assumptions || []).join(" / ") || "—"}` }),
    Object.assign(document.createElement("p"), { className: "note", textContent: `未確認事項: ${E.collectUnknowns(profile).join(" / ") || "なし"}` }),
    Object.assign(document.createElement("p"), { className: "note", textContent: `仮定台帳: ledger.yaml（記録 ${globalThis.DataArchLedger ? globalThis.DataArchLedger.entries.length : 0} 件）。容量・鮮度要求を変更すると配置と処理分担は再評価されます。入力はファイルに保存されません。` }));
}
function runMap() {
  const type = $("mapType").value, host = $("selectionMap");
  const scale = (base, fn) => { const p = JSON.parse(JSON.stringify(profile)); fn(p); return p; };
  let headers, cells = [];
  if (type === "volumeFreq") {
    headers = ["容量＼分析頻度", "×0.1", "×1", "×5", "×20"];
    for (const vm of [0.1, 1, 5, 20]) { const row = [`容量×${vm}`]; for (const qm of [0.1, 1, 5, 20]) row.push(E.evaluateCell(scale(profile, (p) => { for (const d of p.datasets) { d.currentGB = (d.currentGB || 1) * vm; } for (const q of p.queries) if (E.classifyQuery(q).kind !== "oltp_write" && E.classifyQuery(q).kind !== "txn_read") q.execPerDay = (q.execPerDay || 0) * qm; }), currentOpts).label); cells.push(row); }
  } else if (type === "freshFreq") {
    headers = ["鮮度要求＼分析頻度", "×0.1", "×1", "×5", "×20"];
    for (const fs of [30, 300, 3600, 86400]) { const row = [`${fs}秒`]; for (const qm of [0.1, 1, 5, 20]) row.push(E.evaluateCell(scale(profile, (p) => { for (const q of p.queries) { if (E.classifyQuery(q).kind !== "oltp_write" && E.classifyQuery(q).kind !== "txn_read") { q.freshnessSec = fs; q.execPerDay = (q.execPerDay || 0) * qm; } } }), currentOpts).label); cells.push(row); }
  } else {
    headers = ["保持期間＼増加量", "×0.5", "×1", "×3", "×10"];
    for (const rd of [30, 90, 365, 1095]) { const row = [`${rd}日`]; for (const gm of [0.5, 1, 3, 10]) row.push(E.evaluateCell(scale(profile, (p) => { for (const d of p.datasets) { d.retentionDays = rd; d.dailyGrowthGB = (d.dailyGrowthGB || 0) * gm; } }), { ...currentOpts, liveRetentionDays: Math.min(rd, 90) }).label); cells.push(row); }
  }
  const t = table(headers, cells); t.querySelector("table").classList.add("heatmap");
  for (const td of t.querySelectorAll("tbody td")) if (!td.cellIndex) continue; else td.dataset.arch = td.textContent.trim();
  const legend = document.createElement("p"); legend.className = "map-legend";
  legend.innerHTML = E.ARCHITECTURES.map((a) => `<span><i data-arch="${a.id}"></i>${a.id}: ${a.name}</span>`).join("") + `<span><i data-arch="適合なし"></i>適合なし</span>`;
  host.replaceChildren(t, legend, Object.assign(document.createElement("p"), { className: "note", textContent: "各セルで全候補を実際に評価した結果です（固定の色分けではありません）。セル色は選定された構成IDに対応します。" }));
  const colors = { A: "#e8f3ed", B: "#dcefe6", C: "#d7ecf5", D: "#e3e9f7", E: "#f3e8d2", F: "#f7e0e0", "適合なし": "#eceff1" };
  for (const i of legend.querySelectorAll("i")) i.style.background = colors[i.dataset.arch] || "#fff";
}

$("scenario").replaceChildren(...SC.scenarios.map((s) => Object.assign(document.createElement("option"), { value: s.id, textContent: s.name })));
$("sync").append(...E.SYNC_OPTIONS.map((s) => Object.assign(document.createElement("option"), { value: s.id, textContent: s.name })));
$("scenario").addEventListener("change", () => loadProfile(JSON.parse(JSON.stringify(SC.scenarios.find((s) => s.id === $("scenario").value).profile))));
$("file").addEventListener("change", async () => { const f = $("file").files[0]; if (!f) return; try { loadProfile(E.parseProfile(await f.text())); } catch (e) { $("profileSummary").textContent = `読み込み失敗: ${e.message}`; } });
$("profileText").addEventListener("change", () => { try { loadProfile(E.parseProfile($("profileText").value)); } catch (e) { $("profileSummary").textContent = `読み込み失敗: ${e.message}`; } });
$("run").addEventListener("click", run);
$("loadArch").addEventListener("change", renderLoads);
$("runMap").addEventListener("click", runMap);
loadProfile(JSON.parse(JSON.stringify(SC.scenarios[0].profile)));
