(() => {
  "use strict";

  const { byId, numberFormat, percentLocale, showError } = globalThis.KakudoFormat;
  const { el, setOptions, downloadJson } = globalThis.KakudoDom;
  const { createTable } = globalThis.KakudoTable;
  const { createPathView } = globalThis.KakudoInvestigationPathView;
  const { VERSION, NOW, analyze, validatePlan, measurementDraft, draftsFromComparison, draftPlan, draftStudy,
    remainingProbability } = globalThis.Kakudo.informationValue.plan;
  const { logistics, infrastructure, orderShipping, deliveryCapacity, inspection, integrationMigration } = globalThis.KakudoInvestigationScenarios;
  const cases = { logistics: logistics(), infrastructure: infrastructure(), orderShipping: orderShipping(),
    deliveryCapacity: deliveryCapacity(), inspection: inspection(), integrationMigration: integrationMigration() };
  const number = numberFormat({ maximumFractionDigits: 3 });
  const caseSelect = byId("case-select");
  const fileInput = byId("import-file");
  const benefitReport = byId("benefit-report");
  const settings = byId("plan-details");
  const measureSelect = byId("measure-select");
  const editor = byId("study-editor");
  const candidates = byId("study-list");
  const candidateItems = new Map();
  const studyFields = [...editor.querySelectorAll("[data-study-field]")];
  const unavailable = { pending: "入力待ち", late: "期限外", overBudget: "予算外", uninformative: "無情報", overlap: "情報源が重複", observed: "記録済み" };
  const imported = [];
  const authored = byId("new-plan-options");
  let newPlanCount = 0;
  let importIndex = 0;
  let loadRequest = 0;
  let plan, result, selection;

  const money = value => Number.isFinite(value) ? `${number.format(value)}${plan.unit}` : "—";
  const days = value => value === null ? "日数未入力" : `${number.format(value)}日`;
  const signed = value => (value > 0 ? "+" : "") + money(value);
  const selectedResult = () => result.studies.find(row => row.study.id === selection);
  const selectedStudy = () => plan.studies.find(study => study.id === selection);
  const actionName = index => plan.actions[index].label;
  const canEditProblem = () => !plan.source && !plan.observations.length && !plan.decision;
  const pathView = createPathView({
    money, days, onCommit: applyUpdate,
    onConditions() {
      byId("plan-assumptions").open = true;
      openSettings();
      const firstMissingCost = [...document.querySelectorAll("#state-table [data-cost-state]")]
        .find(input => !input.value);
      (firstMissingCost ?? byId("prior-basis")).focus();
    },
  });

  function openSettings() {
    if (!settings.open) settings.showModal();
  }

  function setText(id, value, hideEmpty = false) {
    const node = byId(id);
    if (node.textContent !== value) node.textContent = value;
    if (hideEmpty) node.hidden = !value;
  }

  function fileFeedback(error, status = "") {
    showError("file-error", error, { suffix: "" });
    setText("file-status", status, true);
  }

  function numberInput(input) {
    const value = input.valueAsNumber;
    input.setAttribute("aria-invalid", String(!input.validity.valid));
    return Number.isFinite(value) && input.validity.valid ? value : null;
  }

  function table(target, headers, rows, numericColumns = []) {
    const region = byId(target);
    const grid = createTable(headers, rows, { numericColumns, rowHeaderColumn: 0 });
    grid.className = "iv-table";
    region.replaceChildren(grid);
    region.hidden = false;
  }

  function probabilityInput(value, label, attrs, locked) {
    const input = el("input", { attrs: { type: "number", min: 0, max: 100, step: "any", "aria-label": label, ...attrs } });
    // Keep editable values precise while suppressing multiplication artifacts such as 28.999999999999996.
    input.value = value === null ? "" : Number((value * 100).toPrecision(15));
    input.disabled = locked;
    return input;
  }

  function renderIdentity() {
    const option = caseSelect.selectedOptions[0];
    const userPlan = option.parentElement === authored;
    if (userPlan) option.textContent = plan.title;
    setText("case-title", plan.title);
    setText("case-source", caseSelect.value === "imported" ? (plan.source?.name ?? "保存した計画") : (userPlan ? "" : "合成例"), true);
    setText("case-scope", plan.scope, true);
  }

  function renderUnits() {
    for (const span of document.querySelectorAll("[data-unit]")) span.textContent = plan.unit;
  }

  function renderContext() {
    renderIdentity();
    const editable = canEditProblem();
    byId("plan-definition").hidden = !editable;
    byId("plan-dimensions").hidden = !editable;
    if (editable) {
      byId("plan-title").value = plan.title;
      byId("plan-unit").value = plan.unit;
      byId("plan-scope").value = plan.scope;
      for (const dimension of Object.keys(problemDimensions)) renderDimension(dimension);
    }
    const estimate = plan.source?.estimate;
    setText("measure-summary", estimate ? [
      `${estimate.id} ${estimate.statement}`,
      estimate.boundaries.length ? `${estimate.boundaries.map(money).join("、")}が採用順位の境目` : "",
      estimate.decisionIds.length ? `見直し対象 ${estimate.decisionIds.join("、")}` : "",
    ].filter(Boolean).join(" · ") : "", true);
    setText("estimate-basis", estimate?.basis ?? "", true);
    renderUnits();
    for (const [id, value] of [["deadline", plan.deadlineDays], ["budget", plan.budget]]) {
      const input = byId(id);
      input.value = value ?? "";
      input.disabled = Boolean(plan.decision);
      input.setAttribute("aria-invalid", "false");
    }
    byId("add-study").disabled = Boolean(plan.decision);
    byId("prior-basis").value = plan.priorBasis;
    byId("required-checks").hidden = !plan.excluded.length && !plan.checks.length;
    byId("excluded-options").replaceChildren(...plan.excluded.map(item => el("li", { text: `${item.label} · ${item.reason}` })));
    byId("check-list").replaceChildren(...plan.checks.map(check => el("li", {
      text: `${check.id} ${check.question}`,
      children: el("div", {
        text: [`確認先 ${check.contact}`, check.fallback].filter(Boolean).join(" · "), className: "iv-note muted",
      }),
    })));
  }

  function renderStates() {
    const hasObservations = plan.observations.length > 0;
    const locked = hasObservations || Boolean(plan.decision);
    const editable = canEditProblem();
    byId("prior-basis").disabled = locked;
    const headers = ["状態", "事前確率（%）", ...(hasObservations ? ["反映後"] : []), ...plan.actions.map(action => action.label)];
    const rows = plan.states.map((state, index) => [
      state.label, probabilityInput(state.probability, `${state.label}の事前確率（%）`, { "data-prior": index }, locked),
      ...(hasObservations ? [percentLocale(result.weights?.[index])] : []),
      ...state.costs.map((value, action) => editable ? costInput(value, state, index, action) : money(value)),
    ]);
    table("state-table", headers, rows, headers.map((_, index) => index).slice(1));
  }

  function costInput(value, state, index, action) {
    return el("input", { attrs: {
      type: "number", min: 0, step: "any", value: value ?? "",
      "aria-label": `${state.label}で${actionName(action)}の費用（${plan.unit}）`,
      "data-cost-state": index, "data-cost-action": action,
    } });
  }

  function renderRecommendation() {
    const recommended = result.recommendation;
    byId("one-step-summary").hidden = !recommended;
    const pending = result.studies.some(row => row.status === "pending");
    setText("recommendation-label", pending && result.current ? "入力済みの候補で調査1件を比較" : "調査1件で比較した場合");
    setText("recommendation", recommended
      ? (recommended.study.id === NOW ? `今決める · ${actionName(result.current.action)}` : recommended.study.title)
      : "入力待ち");
    setText("total-cost-label", result.history.length ? "これからの期待費用" : "期待総費用");
    setText("total-cost", money(recommended?.total));
    setText("remaining-days", result.remainingDays === null ? "" : result.remainingDays < 0
      ? `判断期限を${days(-result.remainingDays)}超過` : `判断まで残り${days(result.remainingDays)}`, true);
    setText("prior-warning", !result.hasCosts ? "各状態での案の費用を入力してください。"
      : (!result.current ? "状態確率の合計を100%にし、根拠を入力してください。" : ""), true);
  }

  function renderCandidates() {
    const rows = [...result.ranked];
    if (!result.current && result.studies.length) rows.unshift({ study: { id: NOW }, status: "pending" });
    rows.push(...result.studies.filter(row => row.status !== "ready"));
    const ids = new Set(rows.map(row => row.study.id));
    for (const [id, { button }] of candidateItems) {
      if (!ids.has(id)) {
        button.remove();
        candidateItems.delete(id);
      }
    }
    for (const [index, row] of rows.entries()) {
      const { id, title, cost, days: duration } = row.study;
      let item = candidateItems.get(id);
      if (!item) {
        const name = el("strong");
        const subtitle = el("span", { className: "iv-note muted" });
        const value = el("strong", { className: "iv-study-value" });
        const button = el("button", {
          className: "iv-study", attrs: { type: "button", "data-study": id, "aria-controls": "study-detail" },
          children: [el("span", { children: [name, subtitle] }), value],
        });
        item = { button, name, subtitle, value };
        candidateItems.set(id, item);
      }
      const { button, name, subtitle, value } = item;
      button.setAttribute("aria-pressed", String(selection === id));
      name.textContent = id === NOW ? "今決める" : title;
      subtitle.textContent = id === NOW
        ? (result.current ? `${actionName(result.current.action)} · ${money(result.current.currentCost)}` : "確率と費用の入力後に比較")
        : [cost === null ? "費用未入力" : money(cost), days(duration)].join(" · ");
      value.textContent = row.status === "ready" ? signed(row.net) : unavailable[row.status];
      value.dataset.positive = String(row.status === "ready" && row.net > 0);
      if (candidates.children[index] !== button) candidates.insertBefore(button, candidates.children[index] ?? null);
    }
  }

  function renderStudy() {
    const row = selectedResult();
    const current = result.current;
    byId("study-detail").hidden = !row && !current;
    editor.hidden = !row;
    setText("detail-title", row?.study.title ?? "今決める");
    setText("detail-status", row?.issue ?? "", true);
    setText("study-ceiling", Number.isFinite(row?.maxStudyCost) ? `調査費の上限 ${money(row.maxStudyCost)}`
      : (!row && current ? `完全情報で減らせる費用 ${money(current.evpi)}` : ""));
    if (row?.branches) {
      table("branch-table", ["調査結果", "出る確率", "選ぶ案", "期待費用"], row.branches.map((branch, index) => [
        row.study.outcomes[index].label, percentLocale(branch.probability),
        branch.probability > 0 ? actionName(branch.action) : "—", money(branch.cost),
      ]), [1, 3]);
    } else if (!row && current) {
      table("branch-table", ["案", "期待費用"], current.expectedCosts.map((cost, index) => [actionName(index), money(cost)]),
        [1]);
    } else {
      const region = byId("branch-table");
      region.hidden = true;
      region.replaceChildren();
    }

    byId("record-detail").hidden = Boolean(plan.decision) || !["ready", "late", "overBudget", "uninformative"].includes(row?.status);
  }

  function renderHistory() {
    const items = result.history.map(({ record, study, outcome, before, after }) => {
      const li = el("li", { children: [
        el("strong", { text: `${study.title} · ${outcome.label}` }),
        el("p", { text: `今決める場合 · ${before === after ? actionName(after) : `${actionName(before)} → ${actionName(after)}`}` }),
        el("p", { text: `${record.document} · ${record.location} · ${days(record.days)}`, className: "iv-note muted" }),
      ] });
      const draft = measurementDraft(plan, record);
      if (draft) {
        const button = el("button", { text: "実測JSONを保存", className: "demo-button", attrs: { type: "button" } });
        button.addEventListener("click", () => downloadJson(`${draft.estimate_id}-measurement.json`, draft));
        const { value } = record.measurement;
        const displayed = typeof value === "string" ? `${value}${plan.unit}` : money(value);
        li.append(el("p", { text: `${draft.estimate_id}の実測 ${displayed}`, className: "iv-note muted" }), button);
      }
      return li;
    });
    byId("history").hidden = !items.length;
    byId("history-list").replaceChildren(...items);
  }

  function render(analysis = analyze(plan)) {
    result = analysis;
    renderRecommendation();
    renderCandidates();
    renderStudy();
    pathView.render(plan, analysis);
  }

  function renderLikelihoods(study, locked) {
    const headings = ["状態", ...study.outcomes.map(outcome => outcome.label)];
    const last = study.outcomes.length - 1;
    const rows = study.likelihoods.map((likelihood, state) => [
      plan.states[state].label,
      ...likelihood.map((value, outcome) => {
        if (outcome === last) {
          return el("span", { text: percentLocale(value), attrs: { "data-remainder": state } });
        }
        return probabilityInput(value, `${plan.states[state].label}で${study.outcomes[outcome].label}の確率（%）`,
          { "data-state": state, "data-outcome": outcome }, locked);
      }),
    ]);
    table("likelihood-table", headings, rows, headings.map((_, index) => index).slice(1));
    if (!locked) {
      const cells = byId("likelihood-table").querySelectorAll("thead th");
      study.outcomes.forEach((outcome, index) => {
        const input = el("input", { attrs: {
          type: "text", value: outcome.label, "data-outcome-label": index, "aria-label": `結果${index + 1}の名前`,
        } });
        cells[index + 1].replaceChildren(input);
      });
    }
  }

  function fillStudy() {
    const study = selectedStudy();
    if (!study) return;
    const locked = Boolean(plan.decision) || plan.observations.some(record => record.studyId === study.id);
    for (const field of studyFields) {
      field.value = study[field.dataset.studyField] ?? "";
      field.disabled = locked;
      field.setAttribute("aria-invalid", "false");
    }
    renderLikelihoods(study, locked);
    byId("add-outcome").disabled = locked;
    byId("remove-study").disabled = locked;
    byId("study-assumptions").open = !study.basis;
  }

  function selectStudy(id) {
    if (id === selection) return;
    selection = id;
    fillStudy();
    render();
  }

  function openPlan(next, { preserveDetails = false } = {}) {
    if (!benefitReport.hidden) {
      benefitReport.hidden = true;
      setText("file-status", "", true);
    }
    plan = next;
    pathView.reset();
    const analysis = analyze(plan);
    selection = analysis.recommendation?.study.id ?? plan.studies[0]?.id ?? NOW;
    renderContext();
    fillStudy();
    render(analysis);
    renderStates();
    renderHistory();
    if (!preserveDetails) byId("plan-assumptions").open = result.current === null;
  }

  function applyUpdate(next) {
    if (caseSelect.value === "imported") imported[importIndex] = next;
    else cases[caseSelect.value] = next;
    openPlan(next, { preserveDetails: true });
    pathView.focus();
  }

  function openImport() {
    const choices = imported.map((item, index) => {
      const estimate = item.source?.estimate;
      return [String(index), estimate ? `${estimate.id} ${estimate.statement}` : item.title];
    });
    setOptions(measureSelect, choices, { preferred: String(importIndex) });
    byId("measure-picker").hidden = choices.length < 2;
    caseSelect.querySelector('[value="imported"]').hidden = false;
    caseSelect.value = "imported";
    openPlan(imported[importIndex]);
  }

  function applyLikelihood(input, study) {
    const state = Number(input.dataset.state);
    const row = study.likelihoods[state];
    const value = numberInput(input);
    row[Number(input.dataset.outcome)] = value === null ? null : value / 100;
    row[row.length - 1] = remainingProbability(row.slice(0, -1));
    byId("likelihood-table").querySelector(`[data-remainder="${state}"]`).textContent = percentLocale(row.at(-1));
  }

  const problemDimensions = {
    actions: { label: "案", prefix: "action" },
    states: { label: "状態", prefix: "state" },
  };

  function renderDimension(dimension) {
    const { label } = problemDimensions[dimension];
    const rows = plan[dimension];
    const list = byId(`${dimension}-editor`);
    list.replaceChildren(...rows.map((row, index) => {
      const input = el("input", { attrs: {
        type: "text", value: row.label, "aria-label": `${label}${index + 1}の名前`, "data-label-index": index,
      } });
      const remove = el("button", {
        text: "外す", className: "demo-button", attrs: { type: "button", "aria-label": `${label}${index + 1}を外す` },
      });
      remove.disabled = rows.length === 1;
      remove.addEventListener("click", () => editDimension(dimension, index));
      return el("div", { className: "iv-dimension-row", children: [input, remove] });
    }));
  }

  function refreshProblem() {
    const study = selectedStudy();
    if (study) renderLikelihoods(study, false);
    renderStates();
    render();
  }

  function editDimension(dimension, removeIndex) {
    if (!canEditProblem()) return;
    const rows = plan[dimension];
    const adding = removeIndex === undefined;
    if (adding) {
      const { prefix, label } = problemDimensions[dimension];
      let ordinal = rows.length + 1;
      while (rows.some(row => row.id === `${prefix}-${ordinal}`)) ordinal++;
      const row = { id: `${prefix}-${ordinal}`, label: `${label}${ordinal}` };
      if (dimension === "states") {
        row.probability = null;
        row.costs = plan.actions.map(() => null);
      }
      rows.push(row);
    } else {
      if (rows.length === 1) return;
      rows.splice(removeIndex, 1);
    }
    if (dimension === "actions") {
      for (const state of plan.states) {
        if (adding) state.costs.push(null);
        else state.costs.splice(removeIndex, 1);
      }
    } else {
      for (const study of plan.studies) {
        if (adding) study.likelihoods.push(study.outcomes.map(() => null));
        else study.likelihoods.splice(removeIndex, 1);
      }
    }
    renderDimension(dimension);
    refreshProblem();
    const focusIndex = adding ? rows.length - 1 : Math.min(removeIndex, rows.length - 1);
    const input = byId(`${dimension}-editor`).querySelector(`[data-label-index="${focusIndex}"]`);
    input.focus();
    input.select();
  }

  byId("new-plan").addEventListener("click", () => {
    const next = draftPlan();
    const id = `new-${++newPlanCount}`;
    cases[id] = next;
    authored.hidden = false;
    authored.append(el("option", { text: next.title, attrs: { value: id } }));
    caseSelect.value = id;
    loadRequest++;
    fileFeedback(null);
    byId("measure-picker").hidden = true;
    openPlan(next);
    openSettings();
    const title = byId("plan-title");
    title.focus();
    title.select();
  });

  for (const [id, key] of [["plan-title", "title"], ["plan-unit", "unit"], ["plan-scope", "scope"]]) {
    byId(id).addEventListener("change", event => {
      const { target } = event;
      if (!canEditProblem()) return;
      const value = target.value.trim();
      if (value || key === "scope") plan[key] = value;
      target.value = plan[key];
      renderIdentity();
      if (key === "unit") {
        renderUnits();
        refreshProblem();
      }
    });
  }

  for (const [dimension, button] of [["actions", "add-action"], ["states", "add-state"]]) {
    byId(button).addEventListener("click", () => editDimension(dimension));
    byId(`${dimension}-editor`).addEventListener("change", event => {
      const { target } = event;
      const row = plan[dimension][target.dataset.labelIndex];
      if (!row || !canEditProblem()) return;
      row.label = target.value.trim() || row.label;
      target.value = row.label;
      refreshProblem();
    });
  }

  byId("open-file").addEventListener("click", () => fileInput.click());
  byId("open-settings").addEventListener("click", openSettings);
  byId("close-settings").addEventListener("click", () => settings.close());
  fileInput.addEventListener("change", async () => {
    const [file] = fileInput.files;
    if (!file) return;
    fileInput.value = "";
    const request = ++loadRequest;
    try {
      const data = JSON.parse(await file.text());
      if (request !== loadRequest) return;
      if (data?.schema_version === KakudoBenefitView.schema) {
        KakudoBenefitView.render(data, benefitReport);
        fileFeedback(null, `${file.name} を読み込みました。`);
        return;
      }
      const drafts = data?.schema_version === VERSION ? [validatePlan(data)] : draftsFromComparison(data, file.name);
      imported.splice(0, imported.length, ...drafts);
      importIndex = 0;
      openImport();
      fileFeedback(null, `${file.name} を読み込みました。`);
    } catch (error) {
      if (request === loadRequest) fileFeedback(error instanceof SyntaxError ? "JSONの形式を確認してください。" : error);
    }
  });
  caseSelect.addEventListener("change", () => {
    loadRequest++;
    fileFeedback(null);
    if (caseSelect.value === "imported") openImport();
    else {
      byId("measure-picker").hidden = true;
      openPlan(cases[caseSelect.value]);
    }
  });
  measureSelect.addEventListener("change", () => {
    loadRequest++;
    importIndex = Number(measureSelect.value);
    openPlan(imported[importIndex]);
  });
  byId("save-plan").addEventListener("click", () => downloadJson("investigation-plan.json", plan));
  byId("prior-basis").addEventListener("input", event => {
    plan.priorBasis = event.target.value;
    render();
  });
  for (const [id, field] of [["deadline", "deadlineDays"], ["budget", "budget"]]) {
    byId(id).addEventListener("change", event => {
      const value = numberInput(event.target);
      if (!event.target.validity.valid) {
        event.target.reportValidity();
        return;
      }
      plan[field] = value;
      render();
    });
  }
  byId("state-table").addEventListener("input", event => {
    const input = event.target;
    if (plan.observations.length || plan.decision) return;
    const { prior, costState, costAction } = input.dataset;
    if (prior !== undefined) {
      const value = numberInput(input);
      plan.states[Number(prior)].probability = value === null ? null : value / 100;
    } else if (costState !== undefined && canEditProblem()) {
      plan.states[Number(costState)].costs[Number(costAction)] = numberInput(input);
    } else return;
    render();
  });
  candidates.addEventListener("click", event => {
    const button = event.target.closest("button[data-study]");
    if (button) selectStudy(button.dataset.study);
  });
  byId("add-study").addEventListener("click", () => {
    let ordinal = plan.studies.length + 1;
    while (plan.studies.some(study => study.id === `study-${ordinal}`)) ordinal++;
    const study = draftStudy(`study-${ordinal}`, ordinal, plan.states);
    plan.studies.push(study);
    selectStudy(study.id);
    editor.querySelector('[data-study-field="title"]').focus();
  });
  editor.addEventListener("input", event => {
    const study = selectedStudy();
    const input = event.target;
    const field = input.dataset.studyField;
    if (input.dataset.outcomeLabel !== undefined) {
      if (input.value.trim()) study.outcomes[Number(input.dataset.outcomeLabel)].label = input.value;
      render();
      return;
    }
    if (input.dataset.state !== undefined) applyLikelihood(input, study);
    else if (input.type === "number") study[field] = numberInput(input);
    else if (field !== "title" || input.value.trim()) study[field] = input.value;
    render();
  });
  editor.querySelector('[data-study-field="title"]').addEventListener("change", event => {
    event.target.value = selectedStudy().title;
  });
  byId("likelihood-table").addEventListener("change", event => {
    const index = event.target.dataset.outcomeLabel;
    if (index === undefined) return;
    const study = selectedStudy();
    const label = study.outcomes[Number(index)].label;
    event.target.value = label;
    byId("likelihood-table").querySelectorAll(`[data-outcome="${index}"]`).forEach(input => {
      input.setAttribute("aria-label", `${plan.states[Number(input.dataset.state)].label}で${label}の確率（%）`);
    });
  });
  byId("add-outcome").addEventListener("click", () => {
    const study = selectedStudy();
    let ordinal = study.outcomes.length + 1;
    while (study.outcomes.some(outcome => outcome.id === `result-${ordinal}`)) ordinal++;
    study.outcomes.push({ id: `result-${ordinal}`, label: `結果${ordinal}` });
    for (const row of study.likelihoods) row.push(row.every(value => value !== null) ? 0 : null);
    renderLikelihoods(study, false);
    render();
    byId("likelihood-table").querySelector(`[data-outcome-label="${study.outcomes.length - 1}"]`).select();
  });
  byId("remove-study").addEventListener("click", () => {
    const index = plan.studies.findIndex(study => study.id === selection);
    plan.studies.splice(index, 1);
    selectStudy(NOW);
    (candidateItems.get(NOW)?.button ?? byId("add-study")).focus();
  });
  byId("record-detail").addEventListener("click", () => {
    settings.close();
    pathView.enterStudy(selection);
  });

  openPlan(cases[caseSelect.value]);
})();
