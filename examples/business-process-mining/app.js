(() => {
  "use strict";

  const { el, setOptions } = KakudoDom;
  const { byId, locale, percentLocale, showError } = KakudoFormat;
  const { createTable, scrollWrap } = KakudoTable;
  const { validate, displayLabel, duration } = KakudoMiningReport;
  const sample = KakudoProcessMiningSample;
  const nav = Array.from(document.querySelectorAll(".analysis-nav button"));
  const orderSelect = byId("order-select");
  const sortSelect = byId("stage-sort");
  const fileInput = byId("report-file");
  const panels = ["stages", "flow", "quality"];
  const deadlineLabel = (code) => displayLabel("deadlines", code);
  const approvalLabel = (code) => displayLabel("approvals", code);
  const reasonLabel = (code) => displayLabel("reasons", code);

  let report;
  let cases;
  let dateFormat;
  let detailDateFormat;
  let preciseDateFormat;
  let stageId;
  let context;
  let request = 0;

  const text = (id, value) => { byId(id).textContent = value; };
  const setContents = (id, children) => { byId(id).replaceChildren(...children); };
  const inStage = () => report.stages.find((stage) => stage.id === stageId);
  const activity = (code) => report.activities[code];
  const date = (value, format = detailDateFormat) => value ? format.format(new Date(value)) : "記録なし";
  const rowRef = (row) => report.inputs[row.source].file + " " + locale(row.line) + "行";
  const rowTitle = (title, note) => el("span", {
    children: [el("span", { className: "row-title", text: title }), el("span", { className: "row-note", text: note })],
  });
  const unit = (n, suffix) => locale(n) + suffix;
  const tag = (label, value) => el("span", { className: "result-tag", text: label, attrs: { "data-kind": value } });
  const empty = (label) => el("p", { className: "muted", text: label });

  function renderSummary(filename) {
    const { summary, flow, period } = report;
    const late = summary.deadlines.late ?? 0;
    const known = late + (summary.deadlines.on_time ?? 0);
    text("analysis-name", report.name);
    text("analysis-period", date(period.start, dateFormat) + "〜" + date(period.end, dateFormat) + " · " + report.timezone);
    text("analysis-source", (filename ?? "合成ログ") + " · " + unit(summary.orders, "注文") + " · " + unit(summary.input_events, "イベント"));
    text("late-orders", unit(late, "件"));
    text("deadline-coverage", "判定可能 " + unit(known, "件") + (known ? "のうち " + percentLocale(late / known, { maximumFractionDigits: 1 }) : ""));
    text("lead-time", duration(summary.lead_time.p50_seconds));
    text("lead-coverage", "両端の記録を確認 " + unit(summary.lead_time.samples, "注文"));
    text("route-coverage", locale(flow.observed_orders) + " / " + unit(summary.orders, "注文"));
    byId("reset-report").hidden = filename == null;
  }

  function orderedStages() {
    const key = sortSelect.value;
    const number = key === "duration" ? (stage) => stage.duration.p50_seconds ?? -1 : (stage) => stage.late_orders;
    return report.stages.slice().sort((left, right) => number(right) - number(left));
  }

  function renderStages() {
    const byDuration = sortSelect.value === "duration";
    const stages = orderedStages();
    const value = (stage) => byDuration ? stage.duration.p50_seconds : stage.late_orders;
    const max = stages.length ? value(stages[0]) : null;
    const children = stages.map((stage) => {
      const late = el("span", { className: "row-value", text: unit(stage.late_orders, "件") });
      const median = el("span", { className: "row-value", text: duration(stage.duration.p50_seconds) });
      const measure = value(stage);
      if (max > 0 && measure != null) {
        const progress = el("progress", { className: "rank-meter", attrs: { max, value: measure, "aria-hidden": "true" } });
        (byDuration ? median : late).append(progress);
      }
      const button = el("button", {
        className: "stage-row stage-grid",
        attrs: { type: "button", "data-choice": "stage:" + stage.id, "aria-pressed": "false" },
        children: [rowTitle(stage.label, activity(stage.start) + " → " + activity(stage.end)), late, median],
      });
      button.addEventListener("click", () => selectStage(stage, orderSelect.value));
      return button;
    });
    setContents("stage-list", children.length ? children : [empty("計測区間の設定がありません。")]);
    updateSelectionButtons();
  }

  function renderFlow() {
    const { flow, approval_rule: rule } = report;
    text("flow-coverage", unit(flow.observed_orders, "注文") + "で確認できた主な工程");
    const routes = flow.variants.map((variant, index) => {
      const steps = variant.activities.flatMap((code, position) => [
        ...(position ? [el("span", { className: "route-arrow", text: "→", attrs: { "aria-hidden": "true" } })] : []),
        el("span", { className: "route-step", text: activity(code) }),
      ]);
      const count = variant.order_ids.length;
      const button = el("button", {
        className: "route-row",
        attrs: { type: "button", "data-choice": "route:" + index, "aria-pressed": "false" },
        children: [
          el("span", { className: "route-steps", children: steps }),
          el("span", { className: "route-count", text: unit(count, "件") + (flow.observed_orders
            ? " · " + percentLocale(count / flow.observed_orders, { maximumFractionDigits: 1 }) : "") }),
        ],
      });
      button.addEventListener("click", () => selectRoute(index));
      return button;
    });
    setContents("route-list", routes.length ? routes : [empty("順序と取得範囲を確認できた完了経路がありません。")]);
    byId("transition-detail").hidden = !flow.transitions.length;
    const transitions = createTable(
      ["前の工程", "次の工程", "注文数", "通過回数"],
      flow.transitions.map((edge) => [activity(edge.from), activity(edge.to), locale(edge.orders), locale(edge.occurrences)]),
      { numericColumns: [2, 3] },
    );
    setContents("transition-list", [scrollWrap(transitions)]);
    text("policy-rule", locale(rule.min_amount_jpy) + "円以上の注文は出荷前に承認（" + rule.version + "）");
    const buttons = ["violation", "unknown", "compliant", "not_required", "pending", "excluded"].map((status) => {
      const ids = report.cases.filter((item) => item.approval.status === status).map((item) => item.id);
      const button = el("button", {
        className: "demo-button", text: approvalLabel(status) + " " + locale(ids.length),
        attrs: { type: "button", "aria-pressed": "false", "data-choice": "policy:" + status },
      });
      button.disabled = !ids.length;
      button.addEventListener("click", () => choose("policy:" + status, ids, "標準手順との照合 · " + approvalLabel(status)));
      return button;
    });
    setContents("policy-states", buttons);
  }

  function renderQuality() {
    const { summary, flow } = report;
    const exclusions = Object.entries(flow.excluded).map(([code, n]) => reasonLabel(code) + " " + unit(n, "件"));
    const known = (summary.deadlines.late ?? 0) + (summary.deadlines.on_time ?? 0);
    const quality = [
      ["実績経路", unit(flow.observed_orders, " / " + unit(summary.orders, "注文")), ...exclusions],
      ["出荷期限の判定", unit(known, " / " + unit(summary.orders, "注文")),
        ...["pending", "unknown", "excluded"].map((code) => deadlineLabel(code) + " " + unit(summary.deadlines[code] ?? 0, "件"))],
      ["ログの取り込み", unit(summary.accepted_events, " / " + unit(summary.input_events, "イベント"))],
    ];
    setContents("quality-summary", quality.map(([name, ...notes]) => el("div", {
      children: [el("dt", { text: name }), el("dd", { text: notes.join(" · ") })],
    })));
    const intakeLabels = { read: "読込", accepted: "採用", duplicate: "再送", outside_window: "期間外", unmatched: "未突合", invalid: "不正", conflicting: "衝突" };
    const sources = Object.entries(report.inputs).map(([key, input]) => {
      const counts = Object.entries(intakeLabels).filter(([code]) => input.counts[code])
        .map(([code, label]) => label + " " + locale(input.counts[code]));
      const coverage = input.coverage
        ? date(input.coverage.start, dateFormat) + "〜" + date(input.coverage.end, dateFormat)
        : "取得範囲の申告なし";
      return el("li", { children: [
        el("strong", { text: input.file }),
        el("span", { text: counts.length ? " · " + counts.join(" / ") : " · 0件" }),
        ...(key === "orders" ? [] : [el("div", { text: coverage })]),
      ] });
    });
    setContents("source-list", [el("ul", { className: "source-items", children: sources })]);
    text("issue-title", "確認が必要な元記録 " + unit(report.issues.length, "件"));
    byId("issue-detail").hidden = !report.issues.length;
    setContents("issue-list", report.issues.map((issue) => {
      const line = el("li", { children: [rowRef(issue.row) + " · " + reasonLabel(issue.code)] });
      if (cases.has(issue.order_id)) {
        const button = el("button", { className: "issue-order", text: issue.order_id, attrs: { type: "button" } });
        button.addEventListener("click", () => choose("quality", [...cases.keys()], "元記録に不整合がある注文", issue.order_id));
        line.append(" ", button);
      }
      return line;
    }));
    text("analysis-id", report.run_id);
  }

  function updateSelectionButtons() {
    for (const button of document.querySelectorAll("[data-choice]")) {
      button.setAttribute("aria-pressed", String(context?.key === button.dataset.choice));
    }
  }

  function representative(ids, key) {
    const stage = key.startsWith("stage:") ? key.slice(6) : null;
    const measured = (item) => !stage || item.stages[stage]?.some((interval) => interval.seconds != null);
    return ids.find((id) => cases.get(id).deadline === "late" && measured(cases.get(id))) ?? ids[0];
  }

  function choose(key, ids, title, preferred) {
    context = { key, title };
    const sorted = ids.slice().sort((left, right) => Number(cases.get(right).deadline === "late") - Number(cases.get(left).deadline === "late"));
    const selected = preferred && sorted.includes(preferred) ? preferred : representative(sorted, key);
    setOptions(orderSelect, sorted.map((id) => [id, id + " · " + deadlineLabel(cases.get(id).deadline)]), {
      preserveValue: false, preferred: selected,
    });
    byId("order-picker").hidden = !sorted.length;
    byId("history-link").hidden = !sorted.length;
    text("selection-context", title);
    updateSelectionButtons();
    renderOrder();
  }

  function selectStage(stage, preferred) {
    if (!stage) {
      choose("stages", [], "工程の選択");
      return;
    }
    stageId = stage.id;
    choose("stage:" + stage.id, stage.order_ids,
      stage.label + " · 超過 " + locale(stage.late_orders) + " / " + unit(stage.deadline_known, "件")
      + " · 計測 " + unit(stage.measured_orders, "注文") + "（" + unit(stage.duration.samples, "区間") + "）", preferred);
  }

  function selectRoute(index) {
    const variant = report.flow.variants[index];
    if (!variant) {
      choose("flow", [], "経路の選択");
      return;
    }
    choose("route:" + index, variant.order_ids, "実績経路 · " + unit(variant.order_ids.length, "注文"));
  }

  function selectView(next, current) {
    for (const button of nav) button.setAttribute("aria-pressed", String(button.dataset.tab === next));
    panels.forEach((name) => { byId("view-" + name).hidden = name !== next; });
    if (next === "stages") selectStage(inStage(), current);
    if (next === "flow") selectRoute(0);
    if (next === "quality") choose("quality", [...cases.keys()], "品質確認 · 対象注文", current);
  }

  function intervalsFor(item) {
    if (!context.key.startsWith("stage:")) return [];
    return item.stages[stageId] ?? [];
  }

  function renderIntervals(intervals) {
    const rows = intervals.map((interval) => {
      const label = interval.seconds == null ? "区間時間は未計測" : duration(interval.seconds);
      const note = [
        interval.seconds == null ? reasonLabel(interval.status) : null,
        interval.work_seconds != null ? "着手から完了まで " + duration(interval.work_seconds) : null,
        interval.seconds == null && interval.elapsed_seconds != null
          ? "依頼から完了まで " + duration(interval.elapsed_seconds) : null,
      ].filter(Boolean).join(" · ");
      return el("li", { children: [
        el("strong", { text: label }),
        ...(note ? [el("span", { className: "muted", text: note })] : []),
        ...(intervals.length > 1 && interval.instance_id ? [el("span", { className: "muted", text: interval.instance_id })] : []),
      ] });
    });
    return el("ul", { className: "intervals", children: rows });
  }

  function timeline(events, evidence, precise) {
    return el("ol", { className: "timeline", children: events.map((event) => {
      const focus = evidence.has(event.key);
      return el("li", { className: focus ? "is-evidence" : "", children: el("details", { children: [
        el("summary", { children: [
          el("time", { className: "event-time", text: date(event.occurred_at, precise ? preciseDateFormat : detailDateFormat), attrs: { datetime: event.occurred_at } }),
          el("span", { text: activity(event.activity) }),
          el("span", { className: "event-source", text: report.inputs[event.row.source].label }),
        ] }),
        el("div", { className: "raw-evidence", children: [
          el("strong", { text: rowRef(event.row) }),
          el("code", { text: event.id + " · " + event.original_activity }),
          el("code", { text: event.original_time }),
        ] }),
      ] }) });
    }) });
  }

  function renderOrder() {
    const item = cases.get(orderSelect.value);
    if (!item) {
      setContents("order-detail", [empty("表示できる注文がありません。")]);
      return;
    }
    const intervals = intervalsFor(item);
    const onPolicy = context.key.startsWith("policy:");
    const evidence = new Set(onPolicy ? item.approval.event_keys : intervals.flatMap((interval) => interval.event_keys));
    const precise = intervals.some((interval) => interval.seconds != null && interval.seconds < 60);
    const inRoute = context.key.startsWith("route:");
    const featured = (event) => evidence.has(event.key) || ["order_received", "shipped", "order_cancelled"].includes(event.activity)
      || (inRoute && item.route?.includes(event.activity));
    const main = item.events.filter(featured);
    const other = item.events.filter((event) => !featured(event));
    const facts = el("div", { className: "order-facts", children: [
      tag(deadlineLabel(item.deadline), item.deadline),
      el("span", { text: "期限 " + date(item.promised_ship_at) }),
      el("span", { text: (item.state === "cancelled" ? "取消 " : "出荷 ") + date(item.terminal_at) }),
    ] });
    const blocks = [facts];
    if (["late", "unknown", "excluded"].includes(item.deadline)) blocks.push(empty(reasonLabel(item.deadline_reason)));
    if (intervals.length) blocks.push(renderIntervals(intervals));
    if (onPolicy) {
      blocks.push(el("div", { className: "raw-evidence", children: [
        tag(approvalLabel(item.approval.status), item.approval.status),
        el("span", { text: "受注金額 " + (item.amount_jpy == null ? "記録なし" : unit(item.amount_jpy, "円")) + " · " + rowRef(item.order_row) }),
        el("span", { text: reasonLabel(item.approval.reason) }),
      ] }));
    }
    if (context.key === "quality") {
      const rows = report.issues.filter((issue) => issue.order_id === item.id);
      for (const issue of rows) blocks.push(empty(rowRef(issue.row) + " · " + reasonLabel(issue.code)));
    }
    if (main.length) blocks.push(timeline(main, evidence, precise));
    if (other.length) {
      blocks.push(el("details", { className: "panel-disclosure", children: [
        el("summary", { text: "その他のイベント " + unit(other.length, "件") }), timeline(other, evidence, precise),
      ] }));
    }
    setContents("order-detail", blocks);
  }

  function load(data, filename = null) {
    report = validate(data);
    cases = new Map(report.cases.map((item) => [item.id, item]));
    const options = { timeZone: report.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    dateFormat = new Intl.DateTimeFormat("ja-JP", { ...options, year: "numeric" });
    detailDateFormat = new Intl.DateTimeFormat("ja-JP", options);
    preciseDateFormat = new Intl.DateTimeFormat("ja-JP", { ...options, second: "2-digit" });
    context = null;
    sortSelect.value = "late";
    stageId = orderedStages().find((stage) => stage.order_ids.length)?.id ?? orderedStages()[0]?.id;
    renderSummary(filename);
    renderStages();
    renderFlow();
    renderQuality();
    selectView("stages");
    showError("report-error", null);
  }

  nav.forEach((button) => button.addEventListener("click", () => selectView(button.dataset.tab, orderSelect.value)));
  sortSelect.addEventListener("change", renderStages);
  orderSelect.addEventListener("change", renderOrder);
  byId("history-link").addEventListener("click", (event) => {
    event.preventDefault();
    orderSelect.focus();
    byId("order-history").scrollIntoView({ block: "start" });
  });
  byId("open-report").addEventListener("click", () => fileInput.click());
  byId("reset-report").addEventListener("click", () => {
    request += 1;
    load(sample);
    byId("open-report").focus();
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    const selected = ++request;
    fileInput.value = "";
    try {
      const data = JSON.parse(await file.text());
      if (selected === request) load(data, file.name);
    } catch (error) {
      if (selected === request) showError("report-error", error);
    }
  });

  load(sample);
})();
