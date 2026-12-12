(() => {
  "use strict";

  const { el, download, bindFilePicker } = globalThis.KakudoDom;
  const engine = globalThis.Kakudo.effort.systemEstimate;
  const input = globalThis.Kakudo.effort.systemInput;
  const reports = globalThis.KakudoSystemReport;
  const { fmt } = reports;
  const samples = globalThis.KakudoSystemExamples;
  const COVER = globalThis.Kakudo.effort.systemCoverage;
  const $ = id => document.getElementById(id);
  const node = (tag, text, className) => el(tag, { text, className });
  const children = (tag, items, className) => el(tag, { children: items.filter(item => item != null), className });
  const set = (id, value) => { $(id).textContent = value; };
  const date = value => new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "short" }).format(new Date(value));
  const money = value => "¥" + fmt(value);
  const signed = value => (value > 0 ? "+" : value < 0 ? "−" : "") + money(Math.abs(value));
  const tokens = value => value >= 10000 ? fmt(value / 10000, 2) + "万" : fmt(value);
  const hours = value => fmt(value, 2) + "人時";
  const asHttp = /^https?:$/.test(location.protocol);
  const API = "/api/effort-estimation/system";
  const MEMORY = "kakudo-system-estimate-versions-v2";
  let active = null;
  let preview = 0;
  let editing = false;
  let pending = null;
  let revision = 0;
  const versions = new Map();

  function action(label, handler, extra = "", attrs = {}) {
    const button = el("button", { text: label, className: ("button " + extra).trim(), attrs: { type: "button", ...attrs } });
    button.addEventListener("click", handler);
    return button;
  }

  function notice(message = "", tone = "") {
    const element = $("notice");
    element.hidden = !message;
    element.textContent = message;
    element.dataset.tone = tone;
  }

  function stopRequest() {
    revision++;
    pending?.abort();
    pending = null;
    $("decompose").disabled = false;
    $("stop-request").hidden = true;
    $("rfp-form").removeAttribute("aria-busy");
  }

  function stop() {
    stopRequest();
    rfpPicker.cancel();
    versionPicker.cancel();
  }

  function openIntake(edit = false) {
    stop();
    editing = edit;
    const source = edit ? active.config.bundle.project.source : null;
    if (!edit) active = null;
    $("rfp-text").value = source?.text ?? "";
    $("rfp-name").value = source?.name ?? "";
    $("back-to-estimate").hidden = !edit;
    $("new-estimate").hidden = true;
    $("open-export").hidden = true;
    $("workspace").hidden = true;
    $("intake").hidden = false;
    notice();
    $("rfp-text").focus();
    window.scrollTo(0, 0);
  }

  function openSaved(report, { focus = true } = {}) {
    reports.readSnapshot(report);
    try {
      render(report, 0);
    } catch (error) {
      if (active) render();
      throw error;
    }
    stop();
    versions.set(report.id, report);
    active = report;
    preview = 0;
    editing = false;
    $("new-estimate").hidden = false;
    $("open-export").hidden = false;
    $("workspace").hidden = false;
    $("intake").hidden = true;
    if (focus) {
      $("project-title").focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  function commit(bundle, reason, { parent = active, focus = true } = {}) {
    const result = engine.estimate(bundle, { detailedComparison: Boolean(bundle.settings.detailedComparison) });
    const report = reports.snapshot(bundle, result, { reason, parent });
    const previous = parent?.config?.bundle?.project?.id === bundle.project.id ? parent.result.scenarios[0].point : null;
    openSaved(report, { focus });
    const current = result.scenarios[0].point;
    notice(previous ? reason + "。前の版から " + signed(current.cost - previous.cost) + "、"
      + (current.hours > previous.hours ? "+" : "") + fmt(current.hours - previous.hours, 2) + "人時。"
      : "");
    return report;
  }

  function guarded(handler, onError = error => notice(error.message, "error")) {
    return (...args) => {
      try {
        return handler(...args);
      } catch (error) {
        onError(error);
      }
    };
  }

  function showDialog(title, content) {
    set("dialog-title", title);
    $("dialog-body").replaceChildren(...[content].flat());
    if (!$("dialog").open) $("dialog").showModal();
  }

  function classifyChange(question, option, variant) {
    if (!question.selected && option.id === variant.answers[question.id]) return "表示中の前提";
    if (question.selected === option.id) return "確定中";
    return null;
  }

  function questionDialog(question, variant) {
    const labels = new Map(question.options.map(option => [option.id, option.label]));
    const message = [node("p", question.impact), node("p", "回答者　" + question.owner, "muted")];
    if (question.quote) message.push(node("p", "RFP　「" + question.quote + "」", "muted"));
    const alternatives = [{ id: null, label: "未確認のままにする" }, ...question.options];
    for (const option of alternatives) {
      const delta = question.changes.find(row => row.option === option.id);
      const difference = delta ? "　" + signed(delta.cost) + (delta.also.length ? "（他の回答も変わる場合）" : "") : "";
      const status = classifyChange(question, option, variant);
      message.push(action(option.label + difference + (status ? "　" + status : ""), guarded(() => {
        const prior = active.config.bundle;
        if ((prior.answers?.[question.id] ?? null) === option.id) {
          $("dialog").close();
          return;
        }
        const next = engine.updateAnswer(prior, question.id, option.id);
        const answer = option.id ? labels.get(option.id) : "未確認";
        next.answerHistory = [...(prior.answerHistory ?? []), { question: question.id, option: option.id, at: new Date().toISOString() }];
        commit(next, answer + "を反映", { focus: false });
        $("dialog").close();
        const target = option.id ? $("questions").querySelector("details > summary") : document.getElementById("question-" + question.id);
        target?.focus({ preventScroll: true });
      }, dialogError), "option-button"));
    }
    showDialog(question.label, message);
  }

  function dialogError(error) {
    let line = $("dialog-error");
    if (!line) {
      line = el("p", { className: "error", attrs: { id: "dialog-error", role: "alert" } });
      $("dialog-body").append(line);
    }
    line.textContent = error.message;
  }

  function field(label, attrs, value, save) {
    const control = el(attrs.tag ?? "input", { attrs: Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== "tag")) });
    control.value = value ?? "";
    if (save) control.addEventListener("change", () => save(control.type === "number" ? control.valueAsNumber : control.value));
    return { control, label: children("label", [node("span", label), control], "field") };
  }

  function settingsDialog() {
    const next = structuredClone(active.config.bundle);
    const { settings, pricing } = next;
    const number = (title, min, step, value, save) => field(title, { type: "number", min, step, required: "" }, value, save).label;
    function group(title, fields) {
      return children("fieldset", [node("legend", title), children("div", fields, "fields")]);
    }
    const budget = field("金額予算（円）", { type: "number", min: 0, step: 1 }, settings.budget);
    const start = field("開発の着手日", { type: "date", required: "" }, settings.start);
    const priceDate = field("単価の適用日", { type: "date", required: "" }, pricing.date);
    const source = field("単価の根拠", { type: "text", required: "", maxlength: 800 }, pricing.source);
    const rows = [group("見積条件", [start.label, budget.label, priceDate.label,
      number("試行数", 1, 1, settings.trials, value => { settings.trials = value; }), source.label])];
    for (const item of pricing.roles) {
      rows.push(group(item.label, [number("人時単価（円）", 0, .01, item.rate, value => { item.rate = value; }),
        number("1人の稼働時間／日", .01, .01, item.dailyHours, value => { item.dailyHours = value; }),
        number("同時に担当できる人数", 1, 1, item.slots, value => { item.slots = value; })]));
    }
    for (const item of pricing.models) {
      rows.push(group(item.label, [["入力", "inputRate"], ["キャッシュ入力", "cachedRate"], ["出力", "outputRate"]]
        .map(([label, key]) => number(label + "／100万トークン（円）", 0, .01, item[key], value => { item[key] = value; }))));
    }
    for (const item of pricing.environments) {
      rows.push(group(item.label, [number("占有1時間（円）", 0, .01, item.rate, value => { item.rate = value; }),
        number("利用可能時間／日", .01, .01, item.dailyHours, value => { item.dailyHours = value; }),
        number("同時利用枠", 1, 1, item.slots, value => { item.slots = value; })]));
    }
    const save = el("button", { text: "再計算", className: "button primary", attrs: { type: "submit" } });
    const form = children("form", [...rows, children("div", [save, action("見積入力を編集（JSON）", inputDialog)], "form-actions")]);
    form.addEventListener("submit", event => {
      event.preventDefault();
      guarded(() => {
        settings.start = start.control.value;
        settings.budget = budget.control.value === "" ? null : budget.control.valueAsNumber;
        pricing.date = priceDate.control.value;
        pricing.source = source.control.value;
        commit(next, "単価・稼働条件を更新", { focus: false });
        $("dialog").close();
      }, dialogError)();
    });
    showDialog("単価・稼働条件を編集", form);
  }

  function inputDialog() {
    const editor = el("textarea", { className: "code", attrs: { "aria-label": "見積入力のJSON", spellcheck: "false", rows: 12 } });
    editor.value = JSON.stringify(active.config.bundle, null, 2);
    const copy = node("p", "案件の要求、数量、係数、環境の予約枠を編集できます。再計算すると変更前の見積版も残ります。", "muted");
    const reason = field("変更理由", { type: "text", maxlength: 400 }, "見積入力を更新");
    showDialog("見積入力を編集", [copy, editor, reason.label, children("div", [action("検査して再計算", guarded(() => {
      const next = JSON.parse(editor.value);
      if (next.project?.id !== active.config.bundle.project.id) throw new Error("既存の案件IDは維持してください。新しい案件は「新しい見積もり」で開始できます。");
      commit(next, reason.control.value, { focus: false });
      $("dialog").close();
    }, dialogError), "primary")], "form-actions")]);
  }

  function editFactor(row) {
    const next = structuredClone(active.config.bundle);
    const factor = next.factors.find(item => item.id === row.factor);
    const prior = next.inputs.find(item => item.id === factor.coefficient);
    const [low, base, high] = prior ? [prior.low, prior.base, prior.high] : [row.coefficient, row.coefficient, row.coefficient];
    const amounts = [["下限", low], ["代表値", base], ["上限", high]]
      .map(([label, value]) => field(label, { type: "number", min: 0, step: "any", required: "" }, value));
    const reason = field("適用の根拠", { type: "text", maxlength: 800, required: "" }, factor.reason);
    const controls = children("div", amounts.map(item => item.label), "fields");
    const button = el("button", { text: "係数を更新して再計算", className: "button primary", attrs: { type: "submit" } });
    const form = children("form", [node("p", row.taskLabel + " ／ " + row.unit + " ／ 現在 " + fmt(row.coefficient, 4) + "倍"),
      controls, reason.label, children("div", [button], "form-actions")]);
    form.addEventListener("submit", event => {
      event.preventDefault();
      guarded(() => {
        const [low, base, high] = amounts.map(item => item.control.valueAsNumber);
        if (low === high && base === low) {
          factor.coefficient = base;
        } else {
          const used = new Set([...next.inputs, ...(next.derived ?? [])].map(item => item.id));
          const id = Array.from({ length: used.size + 1 }, (_, i) => "coefficient_edit_" + (i + 1)).find(key => !used.has(key));
          next.inputs.push({ id, label: row.taskLabel + "の作業係数", unit: "1", low, base, high, kind: "bounds",
            basis: "confirmed", source: reason.control.value });
          factor.coefficient = id;
        }
        delete factor.ledgerId;
        factor.reason = reason.control.value;
        factor.version = new Date().toISOString();
        if (low === 0) factor.elimination = reason.control.value;
        commit(next, row.taskLabel + "の係数を更新", { focus: false });
        $("dialog").close();
      }, dialogError)();
    });
    showDialog("係数を編集", form);
  }

  function exportChoice() {
    const formats = [["md", "Markdown", "text/markdown"], ["json", "JSON", "application/json"], ["yaml", "YAML", "application/yaml"], ["csv", "作業明細 CSV", "text/csv"]];
    const group = children("div", formats.map(([format, label, type]) => action(label, () => {
      download("kakudo-" + active.config.bundle.project.id + "." + format, reports.encode(format, active), { type: type + ";charset=utf-8" });
      $("dialog").close();
    })), "format-list");
    showDialog("見積書を出力", [node("p", "確定済みの回答と基準の試算を出力します。JSONから同じ見積版を開けます。"), group,
      action("見積版をこのブラウザに保存", guarded(() => {
        const existing = savedVersions();
        const recent = [...new Map([...existing, ...versions.values()].map(report => [report.id, report])).values()];
        try {
          localStorage.setItem(MEMORY, JSON.stringify(recent));
        } catch {
          throw new Error("このブラウザに保存できませんでした。JSONを出力して保管できます。");
        }
        $("dialog").close();
        notice("見積版をこのブラウザに保存しました。");
      }, dialogError), "primary")]);
  }

  function savedVersions() {
    try {
      const data = JSON.parse(localStorage.getItem(MEMORY) ?? "[]");
      return Array.isArray(data) ? data.filter(row => row?.schemaVersion === 2 && typeof row.id === "string"
        && typeof row.config?.bundle?.project?.title === "string" && typeof row.savedAt === "string"
        && Number.isFinite(Date.parse(row.savedAt))) : [];
    } catch {
      return [];
    }
  }

  function openHistory() {
    const rows = [...new Map([...savedVersions(), ...versions.values()].map(report => [report.id, report])).values()]
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    const upload = action("見積版のJSONを読み込む", () => $("version-file").click(), "primary");
    const content = rows.map(row => action(row.config.bundle.project.title + "　" + date(row.savedAt) + "　" + row.reason, guarded(() => {
      openSaved(row);
      $("dialog").close();
      notice("保存時点の見積版を表示しています。");
    }, dialogError), "history-item"));
    showDialog("見積版を開く", [...content, ...(rows.length ? [] : [node("p", "見積版のJSONを読み込むと、保存時点の見積もりを再表示できます。", "muted")]), upload]);
  }

  function table(headings, data, { numeric = [], foot, label = "内訳" } = {}) {
    const row = (items, header) => children("tr", items.map((text, i) => el(header || i === 0 ? "th" : "td", {
      text, className: numeric.includes(i) ? "number" : undefined,
      attrs: header || i === 0 ? { scope: header ? "col" : "row" } : undefined,
    })));
    return el("table", { attrs: { "aria-label": label }, children: [
      children("thead", [row(headings, true)]), children("tbody", data.map(items => row(items, false))),
      ...(foot ? [children("tfoot", [row(foot, false)])] : []),
    ] });
  }

  function metrics(data) {
    return data.map(([label, value, meta]) => children("div", [node("dt", label),
      typeof value === "string" ? node("dd", value) : children("dd", [value]),
      Array.isArray(meta) ? children("dd", meta.map(part => node("span", part)), "meta") : meta ? node("dd", meta, "meta") : null]));
  }

  function renderBrief(bundle, result, scenario) {
    const { project, pricing, settings } = bundle;
    const source = el("details", { className: "compact", children: [node("summary", "RFP原文を表示"),
      node("p", project.source.text, "brief-copy source-text")] });
    const requirements = el("details", { className: "compact", children: [node("summary", "要求と受入条件（" + bundle.requirements.length + "件）"),
      ...bundle.requirements.map(row => {
        const quote = result.quotes[row.id];
        return children("div", [node("strong", row.label), node("p", row.acceptance),
          node("p", quote ? quote.startLine + "行　「" + quote.quote + "」" : input.BASIS[row.basis], "muted")], "quote-entry");
      })] });
    const assumptions = el("details", { className: "compact", children: [node("summary", "数量の仮定と参照した実績"),
      ...reports.assumptions(bundle, scenario).map(row => children("div", [node("strong", row.label),
        node("p", [row.low, row.base, row.high].map(value => fmt(value, 4)).join(" ／ ") + " " + row.unit),
        node("p", input.BASIS[row.basis] + "　" + row.source, "muted")], "quote-entry")),
      ...result.references.map(row => children("div", [node("strong", row.id), node("p", row.reason), node("p", row.source, "muted")], "quote-entry")),
    ] });
    $("brief").replaceChildren(
      node("p", "資料", "brief-label"), node("p", project.source.name, "brief-copy"), source, requirements,
      ...(project.outside ? [node("p", "対象外", "brief-label"), node("p", project.outside, "brief-copy")] : []),
      node("p", "試験環境", "brief-label"),
      node("p", [...new Set(scenario.tests.map(test => pricing.environments.find(row => row.id === test.environment)?.label))].join("・"), "brief-copy"),
      node("p", "着手日と単価", "brief-label"), node("p", settings.start + "着手 ／ " + pricing.source, "brief-copy"),
      assumptions, node("p", "見積基準日 " + date(project.asOf), "version-meta"));
  }

  function renderComparisons(result, selected) {
    const peak = Math.max(1, ...result.scenarios.map(row => row.point.cost));
    const base = result.scenarios[0];
    const questions = result.questions.filter(question => !question.selected && !question.unpriced);
    const rows = result.scenarios.map((scenario, index) => {
      const optionLabel = q => q.options.find(option => option.id === scenario.answers[q.id]).label;
      const changed = questions.filter(q => scenario.answers[q.id] !== base.answers[q.id]);
      const label = index === 0
        ? (questions.length === 1 ? optionLabel(questions[0]) : "基準の前提")
        : changed.map(q => q.label + "　" + optionLabel(q)).join(" ／ ");
      const fullLabel = questions.map(optionLabel).join(" ／ ");
      const difference = scenario.point.cost - base.point.cost;
      const days = scenario.point.accepted && base.point.accepted ? scenario.point.days - base.point.days : 0;
      const impact = [difference ? signed(difference) : "", Math.abs(days) >= .005 ? (days > 0 ? "+" : "") + fmt(days, 2) + "暦日" : ""].filter(Boolean);
      const status = !scenario.point.accepted ? "受入を止める条件あり"
        : index === 0 ? (questions.length === 1 ? "基準の回答" : "") : impact.join(" ／ ") || "±0円";
      const button = el("button", { className: "comparison-row",
        attrs: { type: "button", title: fullLabel || label, "aria-pressed": String(index === selected), "data-scenario": index },
        children: [children("span", [node("span", label), node("small", status)], "label"),
          el("progress", { attrs: { max: peak, value: scenario.point.cost, "aria-hidden": "true" } }), node("strong", money(scenario.point.cost))] });
      button.addEventListener("click", () => {
        preview = index;
        render();
        $("comparisons").querySelector('[data-scenario="' + index + '"]').focus({ preventScroll: true });
      });
      return button;
    });
    const [low, high] = result.comparedCosts;
    const diff = high - low;
    const unpriced = result.questions.filter(question => question.unpriced).length;
    set("scenario-count", result.scenarios.length + "案" + (result.exhaustive ? "" : "を抽出"));
    $("comparisons").replaceChildren(...rows, node("p", low === high ? "比較した代表額 " + money(low)
      : reports.comparisonLabel(result) + " " + money(low) + "〜" + money(high) + "　差額 " + money(diff), "comparison-foot"),
    ...(unpriced ? [node("p", "金額・日程への影響が未算定の条件 " + unpriced + "件", "comparison-foot")] : []));
  }

  function renderQuestions(result, scenario) {
    const unconfirmed = result.questions.filter(question => !question.selected);
    const confirmed = result.questions.filter(question => question.selected);
    function card(question) {
      if (question.unpriced) return children("article", [
        node("span", "影響未算定", "badge amber"),
        node("h3", question.label), node("p", question.impact),
        action("RFPに回答を追記", () => openIntake(true), "small"),
      ], "question");
      const related = question.changes.length ? question.changes.filter(row => row.also.length === question.changes[0].also.length) : [];
      const delta = related.reduce((best, alternative) => Math.abs(alternative.cost) > Math.abs(best) ? alternative.cost : best, 0);
      const time = related.reduce((best, alternative) => Math.abs(alternative.days ?? 0) > Math.abs(best) ? alternative.days : best, 0);
      const latest = question.options.find(option => option.id === question.selected)?.label;
      const effect = [delta ? signed(delta) : "", time ? (time > 0 ? "+" : "") + fmt(time, 2) + "暦日" : ""].filter(Boolean).join(" ／ ");
      return children("article", [
        node("span", question.selected ? "回答済み" : question.stops.length ? "着手に影響" : "要確認", "badge" + (question.selected ? "" : " amber")),
        node("h3", question.label), node("p", latest ?? question.impact),
        ...(effect ? [node("p", "回答による変動 " + effect, "impact")] : []),
        ...(question.stops.length ? [node("p", "影響する作業　" + question.stops.map(row => row.label).join("・"))] : []),
        action(question.selected ? "回答を変更" : "回答する", () => questionDialog(question, scenario), "small", { id: "question-" + question.id }),
      ], "question");
    }
    set("question-count", unconfirmed.length + "件");
    $("mobile-questions").hidden = !unconfirmed.length;
    set("mobile-questions", "確認が必要な条件 " + unconfirmed.length + "件へ");
    const closed = confirmed.length ? el("details", { className: "compact", children: [node("summary", "回答済みの条件（" + confirmed.length + "件）"),
      ...confirmed.map(card)] }) : null;
    $("questions").replaceChildren(...[...(unconfirmed.length ? unconfirmed.map(card) : [node("p", "未回答の条件はありません。", "hint")]), closed].filter(Boolean));
  }

  function renderFactors(bundle, scenario) {
    const selector = new Map((bundle.conditions ?? []).map(row => [row.id, row]));
    const byFactor = Map.groupBy(scenario.point.corrections.filter(row => row.coefficient !== 1), row => row.factor + "/" + row.unit);
    const rows = [...byFactor.values()].map(entries => {
      const first = entries[0];
      const amount = entries.reduce((sum, row) => sum + row.costDelta, 0);
      const labels = first.conditions.map(id => selector.get(id)?.label ?? id);
      return el("details", { className: "factor", children: [
        children("summary", [node("span", labels.join("・")), node("strong", fmt(first.coefficient, 4) + "×"),
          node("small", [...new Set(entries.map(row => row.taskLabel))].join("・") + " ／ " + first.unit)]),
        ...entries.map(row => node("p", row.taskLabel + "　" + fmt(row.base, 2) + " → " + fmt(row.quantity, 2) + " " + row.unit)),
        node("p", "開発原価 " + signed(amount)), node("p", first.reason),
        ...first.conditions.map(id => {
          const condition = selector.get(id);
          return condition ? node("p", "基準　" + condition.baseline + " ／ " + condition.source
            + (condition.quote ? " ／ RFP「" + condition.quote + "」" : "")) : null;
        }).filter(Boolean),
        action("係数を編集", () => editFactor(first), "small"),
      ] });
    });
    $("factors").replaceChildren(...(rows.length ? rows : [node("p", "この試算の単位量は基準条件どおりです。", "hint")]));
  }

  function renderTests(bundle, scenario) {
    $("tests").replaceChildren(...scenario.tests.map(test => {
      const status = test.coverage?.verification;
      const metricsList = [["固有ケース", fmt(test.cases) + "件"], ["のべ実行", fmt(test.executions) + "件"],
        ["初回準備", hours(test.setupHours)], ["1ケースの実働", test.perCaseHours == null ? "—" : hours(test.perCaseHours)],
        ["設備占有", fmt(test.equipmentHours, 2) + "時間"]];
      const annotation = status?.status === "complete" ? "網羅性を検証済み　" + status.covered + "／" + status.required + "条件"
        : status ? "網羅性 " + status.covered + "／" + (status.required ?? "未確定") + "条件　" + (status.status === "unsatisfiable" ? "成立する組み合わせなし" : "残る条件を要確認")
        : "網羅性　件数を仮置き";
      return children("article", [node("h3", test.label), node("p", bundle.pricing.environments.find(row => row.id === test.environment)?.label + " ／ " + test.method, "muted"),
        node("p", annotation, "hint"), children("dl", metrics(metricsList), "test-metrics"),
        node("p", "実行・判定 " + hours(test.executionHours) + " ／ 復旧 " + hours(test.recoveryHours) + (test.sharedSetup ? " ／ 他の試験群と準備を共用" : ""), "hint"),
        ...(test.mandatory?.length ? [el("details", { className: "compact", children: [node("summary", "必須ケースと期待結果"),
          children("ul", test.mandatory.map(row => node("li", row.label + "　" + row.expected)))] })] : []),
        ...(test.coverageModel ? [action("組み合わせの網羅性を検証", event => checkCoverage(test, event.currentTarget), "small")] : []),
      ], "test-card");
    }));
  }

  function renderSchedule(bundle, result, point) {
    const critical = new Set(point.schedule.criticalPath);
    const trace = new Map(point.schedule.trace.map(row => [row.id, row]));
    const references = new Map([...(bundle.inputs ?? []), ...(bundle.derived ?? [])].map(row => [row.id, row.label]));
    const tasks = new Map(point.taskRows.map(row => [row.id, row.label]));
    const rows = point.taskRows.map(task => {
      const slot = trace.get(task.id);
      const time = slot ? "着手後 " + fmt(slot.start, 2) + "〜" + fmt(slot.end, 2) + "稼働日" : "着手できる条件を要確認";
      const dependencies = task.dependencies.map(id => tasks.get(id) ?? id);
      const detail = task.entries.map(entry => [
        entry.label, reports.resourceFormula(entry),
        [references.get(entry.countRef), references.get(entry.quantityRef), entry.source].filter(Boolean).join(" ／ "), money(entry.cost),
      ]);
      return el("details", { className: "compact", children: [
        node("summary", task.label + "　" + hours(task.hours) + " ／ " + money(task.cost)),
        node("p", task.acceptance),
        node("p", [time, task.wait ? fmt(task.wait, 2) + "暦日の外部待ち" : "",
          dependencies.length ? "先行作業 " + dependencies.join("・") : "",
          critical.has(task.id) ? "代表試算の受入日を左右する作業" : ""].filter(Boolean).join(" ／ "), "muted"),
        ...(detail.length ? [children("div", [table(["明細", "数量の計算式", "数量の根拠", "原価"], detail,
          { numeric: [3], label: task.label + "の数量式" })], "table-wrap")] : []),
      ] });
    });
    $("schedule").replaceChildren(node("p", "割当方式　" + result.scheduling),
      ...(point.accepted ? [node("p", "受入見込み " + point.finish)] : []), ...rows);
  }

  function render(report = active, selected = preview) {
    const { result, config: { bundle } } = report;
    const scenario = result.scenarios[selected];
    const { point } = scenario;
    const title = $("estimate-status");
    title.classList.toggle("amber", !point.accepted);
    title.textContent = !point.accepted ? "受入を止める条件あり" : bundle.project.synthetic ? "サンプル · 条件付き概算" : "条件付き概算";
    set("project-title", bundle.project.title);
    set("project-scope", bundle.project.scope);
    const price = money(point.cost);
    set("cost", price);
    $("cost").style.setProperty("--amount-length", String(price.length));
    set("cost-caption", selected ? "回答候補の代表額を表示中" : point.accepted ? "基準の前提を使った代表額" : "制約が解消した場合の条件付き概算");
    const withUnit = (value, unit) => children("span", [node("span", value), node("small", unit, "metric-unit")]);
    $("key-metrics").replaceChildren(...metrics([
      ["人の工数", withUnit(fmt(point.hours, 2), "人時")], ["期間", withUnit(fmt((scenario.projected ?? point).workDays, 2), "稼働日"),
        fmt((scenario.projected ?? point).days, 2) + "暦日"],
      ["AIトークン", tokens(point.inputTokens + point.outputTokens),
        ["入力 " + tokens(point.inputTokens) + " ／ ", "出力 " + tokens(point.outputTokens)]],
    ]));
    $("blocked").hidden = point.accepted;
    if (!point.accepted) {
      const reservations = scenario.projected?.relaxedWindows ?? [];
      set("blocked", reports.blockerReasons(point).join(" ／ ") + "。この試行で消化した額 " + money(point.spent.cost) + "。"
        + (reservations.length ? "仮の日程では予約枠の確保を想定しています。" : ""));
    }
    set("stage-note", "AI利用費 " + money(point.aiCost));
    const stageRow = row => [row.label, fmt(row.hours, 2), tokens(row.inputTokens), tokens(row.outputTokens), money(row.cost)];
    $("stages").replaceChildren(table(["工程", "人時", "AI入力", "AI出力", "開発原価"], scenario.stages.map(stageRow), {
      numeric: [1, 2, 3, 4], foot: stageRow({ ...point, label: "合計" }), label: "工程別の工数・トークン・開発原価",
    }));
    $("risks").replaceChildren(...[...reports.budgetLines(scenario, bundle.settings), ...reports.mixtureLines(result.mixture)].map(text => node("p", text)));
    renderSchedule(bundle, result, point);
    renderBrief(bundle, result, scenario);
    renderComparisons(result, selected);
    renderQuestions(result, scenario);
    renderFactors(bundle, scenario);
    renderTests(bundle, scenario);
  }

  async function request(path, body, signal) {
    if (!asHttp) throw new Error("AI分解と網羅性検証にはKakudoのローカルアプリが必要です。サンプルや保存版はこの画面で開けます。");
    const reply = await fetch(path, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" }, signal });
    const value = await reply.json().catch(() => null);
    if (!reply.ok || !value) throw new Error(value?.error ?? "ローカルアプリから結果を取得できませんでした。");
    return value;
  }

  async function checkCoverage(test, button) {
    const report = active;
    const bundle = report.config.bundle;
    const current = revision;
    button.disabled = true;
    notice("必須ケースと生成ケースを合わせて網羅性を検証しています。");
    try {
      const proof = await request(API + "/coverage", { model: test.coverageModel, mandatory: test.mandatory, seed: bundle.settings.seed });
      if (revision !== current || active !== report) return;
      commit(COVER.applyCoverage(bundle, test.id, proof), "組み合わせテストの網羅性を更新", { focus: false });
      $("test-heading").scrollIntoView({ block: "nearest" });
    } catch (error) {
      if (revision === current && active === report) notice(error.message, "error");
    } finally {
      button.disabled = false;
    }
  }

  $("rfp-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (pending) return;
    const text = $("rfp-text").value.trim();
    if (!text) { notice("RFP・業務課題を入力してください。", "error"); return; }
    const parent = editing ? active : null;
    const cancellation = new AbortController();
    stop();
    const current = revision;
    pending = cancellation;
    $("decompose").disabled = true;
    $("stop-request").hidden = false;
    $("rfp-form").setAttribute("aria-busy", "true");
    notice("RFPを分解し、受入までの作業を見積もっています。");
    try {
      const { bundle } = await request(API, { text, name: $("rfp-name").value.trim() || "入力したRFP" }, cancellation.signal);
      if (current !== revision) return;
      if (parent) bundle.project.id = parent.config.bundle.project.id;
      commit(bundle, parent ? "RFPを更新して再見積もり" : "RFPから初回見積もり", { parent });
    } catch (error) {
      if (current === revision) notice(error.message, "error");
    } finally {
      if (current === revision) stop();
    }
  });

  function invalidateRequest() {
    const interrupted = pending !== null;
    stop();
    if (interrupted) notice("RFPの編集を反映しました。現在の入力で見積もれます。");
  }

  $("rfp-text").addEventListener("input", invalidateRequest);
  $("rfp-name").addEventListener("input", invalidateRequest);
  $("stop-request").addEventListener("click", () => {
    stop();
    notice("分解を中止しました。入力は編集できます。");
  });
  $("new-estimate").addEventListener("click", () => openIntake(false));
  $("edit-rfp").addEventListener("click", () => openIntake(true));
  $("back-to-estimate").addEventListener("click", () => {
    openSaved(active);
    notice();
  });
  $("edit-settings").addEventListener("click", settingsDialog);
  $("open-export").addEventListener("click", exportChoice);
  $("open-history").addEventListener("click", openHistory);
  $("close-dialog").addEventListener("click", () => $("dialog").close());
  for (const button of document.querySelectorAll("[data-sample]")) {
    button.addEventListener("click", guarded(() => {
      stop();
      commit(samples[button.dataset.sample](), "サンプルを開く", { parent: null });
    }));
  }
  const rfpPicker = bindFilePicker($("rfp-file"), { trigger: $("choose-rfp"), maxBytes: input.MAX_RFP * 4,
    onStart() {
      stopRequest();
      versionPicker.cancel();
      $("decompose").disabled = true;
    },
    onFile(text, file) {
      if (text.length > input.MAX_RFP) throw new Error("RFPは16,000文字まで入力できます。");
      stop();
      $("rfp-text").value = text;
      $("rfp-name").value = file.name.slice(0, 240);
      notice();
    },
    onError: error => notice(error.message, "error"),
    onFinally() { $("decompose").disabled = Boolean(pending); },
  });
  const versionPicker = bindFilePicker($("version-file"), { readAs: "json",
    onStart() {
      stopRequest();
      rfpPicker.cancel();
    },
    onFile(payload) {
      if (payload?.schemaVersion === 1) {
        const carry = action("第1版の画面で開く", () => {
          try { sessionStorage.setItem("kakudo-effort-legacy-import", JSON.stringify(payload)); } catch { /* The file can be selected in the legacy view. */ }
          location.href = "legacy.html";
        }, "primary");
        showDialog("第1版の見積もり", [node("p", "このファイルは第1版の計算方式で保存されています。"), carry]);
      } else {
        if (reports.isSnapshot(payload)) openSaved(payload);
        else commit(reports.unpack(payload), "取込入力から初回見積もり", { parent: null });
        if ($("dialog").open) $("dialog").close();
        notice("見積版を読み込みました。");
      }
    }, onError: error => ($("dialog").open ? dialogError(error) : notice(error.message, "error")) });

  if (asHttp) {
    fetch("/api/status", { signal: AbortSignal.timeout(3500) }).then(reply => reply.ok ? reply.json() : null)
      .then(status => {
        set("connection", status?.capabilities?.systemEstimate && status.sdk === "installed" ? "ローカルアプリに接続済み。"
          : "AI分解を利用できない場合は、ローカルアプリの接続を確認してください。");
      }).catch(() => set("connection", "ローカルアプリの接続を確認してください。"));
  } else {
    set("connection", "サンプルと保存版を開けます。");
  }
})();
