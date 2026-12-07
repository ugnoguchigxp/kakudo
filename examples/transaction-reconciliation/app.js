(() => {
  "use strict";

  const { byId, showError } = globalThis.KakudoFormat;
  const { el, download, downloadJson } = globalThis.KakudoDom;
  const view = globalThis.ReconciliationView;
  const SOURCE_FILES = ["profile", "erp", "mes", "trace"];
  const FILES = [...SOURCE_FILES, "previous"];
  const LIST_SIZE = 40;
  const RECORD_PREFIX = "kakudo.reconciliation.review.v1:";
  const offline = location.protocol === "file:";

  let input;
  let nextRun;
  let current;
  let csv;
  let selected;
  let page = 0;
  let busy = false;
  const states = new Map();
  const memoryReviews = new Map();

  function status(text) {
    byId("workflow-status").textContent = text;
  }

  function announce(text) {
    byId("review-status").textContent = text;
  }

  function controls() {
    for (const id of [...FILES, "inspect", "sample"]) byId(id).disabled = busy || offline;
    byId("result-file").disabled = busy;
    byId("run").disabled = busy || !input;
  }

  function clearPreflight() {
    input = nextRun = undefined;
    byId("preflight").replaceChildren();
    byId("preflight").hidden = true;
    byId("run").hidden = true;
  }

  async function readFile(file) {
    try {
      return { name: file.name, text: new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()) };
    } catch (error) {
      throw new Error(file.name + " をUTF-8で読み取れませんでした。", { cause: error });
    }
  }

  async function uploadFiles() {
    const named = await Promise.all(SOURCE_FILES.map(async (id) => {
      const file = byId(id).files[0];
      return [id, file ? await readFile(file) : null];
    }));
    return Object.fromEntries(named);
  }

  async function api(action, payload) {
    const response = await fetch("/api/transaction-reconciliation/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) {
      throw new Error(body?.error || "照合の応答を読み取れませんでした。ローカルデモの接続を確認してください。");
    }
    return body;
  }

  async function perform(message, action) {
    if (busy) return;
    busy = true;
    controls();
    showError("workflow-error", null);
    status(message);
    try {
      await action();
    } catch (error) {
      showError("workflow-error", error, { suffix: current ? " 表示中の結果は前の照合です。" : "" });
      status("");
    } finally {
      busy = false;
      controls();
    }
  }

  const arrayOf = (items, validator) => Array.isArray(items) && items.every(validator);
  const isString = (value) => typeof value === "string";
  const hasStrings = (item, ...fields) => item && fields.every((key) => isString(item[key]));
  const stringArray = (items) => arrayOf(items, isString);
  const isQuantity = (value) => value === null || isString(value);
  const validGroup = (item) => hasStrings(item, "basis") && stringArray(item.erp) && stringArray(item.mes) &&
    isQuantity(item.difference);
  const validPlan = (item) => hasStrings(item, "id", "before", "after", "after_status") &&
    Number.isFinite(item.impact) && Number.isFinite(item.minutes) && stringArray(item.remaining_findings) &&
    arrayOf(item.actions, (action) => hasStrings(action, "kind", "record_id", "note") && isQuantity(action.event_id));

  function validCase(item) {
    return hasStrings(item, "id", "site", "order_id", "item", "quantity_unit", "status") &&
      item.totals && ["erp", "mes", "difference"].every((key) => isQuantity(item.totals[key])) &&
      arrayOf(item.rows, (row) => hasStrings(row, "ref", "record_id", "side", "file", "posted_at", "quantity", "unit", "event_id", "reversal_of") &&
        ["erp", "mes"].includes(row.side) && Number.isInteger(row.line) && isQuantity(row.converted)) &&
      arrayOf(item.confirmed, validGroup) &&
      arrayOf(item.components, (component) => hasStrings(component, "status") && stringArray(component.refs) &&
        arrayOf(component.choices, (choice) => arrayOf(choice, validGroup))) &&
      arrayOf(item.findings, (finding) => hasStrings(finding, "message", "next") && stringArray(finding.refs) &&
        arrayOf(finding.evidence, Number.isInteger) && isQuantity(finding.deadline)) &&
      arrayOf(item.trace, (log) => hasStrings(log, "at", "event_id", "kind", "mes_record_id", "erp_record_id", "file") &&
        Number.isInteger(log.line) && isQuantity(log.allocated)) &&
      arrayOf(item.repairs, validPlan);
  }

  function validated(report) {
    const valid = report?.schema_version === view.SCHEMA && isString(report.run_id) &&
      /^[a-f0-9]{64}$/.test(report.run_id) && hasStrings(report.scope, "site", "as_of", "period_start", "period_end", "name", "version") &&
      ["erp", "mes"].every((side) => hasStrings(report.inputs?.[side], "file", "coverage_start", "coverage_through")) &&
      arrayOf(report.issues, (issue) => hasStrings(issue, "file", "message") && Number.isInteger(issue.line)) &&
      arrayOf(report.cases, validCase) &&
      new Set(report.cases.map((item) => item.id)).size === report.cases.length &&
      (!report.comparison || arrayOf(report.comparison.changes, (change) => hasStrings(change, "case_id", "change")));
    if (!valid) throw new Error("Kakudoから出力した照合結果JSONを選択してください。");
    return report;
  }

  function showResult(result, { sample = false, csvText } = {}) {
    const report = validated(result);
    const conditions = el("details", { children: [el("summary", { text: "今回の収録範囲・確認事項" }), view.metadata(report)] });
    const comparison = view.comparison(report);
    current = report;
    csv = csvText;
    selected = undefined;
    page = 0;
    states.clear();
    memoryReviews.clear();
    byId("case-filter").value = "all";
    byId("case-search").value = "";
    const scope = current.scope;
    byId("scope").textContent = (sample ? "合成データ · " : "") + "拠点 " + scope.site +
      " · MES → ERP · 基準時点 " + view.time(scope.as_of);
    conditions.open = Boolean(current.issues.length || !current.inputs.erp.complete || !current.inputs.mes.complete);
    byId("result-inputs").replaceChildren(conditions);
    byId("comparison").replaceChildren(...(comparison ? [comparison] : []));
    byId("results").hidden = false;
    byId("download-csv").hidden = typeof csv !== "string";
    byId("input-panel").open = false;
    renderCases();
    refreshReviewDownload();
    status("照合結果 " + current.cases.length + "件を表示しました。");
    byId("results-title").focus();
  }

  function filteredCases() {
    const filter = byId("case-filter").value;
    const query = byId("case-search").value.trim().toLocaleLowerCase();
    return current.cases.filter((item) => {
      const visible = filter === "all" || (filter === "open" ? item.status !== "matched" : item.status === filter);
      return visible && (item.order_id + " " + item.item).toLocaleLowerCase().includes(query);
    });
  }

  function renderCases() {
    if (!current) return;
    const list = filteredCases();
    const pages = Math.max(1, Math.ceil(list.length / LIST_SIZE));
    page = Math.max(0, Math.min(pages - 1, page));
    const visible = list.slice(page * LIST_SIZE, (page + 1) * LIST_SIZE);
    if (!visible.some((item) => item.id === selected)) selected = visible[0]?.id;
    byId("case-count").textContent = list.length + " 件";
    byId("case-list").replaceChildren(...visible.map((item) =>
      el("li", { children: view.caseButton(item, item.id === selected) })));
    byId("case-pages").hidden = pages === 1;
    byId("page-prev").disabled = page === 0;
    byId("page-next").disabled = page + 1 === pages;
    byId("page-count").textContent = (page + 1) + " / " + pages;
    renderDetail();
  }

  function reviewKey(caseId) {
    return RECORD_PREFIX + current.run_id + ":" + caseId;
  }

  function recorded(item) {
    if (memoryReviews.has(item.id)) return memoryReviews.get(item.id);
    try {
      const record = JSON.parse(localStorage.getItem(reviewKey(item.id)));
      const available = item.repairs.find((plan) => plan.id === record?.plan_id);
      if (available && isString(record.recorded_at)) {
        const snapshot = record.plan?.id === available.id && validPlan(record.plan) ? record.plan : available;
        return { plan_id: available.id, recorded_at: record.recorded_at, plan: snapshot };
      }
    } catch {
      // The review can still be kept in memory and exported.
    }
    return null;
  }

  function refreshReviewDownload() {
    byId("download-reviews").hidden = !current.cases.some((item) => item.repairs.length && recorded(item));
  }

  function renderDetail() {
    const box = byId("case-detail");
    const previous = states.get(box.dataset.case);
    if (previous) previous.expanded = new Set(Array.from(box.querySelectorAll("details[open][id]"), (section) => section.id));
    const item = current.cases.find(({ id }) => id === selected);
    if (!item) {
      box.replaceChildren(el("p", { className: "muted", text: "この条件の照合結果はありません。" }));
      delete box.dataset.case;
      return;
    }
    if (!states.has(item.id)) states.set(item.id, { choices: {}, plan: 0, simulate: false, expanded: new Set() });
    const state = states.get(item.id);
    box.dataset.case = item.id;
    const saved = recorded(item);
    box.replaceChildren(...view.review(item, state, current, (id) => saved?.plan_id === id));
    for (const section of box.querySelectorAll("details[id]")) section.open = state.expanded.has(section.id);
  }

  byId("source-files").addEventListener("submit", (event) => {
    event.preventDefault();
    perform("入力ファイルと収録範囲を確認しています。", async () => {
      clearPreflight();
      const payload = await uploadFiles();
      const summary = await api("preflight", payload);
      input = payload;
      nextRun = summary.run_id;
      byId("preflight").replaceChildren(view.metadata(summary));
      byId("preflight").hidden = false;
      byId("run").hidden = false;
      status("取込条件を表示しました。");
      byId("run").disabled = false;
      byId("run").focus();
    });
  });

  for (const id of FILES) byId(id).addEventListener("change", clearPreflight);
  byId("sample").addEventListener("click", () => perform("合成データを照合しています。", async () => {
    const result = await api("sample", {});
    showResult(result.report, { sample: true, csvText: result.csv });
    clearPreflight();
  }));
  byId("run").addEventListener("click", () => perform("明細を照合しています。", async () => {
    const file = byId("previous").files[0];
    const result = await api("run", { ...input, previous: file ? await readFile(file) : null });
    if (result.report.run_id !== nextRun) throw new Error("取込時の入力と一致しません。ファイルを確認してください。");
    showResult(result.report, { csvText: result.csv });
  }));
  byId("result-file").addEventListener("change", (event) => {
    const file = event.target.files[0];
    if (file) perform("照合結果を読み込んでいます。", async () => {
      try {
        showResult(JSON.parse((await readFile(file)).text));
        clearPreflight();
      } finally {
        byId("result-file").value = "";
      }
    });
  });

  for (const [id, event] of [["case-filter", "change"], ["case-search", "input"]]) {
    byId(id).addEventListener(event, () => {
      page = 0;
      renderCases();
    });
  }
  byId("page-prev").addEventListener("click", () => { page--; renderCases(); });
  byId("page-next").addEventListener("click", () => { page++; renderCases(); });
  byId("case-list").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-case]");
    if (!button) return;
    selected = button.dataset.case;
    byId("case-list").querySelectorAll("button[data-case]").forEach((entry) =>
      entry.setAttribute("aria-pressed", String(entry === button)));
    renderDetail();
  });

  byId("case-detail").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || !selected) return;
    const state = states.get(selected);
    if (button.hasAttribute("data-component")) {
      const { component, choice } = button.dataset;
      state.choices[component] = Number(choice);
      renderDetail();
      byId("case-detail").querySelector('[data-component="' + component + '"][data-choice="' + choice + '"]').focus();
      announce("表示する照合候補を切り替えました。");
    } else if (button.dataset.repair === "simulate") {
      state.simulate = !state.simulate;
      renderDetail();
      byId("case-detail").querySelector('[data-repair="simulate"]').focus();
      announce(state.simulate ? "修正後の試算を表示しました。" : "試算を閉じました。");
    } else if (button.dataset.repair === "record") {
      const item = current.cases.find(({ id }) => id === selected);
      const plan = item.repairs[state.plan];
      const record = { plan_id: plan.id, recorded_at: new Date().toISOString(), plan };
      try {
        localStorage.setItem(reviewKey(item.id), JSON.stringify(record));
        memoryReviews.delete(item.id);
        announce("修正案を記録しました。");
      } catch {
        memoryReviews.set(item.id, record);
        status("レビュー記録は結果を表示している間にJSONで保存できます。");
      }
      renderDetail();
      byId("case-detail").querySelector('[data-repair="simulate"]').focus();
      refreshReviewDownload();
    }
  });
  byId("case-detail").addEventListener("change", (event) => {
    if (event.target.id !== "repair-choice") return;
    states.get(selected).plan = Number(event.target.value);
    renderDetail();
    byId("repair-choice").focus();
  });

  byId("download-json").addEventListener("click", () =>
    downloadJson("照合結果-" + current.run_id.slice(0, 12) + ".json", current));
  byId("download-csv").addEventListener("click", () =>
    download("差分-" + current.run_id.slice(0, 12) + ".csv", "\ufeff" + csv, { type: "text/csv;charset=utf-8" }));
  byId("download-reviews").addEventListener("click", () => {
    const records = current.cases.filter((item) => item.repairs.length).flatMap((item) => {
      const saved = recorded(item);
      if (!saved) return [];
      return [{ case_id: item.id, order_id: item.order_id, item: item.item, ...saved }];
    });
    downloadJson("レビュー記録-" + current.run_id.slice(0, 12) + ".json",
      { schema_version: "kakudo.reconciliation.review.v1", run_id: current.run_id, scope: current.scope, records });
  });

  if (offline) {
    byId("source-files").hidden = true;
    byId("sample").hidden = true;
    byId("offline").hidden = false;
  }
  controls();
})();
