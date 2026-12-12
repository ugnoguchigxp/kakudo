(() => {
  "use strict";

  const { el } = globalThis.KakudoDom;
  const schema = "kakudo.decision-benefit.v1";
  const conditions = [["low", "少なめ"], ["typical", "標準"], ["high", "多め"]];
  const decimal = value => typeof value === "string" && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) &&
    Number.isFinite(Number(value));
  const text = value => typeof value === "string" && value.trim().length > 0;
  const amount = new Intl.NumberFormat("ja", { maximumFractionDigits: 12 });
  const ratio = new Intl.NumberFormat("ja", { style: "percent", maximumFractionDigits: 1 });
  const caption = ["基準案", "選択案", "案の費用差", "追加調査費", "分析費", "差引効果"];
  const fields = ["baseline_cost", "selected_cost", "plan_saving", "investigation", "analysis", "net"];
  const financeKinds = { implementation: "実装", confirmation: "確認", rework: "手戻り" };

  function chart(row, unit) {
    const points = [
      { from: 0, to: Number(row.baseline_cost), value: row.baseline_cost, label: "基準案の費用" },
      { from: Number(row.baseline_cost), to: Number(row.selected_cost), value: row.plan_saving, label: "案を変えた効果", saving: true },
      { from: Number(row.selected_cost), to: Number(row.selected_cost) + Number(row.investigation), value: row.investigation, label: "追加調査費" },
      { from: Number(row.selected_cost) + Number(row.investigation),
        to: Number(row.selected_cost) + Number(row.investigation) + Number(row.analysis), value: row.analysis, label: "分析費" },
      { from: 0, to: Number(row.net), value: row.net, label: "差引効果", saving: true },
    ];
    const min = Math.min(0, ...points.flatMap(item => [item.from, item.to]));
    const max = Math.max(0, ...points.flatMap(item => [item.from, item.to]));
    const width = max - min || 1;
    const plot = points.map(({ from, to, value, label, saving }) => {
      const bar = el("span", { className: saving && Number(value) > 0 ? "iv-benefit-positive"
        : saving && Number(value) < 0 ? "iv-benefit-negative" : "iv-benefit-cost" });
      bar.style.insetInlineStart = (Math.min(from, to) - min) / width * 100 + "%";
      bar.style.inlineSize = Math.abs(to - from) / width * 100 + "%";
      return el("li", { children: [el("span", { text: label }),
        el("span", { className: "iv-benefit-track", children: [bar] }),
        el("b", { text: amount.format(value) + " " + unit })] });
    });
    return el("div", { children: [
      el("h3", { text: "標準の見積もりで比べる" }),
      el("ol", { className: "iv-benefit-chart", children: plot }),
    ] });
  }

  function scenarioTable(scenarios) {
    const table = el("table", { children: [
      el("thead", { children: [el("tr", { children: ["条件", ...caption, "追加費用に対する比率"]
        .map(text => el("th", { text, attrs: { scope: "col" } })) })] }),
      el("tbody", { children: conditions.map(([key, label]) => {
        const row = scenarios[key];
        return el("tr", { children: [
          el("th", { text: label, attrs: { scope: "row" } }),
          ...fields.map(field => el("td", { text: amount.format(row[field]) })),
          el("td", { text: row.return_ratio === null ? "算定対象外" : ratio.format(row.return_ratio) }),
        ] });
      }) }),
    ] });
    return el("div", { className: "iv-benefit-table table-scroll", attrs: { tabindex: "0", role: "region",
      "aria-label": "条件ごとの費用と差引効果" }, children: [table] });
  }

  function evidence(report) {
    const { assumptions, baseline_items: baseline, selected_items: selected } = report;
    const lines = [
      ...[["基準案", baseline], ["選択案", selected]].flatMap(([label, items]) => items.map(item =>
        `${label} · ${financeKinds[item.category]} · ${item.ledger_id} · ${item.statement}（標準 ${item.values.typical ?? "未記録"} ${item.unit}）`)),
      ...assumptions.extra_costs.map(item =>
        `${item.category === "analysis" ? "分析費" : "追加調査費"} · ${item.id} · ${item.evidence}（${item.amount} ${item.unit}）`),
      ...assumptions.conversions.map(item => `換算 · 1 ${item.from_unit} を ${item.rate} ${assumptions.unit} として計算 · ${item.evidence}`),
    ];
    return el("details", { children: [
      el("summary", { text: "費用の根拠と換算" }),
      el("ul", { children: lines.map(text => el("li", { text })) }),
    ] });
  }

  function render(report, panel) {
    const { assumptions, scenarios } = report;
    const calculated = report.status === "calculated";
    const costLines = list => Array.isArray(list) && list.every(item => item &&
      Object.hasOwn(financeKinds, item.category) && text(item.ledger_id) && text(item.statement) && text(item.unit) &&
      item.values && (item.values.typical === undefined || decimal(item.values.typical)));
    if (report.schema_version !== schema || !assumptions ||
        ![assumptions.unit, assumptions.scope, assumptions.period, assumptions.baseline?.label,
          assumptions.baseline?.reason, assumptions.baseline?.recorded_on, assumptions.selected?.label].every(text) ||
        !["before_comparison", "assumed"].includes(assumptions.baseline.timing) ||
        !["estimate", "estimate_with_measurements"].includes(report.basis) ||
        !Array.isArray(assumptions.extra_costs) || !assumptions.extra_costs.every(item => item &&
          ["analysis", "investigation"].includes(item.category) && text(item.id) && text(item.evidence) &&
          decimal(item.amount) && text(item.unit)) ||
        !Array.isArray(assumptions.conversions) || !assumptions.conversions.every(item => item &&
          text(item.from_unit) && decimal(item.rate) && text(item.evidence)) ||
        !costLines(report.baseline_items) || !costLines(report.selected_items) ||
        (calculated && !conditions.every(([key]) => fields.every(field => decimal(scenarios?.[key]?.[field])) &&
          (scenarios[key].return_ratio === null || decimal(scenarios[key].return_ratio)))) ||
        (!calculated && (report.status !== "unavailable" || !Array.isArray(report.reasons) || !report.reasons.length ||
          !report.reasons.every(text)))) {
      throw new TypeError("kakudo benefit で出力した費用対効果の JSON を選んでください。");
    }
    const baselineKind = assumptions.baseline.timing === "before_comparison" ? "比較前の記録" : "仮定による比較";
    const basis = report.basis === "estimate_with_measurements" ? "実測を含む試算" : "見込み";
    const facts = [
      el("p", { text: `${basis} · ${assumptions.period} · ${assumptions.unit}` }),
      el("p", { text: assumptions.scope }),
      el("p", { text: `基準案　${assumptions.baseline.label}（${baselineKind}、${assumptions.baseline.recorded_on}）` }),
      el("p", { text: assumptions.baseline.reason }),
      el("p", { text: `選択案　${assumptions.selected.label}` }),
    ];
    if (calculated) facts.push(chart(scenarios.typical, assumptions.unit), scenarioTable(scenarios));
    else {
      facts.push(el("h3", { text: "算定保留" }), el("ul", { children: report.reasons.map(text => el("li", { text })) }));
      const difference = report.plan_difference_in_original_unit;
      if (text(difference?.unit) && conditions.every(([key]) => decimal(difference.scenarios?.[key]))) {
        facts.push(el("p", { text: "元の単位での案の費用差　" + conditions.map(([key, label]) =>
          `${label} ${amount.format(difference.scenarios[key])} ${difference.unit}`).join(" / ") }));
      }
    }
    facts.push(evidence(report));
    panel.querySelector(".iv-benefit-content").replaceChildren(...facts);
    panel.hidden = false;
    panel.querySelector("h2").focus();
  }

  globalThis.KakudoBenefitView = { schema, render };
})();
