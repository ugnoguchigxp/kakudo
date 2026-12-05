(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const formatter = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
  const fmt = (value) => value == null ? "—" : formatter.format(value);
  const pct = (value) => value == null ? "—" : fmt(value * 100) + "%";
  const min = (value) => value == null ? "—" : fmt(value) + "分";
  const states = { down: "停止", degraded: "異常あり", healthy: "正常の観測あり", unknown: "未確認" };
  const strength = { STRONGLY_SUPPORTED: "強い支持", SUPPORTED: "支持あり", POSSIBLE: "可能性あり",
    CONTRADICTED: "矛盾あり", UNKNOWN: "原因不明" };
  const status = { FEASIBLE: "条件確認済み", CONDITIONAL: "条件付き", REJECTED: "除外", MANUAL_REVIEW: "要確認" };
  const eventNames = {
    service_unavailable: "Service応答失敗", component_healthy: "正常性確認", component_down: "停止確認",
    component_degraded: "性能低下", job_failed: "ジョブ失敗", job_completed: "ジョブ完了", request_timeout: "応答タイムアウト",
    probe_result: "調査結果", retry_rate_threshold: "リトライ増加", deployment_applied: "デプロイ",
    configuration_changed: "設定変更", monitor_unavailable: "監視の途絶", transaction_timeout: "処理結果の応答途絶",
    transaction_status: "連携先の処理結果", peer_session_lost: "接続セッション喪失", resolver_failure: "名前解決失敗",
    clock_offset_detected: "時計のずれ", kernel_process_killed: "カーネルによるプロセス終了", cpu_sample: "CPU使用率",
    auth_failure: "認証失敗", throughput_drop: "処理量の低下", queue_growth: "キュー増加", rollback_completed: "切り戻し完了",
    recovery_started: "復旧作業開始", business_resumed: "業務処理再開", unclassified_log: "未分類ログ",
    connection_limit_reached: "接続上限到達", lock_wait_threshold: "ロック待ち上限超過", quota_rejected: "クォータ超過",
    commit_ack_missing: "コミット応答の欠落", route_unreachable: "経路到達不能", process_exited: "プロセス終了",
    certificate_validity_failed: "証明書の有効性確認に失敗", canary_version_error: "新バージョンの応答異常",
    server_unavailable: "連携先の応答なし", db_wait_chain: "DBの待機チェーン",
  };
  const outcomeNames = { abnormal: "異常を確認", normal: "正常を確認", inconclusive: "判断できない" };
  const labels = { replay: "再処理する", skip: "再処理不要", hold: "保留" };

  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function option(value, text) {
    const el = element("option", text);
    el.value = value;
    return el;
  }

  function replaceOptions(select, items, preferred) {
    const previous = preferred ?? select.value;
    select.replaceChildren(...items.map(([value, text]) => option(value, text)));
    if (items.some(([value]) => previous === value)) select.value = previous;
  }

  function table(region, headings, rows, empty = "表示する項目がありません。") {
    if (!rows.length) {
      region.replaceChildren(element("p", empty, "subtle"));
      return;
    }
    const result = element("table");
    const thead = element("thead"), header = element("tr"), body = element("tbody");
    for (const heading of headings) {
      const item = element("th", heading);
      item.scope = "col";
      header.append(item);
    }
    for (const row of rows) {
      const tr = element("tr");
      for (const cell of row) {
        const td = element("td");
        if (cell instanceof Node) td.append(cell);
        else td.textContent = String(cell ?? "—");
        tr.append(td);
      }
      body.append(tr);
    }
    thead.append(header);
    result.append(thead, body);
    region.replaceChildren(result);
  }

  const tag = (text, state) => element("span", text, "state " + state);
  const methodLabel = (item) => item.probability == null ? strength[item.strength] : pct(item.probability);

  function showCauses(report, name) {
    const evidence = new Map(report.observationSet.events.map((event) => [event.id, event]));
    const candidates = report.diagnosis.ranked.slice(0, 5);
    const unknown = report.diagnosis.ranked.find(({ id }) => id === "UNKNOWN_OTHER");
    if (unknown && !candidates.includes(unknown)) candidates.push(unknown);
    const displayEvidence = (items) => items.map(({ id, reason }) => {
      const event = evidence.get(id);
      const sourcePlace = event?.file ? " · " + event.file + (event.line ? " " + event.line + "行" : "") : "";
      return [reason, eventNames[event?.eventType] ?? event?.eventType, event?.source, id + sourcePlace].filter(Boolean).join(" · ");
    });
    $("cause-method").textContent = report.diagnosis.probability.method === "bayesian" ? "指定した確率モデル" : "定性的な支持度";
    $("cause-list").replaceChildren(...candidates.map((item, index) => {
      const entry = element("details", null, "cause-entry");
      entry.dataset.hypothesis = item.id;
      entry.open = index === 0;
      const head = element("summary");
      const meta = element("span", null, "cause-meta");
      meta.append(element("strong", item.label, "cause-name"), tag(methodLabel(item),
        item.strength.endsWith("SUPPORTED") ? "good" : item.strength === "CONTRADICTED" ? "bad" : ""),
      element("span", item.components.length ? item.components.map(name).join(" / ") : "", "cause-target"));
      head.append(meta);
      const explanation = element("dl", null, "cause-evidence");
      function detail(label, items) {
        const value = element("dd");
        if (!items.length) value.textContent = "なし";
        else {
          const list = element("ul");
          list.append(...items.map((text) => element("li", text)));
          value.append(list);
        }
        explanation.append(element("dt", label), value);
      }
      detail("支持する証拠", displayEvidence(item.supports));
      detail("矛盾する証拠", displayEvidence(item.contradicts));
      detail("未確認事項", item.missing);
      detail("推定根拠", [...item.rationale, "想定影響 " + item.impact.sites.length + "拠点・API " + item.impact.apis.length +
        "件・Batch " + item.impact.jobs.length + "件"]);
      entry.append(head, explanation);
      return entry;
    }));
    table($("cause-table"), ["順位", "候補", "対象", "支持度", "支持の観測", "矛盾の観測", "未確認"],
      report.diagnosis.ranked.map((item) => [item.rank, item.label, item.components.map(name).join(" / "),
        methodLabel(item), item.supports.map(({ id }) => id).join("、"), item.contradicts.map(({ id }) => id).join("、"), item.missing.join("、")]));
  }

  function graphView(report, siteId, name) {
    const graph = globalThis.IncidentTopology.connect(report.topology);
    const { nodes, edges } = graph;
    const local = [...nodes.values()].filter((item) => item.siteId === siteId);
    const roots = local.filter(({ kind }) => kind === "Business Transaction");
    const start = roots.length ? roots : local.length ? local : [...nodes.values()].slice(0, 10);
    const selected = new Set(start.flatMap(({ id }) => [...graph.dependencies(id)]));
    const visible = edges.filter((edge) => selected.has(edge.from) && (selected.has(edge.to) || edge.kind === "failover_to"));
    visible.filter(({ kind }) => kind === "failover_to").forEach(({ to }) => selected.add(to));
    table($("edge-table"), ["起点", "関係", "接続先", "確認状況"], visible.map((edge) =>
      [name(edge.from), edge.kind, name(edge.to), edge.confirmed ? "確認済み" : "未確認"]));
    return { nodes: [...selected].map((id) => nodes.get(id)), edges: visible };
  }

  function drawTopology(canvas, model, report) {
    const width = Math.max(565, canvas.parentElement.clientWidth);
    const lanes = [[], [], [], []];
    const selected = new Set(report.diagnosis.ranked[0].components);
    const affected = new Set(report.diagnosis.observedImpact.nodes);
    for (const item of model.nodes) {
      const lane = item.kind === "Business Transaction" ? 0 : ["API Service", "Batch Job"].includes(item.kind) ? 1 :
        ["VM", "Container", "Worker", "Process", "OS", "VPN Gateway"].includes(item.kind) ? 2 : 3;
      lanes[lane].push(item);
    }
    const graphHeight = Math.max(214, 28 + 39 * Math.max(...lanes.map((lane) => lane.length)));
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = width * scale;
    canvas.height = graphHeight * scale;
    canvas.style.width = width + "px";
    canvas.style.height = graphHeight + "px";
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    const laneWidth = width / lanes.length, boxWidth = laneWidth - 29, boxHeight = 31;
    const positions = new Map();
    const palette = { down: ["#a13036", "#fbecef"], degraded: ["#8a5218", "#fdf2df"], healthy: ["#1b6951", "#eaf5ef"], unknown: ["#526a7d", "#fff"] };
    lanes.forEach((lane, col) => {
      const x = col * laneWidth + 12;
      const margin = Math.max(12, (graphHeight - lane.length * 39) / 2);
      lane.forEach((modelNode, index) => positions.set(modelNode.id, { x, y: margin + 39 * index, modelNode }));
    });
    for (const edge of model.edges) {
      const a = positions.get(edge.from), b = positions.get(edge.to);
      if (!a || !b) continue;
      const onRight = b.x > a.x, sameLane = b.x === a.x;
      const x1 = a.x + (onRight ? boxWidth : 0), x2 = b.x + (onRight || sameLane ? 0 : boxWidth);
      const y1 = a.y + boxHeight / 2, y2 = b.y + boxHeight / 2;
      const midpoint = sameLane ? x1 - 7 : (x1 + x2) / 2;
      ctx.lineWidth = 1;
      ctx.strokeStyle = selected.has(edge.to) ? "#5c428b" : "#9caebc";
      ctx.setLineDash(!edge.confirmed || edge.kind === "failover_to" ? [3, 3] : []);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.bezierCurveTo(midpoint, y1, midpoint, y2, x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);
      const direction = onRight || sameLane ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(x2 + direction * 4, y2 - 2.5);
      ctx.lineTo(x2, y2);
      ctx.lineTo(x2 + direction * 4, y2 + 2.5);
      ctx.stroke();
    }
    for (const { x, y, modelNode } of positions.values()) {
      const estimated = modelNode.health === "unknown" && affected.has(modelNode.id);
      const [color, fill] = estimated ? palette.degraded : palette[modelNode.health] ?? palette.unknown;
      ctx.lineWidth = selected.has(modelNode.id) ? 1.8 : 1;
      ctx.strokeStyle = selected.has(modelNode.id) ? "#5c428b" : color;
      ctx.fillStyle = selected.has(modelNode.id) && modelNode.health === "unknown" ? "#f0eafa" : fill;
      ctx.setLineDash(estimated ? [3, 2] : []);
      ctx.beginPath();
      ctx.roundRect(x, y, boxWidth, boxHeight, 4);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 6, y + 1, boxWidth - 11, boxHeight - 1);
      ctx.clip();
      ctx.fillStyle = "#23394c";
      ctx.font = "600 11px system-ui";
      let title = modelNode.name;
      if (ctx.measureText(title).width > boxWidth - 12) {
        do { title = title.slice(0, -1); } while (title && ctx.measureText(title + "…").width > boxWidth - 12);
        title += "…";
      }
      ctx.fillText(title, x + 6, y + 13);
      ctx.fillStyle = color;
      ctx.font = "9px system-ui";
      ctx.fillText(modelNode.kind, x + 6, y + 25);
      ctx.restore();
    }
  }

  function showProbes(report, name) {
    const pending = report.probes.all.filter((item) => !item.done);
    const visible = pending.slice(0, 12);
    const evidence = report.probes.required;
    $("probe-required").replaceChildren(...(evidence.length ? [element("p", "必須確認 " + evidence.map((item) => item.label +
      "（" + name(item.target) + (item.feasible ? "" : "・権限または手段が未確認") + "）").join("、"))] : []));
    table($("probe-table"), ["調査", "対象", "予想時間", "情報利得または識別数", "権限", "副作用・実施条件", "想定結果"],
      visible.map((item) => [item.label, name(item.target), min(item.minutes),
        item.informationGainBits == null ? fmt(item.distinguishedPairs) + "組" :
          fmt(item.informationGainBits) + " bit / " + fmt(item.efficiency) + " bit/分",
        item.permission, item.sideEffects + (item.feasible ? "" : "・権限または実施手段が未確認"), item.outcomes.map((outcome) => outcomeNames[outcome]).join(" / ")]),
      "追加できる調査がありません。");
    const choices = pending.filter((item) => item.safe && item.feasible);
    replaceOptions($("probe-picker"), choices.map((item) => [item.id, item.label + "（" + name(item.target) + "）"]));
    $("apply-probe").disabled = !choices.length;
    $("probe-picker").disabled = !choices.length;
    $("probe-result").disabled = !choices.length;
  }

  function showTimeline(report, name, selectedSite) {
    const index = new Map(report.topology.nodes.map((item) => [item.id, item]));
    const source = new Map(report.observationSet.events.map((item) => [item.id, item]));
    const settings = $("time-zone").value;
    const zones = new Map(report.topology.sites.map(({ id, timeZone }) => [id, timeZone]));
    const clocks = new Map();
    function format(instant, zone) {
      if (!instant) return "時刻不明";
      try {
        if (!clocks.has(zone)) clocks.set(zone, new Intl.DateTimeFormat("ja-JP", { timeZone: zone, dateStyle: "short", timeStyle: "medium" }));
        return clocks.get(zone).format(new Date(instant));
      } catch {
        return instant;
      }
    }
    const zoneFor = (componentId) => settings !== "local" ? settings :
      zones.get(index.get(componentId)?.siteId ?? (zones.has(componentId) ? componentId : selectedSite)) ?? "UTC";
    const rows = report.timeline.events.slice(0, 180).map((item) => {
      const observation = source.get(item.id);
      const zone = zoneFor(item.componentId);
      const date = item.earliestUtc && item.latestUtc && item.earliestUtc !== item.latestUtc
        ? format(item.earliestUtc, zone) + " 〜 " + format(item.latestUtc, zone)
        : format(item.occurredAt ?? item.earliestUtc, zone);
      const ref = [observation.source, observation.file, observation.line ? observation.line + "行" : null].filter(Boolean).join(" · ");
      const event = eventNames[item.eventType] ?? item.eventType;
      const probeOutcome = item.eventType === "probe_result" ? outcomeNames[observation.outcome] : null;
      return [[date, settings === "local" ? zone : null, item.orderUncertain ? "順序に不確実性" : null].filter(Boolean).join(" · "),
        name(item.componentId) || observation.reportedComponent || "対象不明", event, ref,
        [probeOutcome ?? item.message, observation.freshness === "stale" ? "基準時刻では古い観測" : null].filter(Boolean).join(" · ") || "—"];
    });
    table($("timeline-table"), ["観測時刻", "対象", "イベント", "観測元", "内容"], rows, "観測記録がありません。");
    const started = report.timeline.incidentStartedAt ? "発生時刻 " + format(report.timeline.incidentStartedAt, zoneFor(null)) : "発生時刻未確認";
    const first = report.timeline.events.find(({ id }) => id === report.timeline.firstAnomaly);
    $("timeline-summary").textContent = started + " · " + (first ? "最初の異常を観測 " + format(first.earliestUtc, zoneFor(first.componentId)) :
      "最初の異常を未確認") + (report.timeline.events.length > 180 ? " · 180件を表示。全件はJSONに保存できます。" : "");
  }

  function metrics(region, values) {
    region.replaceChildren(...values.map(([label, value]) => {
      const cell = element("div");
      cell.append(element("dt", label), element("dd", value));
      return cell;
    }));
  }

  function reprocessing(report) {
    const value = report.reprocessing;
    metrics($("replay-metrics"), [["全件再処理の件数", fmt(value.total) + "件"], ["再処理不要", fmt(value.completed) + "件"],
      ["再処理対象", fmt(value.replayCount) + "件"], ["保留", fmt(value.heldCount) + "件"], ["件数削減率", pct(value.reduction)]]);
    $("replay-bar").replaceChildren(...[value.completed, value.replayCount, value.heldCount].map((count) => {
      const bar = element("span");
      bar.style.width = pct(value.total ? count / value.total : 0);
      return bar;
    }));
    $("lookup-cost").textContent = value.lookup.checks ? "状態照会 " + fmt(value.lookup.checks) + "件 · 作業 " +
      min(value.lookup.personMinutes) + " · 並行時 " + min(value.lookup.elapsedMinutes) + " · 費用 " + fmt(value.lookup.cost) : "";
    const fromOrder = new Map(value.replay.map((row, index) => [row.id, { index: index + 1, scope: row.scope }]));
    $("replay-groups").replaceChildren(...value.groups.map((group) => {
      const details = element("details", null, "replay-group");
      const ids = group.ids.slice(0, 55).map((id) => {
        const planned = fromOrder.get(id);
        return planned ? planned.index + ". " + id + (planned.scope ? " [" + planned.scope.join("、") + "]" : "") : id;
      });
      details.append(element("summary", labels[group.decision] + " " + fmt(group.count) + "件 · " + group.reason),
        element("p", ids.join("、") + (group.count > ids.length ? " … 全IDはJSONで確認できます。" : "")));
      return details;
    }));
  }

  function showDistribution(report, plan) {
    const estimate = report.recoveryTimeEstimate;
    const time = estimate.plans.find(({ planId }) => planId === plan?.id);
    if (!time) {
      $("time-metrics").replaceChildren();
      $("duration-chart").replaceChildren();
      $("estimate-note").textContent = "条件を確認できた計画の復旧時間を表示します。";
      return;
    }
    const distribution = time.recoveryMinutes;
    metrics($("time-metrics"), [["期待値", min(distribution.mean)], ["P50", min(distribution.p50)], ["P80", min(distribution.p80)],
      ["P90", min(distribution.p90)], ["P99", min(distribution.p99)], ["RTO達成率", pct(time.rtoProbability)]]);
    const histogram = element("div", null, "histogram");
    const highest = Math.max(1, ...time.histogram.map(({ count }) => count));
    histogram.setAttribute("role", "img");
    histogram.setAttribute("aria-label", "復旧時間のヒストグラム。最大頻度 " + fmt(highest) + "試行");
    for (const item of time.histogram) {
      const cell = element("span");
      cell.style.height = pct(item.count / highest);
      cell.title = min(item.low) + "〜" + min(item.high) + " · " + fmt(item.count) + "試行";
      histogram.append(cell);
    }
    const axis = element("div", null, "histogram-axis");
    axis.append(element("span", min(time.histogram[0]?.low)), element("span", min(time.histogram.at(-1)?.high)));
    $("duration-chart").replaceChildren(...(time.histogram.length ? [histogram, axis] : []));
    const backlog = report.backlog;
    $("estimate-note").textContent = estimate.confidence + " · 完了 " + fmt(time.completedTrials) + "/" + fmt(estimate.trials) +
      "試行 · seed " + estimate.seed + (backlog ? " · 最大滞留 " + fmt(time.backlogPeak.max) + "件 · 解消時間P50 " + min(time.clearanceMinutes.p50) : "");
  }

  function showPlan(report, plan, name) {
    const verification = plan?.verification;
    const results = verification ? [...verification.blocked, ...verification.excluded] : [];
    const nameForAction = (id) => plan?.steps.find((item) => item.id === id)?.label ?? id;
    $("plan-blockers").textContent = results.map(({ action, message }) => (action ? nameForAction(action) + " · " : "") + message).join("。");
    const res = plan ? verification.status : report.recovery.status;
    $("plan-status").textContent = status[res];
    $("plan-status").className = "state " + (res === "FEASIBLE" ? "good" : res === "REJECTED" ? "bad" : "caution");
    $("plan-note").textContent = plan ? "検討 " + fmt(report.recovery.search.evaluated) + "案 · 追加影響 " + fmt(plan.affectedSites.length) +
      "拠点 · 費用 " + fmt(plan.cost) + (res === "FEASIBLE" ? " · 操作失敗リスクの試算 " + pct(plan.residualRisk) : "") +
      (plan.temporary ? " · 暫定復旧" : "") : "前提が確認できるまで、下記の照会・調査を先に行います。";
    const phases = { investigate: "調査", restore: "復旧", permanent: "恒久対策", data: "業務データ" };
    table($("operation-table"), ["復旧操作・対象", "作業の区分", "開始–終了（分）", "操作の前提と先行作業", "確認方法"],
      (plan?.steps ?? report.recovery.safeChecks).map((step) => [[step.label, name(step.target)].join(" · "), phases[step.phase],
        step.startMinute == null ? min(step.minutes.base) : fmt(step.startMinute) + "–" + fmt(step.endMinute),
        [...(step.after ?? []).map(nameForAction), ...step.permissions, ...(step.approvalRequired ? ["担当者承認"] : []),
          ...(step.preconditions ?? step.conditions)].join("、"),
        step.verify ?? step.success]), "計画内に追加の操作はありません。");
    showDistribution(report, plan);
  }

  function showPlans(report) {
    table($("plan-table"), ["復旧案", "計画の状態", "操作数", "復旧操作時間", "追加影響", "再処理対象", "費用", "未確認／除外の理由"],
      report.recovery.options.map((item) => [item.label, status[item.verification.status], item.operationCount, min(item.minutes),
        item.affectedSites.length + "拠点", item.replayCount + "件", fmt(item.cost),
        [...item.verification.blocked, ...item.verification.excluded].map(({ message }) => message).join("。")]));
    reprocessing(report);
  }

  function showArchitecture(report) {
    const rows = report.architecture.rows;
    $("architecture-note").textContent = fmt(report.architecture.siteCount) + "拠点のBatch計画と合成クラウド単価で比較します。";
    const labelsByFault = new Map(rows.map(({ fault, faultLabel }) => [fault, faultLabel]));
    replaceOptions($("fault-choice"), [...labelsByFault]);
    table($("architecture-table"), ["構成", "業務機能数", "影響拠点", "Service停止", "Batch停止", "再起動数", "操作数", "復旧時間",
      "再処理件数", "復旧費用（USD）", "月額費用（USD）"],
    rows.filter(({ fault }) => fault === $("fault-choice").value).map((row) =>
      [row.label + (row.failover ? "（切替確認済み）" : ""), row.functions, row.sites, min(row.serviceDowntimeMinutes),
        min(row.batchDowntimeMinutes), row.restartCount, row.operations, min(row.recoveryMinutes), fmt(row.replayCount),
        fmt(row.recoveryCost), fmt(row.monthlyCost)]));
  }

  function showGaps(report, name) {
    const gap = report.observability;
    $("coverage-note").textContent = "区別可能 " + fmt(gap.distinguishable) + "組 · 現在の観測では区別できない " + fmt(gap.indistinguishable) +
      "組 · 2 = 直接の観測、1 = 共通の症状、— = 対応なし";
    $("observation-gaps").textContent = gap.missing.length ? "追加確認 " + gap.missing.join("、") : "評価した候補で追加の監視候補はありません。";
    table($("heatmap"), ["原因候補", ...gap.columns.map((key) => eventNames[key] ?? key)], gap.rows.map((row) =>
      [row.label + " · " + name(row.target), ...row.values.map((value) => element("span", value || "—",
        value === 2 ? "state matrix-direct" : value === 1 ? "state matrix-indirect" : ""))]), "原因候補を識別できる観測がありません。");
    table($("upgrade-table"), ["追加監視", "新たに区別できる組数", "情報利得"], gap.upgrades.map((row) =>
      [row.channel, row.newDistinguishablePairs, row.informationGainBits == null ? "—" : fmt(row.informationGainBits) + " bit"]));
  }

  globalThis.IncidentViews = {
    $, fmt, pct, min, states, strength, status, element, replaceOptions, table, showCauses, graphView, drawTopology, showProbes,
    showTimeline, showPlan, showPlans, showArchitecture, showGaps,
  };
})();
