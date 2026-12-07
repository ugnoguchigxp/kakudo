(() => {
  "use strict";

  const { byId, numberFormat, percentLocale, showError } = globalThis.KakudoFormat;
  const { createTable, element, scrollWrap } = globalThis.KakudoTable;
  const { VERSION, NOW, analyze, validatePlan, recordObservation, measurementDraft, draftsFromComparison, draftStudy } =
    globalThis.KakudoInvestigationPlan;
  const { infrastructure, orderShipping } = globalThis.KakudoInvestigationScenarios;
  const cases = { infrastructure: infrastructure(), orderShipping: orderShipping() };
  const number = numberFormat({ maximumFractionDigits: 3 });
  const caseSelect = byId("case-select");
  const fileInput = byId("import-file");
  const measureSelect = byId("measure-select");
  const recordForm = byId("record-form");
  const editor = byId("study-editor");
  const candidates = byId("study-list");
  const candidateButtons = new Map();
  const studyFields = [...editor.querySelectorAll("[data-study-field]")];
  const unavailable = { pending: "入力待ち", late: "期限外", overlap: "情報源が重複", observed: "記録済み" };
  const imported = [];
  let importIndex = 0;
  let loadRequest = 0;
  let plan, result, selection;

  const money = value => Number.isFinite(value) ? `${number.format(value)}${plan.unit}` : "—";
  const days = value => value === null ? "日数未入力" : `${number.format(value)}日`;
  const signed = value => (value > 0 ? "+" : "") + money(value);
  const selectedResult = () => result.studies.find(row => row.study.id === selection);
  const selectedStudy = () => plan.studies.find(study => study.id === selection);
  const actionName = index => plan.actions[index].label;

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

  function table(target, headers, rows, description, className = "", numericColumns = []) {
    const grid = createTable(headers, rows, { numericColumns });
    grid.className = "iv-table";
    for (const row of grid.tBodies[0].rows) {
      const cell = element("th", row.cells[0].textContent);
      cell.scope = "row";
      row.cells[0].replaceWith(cell);
    }
    if (!className) {
      byId(target).replaceChildren(grid);
      return;
    }
    const wrap = scrollWrap(grid, `iv-scroll ${className}`);
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", description);
    wrap.tabIndex = 0;
    byId(target).replaceChildren(wrap);
  }

  function renderContext() {
    setText("case-title", plan.title);
    setText("case-source", caseSelect.value === "imported" ? (plan.source?.name ?? "保存した計画") : "合成例");
    setText("case-scope", plan.scope);
    const estimate = plan.source?.estimate;
    setText("measure-summary", estimate ? [
      `${estimate.id} ${estimate.statement}`,
      estimate.boundaries.length ? `${estimate.boundaries.map(money).join("、")}が採用順位の境目` : "",
      estimate.decisionIds.length ? `見直し対象 ${estimate.decisionIds.join("、")}` : "",
    ].filter(Boolean).join(" · ") : "", true);
    setText("estimate-basis", estimate?.basis ?? "", true);
    for (const span of document.querySelectorAll("[data-unit]")) span.textContent = plan.unit;
    byId("deadline").value = plan.deadlineDays ?? "";
    byId("deadline").setAttribute("aria-invalid", "false");
    byId("prior-basis").value = plan.priorBasis;
    byId("required-checks").hidden = !plan.excluded.length && !plan.checks.length;
    byId("excluded-options").replaceChildren(...plan.excluded.map(item => element("li", `${item.label} · ${item.reason}`)));
    byId("check-list").replaceChildren(...plan.checks.map(check => {
      const li = element("li", `${check.id} ${check.question}`);
      li.append(element("div", [`確認先 ${check.contact}`, check.fallback].filter(Boolean).join(" · "), "iv-note"));
      return li;
    }));
  }

  function renderStates() {
    const hasObservations = plan.observations.length > 0;
    byId("prior-basis").disabled = hasObservations;
    const stateInputs = plan.states.map((state, index) => {
      const input = element("input");
      input.type = "number";
      input.min = 0;
      input.max = 100;
      input.step = "any";
      input.value = state.probability === null ? "" : number.format(state.probability * 100).replaceAll(",", "");
      input.dataset.prior = index;
      input.setAttribute("aria-label", `${state.label}の事前確率（%）`);
      input.disabled = hasObservations;
      return input;
    });
    const headers = ["状態", "事前確率（%）", ...(hasObservations ? ["反映後"] : []), ...plan.actions.map(action => action.label)];
    const rows = plan.states.map((state, index) => [
      state.label, stateInputs[index], ...(hasObservations ? [percentLocale(result.weights?.[index])] : []), ...state.costs.map(money),
    ]);
    table("state-table", headers, rows, "各状態の確率と案ごとの費用", "iv-state-table", headers.map((_, index) => index).slice(1));
  }

  function renderRecommendation() {
    const recommended = result.recommendation;
    const pending = result.studies.some(row => row.status === "pending");
    setText("recommendation-label", pending && result.current ? "入力済みの候補での次の一手" : "次の一手");
    setText("recommendation", recommended
      ? (recommended.study.id === NOW ? `今決める · ${actionName(result.current.action)}` : recommended.study.title)
      : "入力待ち");
    setText("total-cost", money(recommended?.total));
    setText("recommendation-note", !result.current ? "「判断と確率の前提」を入力すると比較できます。" : "", true);
    setText("remaining-days", result.remainingDays === null ? "" : result.remainingDays < 0
      ? `判断期限を${days(-result.remainingDays)}超過` : `判断まで残り${days(result.remainingDays)}`, true);
    byId("prior-warning").hidden = Boolean(result.current);
  }

  function renderCandidates() {
    const rows = [...result.ranked];
    if (!result.current) rows.unshift({ study: { id: NOW }, status: "pending" });
    rows.push(...result.studies.filter(row => row.status !== "ready"));
    const ids = new Set(rows.map(row => row.study.id));
    for (const [id, button] of candidateButtons) {
      if (!ids.has(id)) {
        button.remove();
        candidateButtons.delete(id);
      }
    }
    for (const [index, row] of rows.entries()) {
      const { id, title, cost, days: duration } = row.study;
      let button = candidateButtons.get(id);
      if (!button) {
        button = element("button", undefined, "iv-study");
        button.type = "button";
        button.dataset.study = id;
        button.setAttribute("aria-controls", "study-detail");
        const text = element("span");
        text.append(element("strong"), element("span", undefined, "iv-note"));
        button.append(text, element("strong", undefined, "iv-study-value"));
        candidateButtons.set(id, button);
      }
      button.setAttribute("aria-pressed", String(selection === id));
      button.firstElementChild.firstElementChild.textContent = id === NOW ? "今決める" : title;
      button.firstElementChild.lastElementChild.textContent = id === NOW
        ? (result.current ? `${actionName(result.current.action)} · ${money(result.current.currentCost)}` : "状態確率の入力後に比較")
        : [cost === null ? "費用未入力" : money(cost), days(duration)].join(" · ");
      button.lastElementChild.textContent = row.status === "ready" ? signed(row.net) : unavailable[row.status];
      button.lastElementChild.dataset.positive = String(row.status === "ready" && row.net > 0);
      if (candidates.children[index] !== button) candidates.insertBefore(button, candidates.children[index] ?? null);
    }
  }

  function renderStudy() {
    const row = selectedResult();
    const current = result.current;
    editor.hidden = !row;
    setText("detail-title", row?.study.title ?? "今決める");
    setText("detail-status", row?.issue ?? "", true);
    setText("study-ceiling", Number.isFinite(row?.maxStudyCost) ? `調査費の上限 ${money(row.maxStudyCost)}`
      : (!row && current ? `完全情報で減らせる費用 ${money(current.evpi)}` : ""));
    if (row?.branches) {
      table("branch-table", ["調査結果", "出る確率", "選ぶ案", "期待費用"], row.branches.map((branch, index) => [
        row.study.outcomes[index].label, percentLocale(branch.probability),
        branch.probability > 0 ? actionName(branch.action) : "—", money(branch.cost),
      ]), "調査結果ごとの選択", "", [1, 3]);
    } else if (!row && current) {
      table("branch-table", ["案", "期待費用"], current.expectedCosts.map((cost, index) => [actionName(index), money(cost)]),
        "現在の案と期待費用", "", [1]);
    } else {
      byId("branch-table").replaceChildren();
    }

    const canRecord = row?.status === "ready" || row?.status === "late";
    byId("record-detail").hidden = !canRecord;
    if (!canRecord) return;
    const select = byId("observed-outcome");
    const previous = select.value;
    const placeholder = new Option("結果を選択", "", true, true);
    placeholder.disabled = true;
    select.replaceChildren(placeholder, ...row.branches.map((branch, index) => {
      const outcome = row.study.outcomes[index];
      const option = new Option(outcome.label, outcome.id);
      option.disabled = branch.probability === 0;
      return option;
    }));
    if ([...select.options].some(option => !option.disabled && option.value === previous)) select.value = previous;
  }

  function renderHistory() {
    const items = result.history.map(({ record, study, outcome, before, after }) => {
      const li = element("li");
      li.append(element("strong", `${study.title} · ${outcome.label}`),
        element("p", `${actionName(before)} → ${actionName(after)}`),
        element("p", `${record.document} · ${record.location} · ${days(record.days)}`, "iv-note"));
      const draft = measurementDraft(plan, record);
      if (draft) {
        const button = element("button", "実測JSONを保存", "demo-button");
        button.type = "button";
        button.addEventListener("click", () => download(draft, `${draft.estimate_id}-measurement.json`));
        li.append(element("p", `${draft.estimate_id}の実測 ${money(record.measurement.value)}`, "iv-note"), button);
      }
      return li;
    });
    byId("history").hidden = !items.length;
    byId("history-list").replaceChildren(...items);
  }

  function render() {
    result = analyze(plan);
    renderRecommendation();
    renderCandidates();
    renderStudy();
  }

  function renderLikelihoods(study, locked) {
    const headings = ["状態", ...study.outcomes.map(outcome => outcome.label)];
    const last = study.outcomes.length - 1;
    const rows = study.likelihoods.map((likelihood, state) => [
      plan.states[state].label,
      ...likelihood.map((value, outcome) => {
        if (outcome === last) {
          const remainder = element("span", percentLocale(value));
          remainder.dataset.remainder = state;
          return remainder;
        }
        const input = element("input");
        input.type = "number";
        input.min = 0;
        input.max = 100;
        input.step = "any";
        input.value = value === null ? "" : number.format(value * 100).replaceAll(",", "");
        input.dataset.state = state;
        input.dataset.outcome = outcome;
        input.setAttribute("aria-label", `${plan.states[state].label}で${study.outcomes[outcome].label}の確率（%）`);
        input.disabled = locked;
        return input;
      }),
    ]);
    table("likelihood-table", headings, rows, "状態ごとの調査結果の確率", "iv-probability-table", headings.map((_, index) => index).slice(1));
    if (!locked) {
      const cells = byId("likelihood-table").querySelectorAll("thead th");
      study.outcomes.forEach((outcome, index) => {
        const input = element("input");
        input.type = "text";
        input.value = outcome.label;
        input.dataset.outcomeLabel = index;
        input.setAttribute("aria-label", `結果${index + 1}の名前`);
        cells[index + 1].replaceChildren(input);
      });
    }
  }

  function fillStudy(newSelection = true) {
    const study = selectedStudy();
    if (!study) return;
    const locked = plan.observations.some(record => record.studyId === study.id);
    for (const field of studyFields) {
      field.value = study[field.dataset.studyField] ?? "";
      field.disabled = locked;
      field.setAttribute("aria-invalid", "false");
    }
    renderLikelihoods(study, locked);
    byId("add-outcome").disabled = locked;
    byId("remove-study").disabled = locked;
    if (newSelection) {
      byId("study-assumptions").open = !study.basis;
      byId("record-detail").open = false;
      byId("measurement-detail").open = false;
      byId("measurement-detail").hidden = !plan.source?.estimate;
      recordForm.reset();
      byId("observed-days").value = study.days ?? "";
      showError("record-error", null);
    }
  }

  function selectStudy(id) {
    if (id === selection) return;
    selection = id;
    fillStudy();
    render();
  }

  function openPlan(next) {
    plan = next;
    selection = analyze(plan).recommendation?.study.id ?? plan.studies[0]?.id ?? NOW;
    renderContext();
    fillStudy();
    render();
    renderStates();
    renderHistory();
    byId("plan-assumptions").open = result.current === null;
  }

  function openImport() {
    const choices = imported.map((item, index) => {
      const estimate = item.source?.estimate;
      return new Option(estimate ? `${estimate.id} ${estimate.statement}` : item.title, index);
    });
    measureSelect.replaceChildren(...choices);
    measureSelect.value = importIndex;
    byId("measure-picker").hidden = choices.length < 2;
    caseSelect.querySelector('[value="imported"]').hidden = false;
    caseSelect.value = "imported";
    openPlan(imported[importIndex]);
  }

  function download(data, filename) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
    const anchor = element("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function applyLikelihood(input, study) {
    const state = Number(input.dataset.state);
    const row = study.likelihoods[state];
    const value = numberInput(input);
    row[Number(input.dataset.outcome)] = value === null ? null : value / 100;
    const fixed = row.slice(0, -1);
    const mass = fixed.reduce((total, probability) => total + probability, 0);
    const valid = fixed.every(probability => probability !== null) && mass <= 1 + 1e-9;
    row[row.length - 1] = valid ? Math.max(0, 1 - mass) : null;
    byId("likelihood-table").querySelector(`[data-remainder="${state}"]`).textContent = percentLocale(row.at(-1));
  }

  byId("open-file").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const [file] = fileInput.files;
    if (!file) return;
    fileInput.value = "";
    const request = ++loadRequest;
    try {
      const data = JSON.parse(await file.text());
      if (request !== loadRequest) return;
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
    importIndex = Number(measureSelect.value);
    openPlan(imported[importIndex]);
  });
  byId("save-plan").addEventListener("click", () => download(plan, "investigation-plan.json"));
  byId("prior-basis").addEventListener("input", event => {
    plan.priorBasis = event.target.value;
    render();
  });
  byId("deadline").addEventListener("change", event => {
    const value = numberInput(event.target);
    if (!event.target.validity.valid) {
      event.target.reportValidity();
      return;
    }
    plan.deadlineDays = value;
    render();
  });
  byId("state-table").addEventListener("input", event => {
    const input = event.target;
    if (input.dataset.prior === undefined || plan.observations.length) return;
    const value = numberInput(input);
    plan.states[Number(input.dataset.prior)].probability = value === null ? null : value / 100;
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
    candidateButtons.get(NOW)?.focus();
  });
  recordForm.addEventListener("submit", event => {
    event.preventDefault();
    try {
      const data = new FormData(recordForm);
      const value = data.get("measurement");
      const measurement = value || data.get("author") || data.get("date")
        ? { value: value === "" ? null : Number(value), author: data.get("author").trim(), date: data.get("date") }
        : null;
      const record = { studyId: selection, outcomeId: data.get("outcome"), days: Number(data.get("days")),
        document: data.get("document").trim(), location: data.get("location").trim(), measurement };
      const next = recordObservation(plan, record);
      if (caseSelect.value === "imported") imported[importIndex] = next;
      else cases[caseSelect.value] = next;
      plan = next;
      render();
      selectStudy(result.recommendation?.study.id ?? NOW);
      renderStates();
      renderHistory();
      candidateButtons.get(selection)?.focus();
    } catch (error) {
      showError("record-error", error, { suffix: "" });
    }
  });

  openPlan(cases.infrastructure);
})();
