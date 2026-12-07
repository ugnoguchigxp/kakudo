(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const format = (value, digits = 2) => value == null ? "未確認" :
    value.toLocaleString("ja-JP", { maximumFractionDigits: digits });
  const percent = (value) => value == null ? "—" : format(value * 100, 1) + "%";
  const price = (value, currency = result?.decision.currency ?? "USD") => value == null ? "未算出" :
    new Intl.NumberFormat("ja-JP", { style: "currency", currency, maximumFractionDigits: 0 }).format(value);
  const statusText = { fit: "成立", infeasible: "条件外", unknown: "判断保留" };
  const resourceCheck = { capacity: "連続容量", window: "時間窓", burst: "バースト" };
  const outcomes = { completed: "完了", merged: "統合して完了", failed: "失敗", unplaced: "実行枠なし", skipped: "スキップ" };
  const costs = { serviceCompute: "Service・共用の計算環境", batchCompute: "常時稼働Batch", onDemandCompute: "オンデマンドBatch",
    database: "DB", storage: "ストレージ", temporaryStorage: "停止中に残るストレージ", egress: "外向き転送",
    interRegionTransfer: "リージョン間転送", loadBalancer: "ロードバランサー", monitoring: "監視", licenses: "ライセンス", operations: "運用" };
  const definitions = { synthetic: "合成データ", estimate: "推定値", observed: "実測値", user: "ユーザー入力" };
  const regionNames = { Asia: "アジア・太平洋", Europe: "欧州", Americas: "米州" };
  const DAY = 86400000;
  let input, result, catalog = globalThis.CloudCatalog, serial = 0;
  let quoteCount = null, inspectionTime = null, selectedRunIndex = null, ganttHit;
  const siteMap = BatchSiteMap.create({
    viewport: $("world-map-viewport"), canvas: $("world-map-base"),
    selection: $("world-map-selection"), selectionLabel: $("world-map-selected-label"), pins: $("world-map-pins"),
    cluster: $("world-map-cluster"), clusterChoices: $("map-cluster-choices"), close: $("map-cluster-close"),
  }, selectMapSite);

  function element(tag, content, cssClass) {
    const node = document.createElement(tag);
    if (content != null) node.textContent = content;
    if (cssClass) node.className = cssClass;
    return node;
  }

  function table(id, columns, rows, selected = -1) {
    const tbl = element("table"), head = tbl.createTHead().insertRow(), body = tbl.createTBody();
    for (const title of columns) {
      const th = element("th", title);
      th.scope = "col";
      head.append(th);
    }
    rows.forEach((row, index) => {
      const tr = body.insertRow();
      if (index === selected) tr.dataset.selected = "true";
      for (const value of row) {
        const cell = tr.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? "—";
      }
    });
    $(id).replaceChildren(tbl);
    return tbl;
  }

  function items(id, pairs) {
    $(id).replaceChildren(...pairs.map(([label, value]) => {
      const card = element("div");
      card.append(element("dt", label), element("dd", value));
      return card;
    }));
  }

  function options(id, values, previous) {
    const select = $(id);
    select.replaceChildren(...values.map(([value, label]) => new Option(label, value)));
    if (values.some(([value]) => value === previous)) select.value = previous;
  }

  function compareLabel(a, b) {
    return format(a, 2) + " → " + format(b, 2);
  }

  function describeCheck(resource, kind) {
    if (kind === "window") return resource.windowSeconds + "秒窓";
    if (kind === "burst") return resource.burstSeconds + "秒バースト";
    return resourceCheck[kind];
  }

  function currentResources() {
    return result.search.candidates[0].resources;
  }

  function sharedApi() {
    const before = currentResources(), after = result.workload.resources;
    const resources = Object.entries({ ...before, ...after }).filter(([, resource]) => resource.kind === "api");
    const entry = resources.find(([, resource]) => resource.checks.some(({ kind }) => kind === "window")) ?? resources[0];
    if (!entry) return {};
    const [key, resource] = entry;
    return { windowSeconds: resource.windowSeconds, before: before[key], after: after[key] };
  }

  function peakCheck(resource) {
    return resource?.checks.find(({ kind }) => kind === "window") ?? resource?.checks.find(({ kind }) => kind === "capacity");
  }

  function renderSummary() {
    const { concurrency, decision, baseline, workload, validation } = result;
    $("peak-before").textContent = format(concurrency.before, 0);
    $("peak-after").textContent = format(concurrency.after, 0);
    $("peak-floor").textContent = concurrency.lowerBound === null ? "—" : format(concurrency.lowerBound, 0);
    $("peak-explanation").hidden = concurrency.lowerBound === null;
    $("peak-excess").textContent = concurrency.excessSlots > 0 ? " ／ 調整後は下限より " + concurrency.excessSlots + " 枠多く必要" : "";
    const api = sharedApi();
    for (const [side, check] of [["before", baseline.validation], ["after", validation]]) {
      const resource = api[side], peak = peakCheck(resource);
      $("api-" + side + "-label").textContent = api.windowSeconds ? "共有API（" + api.windowSeconds + "秒窓）" : "共有APIピーク";
      $("api-" + side).textContent = resource ? format(peak?.observed ?? resource.peak, 0) + (api.windowSeconds ? " 回" : "") : "—";
      $("api-" + side + "-limit").textContent = peak ? "上限 " + format(peak.limit, 0) + (api.windowSeconds ? " 回" : "") : "";
      $("api-" + side + "-metric").classList.toggle("excess", (peak?.excess ?? 0) > 1e-8);
      $("deadlines-" + side).textContent = check.deadlineMet + " / " + check.target + " 件";
    }
    const at = peakCheck(api.before)?.at;
    $("focus-api-peak").hidden = at === undefined || at < result.start || at >= result.end;
    const trials = result.simulation.trialCount, apiRisk = result.simulation.selected?.apiExceedanceProbability;
    $("comparison-basis").textContent = "全拠点・評価期間全体の代表値。" +
      (api.after && trials && apiRisk != null ? " 調整後のAPI上限超過は " + trials + " 試行中 " + Math.round(apiRisk * trials) + " 回。" : "");
    const winner = decision.compared.find(({ key }) => key === decision.recommendation);
    const review = decision.workloadReview;
    const conditional = decision.status === "conditional";
    $("recommendation").textContent = winner ? (conditional ? "条件付き · " : "") + winner.label :
      decision.status === "unknown" ? (review ? "判定保留" : "情報の確認が必要") : conditional ? "条件付きの試算" : "成立する構成なし";
    $("recommendation-cost").textContent = winner ?
      price(winner.monthlyCost) + " / 月　" + (decision.priceStatuses.includes("synthetic") ? "合成価格" : decision.currency) : "";
    const reason = decision.difference > 0 && winner ?
      "現行＋共用VMの試算から " + price(decision.difference) + " 減 / 月" +
      (decision.limits.baselineFeasible ? "。" : "。現行は制約超過があります。") : decision.reasons[0];
    const unknowns = review && decision.status === "unknown" && !review.pending.length ?
      [...new Set(decision.compared.filter(candidate => candidate.status === "unknown").flatMap(candidate => candidate.unknowns))].slice(0, 4) : [];
    $("recommendation-reason").textContent = [...new Set([...(review?.pending ?? []), ...decision.conditions, ...unknowns, reason])].join(" ");
    WorkloadProfileEvidence.render($("workload-evidence"), review, review?.destination);
    items("summary-bar", [
      ["Batch ピークCPU（コア相当）", compareLabel(baseline.peaks.batch.peaks.cpu, workload.assessment.peaks.batch.peaks.cpu)],
      ["Batch 完了期限達成", format(validation.deadlineMet, 0) + " / " + format(validation.target, 0) + " 件"],
      ["CPU容量の共用効果", percent(decision.pooling.benefit)],
      ["共有APIが超過した試行（調整後）", percent(result.simulation.selected?.apiExceedanceProbability)],
    ]);
  }

  function range() {
    const from = result.start + Number($("schedule-day").value || 0) * DAY;
    return [from, Math.min(from + DAY, result.end)];
  }

  function displayTime(value, zone, occurrence) {
    if (!value) return "—";
    const stamp = zone === "UTC" ? value : new Date(BatchTime.localStamp(Date.parse(value), zone === "local" ? occurrence.timeZone : zone)).toISOString();
    return stamp.slice(5, 23).replace("-", "/").replace("T", " ").replace(/:00\.000$/, "").replace(/\.000$/, "");
  }

  function regionGroups() {
    const groups = new Map();
    for (const site of result.sites) {
      const label = Object.hasOwn(regionNames, site.region) ? regionNames[site.region] : site.region;
      if (!groups.has(site.region)) groups.set(site.region, { key: "region:" + site.region, label, sites: [] });
      groups.get(site.region).sites.push(site);
    }
    return [...groups.values()];
  }

  function visibleGroups() {
    const selected = $("schedule-region").value;
    return regionGroups().filter(({ key }) => !selected || key === selected);
  }

  function siteOptions() {
    options("schedule-site", visibleGroups().flatMap(({ sites }) => sites.map(({ id, name }) => [id, name])), $("schedule-site").value);
  }

  function selectMapSite(siteId) {
    const site = result.sites.find(({ id }) => id === siteId);
    if (!site) return;
    const region = $("schedule-region"), siteRegion = "region:" + site.region;
    if (region.value && region.value !== siteRegion) {
      region.value = siteRegion;
      siteOptions();
    }
    $("schedule-site").value = siteId;
    focusSite();
  }

  function pairedOccurrences(siteId, from, to) {
    const pairs = new Map();
    for (const [side, plan] of [["before", result.currentSchedule], ["after", result.schedule]]) {
      for (const record of plan.occurrences) {
        if (record.siteId !== siteId) continue;
        if (!pairs.has(record.index)) pairs.set(record.index, {});
        pairs.get(record.index)[side] = record;
      }
    }
    const intersects = (record) => record && ((Date.parse(record.releaseUtc) >= from && Date.parse(record.releaseUtc) < to) ||
      (Date.parse(record.startUtc) < to && Date.parse(record.endUtc) > from));
    return [...pairs.values()].filter(({ before, after }) => intersects(before) || intersects(after))
      .sort((left, right) => (left.before ?? left.after).releaseUtc.localeCompare((right.before ?? right.after).releaseUtc));
  }

  function closestPair(pairs, time) {
    if (time === null) return pairs[0];
    let nearest, distance = Infinity;
    for (const pair of pairs) {
      for (const record of [pair.before, pair.after]) {
        if (!record) continue;
        const start = Date.parse(record.startUtc ?? record.releaseUtc), end = Date.parse(record.endUtc ?? record.releaseUtc);
        const gap = Math.max(start - time, time - end, 0);
        if (gap < distance) {
          nearest = pair;
          distance = gap;
        }
      }
    }
    return nearest;
  }

  function renderWorldComparison(site, from, pairs, pair, jobs) {
    siteMap.render(result.sites, site.id, inspectionTime ?? from);
    const missing = result.sites.filter(({ location }) => !location).length;
    $("world-map-missing").hidden = missing === 0;
    $("world-map-missing-count").textContent = missing + "拠点は座標未設定。";
    $("world-map-hint").hidden = missing === result.sites.length;
    $("world-site-name").textContent = site.name;
    $("world-site-zone").textContent = [site.country, site.timeZone].filter(Boolean).join(" · ");
    const record = pair?.before ?? pair?.after;
    $("world-run-field").hidden = pairs.length < 2;
    options("world-run", pairs.map(({ before, after }) => {
      const row = before ?? after;
      return [String(row.index), displayTime(row.releaseUtc, "local", site) + "  " + jobs.get(row.jobId).name];
    }), String(record?.index));

    for (const side of ["before", "after"]) {
      const run = pair?.[side], start = $("world-" + side + "-start"), offset = $("world-" + side + "-offset");
      if (run?.startUtc) {
        start.dateTime = run.startUtc;
        start.textContent = displayTime(run.startUtc, "local", site);
        offset.textContent = BatchCharts.offsetLabel(Date.parse(run.startUtc), site.timeZone);
      } else {
        start.removeAttribute("datetime");
        start.textContent = run ? outcomes[run.status] : "—";
        offset.textContent = "";
      }
    }
    const shift = Date.parse(pair?.after?.startUtc) - Date.parse(pair?.before?.startUtc);
    if (Number.isFinite(shift) && shift !== 0) {
      const minutes = Math.abs(shift) / 60000;
      const magnitude = minutes >= 1 ? format(minutes, 2) + "分" : format(minutes * 60, 3) + "秒";
      $("world-start-change").textContent = magnitude + (shift < 0 ? "前倒し" : "後ろ倒し");
    } else $("world-start-change").textContent = shift === 0 ? "開始差 0分" : record ? "片方の計画に開始時刻がありません。" : "表示区間にジョブの予定がありません。";
  }

  function renderSiteTimes(site, zone, from, to) {
    const pairs = pairedOccurrences(site.id, from, to);
    const pair = pairs.find(({ before, after }) => (before ?? after).index === selectedRunIndex) ?? closestPair(pairs, inspectionTime);
    const jobs = new Map(result.schedule.jobs.map((job) => [job.id, job]));
    renderWorldComparison(site, from, pairs, pair, jobs);
    const record = pair?.before ?? pair?.after;
    const time = (value) => displayTime(value, "local", site);
    $("site-detail-title").textContent = site.name + "の現地時刻";
    $("site-zone-details").textContent = [site.country, site.timeZone, BatchCharts.offsetLabel(inspectionTime ?? from, site.timeZone),
      inspectionTime === null ? null : "選択時刻 " + time(new Date(inspectionTime).toISOString())].filter(Boolean).join(" · ");
    if (record) {
      const job = jobs.get(record.jobId), release = Date.parse(record.releaseUtc);
      const localStart = (seconds) => time(new Date(release + seconds * 1000).toISOString());
      const bounds = job.earliestStartSeconds === job.latestStartSeconds ?
        localStart(job.earliestStartSeconds) + "（固定）" : localStart(job.earliestStartSeconds) + "〜" + localStart(job.latestStartSeconds);
      items("site-times", [["データ生成", time(record.releaseUtc)], ["現行の開始", time(pair.before?.startUtc)],
        ["調整後の開始", time(pair.after?.startUtc)], ["開始制約（最早〜最遅）", bounds], ["完了期限", time(record.deadlineUtc)]]);
    } else items("site-times", [["表示区間", "ジョブの予定なし"]]);

    const omissions = result.schedule.calendarOmissions.filter((item) => item.siteId === site.id &&
      Date.parse(item.wouldShiftToUtc) >= from && Date.parse(item.wouldShiftToUtc) < to);
    $("site-schedule-note").textContent = format(pairs.length, 0) + " 件。期限は現行も調整後も同じです。" +
      (omissions.length ? " 夏時間切替で欠落した現地時刻 " + omissions.map(({ localTime }) => localTime).join("、") + " を省きました。" : "");
    const stamp = (value) => displayTime(value, zone, site);
    const span = (run) => run?.startUtc ? stamp(run.startUtc) + " 〜 " + stamp(run.endUtc) : "—";
    const status = (run) => run ? outcomes[run.status] + (run.meetsDeadline && run.meetsFreshness ? "" : " / 期限・鮮度未達") : "—";
    table("job-table", ["ジョブ", "生成", "現行の実行", "調整後の実行", "完了期限", "依存先", "現行・調整後の結果"],
      pairs.map(({ before, after }) => {
        const record = before ?? after, job = jobs.get(record.jobId);
        return [job.name, stamp(record.releaseUtc), span(before), span(after), stamp(record.deadlineUtc),
          job.dependencies.join("、") || "—", status(before) + " → " + status(after)];
      }), pair ? pairs.indexOf(pair) : -1);
  }

  function renderSchedule() {
    const zone = $("time-basis").value, siteId = $("schedule-site").value;
    const [from, to] = range();
    if (inspectionTime !== null && (inspectionTime < from || inspectionTime >= to)) inspectionTime = null;
    const displayZone = zone === "Asia/Tokyo" ? zone : "UTC";
    const clock = displayZone === "UTC" ? "UTC" : "JST";
    const label = (time) => BatchCharts.timeLabel(time, displayZone, true);
    $("schedule-range").textContent = (zone === "local" ? "共通のUTC軸で同じ瞬間の現地時刻を確認できます。" :
      "両方の計画を同じ" + clock + "軸で表示します。") +
      (inspectionTime === null ? "" : " 選択中 " + label(inspectionTime) + "（" + clock + "）");
    ganttHit = BatchCharts.gantt($("gantt"), { groups: visibleGroups(), from, to, zone, moment: inspectionTime, selectedSite: siteId,
      plans: [{ schedule: result.currentSchedule, resources: currentResources() }, { schedule: result.schedule, resources: result.workload.resources }] });
    renderSiteTimes(result.sites.find(({ id }) => id === siteId), zone, from, to);
  }

  function clip(series, from, to, index) {
    const clipped = [];
    for (const point of series) {
      const left = Math.max(from, point[0]), right = Math.min(to, point[1]);
      if (left < right) clipped.push([left, right, point[index]]);
    }
    return clipped;
  }

  function renderLoad() {
    const [from, to] = range(), id = $("load-metric").value;
    const { workload, baseline, search } = result;
    const series = workload.timeSeries;
    let metric, tags;
    if (id === "cpu" || id === "memory") {
      const index = id === "cpu" ? BatchLoads.CPU : BatchLoads.MEMORY;
      const service = [], batch = [], points = [];
      BatchLoads.aligned(series.service, series.batch, (start, end, a, b) => {
        const left = Math.max(from, start), right = Math.min(to, end);
        if (left >= right) return;
        service.push([left, right, a[index]]);
        batch.push([left, right, b[index]]);
        points.push([left, right, a[index] + b[index]]);
      });
      metric = { from, to, service, batch, points, unit: id === "cpu" ? "コア相当" : "GB",
        reference: baseline.peaks.shared.peaks[id] };
      tags = [["service", "Service"], ["batch", "Batch"], ["reference", "現行ピーク"]];
    } else if (id === "concurrency") {
      metric = { from, to, points: clip(series.batch, from, to, BatchLoads.CONCURRENCY), unit: "実行枠",
        reference: result.concurrency.before };
      tags = [["batch", "Batch"], ["reference", "現行ピーク"]];
    } else {
      const resource = workload.resources[id];
      if (!resource) return;
      metric = { from, to, points: clip(resource.series, from, to, 2), unit: resource.unit ?? "需要",
        limit: resource.checks.find(({ kind }) => kind === "capacity")?.limit,
        reference: search.candidates[0].resources[id]?.peak };
      tags = [["batch", "共有資源の連続需要"], ["reference", "現行ピーク"]];
      if (metric.limit !== undefined) tags.push(["conflict", "容量上限"]);
    }
    $("load-legend").replaceChildren(...tags.map(([cssClass, name]) => {
      const item = element("li", name);
      item.prepend(element("i", "", "swatch " + cssClass));
      return item;
    }));
    BatchCharts.load($("load-chart"), metric);
  }

  function renderResources() {
    const { workload, search, baseline } = result;
    const rows = [["共用CPU（コア相当）", "瞬間ピーク", format(baseline.peaks.shared.peaks.cpu),
      format(workload.assessment.peaks.shared.peaks.cpu), "—", format(workload.assessment.peaks.shared.means.cpu)],
    ["共用メモリ（GB）", "瞬間ピーク", format(baseline.peaks.shared.peaks.memory),
      format(workload.assessment.peaks.shared.peaks.memory), "—", format(workload.assessment.peaks.shared.means.memory)]];
    for (const [key, item] of Object.entries(workload.resources)) {
      const old = search.candidates[0].resources[key];
      if (!item.checks.length) rows.push([key, "上限未入力", format(old?.peak), format(item.peak), "未確認", format(item.average)]);
      for (const check of item.checks) {
        const before = old?.checks.find(({ kind }) => kind === check.kind);
        const unit = check.kind === "capacity" && item.unit ? "（" + item.unit + "）" : "";
        rows.push([key, describeCheck(item, check.kind) + unit, format(before?.observed), format(check.observed),
          format(check.limit) + (check.excess > 1e-8 ? " / " + format(check.excess) + " 超過" : ""), format(item.average)]);
      }
    }
    table("resource-table", ["リソース", "評価", "現行ピーク", "選択計画ピーク", "上限", "平均連続需要"], rows);
  }

  function placementDetails(id) {
    const candidate = result.decision.compared.find(({ key }) => key === id);
    const detail = $("placement-detail");
    const summary = candidate.reasons.concat(candidate.unknowns);
    detail.replaceChildren(element("strong", candidate.label), element("p", summary.length ? summary.join(" ") :
      "対象条件でServiceの必要容量、Batch完了期限と共有資源の制約を満たしました。"));
    if (candidate.pools.length) {
      const list = element("ul");
      for (const pool of candidate.pools) {
        const unit = pool.entry.price?.unit ?? "課金単位未確認";
        const region = pool.useProxy ? pool.region + "（" + pool.entry.region + " の合成単価）" : pool.region;
        list.append(element("li", pool.label + "　" + pool.entry.sku + " × " + pool.replicas + "、" +
          region + "、" + unit + "、" + (pool.entry.price?.checkedOn ?? "価格確認日未確認")));
      }
      detail.append(list);
    }
    const startup = candidate.startupDelaySeconds === null ? "" :
      " 初回起動による開始遅延の代表値は " + format(candidate.startupDelaySeconds) + " 秒。";
    detail.append(element("p", "Serviceの容量不足 " + format(candidate.protection.serviceSeconds) + " 秒、Batchの不足 " +
      format(candidate.protection.batchSeconds) + " 秒。" + startup));
    const breakdown = element("details", null, "row-details");
    breakdown.append(element("summary", "月額費用の内訳"));
    const list = element("ul");
    for (const [key, value] of Object.entries(candidate.costs)) list.append(element("li", costs[key] + "　" + price(value)));
    breakdown.append(list);
    detail.append(breakdown);
  }

  function renderPlacements() {
    const { decision, simulation } = result;
    const review = decision.workloadReview;
    const fitLabel = review?.pending.length ? "参考試算" : decision.conditions.length ? "条件付き" : statusText.fit;
    $("placement-note").textContent = (simulation.trialCount ?
      "同時充足率の目標 " + percent(decision.requiredReliability) + "。" : "代表条件で比較。") +
      " Service性能は容量不足時間で評価しています。" + (decision.conditions.length ? " " + decision.conditions.join(" ") : "");
    const rows = decision.compared.map((candidate) => {
      const button = element("button", candidate.label);
      button.type = "button";
      button.addEventListener("click", () => placementDetails(candidate.key));
      return [button, candidate.status === "fit" ? fitLabel : statusText[candidate.status], format(candidate.vcpu, 1), format(candidate.memoryGb, 1), format(candidate.vmCount, 0),
        candidate.paidHours == null ? "—" : format(candidate.paidHours, 1), price(candidate.monthlyCost),
        percent(candidate.simulation?.serviceShortageProbability), percent(candidate.simulation?.deadlineRate ?? candidate.protection.deadlineRate),
        percent(candidate.simulation?.jointSatisfaction)];
    });
    table("placement-table", ["構成", "判定", "vCPU", "メモリ GB", "VM台数", "Batch課金 h/月", "月額",
      "Service不足率", "期限達成率", "同時充足率"], rows, decision.compared.findIndex(({ key }) => key === decision.recommendation));
    placementDetails(decision.recommendation ?? "shared");
    const labels = { "service-first": "Service優先", equal: "均等配分", "batch-limit": "Batch制限" };
    table("policy-table", ["配分", "Service CPU不足（秒）", "Serviceメモリ不足（秒）", "I/O不足（秒）",
      "Batch枠不足（秒）", "CPU不足による追加期限超過の推定"], decision.policyComparison.map((run) =>
      [labels[run.policy], format(run.serviceCpuSeconds), format(run.serviceMemorySeconds), format(run.serviceIoSeconds),
        format(run.batchSeconds), format(run.projectedAdditionalMisses, 0)]));
  }

  function renderSimulation() {
    const { simulation, decision } = result;
    const stats = simulation.selected;
    $("trial-summary").textContent = stats ? format(simulation.trialCount, 0) + " 試行、シード " + simulation.seed +
      "。前半の同時充足率 " + percent(stats.convergence.jointAtHalf) + "、全試行 " + percent(stats.jointSatisfaction) + "。" :
      "試行数を1以上に設定すると分布を評価できます。";
    $("distribution").replaceChildren();
    if (!stats) {
      $("percentile-table").replaceChildren(element("p", "代表条件での評価を表示しています。"));
      return;
    }
    const values = [["ピークCPU（コア相当）", stats.peakCpu, format],
      ["ピークメモリ（GB）", stats.peakMemory, format], ["ピーク同時実行数", stats.peakConcurrency, format],
      ["月額費用", stats.cost, price]];
    table("percentile-table", ["指標", "P50", "P80", "P90"],
      values.map(([label, row, formatter]) => [label, ...[row.p50, row.p80, row.p90].map((value) => formatter(value))]));
    const trials = simulation.perTrial[decision.recommendation ?? "shared"];
    const low = trials.reduce((min, trial) => Math.min(min, trial.cpu), Infinity);
    const high = trials.reduce((max, trial) => Math.max(max, trial.cpu), 0);
    const counts = Array(low === high ? 1 : 11).fill(0);
    for (const { cpu } of trials) {
      const index = low === high ? 0 : Math.min(counts.length - 1, Math.floor((cpu - low) / (high - low) * counts.length));
      counts[index]++;
    }
    const box = element("div", null, "histogram");
    const bars = element("div", null, "hist-bars");
    bars.setAttribute("aria-label", "ピークCPU分布。試行数 " + counts.join("、"));
    bars.setAttribute("role", "img");
    for (const count of counts) {
      const bar = element("span");
      bar.style.height = count / Math.max(...counts) * 100 + "%";
      bar.title = count + " 試行";
      bars.append(bar);
    }
    const bounds = element("div", null, "hist-axis");
    bounds.append(element("span", format(low)), element("span", format(high) + " コア相当"));
    box.append(element("strong", "ピークCPUの分布"), bars, bounds, element("p",
      "API超過 " + percent(stats.apiExceedanceProbability) + "、DB超過 " + percent(stats.dbExceedanceProbability) +
      "、最大待ち " + format(stats.peakQueue, 0) + " 件"));
    $("distribution").append(box);
  }

  function renderMap() {
    const { cells, axis } = result.map, kinds = BatchPlacement.kinds;
    const review = result.decision.workloadReview;
    const basis = review && result.decision.status === "unknown" ? "判定保留中の参考試算。 " :
      result.decision.status === "conditional" ? "条件付きの試算。 " : "";
    const label = (cell) => cell.selected ?? (cell.status === "unknown" ? "情報不足" : "成立なし");
    const rows = axis.map((_, y) => {
      const row = cells.slice(y * axis.length, (y + 1) * axis.length);
      return [format(row[0].batchCpu), ...row.map((cell) => {
        const button = element("button", label(cell));
        button.type = "button";
        button.setAttribute("aria-label", "Service " + format(cell.serviceCpu) + "、Batch " + format(cell.batchCpu) + " コア相当 " + label(cell));
        button.addEventListener("click", () => showCell(cell));
        return button;
      })];
    });
    const grid = table("map-table", ["Batch ＼ Service（コア相当）", ...cells.slice(0, axis.length).map(({ serviceCpu }) => format(serviceCpu))], rows);
    for (const [index, cell] of cells.entries()) grid.tBodies[0].rows[Math.floor(index / axis.length)].cells[index % axis.length + 1].dataset.layout = cell.layout;
    function showCell(cell) {
      $("map-detail").textContent = basis + "Service " + format(cell.serviceCpu) + "、Batch " + format(cell.batchCpu) + " コア相当。 " +
        (kinds[cell.layout] ? kinds[cell.layout] + "　" + price(cell.monthlyCost) + " / 月" : label(cell));
    }
    showCell(cells.find((cell) => cell.serviceFactor === 1 && cell.batchFactor === 1));
  }

  function renderRecovery() {
    const view = $("recovery"), recovered = result.recovery;
    view.hidden = !recovered;
    if (!recovered) return;
    $("recovery-window").textContent = BatchCharts.timeLabel(recovered.start, "UTC", true) + "〜" +
      BatchCharts.timeLabel(recovered.end, "UTC", true) + "（UTC）　" + recovered.resource;
    items("recovery-summary", [["総滞留数", format(recovered.backlog, 0) + " 件"], ["通常到着率", format(recovered.arrivalPerMinute) + " 件/分"],
      ["復旧後処理率", recovered.recoveryPerMinute == null ? "未入力" : format(recovered.recoveryPerMinute) + " 件/分"],
      ["流体近似の解消時間", recovered.fluidMinutes == null ? recovered.recoveryPerMinute == null ? "未判定" : "解消不能" :
        format(recovered.fluidMinutes) + " 分"]]);
    table("recovery-table", ["再処理方式", "リトライ数", "リトライピーク/分", "復旧後の開始ピーク/分", "未解消",
      "再処理の期限超過", "滞留解消時間"],
    recovered.policies.map((run) => [run.label, run.attempts, run.retryPeakPerMinute, run.recoveryPeakPerMinute, run.uncleared,
      run.missed, run.recoveredMinutes == null ? "—" : format(run.recoveredMinutes) + " 分"]));
  }

  function renderBasis() {
    const { input, ledger, decision, schedule } = result;
    const history = input.history?.length ? "、実行履歴 " + format(input.history.length, 0) + " 件" : "";
    $("provenance").textContent = definitions[input.source ?? "user"] + "、" + result.sites.length + " 拠点、ジョブ定義 " +
      schedule.jobs.length + " 件" + history + (quoteCount === null ? "。" : "。価格表反映 " + quoteCount + " 件。");
    const time = (period) => (Array.isArray(period) ? period.join("–") : period.start + "–" + period.end);
    table("site-table", ["拠点", "国・地域", "IANAタイムゾーン", "営業時間", "交代勤務", "処理量倍率", "実行環境"],
      input.sites.map((site) => [site.name ?? site.id, site.country ?? "—", site.timeZone, (site.businessHours ?? []).map(time).join("、") || "—",
        (site.shifts ?? []).map(time).join("、") || "—", format(site.volume ?? 1), site.environment ?? "shared"]));
    $("assumptions").replaceChildren(...[
      ...ledger.entries.filter(({ kind }) => kind !== "question").map(({ id, statement }) => id + "　" + statement),
      ...new Set([...decision.unknowns, ...result.workload.assumptions, ...result.workload.unknowns]),
    ].map((line) => element("li", line)));
    const { search } = result;
    $("search-summary").textContent = search.label + "を選択。 " +
      (search.complete ? "現行と4方式を独立検証しました。" : "探索時間内に評価できた候補を表示しています。");
    table("method-table", ["方式", "ピーク同時実行数", "Batch CPUピーク", "共有リソース超過", "期限達成率", "待ち時間の拠点差（秒）"],
      search.candidates.map((candidate) => [candidate.label, candidate.peaks.batch.peaks.concurrency,
        format(candidate.peaks.batch.peaks.cpu), candidate.resourceViolations, percent(candidate.deadlineRate), format(candidate.waitSpread)]),
      search.candidates.findIndex(({ id }) => id === search.selected));
  }

  const timeFields = {
    "site-earliest": "earliestStartSeconds", "site-current": "currentOffsetSeconds", "site-latest": "latestStartSeconds",
    "site-deadline": "deadlineSeconds", "site-freshness": "maxFreshnessSeconds",
  };

  function editableSiteJobs(siteId) {
    return input.jobs.filter((job) => job.siteId === siteId && job.schedule?.kind === "local" && job.schedule.times.length === 1);
  }

  function renderLocalEditor() {
    const job = editableSiteJobs($("schedule-site").value).find(({ id }) => id === $("site-job").value);
    const timing = $("site-local-timing");
    timing.hidden = !job;
    timing.disabled = !job;
    $("site-edit-note").textContent = job ?
      "経過分は現地のデータ生成から数えます。UTCへの変換は評価日のタイムゾーンに従います。" :
      "タイムゾーンは拠点の営業時間と現地時刻に反映します。周期や複数の発生時刻はJSON設定で編集できます。";
    if (!job) return;
    $("local-release").value = job.schedule.times[0];
    for (const [id, key] of Object.entries(timeFields)) {
      const fallback = id === "site-current" || id === "site-earliest" ? 0 : job.deadlineSeconds;
      $(id).value = (job[key] ?? fallback) / 60;
    }
  }

  function renderSiteEditor() {
    const site = input.sites.find(({ id }) => id === $("schedule-site").value);
    $("site-time-zone").value = site.timeZone;
    const jobs = editableSiteJobs(site.id);
    options("site-job", jobs.map((job) => [job.id, job.name ?? job.id]), $("site-job").value);
    $("site-job-label").hidden = jobs.length < 2;
    $("site-edit-error").hidden = true;
    renderLocalEditor();
  }

  function focusSite() {
    selectedRunIndex = null;
    renderSchedule();
    renderSiteEditor();
  }

  function render() {
    const { start, end, sites, workload } = result;
    const utcLabel = (time) => BatchCharts.timeLabel(time, "UTC", true);
    const dayOptions = Array.from({ length: Math.ceil((end - start) / DAY) }, (_, index) => {
      const from = start + index * DAY;
      return [String(index), utcLabel(from) + "〜" + utcLabel(Math.min(from + DAY, end))];
    });
    options("schedule-day", dayOptions, $("schedule-day").value);
    const groups = regionGroups();
    options("schedule-region", [["", "全地域"], ...groups.map(({ key, label, sites }) => [key, label + "（" + sites.length + "）"])], $("schedule-region").value);
    $("regional-counts").textContent = sites.length + "拠点 ／ " + groups.map(({ label, sites }) => label + " " + sites.length).join("・");
    siteOptions();
    options("load-metric", [["cpu", "CPU（Service＋Batch）"], ["memory", "メモリ（Service＋Batch）"], ["concurrency", "Batch同時実行数"],
      ...Object.entries(workload.resources).map(([key, item]) => [key, key + (item.unit ? "（" + item.unit + "）" : "")])], $("load-metric").value);
    $("results").hidden = false;
    renderSummary();
    focusSite();
    renderLoad();
    renderResources();
    renderPlacements();
    renderSimulation();
    renderMap();
    renderRecovery();
    renderBasis();
  }

  function syncConfiguration() {
    $("utilization").value = Math.round((input.architecture?.targetCpuUtilization ?? 0.7) * 1000) / 10;
    $("trial-count").value = input.trials ?? 200;
    $("seed").value = input.seed ?? 42;
    const start = Date.parse(input.start), date = $("evaluation-date");
    date.disabled = !Number.isFinite(start) || !input.jobs?.some((job) => job.schedule?.kind === "local");
    $("evaluation-date-field").hidden = date.disabled;
    date.value = date.disabled ? "" : new Date(start).toISOString().slice(0, 10);
    $("scenario-json").value = JSON.stringify(input, null, 2);
    $("scenario-description").textContent = input.description ?? input.name ?? "";
  }

  function readConfiguration(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("シナリオはJSONオブジェクトで指定してください。");
    return data;
  }

  function reportError(error) {
    $("run-error").textContent = "入力を確認してください。 " + error.message;
    $("run-error").hidden = false;
    $("run-status").textContent = "試算できませんでした";
  }

  const nextFrame = () => new Promise((done) => setTimeout(done, 0));
  async function calculate() {
    const generation = ++serial;
    $("calculate").disabled = true;
    $("apply-site-time").disabled = true;
    $("run-error").hidden = true;
    $("run-status").textContent = "実行計画を比較中";
    $("results").setAttribute("aria-busy", "true");
    await nextFrame();
    try {
      const task = BatchAnalysis.steps(input, { catalog });
      for (;;) {
        if (generation !== serial) return;
        const current = task.next();
        if (current.done) {
          result = current.value;
          render();
          $("run-status").textContent = "試算完了　" + format(result.validation.target, 0) + " 件 / " + result.sites.length + " 拠点";
          break;
        }
        const { completed, total } = current.value;
        if (total) $("run-status").textContent = "確率試算中 " + completed + " / " + total;
        await nextFrame();
      }
    } catch (error) {
      reportError(error);
      $("results").hidden = true;
    } finally {
      if (generation === serial) {
        $("results").removeAttribute("aria-busy");
        $("calculate").disabled = false;
        $("apply-site-time").disabled = false;
      }
    }
  }

  function download(label, data) {
    const file = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(file);
    const anchor = element("a");
    anchor.href = url;
    anchor.download = label + ".json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function showPreset() {
    input = BatchPresets.create($("preset").value);
    inspectionTime = null;
    $("schedule-day").value = "0";
    $("schedule-region").value = "";
    syncConfiguration();
    calculate();
  }

  $("parameters").addEventListener("submit", (event) => {
    event.preventDefault();
    const date = $("evaluation-date");
    if (!date.disabled) {
      try {
        const current = Date.parse(input.start), end = Date.parse(input.end);
        const currentDay = new Date(current).toISOString().slice(0, 10);
        const shift = BatchModel.day(date.value) - BatchModel.day(currentDay);
        if (!Number.isFinite(end)) throw new Error("評価終了日時をJSON設定で確認してください。");
        if (shift) {
          const startUtc = new Date(current + shift).toISOString(), endUtc = new Date(end + shift).toISOString();
          input.start = startUtc;
          input.end = endUtc;
          inspectionTime = null;
        }
      } catch (error) {
        reportError(error);
        return;
      }
    }
    input.architecture = { ...input.architecture, targetCpuUtilization: Number($("utilization").value) / 100 };
    input.trials = Number($("trial-count").value);
    input.seed = Number($("seed").value);
    syncConfiguration();
    calculate();
  });
  options("preset", Object.entries(BatchPresets.presets).map(([id, [name]]) => [id, name]));
  $("preset").addEventListener("change", showPreset);
  $("schedule-region").addEventListener("change", () => { siteOptions(); focusSite(); });
  $("time-basis").addEventListener("change", renderSchedule);
  $("schedule-site").addEventListener("change", focusSite);
  $("world-run").addEventListener("change", () => {
    selectedRunIndex = Number($("world-run").value);
    inspectionTime = null;
    renderSchedule();
  });
  $("schedule-day").addEventListener("change", () => {
    inspectionTime = null;
    selectedRunIndex = null;
    renderSchedule();
    renderLoad();
  });
  $("focus-api-peak").addEventListener("click", () => {
    inspectionTime = peakCheck(sharedApi().before).at;
    selectedRunIndex = null;
    $("schedule-day").value = String(Math.floor((inspectionTime - result.start) / DAY));
    renderSchedule();
    renderLoad();
  });
  $("gantt").addEventListener("click", (event) => {
    const bounds = $("gantt").getBoundingClientRect();
    const { siteId, time } = ganttHit(event.clientX - bounds.left, event.clientY - bounds.top);
    if (time !== null) {
      inspectionTime = time;
      selectedRunIndex = null;
    }
    if (siteId && siteId !== $("schedule-site").value) {
      $("schedule-site").value = siteId;
      focusSite();
    } else renderSchedule();
  });
  const knownZones = new Set(["UTC", "Asia/Tokyo", "Asia/Kolkata", ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
  $("time-zones").replaceChildren(...[...knownZones].map((zone) => new Option(zone, zone)));
  $("site-job").addEventListener("change", renderLocalEditor);
  $("site-time-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const draft = structuredClone(input), siteId = $("schedule-site").value;
    const site = draft.sites.find(({ id }) => id === siteId);
    site.timeZone = $("site-time-zone").value.trim();
    const job = draft.jobs.find(({ id }) => id === $("site-job").value);
    if (job) {
      job.schedule.times = [$("local-release").value];
      for (const [id, key] of Object.entries(timeFields)) job[key] = Number($(id).value) * 60;
    }
    try {
      BatchModel.normalize(draft);
      input = draft;
      $("site-edit-error").hidden = true;
      syncConfiguration();
      calculate();
    } catch (error) {
      $("site-edit-error").textContent = error.message;
      $("site-edit-error").hidden = false;
    }
  });
  $("load-metric").addEventListener("change", renderLoad);
  window.addEventListener("resize", () => {
    if (result && !$("results").hidden) {
      renderSchedule();
      renderLoad();
    }
  });
  $("apply-input").addEventListener("click", () => {
    try {
      input = readConfiguration(JSON.parse($("scenario-json").value));
      syncConfiguration();
      calculate();
    } catch (error) {
      reportError(error);
    }
  });
  for (const [id, kind] of [["scenario-file", "scenario"], ["workload-file", "workload"], ["price-file", "price"]]) {
    $(id).addEventListener("change", async ({ target }) => {
      const [file] = target.files;
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (kind === "price") {
          const applied = CloudSizing.applyPriceTable(globalThis.CloudCatalog, data);
          catalog = applied.catalog;
          quoteCount = applied.applied;
        } else if (kind === "scenario") input = readConfiguration(data);
        else input = { ...input, workloadProfile: data };
        syncConfiguration();
        await calculate();
      } catch (error) {
        reportError(error);
      }
      target.value = "";
    });
  }
  $("save-input").addEventListener("click", () => {
    try { download("batch-scenario", readConfiguration(JSON.parse($("scenario-json").value))); }
    catch (error) { reportError(error); }
  });
  for (const [id, key, file] of [["export-schedule", "schedule", "schedule-profile"],
    ["export-workload", "workload", "workload-profile"], ["export-decision", "decision", "architecture-decision"]]) {
    $(id).addEventListener("click", () => download(file, result[key]));
  }
  showPreset();
})();
