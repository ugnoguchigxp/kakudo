(() => {
  "use strict";

  const { byId, locale } = KakudoFormat;
  const { el, downloadJson } = KakudoDom;
  const { createTable, replaceRows, scrollWrap } = KakudoTable;
  const { activityLabels } = KakudoLogisticsMap;
  const { japan, routes } = KakudoLogisticsMapData;
  const transportMap = KakudoLogisticsMap.create(byId("transport-map"), { japan, routes: { ...routes, ...KakudoNationwideRoads } });
  const scenario = byId("scenario");
  const priority = byId("priority");
  const priorityLabels = Object.fromEntries([...priority.options].map(({ value, label }) => [value, label]));
  const ready = byId("ready");
  const due = byId("due");
  const empty = byId("empty-boxes");
  const error = byId("app-error");
  const workflow = byId("workflow-status");
  const form = byId("settings");
  let result = null;
  let activeRequest = null;

  const times = (value) => value?.slice(11, 16) ?? "—";
  const span = (window) => window ? `${times(window.start)}–${times(window.end)}` : "—";
  const yen = (amount, options) => amount == null ? "—" : `${locale(amount, options)}円`;
  const lawLabels = { COMPLIANT: "登録ルールを充足", UNKNOWN: "未判定", UNSUPPORTED: "未対応", NON_COMPLIANT: "違反あり" };

  function state(text, tone) {
    return el("span", { text, className: "plan-state", attrs: { "data-tone": tone } });
  }

  function emptyReceipt(trip) {
    if (!trip?.empty_received) return "—";
    const boxes = trip.empties.reduce((count, item) => count + item.boxes, 0);
    return `${times(trip.empty_received)}・${locale(boxes)}個`;
  }

  function deadlineMargin(trip, cutoff) {
    return trip ? `${locale(Math.floor((Date.parse(cutoff) - Date.parse(trip.line_supply)) / 60_000))}分` : "—";
  }

  function markForm() {
    const current = result?.form;
    const dirty = !current || current.case !== scenario.value || current.ready !== ready.value
      || current.due !== due.value || current.empty_boxes !== empty.valueAsNumber || current.priority !== priority.value;
    byId("calculate").disabled = activeRequest !== null || location.protocol === "file:";
    for (const button of byId("change-options").querySelectorAll("button")) button.disabled = dirty || activeRequest !== null;
    if (current) {
      const caption = `${result.input.title} · ${priorityLabels[current.priority]} · 荷揃い ${current.ready} · 供給期限 ${current.due} · 空箱 ${current.empty_boxes}個`;
      byId("applied-conditions").textContent = `${dirty || activeRequest ? "前回の結果" : "試算条件"}　${caption}`;
    }
  }

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  function item(issue, detailed = false) {
    const ids = detailed && issue.subjects.length ? `（${issue.subjects.join(" / ")}）` : "";
    return el("li", { text: `${issue.message}${ids}` });
  }

  function summarizeIssues(issues, limit) {
    const messages = new Set(issues.map(({ message }) => message));
    return [...messages].slice(0, limit).map((text) => el("li", { text }));
  }

  function renderDecision(report) {
    const current = report.baseline.issues;
    const proposed = report.proposal.assessment?.plan ? [] : [
      ...report.proposal.issues, ...(report.proposal.assessment?.issues ?? []),
    ];
    const relevant = proposed.filter(({ code }) => ["DUE", "EMPTY_BALANCE", "EMPTY_REQUIRED", "SEARCH_LIMIT"].includes(code));
    byId("conflicts-panel").hidden = !current.length && !proposed.length;
    byId("conflicts-title").textContent = report.proposal.status === "UNKNOWN" ? "判定を保留した理由" : "成立しない理由";
    byId("current-conflicts").replaceChildren(...summarizeIssues(current, 2));
    byId("proposed-conflicts").replaceChildren(...summarizeIssues(relevant.length ? relevant : proposed, 3));
    byId("conflict-details").hidden = !current.length && !proposed.length;
    const all = [...new Map([...current, ...proposed].map((issue) => [JSON.stringify(issue), issue])).values()];
    byId("conflict-records").replaceChildren(...all.map((issue) => item(issue, true)));

    const changes = new Map();
    for (const proposal of [report.proposal, ...report.alternatives]) {
      const plan = proposal.assessment?.plan;
      for (const change of plan?.changes ?? []) {
        if (!changes.has(change.id)) changes.set(change.id, change);
      }
    }
    byId("change-panel").hidden = !changes.size;
    byId("change-options").replaceChildren(...[...changes.values()].map((change) => {
      const button = el("button", { text: "この枠で再計算", className: "demo-button",
        attrs: { type: "button", "data-change": change.id } });
      button.addEventListener("click", () => recalculate({ ...result.form, change: change.id }));
      const actions = el("div", { className: "change-actions", children: [el("p", { children: [
        document.createTextNode("枠変更費 "), el("strong", { text: yen(change.cost_yen) }),
      ] }), button] });
      return el("article", { children: [el("h3", { text: change.title }),
        el("p", { text: `承認先　${change.approval_by}`, className: "change-owner" }), actions] });
    }));
  }

  function renderDetails(selected, title, sites) {
    byId("detail-grid").hidden = !selected;
    if (!selected) return;
    byId("timeline-title").textContent = `${title}の時刻表`;
    const [trip] = selected.trips;
    if (selected.trips.length === 1) {
      const stages = [[trip.departure, `${trip.origin_name}を出発`], [trip.arrival, `${trip.destination_name}に到着`],
        [trip.line_supply, "ライン供給"], [trip.empty_received, `${trip.origin_name}で空箱受入`]];
      byId("timeline").replaceChildren(el("ol", { className: "milestones", children: stages.filter(([at]) => at).map(([at, label]) =>
        el("li", { children: [el("time", { text: times(at), attrs: { datetime: at } }), el("span", { text: label })] })) }));
    } else {
      const schedule = selected.trips.map((item) => [item.vehicle, `${item.origin_name} → ${item.destination_name}`,
        times(item.departure), times(item.line_supply), emptyReceipt(item)]);
      byId("timeline").replaceChildren(scrollWrap(createTable(["車両", "輸送区間", "出発", "ライン供給", "空箱受入"], schedule,
        { rowHeaderColumn: 0 })));
    }
    const tripRows = selected.trips.flatMap((item) => item.events.map((event) => [item.id, item.vehicle, item.driver,
      activityLabels[event.kind], event.destination ? `${sites.get(event.site)} → ${sites.get(event.destination)}` : sites.get(event.site), span(event)]));
    byId("trip-details").replaceChildren(scrollWrap(createTable(["便", "車両", "乗務員", "区分", "拠点", "時間枠"], tripRows)));
    byId("inventory").replaceChildren(createTable(["拠点", "開始 → 終了"], selected.stocks.map((stock) =>
      [stock.site_name, `${locale(stock.initial)} → ${locale(stock.ending)}個`]), { rowHeaderColumn: 0 }));
    const stockRows = selected.stocks.flatMap((stock) => stock.history.length ? stock.history.map((entry) =>
      [stock.site_name, stock.container_name, times(entry.at), `${locale(entry.balance)}個`, `${locale(stock.required)}個`])
      : [[stock.site_name, stock.container_name, "—", `${locale(stock.ending)}個`, `${locale(stock.required)}個`]]);
    byId("stock-details").replaceChildren(createTable(["拠点", "容器", "時刻", "在庫", "期末必要数"], stockRows, { rowHeaderColumn: 0 }));
  }

  function renderCosts(current, proposal, difference) {
    const summary = byId("cost-difference");
    summary.hidden = difference == null;
    if (difference != null) {
      summary.dataset.saving = String(difference < 0);
      summary.querySelector("strong").textContent = difference === 0 ? "0円（同額）"
        : `${yen(Math.abs(difference))}${difference < 0 ? "削減" : "増加"}`;
    }

    const panel = byId("cost-details");
    const plans = [current, proposal].filter(Boolean);
    if (!plans.length) {
      panel.replaceChildren();
      return;
    }
    const both = plans.length === 2;
    const columns = both ? ["費目", "現行便", "提案", "差額"] : ["費目", "金額"];
    const fields = [["車両・運行", "vehicle_yen"], ["乗務", "crew_yen"], ["荷役", "handling_yen"], ["作業枠変更", "changes_yen"]];
    const rows = fields.map(([label, field]) => {
      const row = [label, ...plans.map(({ costs }) => yen(costs[field]))];
      if (both) row.push(yen(proposal.costs[field] - current.costs[field], { signDisplay: "exceptZero" }));
      return row;
    });
    panel.replaceChildren(scrollWrap(createTable(columns, rows, { rowHeaderColumn: 0 })));
  }

  function render() {
    const report = result.result;
    const input = result.input;
    const sites = new Map(input.sites.map(({ id, name }) => [id, name]));
    const [focus] = input.lots;
    const focusRoute = input.routes.find(({ origin, destination }) => origin === focus.origin && destination === focus.destination);
    const origin = sites.get(focus.origin);
    const destination = sites.get(focus.destination);
    const network = input.routes.length > 1;
    byId("route-label").textContent = network ? "本州・四国・九州の部品輸送と空箱回収" : "工場A（岡崎東IC周辺）→ 工場B（新城IC周辺）→ 工場A";
    ready.labels[0].textContent = network ? `${origin}便の荷積み可能時刻` : "荷積み可能時刻";
    due.labels[0].textContent = network ? `${origin}便の供給期限` : "供給期限";
    empty.labels[0].textContent = `${destination}の空箱在庫（個）`;

    const old = report.baseline.plan;
    const proposal = report.proposal.assessment?.plan;
    const plans = { baseline: old, proposal };
    const original = input.trips.find(({ id }) => id === input.baseline[0]?.trip);
    const noProposal = report.proposal.status === "UNKNOWN" || report.proposal.assessment?.verification === "UNKNOWN";
    const baselineState = old ? state("成立", "ok") : report.baseline.verification === "UNKNOWN"
      ? state("未判定", "pending") : state("成立しない", "blocked");
    const proposalState = proposal ? state(report.selected === "baseline" ? "変更不要" : "成立", "ok")
      : noProposal ? state("未判定", "pending") : state("成立する案なし", "blocked");
    const oldFocus = old?.trips.find(({ route }) => route === focusRoute.id);
    const newFocus = proposal?.trips.find(({ route }) => route === focusRoute.id);
    const rows = [["成立性", baselineState, proposalState]];
    if (network) {
      for (const [label, key, unit] of [["運行便", "trips", "便"], ["部品供給", "lots", "ロット"], ["空箱回収", "empties", "個"]]) {
        rows.push([label, ...[old, proposal].map((item) => item ? `${locale(item.totals[key])}${unit}` : "—")]);
      }
    }
    rows.push([`${destination}の作業枠`, span(original?.destination_slot), span(newFocus?.destination_slot)],
      [network ? `${origin}便のライン供給` : "ライン供給時刻", times(oldFocus?.line_supply), times(newFocus?.line_supply)]);
    if (!network) rows.push([`${origin}の空箱受入`, emptyReceipt(oldFocus), emptyReceipt(newFocus)]);
    if (report.comparison) {
      rows.push([network ? `${origin}便の締切余裕` : "締切余裕", deadlineMargin(oldFocus, focus.due_at), deadlineMargin(newFocus, focus.due_at)],
        ["荷待ち時間", `${locale(old.totals.wait_minutes)}分`, `${locale(proposal.totals.wait_minutes)}分`]);
    }
    rows.push(["費用", yen(old?.costs.total_yen), yen(proposal?.costs.total_yen)]);
    replaceRows(byId("comparison-body"), rows, { rowHeaderColumn: 0 });
    const checked = report.selected === "baseline" ? report.baseline : report.proposal.assessment;
    const law = checked?.law;
    byId("legal-status").textContent = `法令適合 ${lawLabels[law?.status] ?? "未判定"}`;
    const validation = [["試算方針", priorityLabels[report.priority]], ["求解状態", report.proposal.status],
      ["独立検証", { PASS: "確認済み", UNKNOWN: "判定保留" }[checked?.verification] ?? "—"], ["ルール版", report.rulebook_version],
      ["適用したルール", law?.rule_ids.join("、") || "—"]];
    if (report.priority === "cost") validation.push(["モデル内の費用下界", yen(report.proposal.lower_bound_yen)]);
    byId("validation-details").replaceChildren(...validation.flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]));
    renderCosts(old, proposal, report.comparison?.cost_difference_yen);
    byId("audit-reasons").replaceChildren(...(law?.issues ?? []).map((issue) => item(issue, true)));
    renderDecision(report);
    byId("results").hidden = false;
    transportMap.setPlans({ input, plans, selected: report.selected, priorityRoute: focusRoute.id,
      compare: Boolean(old && proposal && report.selected === "proposal"),
      onChange: (key) => renderDetails(plans[key], key === "baseline" ? "現行便" : "提案便", sites) });
    byId("save-result").disabled = false;
  }

  async function recalculate(payload) {
    activeRequest?.abort();
    const request = new AbortController();
    activeRequest = request;
    showError("");
    workflow.textContent = "試算中…";
    byId("results").setAttribute("aria-busy", "true");
    markForm();
    try {
      const answer = await KakudoApi.postJson("/api/manufacturing-logistics/plan", payload,
        { signal: request.signal, timeoutMs: 17_000 });
      if (activeRequest !== request) return;
      result = answer;
      ready.value = answer.form.ready;
      due.value = answer.form.due;
      empty.value = answer.form.empty_boxes;
      priority.value = answer.form.priority;
      render();
      const chosen = answer.result.selected;
      workflow.textContent = chosen === "proposal" ? "提案便を表示しました。" : chosen === "baseline" ? "現行便の結果を表示しました。"
        : answer.result.proposal.status === "INFEASIBLE" ? "成立する案がありません。" : "計画の成立性は未判定です。";
    } catch (failure) {
      if (activeRequest !== request) return;
      workflow.textContent = "";
      showError(`試算を完了できませんでした。${failure.message}`);
    } finally {
      if (activeRequest === request) {
        activeRequest = null;
        byId("results").setAttribute("aria-busy", "false");
        markForm();
        if (payload.change && !error.textContent) {
          const heading = byId("comparison-title");
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        }
      }
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const invalid = [...form.elements].find((field) => !field.validity?.valid);
    if (invalid) {
      invalid.setAttribute("aria-invalid", "true");
      showError(`${invalid.labels[0].textContent.trim()}を確認してください。`);
      invalid.focus();
      return;
    }
    recalculate({ case: scenario.value, priority: priority.value, ready: ready.value, due: due.value, empty_boxes: empty.valueAsNumber });
  });
  form.addEventListener("input", (event) => {
    activeRequest?.abort();
    activeRequest = null;
    byId("results").setAttribute("aria-busy", "false");
    event.target.removeAttribute("aria-invalid");
    showError("");
    workflow.textContent = "入力を変更しました。再計算すると結果に反映します。";
    markForm();
  });
  scenario.addEventListener("change", () => {
    if (location.protocol !== "file:") recalculate({ case: scenario.value, priority: priority.value });
  });
  byId("save-result").addEventListener("click", () => {
    if (result) downloadJson("manufacturing-logistics-result.json", result.result);
  });
  byId("save-input").addEventListener("click", () => {
    if (result) downloadJson("manufacturing-logistics-input.json", result.input);
  });
  if (location.protocol === "file:") {
    workflow.textContent = "試算にはKakudoのローカルアプリからこのデモを開いてください。";
    markForm();
  } else {
    recalculate({ case: scenario.value, priority: priority.value });
  }
})();
