(() => {
  "use strict";

  const planning = globalThis.qualityPlanning;
  const charts = globalThis.qualityCharts;
  const { get, set, quantity, expected, yen, pct, pp, node, row, options } = globalThis.qualityView;

  const planLabels = { cost: "総費用を最小化", balance: "中間の費用上限で品質を優先",
    quality: "期待不良数を最小化", transfer: "移管数量を最小化", gain: "投資で減る期待不良数を最大化" };

  function rangeLabel(range, total) {
    if (!range) return "該当なし";
    const shares = range.map((value) => pct(value / total, 1));
    return range[0] === range[1] ? `${shares[0]}（${quantity(range[0])}個）`
      : `${shares.join("〜")}（${range.map(quantity).join("〜")}個）`;
  }

  function rangesLabel(ranges, total) {
    return ranges?.length ? ranges.map((range) => rangeLabel(range, total)).join("、") : "該当なし";
  }

  const utilization = ({ utilization: load, multiplier }) =>
    `${pct(load, 1)}（${multiplier.toFixed(3)}倍）`;

  function status(result, name) {
    if (result.feasible) return "目標内・制約内";
    if (result.operational) return "品質目標を超過";
    const labels = result.errors.map(({ kind, id }) => {
      if (kind === "capacity") return `${name("factory", id)}の能力超過`;
      if (kind === "transfer") return "発地の移管上限を超過";
      if (kind === "budget") return "投資予算を超過";
      if (kind === "ineligible" || kind === "route") return "対象製品を製造できない";
      if (kind === "demand") return "需要を満たせない";
      return "設定の不整合";
    });
    return [...new Set(labels)].join("、");
  }

  function changeLabel(difference, format, precision = 0) {
    if (Math.abs(difference) <= precision) return "同水準";
    return `${format(Math.abs(difference))}${difference > 0 ? "増" : "減"}`;
  }

  const defects = (value) => `${expected(value)}個`;

  function renderActions(alternatives, name) {
    get("action-rows").replaceChildren(...alternatives.map(({ id, label, result }) => {
      const input = node("input");
      input.type = "radio";
      input.name = "action-candidate";
      input.value = id;
      input.disabled = !result.feasible;
      const caption = node("label", input, "action-choice");
      caption.append(node("span", label));
      const state = node("small", result.feasible ? "実行可" : status(result, name),
        result.feasible ? "cell-sub" : "cell-sub positive");
      state.id = `action-${id}-status`;
      input.setAttribute("aria-describedby", state.id);
      const title = node("div", caption);
      title.append(state);
      return row([title, yen(result.cost), pct(result.rate, 3), defects(result.expected)]);
    }));

    const feasible = alternatives.filter(({ result }) => result.feasible);
    if (!feasible.length) {
      set("plan-recommendation", "品質目標と実行条件を両方満たす案がありません。移管量や改善率を調整してください。");
      return;
    }
    const cheapest = feasible.reduce((best, plan) => plan.result.cost < best.result.cost ? plan : best);
    const fewest = feasible.reduce((best, plan) => plan.result.expected < best.result.expected ? plan : best);
    const difference = fewest.result.cost - cheapest.result.cost;
    const avoided = cheapest.result.expected - fewest.result.expected;
    const cost = difference ? `月${yen(difference)}の追加で` : "同じ月間総費用で";
    const quality = fewest.id !== cheapest.id ? ` 品質優先の「${fewest.label}」は、${cost}期待不良を月${defects(avoided)}減らせます。` : "";
    set("plan-recommendation", `実行できる最安案は「${cheapest.label}」です。${quality}`);
  }

  function renderActionChoice(alternatives, id) {
    const choice = alternatives.find((item) => item.id === id && item.result.feasible);
    for (const input of get("action-rows").querySelectorAll("input")) input.checked = input.value === choice?.id;
    get("chosen-costs").hidden = !choice;
    if (!choice) {
      const prompt = alternatives.some(({ result }) => result.feasible) ? "施策を選ぶと、現行配分との差と費用の内訳が表示されます。" : "";
      set("chosen-action", id ? `選んだ施策が条件外になりました。${prompt}` : prompt);
      return null;
    }
    const current = alternatives[0].result;
    const { label, result } = choice;
    const cost = changeLabel(result.cost - current.cost, yen);
    const quality = changeLabel(result.expected - current.expected, defects, .05);
    set("chosen-action", `検討候補は「${label}」。現行配分に対し、月間総費用は${cost}、期待不良数は${quality}です。`);
    set("chosen-costs", `月間費用の内訳　製造 ${yen(result.manufacture)}、移管 ${yen(result.transfer)}、改善投資 ${yen(result.investment)}`);
    return choice.id;
  }

  function renderTransferGuidance(boundary, outcome, transfer) {
    const choices = [];
    if (boundary?.goal.length) {
      // Match the slider's integer percentages and the model's rounding to whole units.
      for (let share = 0; share <= 100; share += 1) {
        const units = Math.floor(boundary.fromUnits * share / 100);
        if (boundary.goal.some(([min, max]) => units >= min && units <= max)) choices.push(share);
      }
    }
    const fit = get("fit-transfer");
    fit.hidden = outcome.feasible || !choices.length;
    if (!choices.length) {
      set("transfer-guidance", "現在の需要と改善率で、品質目標と実行条件を同時に満たす移管割合はありません。");
      return;
    }
    const intervals = [];
    for (const share of choices) {
      const last = intervals.at(-1);
      if (last?.[1] === share - 1) last[1] = share;
      else intervals.push([share, share]);
    }
    const label = intervals.map(([first, last]) => first === last ? `${first}%` : `${first}〜${last}%`).join("、");
    const maxUnits = Math.floor(boundary.fromUnits * choices.at(-1) / 100);
    set("transfer-guidance", `品質目標と実行条件を満たす設定は ${label}（最大${quantity(maxUnits)}個）です。`);
    if (!fit.hidden) fit.dataset.share = choices.reduce((best, share) =>
      Math.abs(share - transfer) < Math.abs(best - transfer) ? share : best);
  }

  function renderSimulation(base, plan, controls, name) {
    const { source, destination, product, transfer, improvement } = controls;
    const initial = planning.evaluate(base);
    const outcome = planning.action(plan, controls);
    const beforeTransfer = planning.action(plan, { ...controls, transfer: 0, improvement: 0 });
    set("forecast-rate", pct(outcome.rate, 3));
    set("transfer-output", `${transfer}%`);
    set("improvement-output", `${improvement}%`);
    set("demand-output", pp((plan.precision - base.precision) / base.total, 1));
    get("demand-change").setAttribute("aria-valuetext", `精密製品の需要比 ${pct(plan.precision / plan.total, 1)}`);
    const outcomeStatus = status(outcome, name);
    get("action-result").dataset.ok = String(outcome.feasible);
    set("action-outcome", `${quantity(outcome.moved)}個を移管。${outcomeStatus}。`);

    const boundary = planning.transferBoundary(plan, source, destination, product, improvement, initial.rate);
    renderTransferGuidance(boundary, outcome, transfer);
    set("boundary-summary", boundary ? `網掛けは移管上限・能力・予算内です。${plan.riskMode === "utilization" ? "稼働率の帯をまたぐと、不良率の補正倍率が変わります。" : ""}`
      : "移管元に対象製品の生産がありません。");
    const target = plan.assumptions.target / 100;
    charts.sensitivity(get("transfer-chart"), { series: boundary?.series,
      references: [{ name: "元の計画", value: initial.rate }, { name: "品質目標", value: target }],
      ranges: boundary?.operational ? [boundary.operational.map((amount) => amount / boundary.fromUnits)] : [],
      selected: boundary ? [outcome.moved / boundary.fromUnits, outcome.rate] : null });
    const need = planning.requiredQuality(plan, controls);
    const required = !need.possible ? "移管先の不良がゼロでも、他工場の不良だけで品質目標を超えます。"
      : !need.destUnits ? "移管先に対象となる生産がないため、改善率を算定できません。"
        : need.reduction === null || need.reduction <= 0 ? `この移管量では追加改善なしで品質目標内です。移管先の平均不良率上限は ${pct(need.maxRate, 3)}。`
          : `この移管量で目標に達するには、${name("factory", destination)}全体の不良率を ${pct(need.maxRate, 3)}以下にする必要があります（相対 ${pct(need.reduction, 1)}低減）。`;
    set("quality-needed", required);

    const alternatives = [
      { id: "current", label: "現行配分", result: beforeTransfer },
      { id: "transfer", label: "移管のみ", result: planning.action(plan, { ...controls, improvement: 0 }) },
      { id: "improvement", label: "品質改善のみ", result: planning.action(plan, { ...controls, transfer: 0 }) },
      { id: "combined", label: "移管と品質改善", result: outcome },
    ];
    set("action-basis", `精密製品の需要比 ${pct(plan.precision / plan.total, 1)}。移管案は${name("product", product)} ${quantity(outcome.moved)}個を${name("factory", source)}から${name("factory", destination)}へ、改善案は${name("factory", destination)}全体の不良リスクを${improvement}%低減する設定です。`);
    renderActions(alternatives, name);
    const bands = globalThis.qualityData.utilizationBands.map(({ start, factor }) => `${start}%以上 ${factor.toFixed(2)}倍`).join("、");
    set("risk-basis", plan.riskMode === "utilization"
      ? `稼働率は全製品の割当数を月産能力で割った値です。帯ごとの係数（${bands}）を基準月の帯の係数で割り、工場内の全製品に適用します。`
      : "固定率を選択中です。工場・製品ごとの基準月の不良率を使うため、補正倍率は1倍です。");
    get("action-factory-loads").replaceChildren(...plan.factories.map(({ id, limit }) => {
      const current = beforeTransfer.factoryRisk.get(id);
      const moved = outcome.factoryRisk.get(id);
      return row([name("factory", id), quantity(limit), pct(current.baselineUtilization, 1), utilization(current), utilization(moved)]);
    }));

    get("destination-rows").replaceChildren(...base.factories.filter(({ id }) => id !== source).map(({ id }) => {
      const item = planning.transferBoundary(plan, source, id, product, improvement, initial.rate);
      const label = !plan.routes.some((route) => route.factory === id && route.product === product) ? "製造対象外"
        : item ? rangeLabel(item.operational, item.fromUnits) : "移管元に生産なし";
      return row([name("factory", id), label, rangesLabel(item?.nonWorse, item?.fromUnits),
        rangesLabel(item?.goal, item?.fromUnits)], id === destination ? "highlight" : "");
    }));

    const demand = planning.demandBoundary(base, destination, improvement);
    const demandRanges = demand?.ranges ?? (demand?.interval ? [demand.interval] : []);
    const demandText = demandRanges.length ? `精密製品の需要比 ${demandRanges.map(([a, b]) => a === b ? pct(a, 1) : `${pct(a, 1)}〜${pct(b, 1)}`).join("、")}で、目標と能力・予算の条件を満たします。`
      : "品質目標、能力、投資予算を同時に満たせる需要構成がありません。";
    const demandMethod = demand?.points ? "需要構成の操作欄で指定できる1ポイント刻みで試算しました。" : "群内の配分を固定した連続近似です。";
    set("demand-boundary-note", `${demandText} 移管量を0に固定し、指定の品質改善を適用します。${demandMethod}`);
    charts.sensitivity(get("demand-chart"), {
      series: demand?.rates ? [demand.rates.map((rate, i) => [i, rate])] : [], points: demand?.points,
      references: [{ name: "品質目標", value: target }], ranges: demandRanges,
      selected: [plan.precision / plan.total, alternatives[2].result.rate],
    });
    const priorities = ["factory", "product"].map((axis) => {
      const section = node("div");
      const list = node("ol");
      for (const item of planning.priorities(plan, outcome, axis).slice(0, 3)) {
        list.append(node("li", `${name(axis, item.id)} · ${expected(item.avoided)}個減（${pp(-item.rateGain)}）`));
      }
      section.append(node("h4", axis === "factory" ? "工場別" : "製品別"), list);
      return section;
    });
    get("priorities").replaceChildren(...priorities);
    set("optimizer-basis", `月間需要 ${quantity(plan.total)}個、品質目標 ${pct(target)}、投資上限 ${yen(plan.assumptions.budget)}、改善する工場のリスク低減 ${plan.assumptions.projectEffect}%。不良率は${plan.riskMode === "utilization" ? "稼働率補正を適用" : "固定率"}。`);
    return alternatives;
  }

  function renderOptimization(result, plan, name) {
    get("optimization-results").hidden = result.status !== "solved";
    if (result.status === "infeasible") {
      set("optimization-status", "条件をすべて満たす配分はありません。工場能力、需要、移管上限、品質目標、改善投資を確認してください。");
      return;
    }
    if (result.status === "unknown") {
      set("optimization-status", "探索上限までに制約を満たす配分を確認できませんでした。");
      return;
    }
    const verified = result.plans.filter(({ status }) => status === "optimal").length;
    set("optimization-status", `${result.plans.length}案の制約遵守を再計算で確認しました。求解器が最適と判定した案は${verified}件です。`);
    const current = planning.evaluate(plan);
    set("optimization-reference", `同じ需要の現行配分では、月間総費用 ${yen(current.cost)}、期待不良 ${defects(current.expected)}。`);
    get("optimization-rows").replaceChildren(...result.plans.map(({ id, status: solver, metrics }) =>
      row([planLabels[id], yen(metrics.cost), pct(metrics.rate, 3), defects(metrics.expected), quantity(metrics.moved), yen(metrics.investment),
        solver === "optimal" ? "最適" : "実行可能・探索上限"])));
    const cheap = result.plans.find(({ id }) => id === "cost");
    const quality = result.plans.find(({ id }) => id === "quality");
    const balance = result.plans.find(({ id }) => id === "balance");
    if (cheap && quality) {
      const costDifference = quality.metrics.cost - cheap.metrics.cost;
      const defectDifference = quality.metrics.expected - cheap.metrics.expected;
      const costText = costDifference ? `${yen(Math.abs(costDifference))}${costDifference > 0 ? "増加" : "減少"}` : "同額";
      const defectText = Math.abs(defectDifference) >= 0.05
        ? `${expected(Math.abs(defectDifference))}個${defectDifference > 0 ? "増加" : "減少"}` : "差は0.1個未満";
      set("trade-off", `総費用優先から品質優先へ変えた場合、月間総費用は${costText}、期待不良数は${defectText}です。${balance ? "中間案は2案の費用の中点を上限にしています。" : ""}`);
    } else {
      set("trade-off", "表示できた配分案の費用と期待不良数を比較してください。");
    }
    options("allocation", result.plans.map(({ id }) => [id, planLabels[id]]), "cost");
    renderAllocation(result, plan, name);
  }

  function renderAllocation(result, plan, name) {
    const chosen = result.plans.find(({ id }) => id === get("allocation").value);
    const { metrics, projects, quantities } = chosen;
    const baseline = planning.evaluate(plan);
    const cost = changeLabel(metrics.cost - baseline.cost, yen);
    const quality = changeLabel(metrics.expected - baseline.expected, defects, .05);
    set("allocation-summary", `現行配分に対し、月間総費用は${cost}、期待不良数は${quality}です。費用の内訳は製造 ${yen(metrics.manufacture)}、移管 ${yen(metrics.transfer)}、改善投資 ${yen(metrics.investment)}。発地・製品ごとの移管上限 ${plan.assumptions.transferLimit}%。`);
    get("allocation-factories").replaceChildren(...plan.factories.map(({ id, limit, investment }) =>
      row([name("factory", id), quantity(metrics.factoryLoads.get(id)), quantity(limit),
        pct(metrics.factoryRisk.get(id).baselineUtilization, 1), utilization(metrics.factoryRisk.get(id)),
        projects.has(id) ? yen(investment) : "—"])));
    get("allocation-rows").replaceChildren(...plan.routes.map(({ id, factory, product, base }) => {
      const count = quantities.get(id);
      return row([name("factory", factory), name("product", product), quantity(base), quantity(count), quantity(count - base)]);
    }));
  }

  globalThis.qualityDecisionView = { renderSimulation, renderActionChoice, renderOptimization, renderAllocation };
})();
