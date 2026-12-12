(() => {
  "use strict";

  const { el } = globalThis.KakudoDom;
  const { byId, percentLocale, showError } = globalThis.KakudoFormat;
  const { renderMetrics } = globalThis.KakudoTable;
  const { createPolicyView } = globalThis.KakudoPolicyView;
  const { recordDecision, recordObservation, measurementValue } = globalThis.Kakudo.informationValue.plan;

  function createPathView({ money, days, onCommit, onConditions }) {
    const graph = byId("path-graph");
    const heading = byId("path-heading");
    const action = byId("path-action");
    const form = byId("record-form");
    const options = byId("outcome-options");
    const duration = byId("observed-days");
    const measurementDetail = byId("measurement-detail");
    let plan, analysis, requestedStudy, formStudy, outcomeSignature;

    function label(node) {
      if (node.kind === "study") return node.study.title;
      if (node.kind === "uncertain") return "推奨未確定";
      return plan.actions[node.action].label;
    }
    const policyView = createPolicyView({ label, money });
    const focus = () => heading.focus();

    function text(id, value) {
      const element = byId(id);
      if (element.textContent !== value) element.textContent = value;
      element.hidden = !value;
    }

    function stats(id, entries) {
      const list = byId(id);
      renderMetrics(list, entries);
      list.hidden = !entries.length;
    }

    function enterStudy(id) {
      requestedStudy = id;
      render(plan, analysis);
      focus();
    }

    function card(node, state) {
      const attrs = { "data-state": state };
      if (state === "current" || state === "decided") attrs["aria-current"] = "step";
      const uncertain = node?.kind === "uncertain";
      if (uncertain && state !== "closed") attrs["data-state"] = "uncertain";
      const title = el("strong", { text: node ? label(node) : "確率 0%" });
      const contents = [title];
      if (state === "current" && node.kind === "study" && formStudy === node.study.id) {
        const button = el("button", {
          text: "結果を入力", className: "demo-button iv-enter",
          attrs: { type: "button", "aria-controls": "record-form" },
        });
        button.addEventListener("click", () => (options.querySelector("input:checked") ?? options.querySelector("input:enabled"))?.focus());
        contents.push(button);
      } else {
        const status = {
          recorded: "✓ 記録済み", current: "次の一手", decided: "✓ 決定済み",
        }[state];
        if (status && !uncertain) contents.push(el("span", { className: "iv-node-status", text: status }));
        if (node?.kind === "study" && ["preview", "forecast"].includes(state)) {
          contents.push(el("span", { className: "iv-node-meta", text: `${money(node.study.cost)}・${days(node.study.days)}` }));
        }
      }
      return el("div", { className: "iv-node", attrs, children: contents });
    }

    function tree(node, state, draft) {
      const root = el("div", { className: "iv-route" });
      const recorded = state === "current" && node?.record;
      root.append(card(node, recorded ? "recorded" : state));
      if (state !== "current" || node?.kind !== "study") return root;

      const branches = el("ul", { className: "iv-branches" });
      for (const { outcome, next, probability } of node.branches) {
        let edge = next ? "forecast" : "closed";
        let child = edge;
        if (recorded) {
          const active = recorded.outcomeId === outcome.id;
          edge = active ? "recorded" : "closed";
          child = active ? (next.kind === "decision" && plan.decision ? "decided" : "current") : "closed";
        } else if (draft === outcome.id) {
          edge = child = "preview";
        }
        branches.append(el("li", { className: "iv-branch", attrs: { "data-state": edge }, children: [
          el("div", { className: "iv-connector", children: el("span", {
            text: outcome.label, children: !recorded
              ? el("small", { text: percentLocale(probability) })
              : (edge === "closed" && next ? el("span", { className: "iv-visually-hidden", text: "（見送り）" }) : undefined),
          }) }),
          tree(next, child, draft),
        ] }));
      }
      root.append(branches);
      return root;
    }

    function renderGraph(next = analysis.policy, draft = "") {
      graph.hidden = !next;
      if (!next) {
        graph.replaceChildren();
        return;
      }
      const root = analysis.route(next);
      graph.dataset.stage = analysis.history.length >= 3 ? "history" : (root.record ? "observed" : "initial");
      const state = plan.decision && !root.record ? "decided" : "current";
      graph.replaceChildren(el("div", { className: "iv-tree", children: tree(root, state, draft) }));
    }

    function renderPreview() {
      const checked = options.querySelector("input:checked");
      const validDays = duration.validity.valid && Number.isFinite(duration.valueAsNumber);
      const route = analysis.forecast(formStudy, validDays ? duration.valueAsNumber : undefined, Boolean(checked));
      const branch = route?.branches.find(item => item.outcome.id === checked?.value);
      const next = branch?.next;
      renderGraph(route ?? analysis.policy, validDays && next ? branch.outcome.id : "");

      const preview = byId("preview-content");
      if (!validDays || !next) {
        preview.textContent = validDays ? "判定を選ぶと、次の一手を確認できます。" : "実際にかかった日数を入力してください。";
        return;
      }

      let title = label(next);
      if (next.kind === "study") title += "に進む";
      if (next.kind === "decision") title += "で決定";
      const alternatives = route.branches.filter(item => item !== branch && item.next?.kind === "study");
      const skipped = alternatives.length === 1 && next.kind === "decision" ? alternatives[0].next.study : null;
      preview.replaceChildren(
        el("div", { children: [el("span", { text: "いま" }), el("span", { text: `${route.study.title}の結果待ち` })] }),
        el("div", { children: [
          el("span", { text: "反映後" }),
          el("div", { children: [
            el("strong", { text: title }),
            ...(skipped ? [el("p", { text: `${skipped.title}を見送り · ${money(skipped.cost)}・${days(skipped.days)}` })] : []),
          ] }),
        ] }),
      );
    }

    function renderForm(route) {
      const { study, branches } = route;
      if (formStudy !== study.id) {
        form.reset();
        duration.value = study.days;
        measurementDetail.open = false;
        showError("record-error", null);
        outcomeSignature = null;
      }
      const signature = JSON.stringify(branches.map(({ outcome, next }) => [outcome.id, outcome.label, Boolean(next)]));
      if (outcomeSignature !== signature) {
        const chosen = formStudy === study.id ? options.querySelector("input:checked")?.value : null;
        options.replaceChildren(...branches.map(({ outcome, next }) => {
          const radio = el("input", { attrs: { type: "radio", name: "outcome", value: outcome.id, required: "" } });
          radio.disabled = !next;
          radio.checked = Boolean(next) && chosen === outcome.id;
          return el("label", { children: [radio, el("span", { text: outcome.label })] });
        }));
        outcomeSignature = signature;
      }
      formStudy = study.id;
      form.hidden = false;
      action.hidden = true;
      measurementDetail.hidden = !plan.source?.estimate;
      text("path-status", "");
      text("path-kicker", "");
      text("path-heading", "調査結果を入力");
      text("path-description", study.title);
      stats("path-overview", []);
      byId("path-evidence").hidden = true;
      renderPreview();
    }

    function renderSummary() {
      const { policy, history } = analysis;
      const latest = history.at(-1);
      const finalized = Boolean(plan.decision);
      formStudy = null;
      form.hidden = true;
      renderGraph();
      text("path-status", finalized ? `${label(policy)}で決定しました` : (latest ? `${latest.outcome.label}を記録しました` : ""));
      text("path-kicker", policy && policy.kind !== "uncertain" && !finalized ? "次の一手" : "");
      text("path-heading", policy ? label(policy) : "判断の前提を入力");
      let description = "各状態の確率と根拠、案ごとの費用を入力すると、今決める場合と調査に進む場合を比較できます。";
      let caption = "比較条件を開く";
      let entries = [];
      if (policy?.kind === "study") {
        const { study } = policy;
        description = study.purpose || "調査結果を記録すると、次の一手が更新されます。";
        caption = `${study.title}に進む`;
        entries = [["調査費", money(study.cost)], ["所要日数", days(study.days)]];
      }
      if (policy?.kind === "decision") {
        description = finalized
          ? "調査の記録と決定は「計画を保存」からJSONで保存できます。"
          : "現在の情報では、この案の期待費用が最も低くなります。";
        caption = `${label(policy)}で決定`;
        entries = [["期待費用", money(policy.total)]];
      }
      if (policy?.kind === "uncertain") {
        description = "未探索の経路に、期待費用を下げられる可能性が残っています。";
        entries = [["期待費用の下限", money(policy.lowerBound)], ["期待費用の上限", money(policy.total)]];
      }
      if (policy && !finalized && analysis.studies.some(row => row.status === "pending")) {
        description += " 入力済みの調査候補で比較しています。";
      }
      text("path-description", description);
      stats("path-overview", entries);
      byId("path-evidence").hidden = !latest;
      byId("path-history").hidden = history.length < 2;
      if (latest) text("path-source", `${latest.record.document} ${latest.record.location}`);
      action.replaceChildren(caption);
      action.hidden = finalized;
    }

    function render(nextPlan, nextAnalysis) {
      plan = nextPlan;
      analysis = nextAnalysis;
      const { current, policy, remainingBudget, remainingDays, history } = analysis;
      const entries = [];
      if (policy?.kind === "study") entries.push([history.length ? "ここからの期待純便益" : "期待純便益", money(current.currentCost - policy.total)]);
      if (remainingBudget !== null) {
        const budgetLabel = remainingBudget < 0 ? "調査予算の超過" : (history.length ? "調査予算の残り" : "調査予算");
        entries.push([budgetLabel, money(Math.abs(remainingBudget))]);
      }
      if (remainingDays !== null) entries.push([remainingDays < 0 ? "判断期限の超過" : "判断まで", days(Math.abs(remainingDays))]);
      stats("path-metrics", entries);
      policyView.render(analysis.planning);

      const studyId = requestedStudy ?? (!history.length ? policy?.study?.id : null);
      const route = !plan.decision && studyId ? analysis.forecast(studyId) : null;
      if (route) renderForm(route);
      else renderSummary();
    }

    form.addEventListener("input", event => {
      if (event.target.name === "outcome" || event.target === duration) renderPreview();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      try {
        const data = new FormData(form);
        const value = data.get("measurement");
        const measurement = value || data.get("author") || data.get("date")
          ? { value: measurementValue(value), author: data.get("author").trim(), date: data.get("date") }
          : null;
        onCommit(recordObservation(plan, {
          studyId: formStudy, outcomeId: data.get("outcome"), days: duration.valueAsNumber,
          document: data.get("document").trim(), location: data.get("location").trim(), measurement,
        }));
      } catch (error) {
        showError("record-error", error, { suffix: "" });
      }
    });
    action.addEventListener("click", () => {
      const { policy } = analysis;
      if (!policy || policy.kind === "uncertain") onConditions();
      else if (policy.kind === "study") enterStudy(policy.study.id);
      else {
        try {
          onCommit(recordDecision(plan));
        } catch (error) {
          showError("decision-error", error, { suffix: "" });
        }
      }
    });

    function reset() {
      requestedStudy = formStudy = null;
      showError("decision-error", null);
    }

    return { render, enterStudy, reset, focus };
  }

  globalThis.KakudoInvestigationPathView = { createPathView };
})();
