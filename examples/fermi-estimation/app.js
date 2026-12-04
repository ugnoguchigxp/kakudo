(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const fields = [["low", "下限"], ["base", "中心"], ["high", "上限"]];
  const summaryNumber = new Intl.NumberFormat("ja-JP", { maximumSignificantDigits: 2 });
  const detailNumber = new Intl.NumberFormat("ja-JP", { maximumSignificantDigits: 8 });
  const countNumber = new Intl.NumberFormat("ja-JP");
  let run;
  let selected = 0;
  let pending;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function message(id, value) {
    const element = byId(id);
    element.textContent = value;
    element.hidden = !value;
  }

  function format(value, detail = false) {
    if (detail && Number.isSafeInteger(value)) return countNumber.format(value);
    const magnitude = Math.abs(value);
    if (magnitude >= 1e12 || (magnitude > 0 && magnitude < 0.0001)) return value.toExponential(detail ? 6 : 1);
    return (detail ? detailNumber : summaryNumber).format(value);
  }

  function unitText(unit) {
    if (unit === "1") return "";
    const [top, ...denominators] = unit.split("/");
    const display = (term) => term.replaceAll("*", "・")
      .replace(/\^(\d+)/g, (match, digits) => [...digits].map((digit) => "⁰¹²³⁴⁵⁶⁷⁸⁹"[digit]).join(""));
    const denominator = denominators.map((term) => term.includes("*") && !term.startsWith("(")
      ? `(${display(term)})` : display(term));
    return [display(top), ...denominator].join("/");
  }

  function measure(value, unit, detail = false) {
    return [format(value, detail), unitText(unit)].filter(Boolean).join(" ");
  }

  function setHelp(open) {
    byId("connection-help").hidden = !open;
    byId("connection").setAttribute("aria-expanded", String(open));
  }

  async function checkConnection() {
    if (location.protocol === "file:") {
      setHelp(true);
      return;
    }
    try {
      const status = await fetch("/api/status", { signal: AbortSignal.timeout(3000) });
      if (!status.ok || !(await status.json()).connected) return;
      byId("connection").textContent = "ローカル接続";
      byId("connection").dataset.mode = "configured";
      byId("connection-info").textContent = "Codex SDKのLunaで推定計画を作成・検査し、計算に使う基礎統計を調べます。";
      byId("start-command").hidden = true;
      byId("open-local").hidden = true;
      setHelp(false);
    } catch {
      setHelp(true);
    }
  }

  async function request(path, body) {
    if (location.protocol === "file:") {
      setHelp(true);
      throw new Error("ローカルアプリを起動し、ブラウザから接続してください。");
    }
    let response;
    let result;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      result = await response.json();
    } catch {
      throw new Error("ローカルアプリに接続できませんでした。");
    }
    if (!response.ok) throw new Error(result.error || "リクエストに失敗しました。");
    return result;
  }

  function setPending(phase) {
    pending = phase;
    const estimating = phase === "plan";
    const estimate = byId("estimate");
    estimate.disabled = Boolean(phase);
    estimate.setAttribute("aria-busy", String(estimating));
    byId("estimate-label").textContent = estimating ? "推定中…" : "LLMで推定";
    byId("start-research").disabled = Boolean(phase);
    byId("question").readOnly = estimating;
  }

  function renderMethods() {
    const options = byId("method-options");
    options.hidden = run.plan.methods.length === 1;
    options.replaceChildren(...run.result.methods.map(({ name, value }, index) => {
      const button = node("button", null, "method-option");
      button.type = "button";
      button.setAttribute("aria-pressed", String(index === selected));
      button.append(node("span", name), node("strong", `約 ${measure(value, run.plan.unit)}`));
      button.addEventListener("click", () => {
        selected = index;
        [...options.children].forEach((item, i) => item.setAttribute("aria-pressed", String(i === index)));
        renderSelected();
      });
      return button;
    }));
  }

  function renderDistribution({ bins, p10, p50, p90 }) {
    const peak = Math.max(...bins.map(({ count }) => count));
    byId("histogram").replaceChildren(...bins.map(({ midpoint, count }) => {
      const bar = node("span", null, midpoint >= p10 && midpoint <= p90 ? "inside" : "");
      bar.style.setProperty("--height", `${100 * count / peak}%`);
      return bar;
    }));
    const quantiles = [["10%点", p10], ["中央値", p50], ["90%点", p90]];
    byId("quantiles").replaceChildren(...quantiles.map(([label, value]) => {
      const cell = node("div");
      cell.append(node("dt", label), node("dd", measure(value, run.plan.unit)));
      return cell;
    }));
  }

  function renderTrace(trace) {
    byId("trace").replaceChildren(...trace.map(({ label, value, unit, inputs, symbol }) => {
      const row = node("li");
      const body = node("div");
      const headline = node("div", null, "trace-line");
      const result = node("span", measure(value, unit, true), "trace-value");
      result.title = String(value);
      headline.append(node("span", label, "trace-label"), result);
      const operation = ` ${symbol} `;
      body.append(headline,
        node("p", inputs.map((input) => input.label).join(operation), "trace-equation"),
        node("p", inputs.map((input) => format(input.value, true)).join(operation), "trace-numbers"));
      row.append(body);
      return row;
    }));
  }

  function renderSensitivity(sensitivity) {
    const drivers = sensitivity.filter(({ span }) => span > 0).slice(0, 5);
    byId("no-sensitivity").hidden = drivers.length > 0;
    byId("sensitivity").replaceChildren(...drivers.map(({ label, atLow, atHigh, span }) => {
      const row = node("li");
      const line = node("div", null, "sensitivity-line");
      line.append(node("strong", label), node("span", `${format(atLow)} → ${measure(atHigh, run.plan.unit)}`));
      const bar = node("div", null, "bar");
      const fill = node("span");
      fill.style.setProperty("--width", `${100 * span / drivers[0].span}%`);
      bar.setAttribute("aria-hidden", "true");
      bar.append(fill);
      row.append(line, bar);
      return row;
    }));
  }

  function inputKey(methodIndex, id) {
    return `${methodIndex}/${id}`;
  }

  function sourceLink(observation) {
    const link = node("a", observation.source_title);
    link.href = observation.source_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function stringValues(assumption) {
    return Object.fromEntries(fields.map(([name]) => [name, String(assumption[name])]));
  }

  function renderAssumptions() {
    const assumptions = run.plan.methods[selected].assumptions;
    const initial = run.initialPlan.methods[selected].assumptions;
    const draft = run.drafts.get(selected);
    byId("assumption-count").textContent = `${assumptions.length}件`;
    byId("edit-status").textContent = draft ? "未反映の変更があります" : "";
    message("edit-error", "");
    byId("assumption-rows").replaceChildren(...assumptions.map((assumption, index) => {
      const { id, label, kind, unit, note } = assumption;
      const evidence = run.sources.get(inputKey(selected, id));
      const edited = fields.some(([name]) => assumption[name] !== initial[index][name]);
      const basis = evidence ? "統計を反映" : edited ? "編集済み" : { given: "与件", constant: "定数", assumed: "仮定" }[kind];
      const row = node("tr");
      const title = node("th");
      title.scope = "row";
      const description = node("p", evidence ? `${evidence.source_row}（${evidence.period}）` : note, "assumption-note");
      if (evidence) description.append(" ", sourceLink(evidence));
      title.append(label, node("span", basis, "basis"), description);
      row.append(title, node("td", unitText(unit) || "—"));
      for (const [name, caption] of fields) {
        const cell = node("td");
        const mobileLabel = node("span", caption, "mobile-field-label");
        mobileLabel.setAttribute("aria-hidden", "true");
        const input = node("input");
        input.type = "number";
        input.step = "any";
        input.inputMode = "decimal";
        input.value = draft?.[index][name] ?? assumption[name];
        input.setAttribute("aria-label", `${label} ${caption}`);
        input.addEventListener("input", () => {
          if (!run.drafts.has(selected)) run.drafts.set(selected, assumptions.map(stringValues));
          run.drafts.get(selected)[index][name] = input.value;
          byId("edit-status").textContent = "未反映の変更があります";
          message("edit-error", "");
        });
        cell.append(mobileLabel, input);
        row.append(cell);
      }
      return row;
    }));
  }

  function evidenceCounts(state, methodIndex) {
    const { assumptions } = state.plan.methods[methodIndex];
    const sourced = (item) => state.sources.has(inputKey(methodIndex, item.id));
    return {
      observed: assumptions.filter(sourced).length,
      missing: assumptions.filter((item) => item.lookup && !sourced(item)).length,
    };
  }

  function renderSelected() {
    const { value, trace, sensitivity, distribution } = run.result.methods[selected];
    const { unit } = run.plan;
    const { observed, missing } = evidenceCounts(run, selected);
    const evidence = [];
    if (observed) evidence.push(`出典付きの入力を${observed}件反映`);
    if (missing) evidence.push(`統計未反映の${missing}件は仮定で試算`);
    byId("results-title").textContent = missing ? "暫定試算" : "推定結果";
    message("evidence-summary", evidence.join(" · "));
    byId("method-description").textContent = run.plan.methods[selected].description;
    byId("estimate-value").textContent = format(value);
    byId("estimate-value").title = format(value, true);
    byId("estimate-unit").textContent = unitText(unit);
    byId("estimate-range").textContent = distribution.p10 === distribution.p90
      ? measure(distribution.p10, unit)
      : `${format(distribution.p10)} 〜 ${measure(distribution.p90, unit)}`;
    renderDistribution(distribution);
    renderTrace(trace);
    renderSensitivity(sensitivity);
    renderAssumptions();
  }

  function renderResearch() {
    const { targets } = run.result;
    byId("research").hidden = targets.length === 0;
    byId("open-research").hidden = targets.length === 0;
    byId("research-count").textContent = `${targets.length}項目`;
    byId("research-list").replaceChildren(...targets.map(({ target, inputs }, index) => {
      const row = node("li");
      const finding = run.findings?.[index];
      const period = finding?.target.period ?? target.period;
      row.append(node("h4", target.metric), node("p", [target.geography, period, unitText(target.unit)].filter(Boolean).join(" · "), "muted"));
      if (finding?.observation) {
        const observation = finding.observation;
        row.append(node("p", measure(observation.value, target.unit, true), "observation-value"),
          node("p", `${observation.geography} · ${observation.period}`, "muted"));
        const source = node("p", null, "source");
        source.append(sourceLink(observation), node("span", observation.source_row, "muted"));
        row.append(source);
        const applied = inputs.every(({ methodIndex, assumptionId }) => run.sources.get(inputKey(methodIndex, assumptionId)) === observation);
        const apply = node("button", applied ? "反映済み" : "この値を反映", "secondary");
        apply.type = "button";
        apply.disabled = applied;
        apply.addEventListener("click", () => applyObservation(inputs, observation));
        row.append(apply);
      }
      if (finding?.note) row.append(node("p", finding.note, "muted"));
      if (finding?.queries.length) {
        const queries = node("details", null, "queries");
        queries.append(node("summary", "検索の記録"));
        const list = node("ul");
        list.append(...finding.queries.map((query) => node("li", query)));
        queries.append(list);
        row.append(queries);
      }
      return row;
    }));
  }

  function updatePlan(plan) {
    const result = fermiEngine.evaluate(plan);
    run.plan = plan;
    run.result = result;
  }

  function redraw() {
    renderMethods();
    renderSelected();
    renderResearch();
  }

  function adoptObservation(state, inputs, observation) {
    state.plan = fermiEngine.withObservedValue(state.plan, inputs, observation.value);
    for (const { methodIndex, assumptionId } of inputs) {
      state.sources.set(inputKey(methodIndex, assumptionId), observation);
      const draft = state.drafts.get(methodIndex);
      if (draft) {
        const assumptions = state.plan.methods[methodIndex].assumptions;
        const index = assumptions.findIndex(({ id }) => id === assumptionId);
        draft[index] = stringValues(assumptions[index]);
      }
    }
  }

  function applyObservation(inputs, observation) {
    message("research-error", "");
    try {
      adoptObservation(run, inputs, observation);
      run.result = fermiEngine.evaluate(run.plan);
      redraw();
      byId("research-status").textContent = "統計を反映し、再計算しました。";
    } catch (error) {
      message("research-error", error.message);
    }
  }

  async function prepareRun(question, unavailable) {
    const { plan, model, approval } = await request("/api/plan", { question, unavailable });
    if (!approval) throw new Error("計画の検査を使うには、ローカルサーバーを更新後のコードで起動してください。");
    const next = { question, model, approval, plan, initialPlan: plan, drafts: new Map(), sources: new Map(), researchErrors: [] };
    const targets = fermiEngine.researchTargets(plan);
    if (!targets.length) return next;

    message("query-status", `検査した計画の入力統計を${targets.length}項目調べています。`);
    try {
      const { findings } = await request("/api/research", { plan, approval });
      next.findings = findings;
      for (const { target, inputs, observation } of findings) {
        if (!observation) continue;
        try {
          adoptObservation(next, inputs, observation);
        } catch (error) {
          next.researchErrors.push(`「${target.metric}」を反映できませんでした。${error.message}`);
        }
      }
    } catch (error) {
      next.researchErrors.push(error.message);
    }
    return next;
  }

  async function estimateQuestion(question) {
    const first = await prepareRun(question);
    const unavailable = (first.findings ?? []).filter(({ observation, queries, inputs }) => !observation && queries.length > 0
      && inputs.some(({ methodIndex }) => methodIndex === 0)).map(({ target, note }) => ({ target, note }));
    if (!unavailable.length) return first;

    message("query-status", "見つからなかった統計を別の基礎量に分解し、計画を見直しています。");
    try {
      const revised = await prepareRun(question, unavailable);
      const prior = evidenceCounts(first, 0);
      const latest = evidenceCounts(revised, 0);
      if (latest.observed > prior.observed && latest.missing <= prior.missing) {
        revised.previousFindings = first.findings;
        return revised;
      }
    } catch (error) {
      first.researchErrors.push(`別の統計を使う計画を作成できませんでした。${error.message}`);
    }
    return first;
  }

  byId("question-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending) return;
    const question = byId("question").value.trim();
    message("query-error", "");
    if (!question) {
      message("query-error", "推定したい問いを入力してください。");
      return;
    }
    setPending("plan");
    message("query-status", "Lunaが問いを分解し、推定計画を検査しています。");
    try {
      const next = await estimateQuestion(question);
      const { plan, model, researchErrors } = next;
      const result = fermiEngine.evaluate(plan);
      run = { ...next, result };
      selected = 0;
      byId("empty").hidden = true;
      byId("workspace").hidden = false;
      byId("research").open = false;
      byId("assumptions").open = false;
      byId("provenance").textContent = model;
      byId("result-question").textContent = question;
      byId("scope").textContent = plan.scope;
      byId("trial-count").textContent = `${countNumber.format(result.simulation.count)}回の試算`;
      byId("checks-card").hidden = plan.checks.length === 0;
      byId("checks").replaceChildren(...plan.checks.map((check) => node("li", check)));
      byId("research-status").textContent = "";
      message("research-error", researchErrors.join(" "));
      redraw();
      byId("results-title").focus({ preventScroll: true });
    } catch (error) {
      message("query-error", error.message);
    } finally {
      message("query-status", "");
      setPending();
    }
  });

  byId("start-research").addEventListener("click", async () => {
    if (pending) return;
    setPending("research");
    message("research-error", "");
    byId("research-status").textContent = "Lunaが入力項目の公開資料を調べています。";
    try {
      const { findings } = await request("/api/research", { plan: run.initialPlan, approval: run.approval });
      run.findings = findings;
      renderResearch();
      const count = findings.filter(({ observation }) => observation).length;
      byId("research-status").textContent = `${findings.length}項目のうち${count}項目で、出典付きの候補が見つかりました。`;
    } catch (error) {
      message("research-error", error.message);
      byId("research-status").textContent = "";
    } finally {
      setPending();
    }
  });

  byId("assumption-form").addEventListener("submit", (event) => {
    event.preventDefault();
    message("edit-error", "");
    const draft = run.drafts.get(selected);
    if (!draft) return;
    try {
      const plan = structuredClone(run.plan);
      const changed = [];
      for (const [index, assumption] of plan.methods[selected].assumptions.entries()) {
        for (const [name, caption] of fields) {
          if (!draft[index][name].trim()) throw new Error(`「${assumption.label}」の${caption}を入力してください。`);
          const value = Number(draft[index][name]);
          if (value !== assumption[name]) changed.push(assumption.id);
          assumption[name] = value;
        }
      }
      updatePlan(plan);
      for (const id of changed) run.sources.delete(inputKey(selected, id));
      run.drafts.delete(selected);
      redraw();
      byId("edit-status").textContent = "変更を反映し、再計算しました。";
    } catch (error) {
      message("edit-error", error.message);
    }
  });

  byId("reset").addEventListener("click", () => {
    const plan = structuredClone(run.plan);
    const assumptions = run.initialPlan.methods[selected].assumptions;
    plan.methods[selected].assumptions = structuredClone(assumptions);
    updatePlan(plan);
    for (const { id } of assumptions) run.sources.delete(inputKey(selected, id));
    run.drafts.delete(selected);
    redraw();
    byId("edit-status").textContent = "この方法の仮定を初期値に戻しました。";
  });

  byId("download").addEventListener("click", () => {
    const { question, model, plan, result, initialPlan, findings, previousFindings } = run;
    const report = { question, model, initialPlan, plan, result, findings, previousFindings, appliedSources: Object.fromEntries(run.sources) };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = node("a");
    link.href = url;
    link.download = "kakudo-fermi-estimate.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  for (const id of ["research", "assumptions"]) {
    byId(`open-${id}`).addEventListener("click", () => {
      byId(id).open = true;
      byId(`${id}-summary`).focus();
      byId(id).scrollIntoView({ block: "start" });
    });
  }

  byId("connection").addEventListener("click", () => setHelp(byId("connection-help").hidden));
  checkConnection();
})();
