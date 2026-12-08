(() => {
  "use strict";

  const { byId, showError } = globalThis.KakudoFormat;
  const { el, setOptions, download, downloadJson } = globalThis.KakudoDom;
  const view = globalThis.ReconciliationView;
  const demo = globalThis.ReconciliationDemo;
  const SOURCE_FILES = ["profile", "erp", "mes", "trace"];
  const FILES = [...SOURCE_FILES, "previous"];
  const API_SOURCES = { erp: "ERP", mes: "MES", trace: "送受信履歴" };
  const FILTERS = [["all", "すべて"], ["action", "要対応"], ["review", "要確認"], ["waiting", "反映待ち"], ["matched", "一致"]];
  const LIST_SIZE = 40;
  const RECORD_PREFIX = "kakudo.reconciliation.review.v1:";
  const offline = location.protocol === "file:";

  let input;
  let nextRun;
  let current;
  let csv;
  let selected;
  let orderedCases = [];
  let activeFilter = "all";
  let baselineReport;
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
    for (const id of [...FILES, "inspect"]) byId(id).disabled = busy || offline;
    byId("sample").disabled = byId("demo-as-of").disabled = busy;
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
    const options = payload === undefined ? undefined : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    };
    const response = await fetch("/api/transaction-reconciliation/" + action, options);
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) {
      const error = new Error(body?.error || "照合の応答を読み取れませんでした。ローカルデモの接続を確認してください。");
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function perform(message, action, { focusError = true } = {}) {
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
      if (focusError) byId("workflow-error").focus();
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

  function showResult(result, { source, csvText, focus = true, keepCase = false } = {}) {
    const report = validated(result);
    const conditions = el("details", { children: [el("summary", { text: "今回の収録範囲・確認事項" }), view.metadata(report)] });
    const comparison = view.comparison(report);
    current = report;
    csv = csvText;
    orderedCases = report.cases.slice().sort((a, b) => filterRank(a) - filterRank(b));
    selected = keepCase ? selected : undefined;
    page = Math.max(0, Math.floor(orderedCases.findIndex((item) => item.id === selected) / LIST_SIZE));
    states.clear();
    memoryReviews.clear();
    activeFilter = selected || !orderedCases.some((item) => view.bucket(item.status) === "action") ? "all" : "action";
    byId("case-search").value = "";
    byId("case-search-field").hidden = report.cases.length < 10;
    const scope = current.scope;
    byId("scope").textContent = (source ? source + " · " : "") + "拠点 " + scope.site +
      " · 照合時点 " + view.time(scope.as_of);
    conditions.open = Boolean(current.issues.length || !current.inputs.erp.complete || !current.inputs.mes.complete);
    byId("result-inputs").replaceChildren(conditions);
    byId("comparison").replaceChildren(...(comparison ? [comparison] : []));
    byId("results").hidden = false;
    byId("download-csv").hidden = typeof csv !== "string";
    byId("input-panel").open = false;
    renderFilters();
    renderCases();
    refreshReviewDownload();
    status("");
    announce("照合結果 " + current.cases.length + "件を表示しました。");
    if (focus) byId("results-title").focus();
  }

  function filterRank(item) {
    return FILTERS.findIndex(([key]) => key === view.bucket(item.status));
  }

  function renderFilters() {
    const counts = new Map(FILTERS.map(([key]) => [key, 0]));
    for (const item of orderedCases) {
      const key = view.bucket(item.status);
      counts.set(key, counts.get(key) + 1);
    }
    counts.set("all", orderedCases.length);
    byId("case-filter").replaceChildren(...FILTERS.map(([key, label]) => el("button", {
      className: "demo-button",
      attrs: { type: "button", "data-filter": key, "aria-pressed": String(key === activeFilter) },
      children: [label, el("span", { className: "filter-count", text: counts.get(key) + "件" })],
    })));
  }

  function filteredCases() {
    const query = byId("case-search").value.trim().toLocaleLowerCase();
    return orderedCases.filter((item) => {
      const visible = activeFilter === "all" || view.bucket(item.status) === activeFilter;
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
    if (!states.has(item.id)) {
      const expanded = item.components.length ? new Set(["source-rows"]) : new Set();
      states.set(item.id, { choices: {}, plan: 0, simulate: false, expanded });
    }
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
  async function fetchDemo(snapshot) {
    const query = new URLSearchParams({ site: demo.profile.site, as_of: snapshot.as_of });
    const systems = Object.entries(API_SOURCES);
    const responses = await Promise.allSettled(systems.map(([side]) => api("demo/" + side + "?" + query)));
    if (responses.every((response) => response.status === "rejected" && response.reason?.status === 404)) {
      return { result: snapshot.result, bundled: true };
    }
    const failed = responses.findIndex((response) => response.status === "rejected");
    if (failed >= 0) {
      const reason = responses[failed].reason;
      throw new Error(systems[failed][1] + "のデータを取得できませんでした。 " + reason.message, { cause: reason });
    }
    status("取得した実績を照合しています。");
    const extracts = Object.fromEntries(systems.map(([side], index) => [side, responses[index].value]));
    const result = await api("api-run", {
      site: demo.profile.site, as_of: snapshot.as_of, extracts,
      ...(snapshot.id === "after" && baselineReport ? { previous: baselineReport } : {}),
    });
    return { result, bundled: false };
  }

  function runDemo(focus) {
    const snapshot = demo.snapshots.find(({ id }) => id === byId("demo-as-of").value);
    return perform(offline ? "同梱の照合結果を表示しています。" : "ERP・MESと送受信履歴をAPIで取得しています。", async () => {
      const { result, bundled } = offline ? { result: snapshot.result, bundled: true } : await fetchDemo(snapshot);
      showResult(result.report, { source: bundled ? "デモの同梱結果" : "デモ用API", csvText: result.csv,
        focus, keepCase: current?.inputs.erp.kind === "api" });
      byId("demo-source").textContent = bundled ? "同梱のデモ結果" : "デモ用のERP・MES API";
      if (bundled && !offline) status("このローカル版ではデモ用APIを利用できないため、同梱結果を表示しています。");
      if (snapshot.id === "before") baselineReport = current;
      clearPreflight();
    }, { focusError: focus });
  }

  byId("sample").addEventListener("click", () => runDemo(true));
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

  byId("case-filter").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-filter]");
    if (!button) return;
    activeFilter = button.dataset.filter;
    byId("case-filter").querySelectorAll("button").forEach((entry) =>
      entry.setAttribute("aria-pressed", String(entry === button)));
    page = 0;
    renderCases();
  });
  byId("case-search").addEventListener("input", () => { page = 0; renderCases(); });
  byId("page-prev").addEventListener("click", () => { page--; renderCases(); });
  byId("page-next").addEventListener("click", () => { page++; renderCases(); });
  byId("case-list").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-case]");
    if (!button) return;
    selected = button.dataset.case;
    byId("case-list").querySelectorAll("button[data-case]").forEach((entry) =>
      entry.setAttribute("aria-pressed", String(entry === button)));
    renderDetail();
    if (matchMedia("(max-width: 760px)").matches) byId("selected-case-title").focus();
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
    byId("demo-source").textContent = "同梱のデモ結果";
    byId("sample").textContent = "選んだ時点を表示";
    byId("input-title").textContent = "保存済みの別の結果を開く";
  }
  const start = demo.profile.period_start.slice(0, 10).replaceAll("-", "/");
  const period = [demo.profile.period_start, demo.profile.period_end].map((time) => time.slice(11, 16)).join("〜");
  byId("demo-context").textContent = "工場 " + demo.profile.site + " · " + start + " " + period + " の生産実績（合成データ）";
  setOptions(byId("demo-as-of"), demo.snapshots.map(({ id, label }) => [id, label]), { preferred: "before" });
  controls();
  runDemo(false);
})();
