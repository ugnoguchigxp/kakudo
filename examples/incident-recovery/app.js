(() => {
  "use strict";

  const scenarios = globalThis.IncidentScenarios;
  const engine = globalThis.IncidentRecoveryEngine;
  const { choosePlans } = globalThis.Kakudo.incident.recovery;
  const view = globalThis.IncidentViews;
  const { $, element, fmt, min, pct, replaceOptions } = view;
  const { mask } = globalThis.Kakudo.incident.observations;
  const canvas = $("topology-canvas");
  let input, report, names, model, displayedRecovery, version = 0;
  let graphWidth = 0;

  function name(id) {
    return names.get(id) ?? id ?? "";
  }

  function draw(force = false) {
    const width = canvas.parentElement.clientWidth;
    if (!model || (!force && width === graphWidth)) return;
    graphWidth = width;
    view.drawTopology(canvas, model, report);
  }

  function showTopology() {
    const selectedSite = $("graph-site").value;
    model = view.graphView(report, selectedSite, name);
    draw(true);
    $("site-grid").replaceChildren(...report.topology.sites.map((site) => {
      const button = element("button", null);
      button.type = "button";
      button.dataset.health = site.health;
      button.title = view.states[site.health];
      button.setAttribute("aria-pressed", String(site.id === selectedSite));
      button.setAttribute("aria-label", site.name + "、" + view.states[site.health]);
      button.append(element("span", null, "health-dot"), element("span", site.name));
      button.addEventListener("click", () => {
        $("graph-site").value = site.id;
        showTopology();
        $("site-grid").children[report.topology.sites.indexOf(site)]?.focus();
        view.showTimeline(report, name, site.id);
      });
      return button;
    }));
  }

  function showPlan(prefer) {
    const plans = report.recovery.options;
    const objective = $("objective").value;
    const rto = report.recoveryTimeEstimate;
    const estimates = new Map(rto.plans.map(estimate => [estimate.planId, estimate]));
    const threshold = $("rto-minimum");
    const filter = rto.rtoMinutes !== null && (threshold.value !== "" || threshold.validity.badInput);
    const valid = threshold.validity.valid;
    const minimumRtoProbability = filter && valid ? threshold.valueAsNumber / 100 : null;
    $("rto-filter").hidden = rto.rtoMinutes === null;
    const feasible = plans.filter(({ id, verification }) => verification.status === "FEASIBLE" &&
      (!filter || valid && Number.isFinite(estimates.get(id)?.rtoProbability) && estimates.get(id).rtoProbability >= minimumRtoProbability));
    const choices = filter ? choosePlans(feasible) : report.recovery.choices;
    const selectable = filter || feasible.length ? feasible : plans.filter(({ steps }) => steps.length);
    const selected = selectable.find(item => item.id === prefer);
    const chosen = selected?.id ?? choices[objective] ?? choices.fastest ??
      selectable.slice().sort((a, b) => a.verification.excluded.length - b.verification.excluded.length ||
        a.verification.blocked.length - b.verification.blocked.length || a.operationCount - b.operationCount)[0]?.id;
    replaceOptions($("plan-choice"), selectable.length ? selectable.map((item) => [item.id, item.label]) : [["", "担当者の確認待ち"]], chosen);
    const plan = plans.find((item) => item.id === $("plan-choice").value);
    displayedRecovery = { choices, selection: { objective, planId: plan?.id ?? null, minimumRtoProbability,
      ...(filter && !valid ? { invalidRtoThreshold: true } : {}) } };
    $("plan-choice").disabled = !selectable.length;
    view.showPlan(report, plan, name);
    const estimate = estimates.get(plan?.id);
    $("recovery-p50").textContent = min(estimate?.recoveryMinutes.p50);
    $("recovery-note").textContent = estimate ? `${plan.label} · RTO達成率 ${pct(estimate.rtoProbability)}` : "復旧条件の確認待ち";
    if (filter && !selectable.length) {
      const note = valid ? "指定のRTO達成率を満たす案がありません" : "RTO達成率の下限は0〜100%で指定してください";
      $("plan-status").textContent = "要確認";
      $("plan-status").className = "state caution";
      $("plan-note").textContent = note;
      $("recovery-note").textContent = note;
    } else if (!choices[objective] && objective !== "fastest" && feasible.length) {
      $("plan-note").append(" · この条件で選べる案がないため最短時間の案を表示");
    }
  }

  function render() {
    names = new Map(report.topology.nodes.map(({ id, name: title }) => [id, title]));
    const { diagnosis, topology, reprocessing } = report;
    const lead = diagnosis.ranked[0];
    $("case-description").textContent = mask(String(input.description ?? report.name));
    $("as-of").value = report.asOf;
    $("affected-count").textContent = fmt(diagnosis.observedImpact.sites.length) + " / " + fmt(topology.sites.length);
    $("affected-note").textContent = fmt(diagnosis.confirmedUnavailable.sites.length) + "拠点で停止を観測 · 未確認 " +
      fmt(topology.sites.filter(({ health }) => health === "unknown").length) + "拠点";
    $("leading-cause").textContent = lead.label;
    $("leading-note").textContent = [lead.probability == null ? view.strength[lead.strength] : pct(lead.probability), ...lead.components.map(name)].join(" · ");
    $("replay-count").textContent = fmt(reprocessing.replayCount) + "件";
    $("replay-note").textContent = reprocessing.inventoryProvided ? "再処理不要 " + fmt(reprocessing.completed) + "件 · 保留 " +
      fmt(reprocessing.heldCount) + "件" : "処理一覧が未確認";
    const backup = diagnosis.commonDependencies.slice(0, 4).map(name);
    $("impact-note").textContent = "観測された影響 API " + fmt(diagnosis.observedImpact.apis.length) + "件 · Batch " +
      fmt(diagnosis.observedImpact.jobs.length) + "件 · 業務機能 " + fmt(diagnosis.observedImpact.functions.length) + "件" +
      (backup.length ? " · 共通依存先 " + backup.join("、") : "");

    replaceOptions($("graph-site"), topology.sites.length ? topology.sites.map(({ id, name: title }) => [id, title]) : [["", "全体"]],
      diagnosis.observedImpact.sites[0] ?? topology.sites[0]?.id);
    showTopology();
    view.showCauses(report, name);
    view.showProbes(report, name);
    view.showTimeline(report, name, $("graph-site").value);
    view.showPlans(report);
    showPlan();
    view.showArchitecture(report);
    view.showGaps(report, name);
    const issues = report.observationSet.issues;
    $("import-note").textContent = issues.length ? "取り込み時の確認事項 " + fmt(issues.length) + "件" : "";
    $("import-issues").hidden = !issues.length;
    view.table($("issue-table"), ["元ファイル・位置", "観測ID", "内容"], issues.map((item) =>
      [[item.file, item.line ? item.line + "行" : item.record ? "レコード " + item.record : null].filter(Boolean).join(" · "), item.id, item.reason]));
    $("export-report").disabled = false;
  }

  function update(candidate, message, preset) {
    const result = engine.evaluate(candidate);
    input = candidate;
    report = result;
    if (preset != null) $("preset").value = preset;
    $("error").hidden = true;
    render();
    $("report-status").textContent = message + " · " + fmt(result.observationSet.events.length) + "件の観測を評価";
  }

  function tryUpdate(callback) {
    try {
      callback();
    } catch (error) {
      $("error").textContent = "入力を確認してください。 " + mask(error.message);
      $("error").hidden = false;
    }
  }

  async function importFiles(field, callback) {
    const files = [...field.files];
    field.value = "";
    if (!files.length) return;
    const revision = ++version;
    try {
      const rows = await Promise.all(files.map(async (file) => ({ filename: file.name, content: await file.text() })));
      if (version === revision) tryUpdate(() => callback(rows));
    } catch {
      if (version === revision) tryUpdate(() => { throw new Error("ファイルを読み込めません。"); });
    }
  }

  function download(value, filename) {
    const href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" }));
    const link = element("a");
    link.href = href;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  replaceOptions($("preset"), [...Object.entries(scenarios.presets).map(([key, [label]]) => [key, label]), ["custom", "読み込んだ構成"]], "s01");
  $("preset").lastElementChild.disabled = true;
  $("preset").addEventListener("change", () => {
    version++;
    tryUpdate(() => update(scenarios.create($("preset").value), "合成ケースを読み込みました"));
  });
  $("graph-site").addEventListener("change", () => {
    showTopology();
    view.showTimeline(report, name, $("graph-site").value);
  });
  $("time-zone").addEventListener("change", () => view.showTimeline(report, name, $("graph-site").value));
  $("fault-choice").addEventListener("change", () => view.showArchitecture(report));
  $("objective").addEventListener("change", () => showPlan());
  $("rto-minimum").addEventListener("input", () => showPlan($("plan-choice").value));
  $("plan-choice").addEventListener("change", () => showPlan($("plan-choice").value));
  $("as-of-form").addEventListener("submit", (event) => {
    event.preventDefault();
    version++;
    tryUpdate(() => update({ ...input, asOf: $("as-of").value.trim() }, "基準時刻を更新しました"));
  });
  $("probe-form").addEventListener("submit", (event) => {
    event.preventDefault();
    version++;
    tryUpdate(() => update(engine.recordProbe(input, report, $("probe-picker").value, $("probe-result").value), "調査結果を反映しました"));
  });
  $("observation-files").addEventListener("change", (event) => importFiles(event.target,
    (files) => update(engine.addObservationFiles(input, files), "観測ファイル" + fmt(files.length) + "件を読み込みました")));
  $("scenario-file").addEventListener("change", (event) => importFiles(event.target, ([file]) => {
    let parsed;
    try {
      parsed = JSON.parse(file.content.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("構成JSONの構文を確認してください。");
    }
    update(parsed, "構成を読み込みました", "custom");
  }));
  $("export-report").addEventListener("click", () => download({ ...report, recovery: { ...report.recovery, ...displayedRecovery } },
    "incident-report.json"));
  $("export-input").addEventListener("click", () => download(engine.exportInput(input), "incident-input.json"));
  globalThis.KakudoChart.observeResize(() => draw()).observe(canvas.parentElement);
  tryUpdate(() => update(scenarios.create(), "合成ケースを読み込みました"));
})();
