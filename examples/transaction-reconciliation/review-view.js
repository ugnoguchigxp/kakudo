(() => {
  "use strict";

  const { el, setOptions } = globalThis.KakudoDom;
  const { createTable, scrollWrap } = globalThis.KakudoTable;
  const LABELS = {
    input_issue: ["入力を要確認", "review"],
    scope_incomplete: ["収録範囲を要確認", "review"],
    duplicate: ["二重計上", "issue"],
    difference: ["数量差", "issue"],
    missing: ["欠落疑い", "issue"],
    limited: ["探索範囲を要確認", "review"],
    ambiguous: ["対応が曖昧", "review"],
    unmatched: ["未照合", "review"],
    suggested: ["対応候補あり", "review"],
    waiting: ["反映待ち", "wait"],
    matched: ["一致", "ok"],
  };
  const SCHEMA = "kakudo.reconciliation.v1";
  const DISPLAY_ROWS = 50;

  function label(status) {
    return LABELS[status]?.[0] || "要確認";
  }

  function bucket(status) {
    if (status === "matched" || status === "waiting") return status;
    return LABELS[status]?.[1] === "issue" ? "action" : "review";
  }

  function qty(value, unit, signed = false) {
    if (value == null) return "未確認";
    const prefix = signed && /^[0-9.]+$/.test(value) && /[1-9]/.test(value) ? "+" : "";
    return prefix + String(value).replace(/^-/, "−") + " " + unit;
  }

  function time(value) {
    return String(value || "").replace("T", " ");
  }

  function position(line, kind) {
    return line + (kind === "api" ? "件目" : "行");
  }

  function difference(item) {
    const value = item.totals.difference;
    const side = value && /[1-9]/.test(value) ? (value.startsWith("-") ? "MES" : "ERP") : "";
    return { side, amount: qty(value?.replace(/^-/, ""), item.quantity_unit) };
  }

  function tag(status) {
    return el("span", { className: "tag tone-" + (LABELS[status]?.[1] || "review"), text: label(status) });
  }

  function button(text, attrs = {}, emphasized = false) {
    return el("button", { text, className: "demo-button" + (emphasized ? " primary" : ""),
      attrs: { type: "button", ...attrs } });
  }

  function table(headings, rows, options) {
    const grid = createTable(headings, rows, options);
    grid.classList.add("review-table");
    return scrollWrap(grid);
  }

  function detail(summary, children, id) {
    return el("details", { attrs: id ? { id } : undefined,
      children: [el("summary", { text: summary }), [children].flat().filter(Boolean)] });
  }

  function metadata(result) {
    const scope = result.scope;
    const inputs = ["erp", "mes"].map((side) => {
      const source = result.inputs[side];
      const condition = source.complete ? "範囲を確認済み" : "範囲を要確認";
      const rowsUnit = source.kind === "api" ? "件" : "行";
      return el("li", { children: [
        el("strong", { text: side.toUpperCase() + " " }),
        source.file + " · " + source.records + rowsUnit + "中 " + source.selected_rows + rowsUnit + "を取込 · " +
          source.postings + "件の実績 · " + condition,
        el("span", { className: "muted", text: "（" + time(source.coverage_start) + " 〜 " + time(source.coverage_through) + "）" }),
      ] });
    });
    const issues = result.issues || [];
    const errors = issues.length ? detail("入力・証跡の確認事項 " + issues.length + "件", [
      table(["取得元", "位置", "確認内容"], issues.slice(0, DISPLAY_ROWS).map((issue) =>
        [issue.file, position(issue.line, result.inputs[issue.source]?.kind), issue.message]), { numericColumns: [1] }),
      issues.length > DISPLAY_ROWS ? el("p", { className: "muted", text: "全件は結果JSONまたは差分CSVで確認できます。" }) : null,
    ]) : null;
    return el("div", { className: "input-metadata", children: [
      el("p", { text: "収録範囲と対象明細" }),
      el("ul", { children: inputs }),
      el("p", { className: "muted", text: "対象期間 " + time(scope.period_start) + " 〜 " + time(scope.period_end) +
        " · " + scope.name + " v" + scope.version + " · 許容遅延 " + scope.delay_minutes + "分" }),
      errors,
    ].filter(Boolean) });
  }

  function comparison(report) {
    const delta = report.comparison;
    if (!delta) return null;
    const names = { resolved: "解消を確認", changed: "判定または数量差が変化", new: "今回の対象", unobserved: "今回未観測" };
    const cases = new Map(report.cases.map((item) => [item.id, item]));
    const entries = delta.changes.slice(0, DISPLAY_ROWS).map((change) => {
      const item = cases.get(change.case_id);
      return [item ? item.order_id + " " + item.item : (change.order_id || change.case_id),
        names[change.change], change.before_status ? label(change.before_status) : "—",
        change.after_status ? label(change.after_status) : "—",
        qty(change.before_difference, change.before_unit, true) + " → " + qty(change.after_difference, change.after_unit, true)];
    });
    const resolved = delta.changes.filter((change) => change.change === "resolved").length;
    const title = resolved ? "前回から " + resolved + "件解消" : "前回からの変化 " + delta.changes.length + "件";
    return el("div", { className: "comparison-panel panel", children: detail(title, [
      el("p", { text: "前回の基準時点 " + time(delta.previous_as_of) +
        (delta.rules_changed ? " · ルールに変更があります。" : "") }),
      entries.length ? table(["指図・品目", "変化", "前回", "今回", "数量差"], entries) : el("p", { text: "判定と数量差に変化はありません。" }),
      ...(delta.changes.length > DISPLAY_ROWS ? [el("p", { className: "muted", text: "全件は結果JSONで確認できます。" })] : []),
    ]) });
  }

  function caseButton(item, active) {
    const { side, amount } = difference(item);
    return el("button", { className: "case-button", attrs: { type: "button", "data-case": item.id, "aria-pressed": String(active) },
      children: [
        el("span", { className: "case-key", children: [
          el("strong", { text: item.order_id }), el("span", { className: "case-item", text: item.item }),
        ] }),
        el("span", { className: "case-line", children: [
          tag(item.status), el("span", { className: "numeric", text: side ? side + " +" + amount : amount }),
        ] }),
      ] });
  }

  function source(item, side, picked, chosen, kind) {
    const records = item.rows.filter((row) => row.side === side);
    const summary = el("div", { className: "side-heading", children: [
      el("h4", { text: side.toUpperCase() + " の明細" }),
      el("strong", { className: "numeric", text: qty(item.totals[side], item.quantity_unit) }),
    ] });
    if (!records.length) {
      return el("section", { className: "panel", children: [
        summary, el("p", { className: "empty muted", text: "比較対象の明細なし" }),
      ] });
    }
    const visible = records.slice(0, DISPLAY_ROWS);
    const list = visible.map((row) => {
      const status = row.redundant ? "同一イベントの追加計上" : row.reversal_of ? "取消元 " + row.reversal_of :
        chosen.has(row.ref) ? "選択中の候補" : picked.has(row.ref) ? "選択中の候補外" : "";
      const info = [row.event_id, status, row.rounded ? "換算時に丸め" : ""].filter(Boolean).join(" · ");
      const cell = el("div", { children: [
        el("strong", { text: row.record_id }),
        el("span", { className: "row-evidence", text: row.file + " " + position(row.line, kind) }),
        ...(info ? [el("span", { className: "row-evidence", text: info })] : []),
      ] });
      const original = qty(row.quantity, row.unit);
      const converted = row.unit === item.quantity_unit && row.quantity === row.converted ? original :
        original + " → " + qty(row.converted, item.quantity_unit);
      return [cell, el("div", { children: [
        converted, el("time", { className: "row-evidence", attrs: { datetime: row.posted_at },
          text: "登録 " + time(row.posted_at) }),
      ] })];
    });
    const data = table(["元明細", "数量"], list, {
      numericColumns: [1],
      rowHeaderColumn: 0,
      rowClass: (index) => {
        const row = visible[index];
        if (row.redundant) return "redundant";
        if (chosen.has(row.ref)) return "in-candidate";
        return picked.has(row.ref) ? "outside-candidate" : "";
      },
    });
    return el("section", { className: "panel", children: [
      summary, data,
      ...(records.length > DISPLAY_ROWS ? [el("p", { className: "more muted", text: "残り " + (records.length - DISPLAY_ROWS) +
        " 行は結果JSONで確認できます。" })] : []),
    ] });
  }

  function names(refs, records) {
    return refs.map((ref) => records.get(ref)?.record_id || ref).join(" ＋ ");
  }

  function group(view, records, unit) {
    const basis = { receipt: "登録履歴", event_id: "共通イベントID", quantity: "数量候補" };
    return el("li", { children: [
      names(view.erp, records) + " ↔ " + names(view.mes, records),
      el("span", { className: "case-refs", text: basis[view.basis] + " · 差 " + qty(view.difference, unit, true) }),
    ] });
  }

  function candidates(item, state, records) {
    const components = [];
    const picked = new Set();
    const chosen = new Set();
    for (const [index, component] of item.components.entries()) {
      const current = state.choices[index] || 0;
      const selected = component.choices[current] || [];
      for (const ref of component.refs) picked.add(ref);
      const selectedRefs = new Set(selected.flatMap((option) => [...option.erp, ...option.mes]));
      for (const ref of selectedRefs) chosen.add(ref);
      const children = [];
      if (item.components.length > 1) children.push(el("strong", { text: "候補の範囲 " + (index + 1) + " · " + label(component.status) }));
      if (component.choices.length > 1) children.push(el("div", { className: "option-row",
        attrs: { role: "group", "aria-label": "対応候補 " + (index + 1) },
        children: component.choices.map((_, choice) => button("候補 " + String.fromCharCode(65 + choice),
          { "data-component": index, "data-choice": choice, "aria-pressed": String(current === choice) })) }));
      children.push(selected.length ? el("ul", { children: selected.map((option) => group(option, records, item.quantity_unit)) }) :
        el("p", { className: "muted", text: "この範囲の候補は探索上限により保留されています。" }));
      const outside = component.refs.filter((ref) => !selectedRefs.has(ref));
      if (selected.length && outside.length) children.push(
        el("p", { className: "compact muted", text: "選択中の候補に含まれない明細 " + names(outside, records) }));
      components.push(el("div", { className: "candidate-component", children }));
    }
    return { nodes: components, picked, chosen };
  }

  function evidence(item, records, issues, inputs) {
    const traceKind = inputs.trace?.kind;
    const list = item.findings.map((finding) => el("li", { children: [
      finding.message,
      ...(finding.refs.length ? [el("span", { className: "case-refs", text: names(finding.refs, records) })] : []),
      ...(finding.evidence.length ? [el("span", { className: "case-refs", text: "送受信履歴 " + finding.evidence.join("、") +
        (traceKind === "api" ? "件目" : "行") })] : []),
      ...(finding.deadline ? [el("span", { className: "case-refs", text: "反映期限 " + time(finding.deadline) })] : []),
      ...(finding.next ? [el("span", { className: "case-refs", text: finding.next })] : []),
    ] }));
    for (const issue of issues) list.push(el("li", { children: [
      issue.message, el("span", { className: "case-refs", text: issue.file + " " + position(issue.line, inputs[issue.source]?.kind) }),
    ] }));
    const children = list.length ? [el("ul", { children: list.slice(0, DISPLAY_ROWS) })] : [];
    if (list.length > DISPLAY_ROWS) children.push(el("p", { className: "muted", text: "全件は結果JSONで確認できます。" }));
    if (item.confirmed.length) children.push(detail("履歴で確認した対応 " + item.confirmed.length + "組", [
      el("ul", { children: item.confirmed.slice(0, DISPLAY_ROWS).map((view) => group(view, records, item.quantity_unit)) }),
      ...(item.confirmed.length > DISPLAY_ROWS ? [el("p", { className: "muted", text: "全件は結果JSONで確認できます。" })] : []),
    ], "confirmed-groups"));
    if (item.trace.length) {
      children.push(detail("送受信履歴 " + item.trace.length + "件", [
        table(["時刻", "イベント", "結果", "明細", "登録数量", "出典"], item.trace.slice(0, DISPLAY_ROWS).map((log) => [
          time(log.at), log.event_id, { sent: "送信", posted: "登録", rejected: "拒否" }[log.kind],
          log.mes_record_id + (log.erp_record_id ? " → " + log.erp_record_id : ""),
          log.allocated == null ? "—" : qty(log.allocated, item.quantity_unit) + (log.allocation_rounded ? "（丸めあり）" : ""),
          log.file + " " + position(log.line, traceKind),
        ])),
        ...(item.trace.length > DISPLAY_ROWS ? [el("p", { className: "muted", text: "全件は結果JSONで確認できます。" })] : []),
      ], "case-history"));
    }
    return el("section", { className: "detail-section", children });
  }

  function repair(item, state, isRecorded) {
    if (!item.repairs.length) return null;
    const chosen = item.repairs[state.plan] || item.repairs[0];
    const list = chosen.actions.slice(0, DISPLAY_ROWS).map((action) =>
      el("li", { children: [el("strong", { text: action.kind === "reverse" ? "取消対象のERP伝票 " + action.record_id :
        "MESイベントの再処理 " + action.event_id }), el("span", { className: "case-refs", text: action.note })] }));
    const children = [el("h4", { text: "修正案" })];
    if (item.repairs.length > 1) {
      children.push(el("label", { className: "repair-picker", children: ["比較する修正案", setOptions(
        el("select", { attrs: { id: "repair-choice" } }), item.repairs.map((plan, index) => [String(index),
          (index === 0 ? "優先案" : "案 " + (index + 1)) + " · " + plan.actions.length + "件 · 試算差 " +
          qty(plan.after, item.quantity_unit, true)]), { preferred: String(state.plan) })] }));
    }
    const recorded = isRecorded(chosen.id);
    const kinds = new Set(chosen.actions.map(({ kind }) => kind));
    const actionLabel = kinds.size > 1 ? "修正案を試算" : kinds.has("reverse") ? "取消を試算" : "再処理を試算";
    const actions = el("div", { className: "actions", children: [
      button(state.simulate ? "試算を閉じる" : actionLabel, {
        "data-repair": "simulate", "aria-expanded": String(state.simulate), "aria-controls": "repair-projection",
      }, !state.simulate),
      ...(recorded ? [el("span", { className: "recorded", text: "修正案を記録済み" })] : []),
    ] });
    const result = el("div", { className: "projection", attrs: { id: "repair-projection" }, children: [
      el("p", { className: "compact muted", text: "数量差の試算（ERP − MES）" }),
      el("strong", { className: "numeric", text: qty(chosen.before, item.quantity_unit, true) + " → " +
        qty(chosen.after, item.quantity_unit, true) }),
      el("p", { className: "compact", text: "試算後の判定 " + label(chosen.after_status) + " · 影響度 " + chosen.impact +
        " · 作業見積 " + chosen.minutes + "分" }),
      ...(chosen.remaining_findings.length ? [
        el("p", { className: "compact muted", text: "残る確認事項 " + chosen.remaining_findings.map(label).join("、") }),
      ] : []),
      el("div", { className: "actions", children: recorded ? [] :
        button("修正案を記録", { "data-repair": "record" }, true) }),
    ] });
    result.hidden = !state.simulate;
    children.push(el("ul", { children: list }));
    if (chosen.actions.length > DISPLAY_ROWS) children.push(el("p", { className: "muted", text: "全件は結果JSONで確認できます。" }));
    children.push(actions, result);
    return el("section", { className: "detail-section remedy", children });
  }

  function review(item, state, report, isRecorded) {
    const records = new Map(item.rows.map((row) => [row.ref, row]));
    const { nodes, picked, chosen } = candidates(item, state, records);
    const issues = report.issues.filter(({ key }) =>
      !key || (key.site === item.site && key.order_id === item.order_id && key.item === item.item));
    const primary = item.findings.find(({ code }) => code === item.status) || item.findings[0];
    const message = item.status === "duplicate" ? "MESの同じ実績がERPに重複して登録されています。" :
      primary?.message || (issues.length ? "確認が必要な入力があります。" :
      item.confirmed.length ? "実績の対応と数量が一致しています。" : "比較対象の有効数量は0です。");
    const { side, amount } = difference(item);
    const fix = repair(item, state, isRecorded);
    return [
      el("div", { className: "case-heading", children: [
        el("div", { children: [
          el("h3", { attrs: { id: "selected-case-title", tabindex: -1 },
            children: [item.order_id, el("span", { className: "case-item", text: "品目 " + item.item })] }), tag(item.status),
        ] }),
        el("div", { className: "delta", children: [
          el("span", { className: "muted compact", text: side ? side + "のほうが多い" : "数量差" }),
          el("strong", { className: "numeric" + (LABELS[item.status]?.[1] === "issue" ? " amount-issue" : ""),
            text: amount }),
        ] }),
        el("a", { className: "case-list-link", text: "案件一覧へ", attrs: { href: "#case-list-title" } }),
      ] }),
      el("div", { className: "case-decision", children: [
        el("p", { className: "decision-totals numeric", text: "ERP " + qty(item.totals.erp, item.quantity_unit) +
          "　／　MES " + qty(item.totals.mes, item.quantity_unit) }),
        el("p", { className: "decision-main", text: message }),
        ...(primary?.deadline ? [el("p", { className: "compact", text: "反映期限 " + time(primary.deadline) })] : []),
        ...(primary?.next && !fix ? [el("p", { className: "compact", text: primary.next })] : []),
      ] }),
      ...(fix ? [fix] : []),
      ...(nodes.length ? [el("section", { className: "detail-section", children: [el("h4", { text: "対応候補を比較" }), nodes] })] : []),
      detail("比較した元明細を見る", el("div", { className: "source-grid",
        children: ["erp", "mes"].map((side) => source(item, side, picked, chosen, report.inputs[side].kind)),
      }), "source-rows"),
      ...(item.findings.length || item.confirmed.length || item.trace.length || issues.length ? [
        detail("判定の根拠・送受信履歴を見る", evidence(item, records, issues, report.inputs), "case-evidence"),
      ] : []),
    ];
  }

  globalThis.ReconciliationView = { SCHEMA, bucket, caseButton, comparison, metadata, review, time };
})();
