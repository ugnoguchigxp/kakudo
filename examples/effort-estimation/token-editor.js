(() => {
  "use strict";

  const { el } = globalThis.KakudoDom;
  const { systemInput: { tokens, STAGES }, systemEstimate: engine } = globalThis.Kakudo.effort;
  const { fmt } = globalThis.KakudoSystemReport;
  const currency = n => "¥" + fmt(n, 3);
  const signed = n => (n < 0 ? "−" : "+") + currency(Math.abs(n));
  const caption = line => tokens.purposes[line.purpose] + (line.label ? "・" + line.label : "");
  const option = (value, text) => el("option", { text, attrs: { value } });

  function open({ bundle, shown, comparing, node, children, field, action, table, showDialog, save }) {
    const next = structuredClone(bundle);
    const lines = next.aiUsage?.lines ?? [];
    const tasks = next.tasks;
    const select = (label, values, initial) => {
      const f = field(label, { tag: "select" });
      f.control.append(...values.map(([key, text]) => option(key, text)));
      f.control.value = initial;
      return f;
    };
    const mode = select("採用する計算方式", [["legacy", "現行"], ["base", "共通補正前"], ["detail", "用途別の積み上げ"],
      ...tokens.scales.map(n => [String(n), "現行比" + n + "倍（仮定）"])],
    next.aiUsage?.mode === "scale" ? String(next.aiUsage.factor) : next.aiUsage?.mode ?? "legacy");
    const reason = field("変更理由", { type: "text", required: "", maxlength: 400 }, "開発AIの使用量を再見積もり");
    const body = children("div", []);
    const preview = el("div", { className: "usage-preview", attrs: { "aria-live": "polite" } });
    const errors = el("p", { className: "error", attrs: { role: "alert" } });
    const apply = el("button", { text: "子版に採用", className: "button primary", attrs: { type: "submit" } });
    let pending = false;
    const editors = new Map();
    const fields = (...items) => children("div", items.map(f => f.label), "fields");
    const taskName = id => tasks.find(t => t.id === id)?.label ?? id;
    function makeRow(row, isNew = false) {
      const task = select("対象作業", tasks.map(t => [t.id, STAGES[t.stage] + " ／ " + t.label]), row.task);
      const purpose = select("用途", Object.entries(tokens.purposes), row.purpose);
      const status = select("計上方法", Object.entries(tokens.statuses), row.status);
      const label = field("内訳名（任意）", { type: "text", maxlength: 120 }, row.label);
      const source = field("数量の根拠・理由", { type: "text", maxlength: 700, required: "" }, row.source);
      const model = select("利用モデル", next.pricing.models.map(m => [m.id, m.label]), row.owner ?? next.pricing.models[0].id);
      const link = select("計上先の用途", [["", "個別計上する明細を選択"]], "");
      const quantity = (text, key, initial, min = 0) => {
        const ref = row[key] ?? initial;
        const f = field(text, typeof ref === "string" ? { type: "text", readonly: "" } :
          { type: "number", min, step: 1, max: 1e12 }, ref);
        if (typeof ref === "string") {
          const detail = [...next.inputs, ...(next.derived ?? [])].find(r => r.id === ref);
          f.control.value = detail?.label ?? ref;
          f.control.title = ref;
        }
        f.read = () => typeof ref === "string" ? ref : f.control.value === "" ? undefined : f.control.valueAsNumber;
        return f;
      };
      const count = quantity("件数（空欄は作業に連動）", "count", null);
      const runs = quantity("実行数／件", "runs", 1, 1);
      const calls = quantity("呼び出し数／実行", "calls", 1, 1);
      const input = quantity("入力総量／回", "inputTokens", 0);
      const cached = quantity("うち読出し／回", "cachedTokens", 0);
      const output = quantity("出力／回", "outputTokens", 0);
      const write = quantity("うち書込み／回", "writeTokens", 0);
      const long = quantity("うち長期書込み／回", "writeLongTokens", 0);
      const amounts = children("div", [fields(model, count, runs, calls), fields(input, cached, output),
        children("details", [node("summary", "キャッシュ書込み"), fields(write, long)])]);
      const summary = node("span", "");
      const detail = node("span", "", "usage-subtotal");
      const header = children("summary", [summary, detail]);
      const note = node("p", "", "muted");
      const previous = shown.point.ai?.rows.find(r => r.id === row.id);
      const before = previous && !isNew ? [node("p", "編集前　" + tokens.statuses[previous.status] +
        (previous.calls == null ? "" : " ／ " + fmt(previous.calls, 2) + "回 ／ " + currency(previous.aiCost))
        + " ／ " + previous.source, "muted")] : [];
      const pane = children("details", [header, ...before, fields(task, purpose, status), fields(label, source), amounts, link.label, note,
        action("この明細を削除", () => { editors.delete(row.id); pane.remove(); refresh(); }, "small")], "usage-entry");
      const read = () => {
        const usage = { id: row.id, task: task.control.value, purpose: purpose.control.value, source: source.control.value.trim(),
          status: status.control.value, ...(label.control.value.trim() ? { label: label.control.value.trim() } : {}) };
        if (usage.status === "priced") Object.assign(usage, { owner: model.control.value,
          ...(count.read() != null ? { count: count.read() } : {}), runs: runs.read() ?? 1, calls: calls.read() ?? 1,
          inputTokens: input.read() ?? 0, cachedTokens: cached.read() ?? 0, outputTokens: output.read() ?? 0,
          writeTokens: write.read() ?? 0, writeLongTokens: long.read() ?? 0 });
        if (usage.status === "included") usage.includedIn = link.control.value;
        return usage;
      };
      const update = () => {
        const usage = read();
        summary.textContent = taskName(usage.task) + " ／ " + caption(usage) + " · " + tokens.statuses[usage.status];
        amounts.hidden = usage.status !== "priced";
        link.label.hidden = usage.status !== "included";
      };
      pane.addEventListener("input", () => { mode.control.value = "detail"; update(); });
      pane.open = isNew;
      body.append(pane);
      editors.set(row.id, { read: () => pane.dataset.edited || isNew ? { ...read(), basis: "confirmed" } : row,
        link: link.control, initial: row.includedIn, note, detail });
      pane.addEventListener("input", () => { pane.dataset.edited = "1"; });
      update();
      if (isNew) task.control.focus();
    }
    function refresh() {
      if (pending) return;
      try {
        const optionRows = [...editors].map(([id, editor]) => [id, editor.read()]);
        for (const [id, editor] of editors) {
          const selected = editor.initial ?? editor.link.value;
          editor.initial = null;
          if (editor.link.closest("label").hidden) continue;
          editor.link.replaceChildren(option("", "個別計上する明細を選択"), ...optionRows
            .filter(([key, row]) => key !== id && row.status === "priced")
            .map(([key, row]) => option(key, taskName(row.task) + " ／ " + caption(row))));
          editor.link.value = selected;
        }
        const chosen = mode.control.value;
        next.aiUsage = { ...(Number(chosen) ? { mode: "scale", factor: Number(chosen) } : { mode: chosen }),
          lines: [...editors.values()].map(editor => editor.read()) };
        const point = engine.previewUsage(next, shown.answers);
        const { ai } = point;
        const base = shown.point;
        const active = ai.options.find(o => o.label === ai.label);
        const changes = ai.changes.map(item => node("p", item.label + "　" + signed(item.delta)));
        const pendingUsage = [...ai.unknown, ...ai.gaps];
        for (const editor of editors.values()) {
          editor.note.textContent = "";
          editor.detail.textContent = "";
        }
        for (const row of ai.rows) {
          if (row.calls == null) continue;
          editors.get(row.id).detail.textContent = fmt(row.calls, 2) + "回 · " + fmt(row.inputTokens + row.outputTokens) + "トークン";
          editors.get(row.id).note.textContent = "残り " + fmt(row.calls, 2) + "回 ／ 入力 " + fmt(row.inputTokens)
            + " ／ 出力 " + fmt(row.outputTokens) + " ／ " + currency(row.aiCost);
        }
        const comparison = table(["方式", "合計", "AI費", "入力", "出力", "開発原価", "予算差"], ai.options.map(item =>
          [item.label, fmt(item.totalTokens), currency(item.aiCost), fmt(item.inputTokens), fmt(item.outputTokens), currency(item.cost),
            item.budgetDelta == null ? "—" : signed(item.budgetDelta)]), { label: "AI使用量の比較", numeric: [1, 2, 3, 4, 5, 6] });
        comparison.rows[ai.options.indexOf(active) + 1].setAttribute("aria-current", "true");
        const ratio = active.ratio == null ? "現行ゼロのため倍率なし" : "現行の" + fmt(active.ratio, 2) + "倍";
        preview.replaceChildren(node("p", ai.label + "　" + fmt(active.totalTokens) + " トークン ／ AI費 " + currency(point.aiCost), "usage-total"),
          node("p", ratio + " ／ 入力 " + fmt(point.inputTokens) + "（うちキャッシュ " + fmt(point.cachedTokens) + "） ／ 出力 " + fmt(point.outputTokens)),
          ...(ai.mode === "detail" && !ai.rows.length ? [node("p", "用途が未設定です。全作業に現行の明細を使用中です。", "alert-text")] : []),
          node("p", "開発原価 " + currency(point.cost) + "（表示中の案から " + signed(point.cost - base.cost)
            + "） ／ " + fmt(point.hours, 2) + "人時 ／ 無人 " + fmt(point.agentHours, 2) + "時間 ／ " + fmt(point.days, 2) + "暦日"
            + (active.budgetDelta == null ? "" : " ／ 予算差 " + signed(active.budgetDelta))),
          children("div", [comparison], "table-wrap"),
          ...(pendingUsage.length ? [node("p", "表示額は算定済みの範囲です。AI利用の有無を確認　" + pendingUsage.join("、"), "alert-text")] : []),
          ...(changes.length ? [children("details", [node("summary", "現行からのAI費増減"), ...changes])] : []));
        errors.textContent = "";
        apply.disabled = false;
        return point;
      } catch (error) {
        apply.disabled = true;
        preview.replaceChildren();
        errors.textContent = error.message;
      }
    }
    const add = action("用途を追加", () => {
      let i = 1;
      while (editors.has("manual_" + i)) i++;
      mode.control.value = "detail";
      makeRow({ id: "manual_" + i, task: tasks[0].id, status: "priced", purpose: "research", source: "" }, true);
      refresh();
    }, "small");
    const details = children("div", [node("h3", "用途別の内訳"),
      node("p", "明細を設定した作業は、既存のAI量をその作業の全明細で置き換えます。初回分も含めて入力してください。未設定の作業は現行のままです。"),
      body, add], "usage-details");
    const form = children("form", [node("p", "現行比は入出力量を変えた比較用の仮定です。実測済み・補正済みの明細は固定します。"),
      ...(comparing ? [node("p", "採用すると表示中の回答案も確定します。", "alert-text")] : []),
      mode.label, preview, details, errors, reason.label, apply], "usage-form");
    form.addEventListener("input", refresh);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const point = refresh();
      if (!point) return;
      pending = true;
      apply.disabled = true;
      try { await save(next, reason.control.value.trim(), point.cost); }
      catch (error) { errors.textContent = error.message; }
      finally { pending = false; apply.disabled = false; }
    });
    showDialog("AIトークンの比較と編集", form);
    for (const line of lines) makeRow(line);
    refresh();
  }

  globalThis.KakudoTokenEditor = { open };
})();
