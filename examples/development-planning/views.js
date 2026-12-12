(() => {
  "use strict";

  const { el } = KakudoDom;
  const { byId: $, locale, percentLocale } = KakudoFormat;
  const layers = { unit: "ユニット", internal: "内部結合", external: "外部結合", e2e: "Playwright E2E" };
  const outcomes = { passed: "合格", failed: "不合格", skipped: "未実行", available: "利用可", unavailable: "利用不可" };
  const verdicts = { passed: "基準達成", pending: "証拠待ち", below_threshold: "基準未達", failed: "不合格", inapplicable: "適用外" };
  const acceptanceReasons = {
    quality_requirements_pending: "試験の合格条件を確認する",
    approval_missing: "受入責任者の承認を記録する",
    approval_conflict: "食い違っている承認記録を確認する",
    approval_rejected: "受入責任者の否認が記録されています",
    quality_evidence_missing_at_approval: "品質の証拠が揃った後の承認を記録する",
  };
  const forecastReasons = {
    no_plan_meets_required_probability: "現在の条件で達成目標を満たす案はありません。",
    scenario_probability_missing: "見積にはシナリオの発生確率が必要です。費用の範囲は案ごとに確認できます。",
    reservation_result_conflicts_with_scenarios: "予約結果と案件のシナリオが一致していません。",
    study_result_conflicts_with_scenarios: "調査結果と案件のシナリオが一致していません。",
  };

  const labelOutcome = (value) => Object.hasOwn(outcomes, value) ? outcomes[value] : value ?? "結果未確認";
  const count = (value) => locale(value, { maximumFractionDigits: 2 });
  const probability = (value) => {
    const label = percentLocale(value);
    if (label === "100%" && value !== "1") return "＜100%";
    if (label === "0%" && value !== "0") return "＞0%";
    return label;
  };
  const yen = (value) => value == null ? "—" : `${count(value)}円`;
  const compactYen = (value) => {
    const amount = Number(value);
    return Number.isSafeInteger(amount) && Math.abs(amount) >= 10_000 && amount % 100 === 0
      ? `${count(amount / 10_000)}万円` : yen(value);
  };
  const badge = (text, tone = "") => el("span", { text, className: "kakudo-badge", attrs: { "data-tone": tone } });
  const text = (id, value) => { $(id).textContent = value; };
  const statusTone = (status) => ({ passed: "ok", inapplicable: "", failed: "danger" })[status] ?? "warn";
  const details = (summary, children) => el("details", { className: "inline-details", children: [el("summary", { text: summary }), children] });
  const pairs = (rows, className = "record-pairs") => el("dl", {
    className, children: rows.map(([key, value]) => el("div", { children: [el("dt", { text: key }), el("dd", { children: value })] })),
  });
  const actionButton = (title, action, value) => el("button", {
    text: title, className: "demo-button primary action-button", attrs: { type: "button", "data-action": action, "data-value": value },
  });

  function dateLabel(value, basis, includeTime = true) {
    if (!value) return "—";
    const offset = /([+-])(\d\d):(\d\d)$/.exec(basis);
    const minutes = offset ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === "+" ? 1 : -1) : 0;
    const local = includeTime ? new Date(Date.parse(value) + minutes * 60_000).toISOString() : value;
    const monthDay = `${Number(local.slice(5, 7))}/${Number(local.slice(8, 10))}`;
    const day = local.slice(0, 4) === basis.slice(0, 4) ? monthDay : `${local.slice(0, 4)}/${monthDay}`;
    if (!includeTime) return day;
    const fraction = /\.(\d+)/.exec(value)?.[1].replace(/0+$/, "") ?? "";
    const clock = local.slice(11, local.slice(17, 19) !== "00" || fraction ? 19 : 16);
    return `${day} ${clock}${fraction ? `.${fraction}` : ""}`;
  }

  function time(value, basis, includeTime = true) {
    return value ? el("time", { text: dateLabel(value, basis, includeTime), attrs: { datetime: value } }) : "—";
  }

  function timeRange(window, basis) {
    const start = time(window.start, basis);
    const end = time(window.end, basis);
    const [endDate, endTime] = end.textContent.split(" ");
    if (start.textContent.startsWith(`${endDate} `)) end.textContent = endTime;
    return [start, "〜", end];
  }

  function table(label, headings, rows) {
    return el("div", { className: "table-scroll", attrs: { tabindex: "0", role: "region", "aria-label": label }, children:
      el("table", { attrs: { "aria-label": label }, children: [
        el("thead", { children: el("tr", { children: headings.map((title) => el("th", { text: title, attrs: { scope: "col" } })) }) }),
        el("tbody", { children: rows }),
      ] }) });
  }

  function row(values, className) {
    return el("tr", { className, children: values.map((value, index) => index === 0
      ? el("th", { children: value, attrs: { scope: "row" } }) : el("td", { children: value })) });
  }

  function duration(minutes) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return `${hours ? `${hours}時間` : ""}${remainder || !hours ? `${remainder}分` : ""}`;
  }

  function range(values, format) {
    const min = Math.min(...values);
    const max = Math.max(...values);
    return min === max ? format(min) : `${format(min)}〜${format(max)}`;
  }

  function studyPreview(data, names) {
    const study = data.case.tasks.find((task) => task.kind === "study");
    if (!study) return null;
    const forecast = data.forecast.plans.find((plan) => plan.paths.some((path) => path.study_result != null));
    if (!forecast) return null;
    const plan = data.case.plans.find((item) => item.id === forecast.id);
    const nodes = new Map(plan.nodes.map((node) => [node.task, node]));
    const dependencies = new Set([study.id]);
    for (const id of dependencies) {
      const node = nodes.get(id);
      for (const task of [...node.after, ...node.after_any, ...Object.keys(node.when)]) dependencies.add(task);
    }
    const paths = forecast.paths.filter((path) => path.study_result != null);
    const measurements = paths.map((path) => {
      const steps = path.steps.filter((step) => dependencies.has(step.task));
      const end = steps.findLast((step) => step.task === study.id).end_at;
      const total = steps.reduce((sum, step) => sum + Number(step.cost_yen), 0);
      const minutes = Math.round((Date.parse(end) - Math.min(...steps.map((step) => Date.parse(step.started_at)))) / 60_000);
      return { total, minutes };
    });
    const isObserved = paths.some((path) => path.steps.some((step) => step.task === study.id && step.kind === "observed" && step.result != null));
    const branches = paths.map((path) => {
      const next = plan.nodes.filter((node) => node.when[study.id] === path.study_result && path.steps.some((step) => step.task === node.task));
      return el("li", { className: "branch", children: [
        el("div", { className: "branch-outcome", children: [el("strong", { text: path.label }),
          el("span", { className: "muted", text: `${labelOutcome(path.study_result)} · ${probability(path.probability)}` })] }),
        el("span", { className: "branch-arrow", text: "→", attrs: { "aria-hidden": "true" } }),
        el("div", { className: "branch-cost", children: [el("strong", { text: next.map((node) => names.tasks.get(node.task)).join("、") || "経路の見積" }),
          el("span", { className: "muted", text: `総原価 ${compactYen(path.total_yen)}${isObserved ? ` · 残り ${compactYen(path.remaining_yen)}` : ""}` })] }),
      ] });
    });
    return [el("h3", { text: "調査結果で選ぶ実行案" }), el("div", { className: "study-flow", children: [
      el("div", { className: "study-start", children: [el("strong", { text: study.label }),
        el("p", { text: `${range(measurements.map((item) => item.minutes), duration)} · ${range(measurements.map((item) => item.total), compactYen)}` }),
        isObserved ? badge("観測済み", "ok") : []] }),
      el("ul", { className: "branches", children: branches }),
    ] })];
  }

  const timingReasons = {
    acceptance_deadline_missed: "受入が期限を超過", budget_exceeded: "原価上限を超過",
    no_available_slot: "時間または容量を満たす枠が不足", reservation_cutoff: "予約締切を経過",
    reservation_window_elapsed: "予約した利用時間を経過", reservation_unavailable: "予約枠を確保できない",
    quality_requirements_pending: "品質条件の証拠が不足", task_failed: "工程が不合格",
    stale_running_observation: "進行中の作業に新しい観測が必要", prerequisite_failed: "先行条件が未成立",
    active_work_outside_plan: "候補外の作業が進行中", active_work_incompatible_with_plan: "進行中の作業と先行条件が不一致",
    active_work_resource_conflict: "進行中の作業が資源枠と競合", active_work_past_horizon: "進行中の作業が評価期間を超過",
    conflicting_reservation: "予約済みの資源が競合", observed_prerequisites_missing: "着手時の先行結果が未確認",
    approval_evidence_required: "レビュー済み工程の受入証拠が不足",
  };
  function timingVerdict(scenario, names) {
    if (scenario.within_limits) return "成立";
    const reasons = scenario.conditions.flatMap(({ code, task, reservation }) => {
      const detail = names.tasks.get(task) ?? reservation;
      return timingReasons[code] ? [detail ? `${timingReasons[code]}（${detail}）` : timingReasons[code]] : [];
    });
    return reasons.join("、") || "成立条件を満たせない";
  }
  const intervals = (values, basis) => values.map((item) => [time(item.from, basis), "〜", time(item.through, basis), " "]);

  function renderStartLimits(limits, names, basis) {
    if (!limits) return [];
    const summary = limits.reason === "deadline_passed" ? ["基準時刻で受入期限を経過しています。"]
      : [`${limits.resolution_seconds / 60}分刻み。確認範囲は `, time(limits.checked_through, basis), " まで。",
        limits.status === "partial" ? "探索上限に達したため、以降は未確定です。" : ""];
    const rows = limits.plans.map((plan) => row([names.plans.get(plan.plan_id),
      plan.requires_new_action === false ? "新たな着手は不要" : time(plan.latest_eligible_at, basis),
      plan.eligible_intervals.length ? intervals(plan.eligible_intervals, basis) : "—"]));
    const changes = limits.recommendation_changes.map((change) => el("li", { children: [time(change.before, basis), " ",
      change.recommendation_before.map((id) => names.plans.get(id)).join("、") || "推奨案なし", " → ",
      time(change.after, basis), " ", change.recommendation_after.map((id) => names.plans.get(id)).join("、") || "推奨案なし"] }));
    const traces = limits.plans.flatMap((plan) => plan.changes.map((change) => el("li", { children: [
      names.plans.get(plan.plan_id), " · ", time(change.before, basis), " → ", time(change.after, basis), " · ",
      change.scenarios.map((scenario) => `${scenario.scenario} ${timingVerdict(scenario, names)}`).join("、")] })));
    const conditions = limits.plans.filter((plan) => plan.eligible_now == null || !plan.eligible_intervals.length).flatMap((plan) =>
      plan.scenarios.map((scenario) => el("li", { children: [names.plans.get(plan.plan_id), " · ", scenario.scenario, " · ",
        ...(scenario.eligible_intervals.length ? intervals(scenario.eligible_intervals, basis) : [timingVerdict(scenario, names)])] })));
    return [el("h3", { text: "着手限界" }), el("p", { className: "table-note", children: summary }),
      rows.length ? table("着手限界", ["案", "最終着手", "成立を確認した着手時刻"], rows) : [],
      changes.length ? details("推奨案が変わる時刻", el("ul", { children: changes })) : [],
      traces.length || conditions.length ? details("シナリオ別の成立条件", el("ul", { children: [...traces, ...conditions] })) : []];
  }

  function renderSensitivity(sensitivity, names, basis) {
    if (!sensitivity) return [];
    const heading = el("h3", { text: "二つの所要時間の比較" });
    if (sensitivity.status === "needs_confirmation") {
      return [heading, el("p", { className: "notice", text: "基準シナリオが現在の観測条件から外れています。" })];
    }
    const notes = sensitivity.axes.map((axis) => el("li", { text: axis.attempt == null
      ? `${axis.label}は観測 ${axis.observation_id} の値を使用`
      : `${axis.label} · ${axis.values.map((value) => `${value.minutes}分 ${value.source}`).join("、")}` }));
    const rows = sensitivity.points.flatMap(({ minutes, plans }) => plans.flatMap((plan) => plan.scenarios.map((scenario) =>
      row([...minutes.map((value) => `${value}分`), names.plans.get(plan.plan_id), scenario.study_result ?? "—",
        time(scenario.accepted_at, basis), compactYen(scenario.total_yen), timingVerdict(scenario, names)]))));
    return [heading, el("p", { className: "table-note", text: `基準シナリオ ${sensitivity.scenario}${
      sensitivity.status === "partial" ? " · 確認済みの組み合わせを表示" : ""}` }),
      details("所要時間の根拠", el("ul", { children: notes })),
      table("二つの所要時間の比較", [...sensitivity.axes.map((axis) => axis.label), "案", "調査結果", "受入時刻", "原価", "判定"], rows)];
  }

  function renderComparison(data, names) {
    const { forecast, case: project } = data;
    const basis = project.start_at;
    const conditional = forecast.plans.some((plan) => plan.paths.some((path) => path.reservation_assumptions.length));
    text("plan-condition", conditional ? "未確保の予約枠を前提とする経路を含む試算" : "");
    const message = forecastReasons[forecast.reason];
    const plans = forecast.plans.map((plan) => {
      const recommended = forecast.recommendation.includes(plan.id);
      const [low, high] = plan.cost_range_yen;
      const cost = plan.expected_cost_yen == null
        ? [low === high ? compactYen(low) : `${compactYen(low)}〜${compactYen(high)}`, el("small", { text: "原価の範囲" })]
        : compactYen(plan.expected_cost_yen);
      return row([[el("span", { text: plan.label }), recommended ? badge("推奨", "ok") : []],
        cost, probability(plan.within_limits_probability), time(plan.p80, basis, false)], recommended ? "recommended" : "");
    });
    const output = [];
    if (message) output.push(el("p", { className: "notice", text: message }));
    if (forecast.status === "accepted") output.push(el("p", { className: "notice", text: "この案件の受入が成立しました。" }));
    if (plans.length) {
      output.push(table("実行案の比較", ["実行案", "期待原価", "期限・予算内の受入", "受入日 P80"], plans),
        el("p", { className: "table-note", text: "P80は受入の累積確率が80％に達する日です。" }));
    }
    $("comparison-result").replaceChildren(...output, ...renderSensitivity(forecast.scenario_sensitivity, names, basis));
    const study = studyPreview(data, names);
    $("study-branches").hidden = !study;
    $("study-branches").replaceChildren(...(study ?? []));

    const actions = [];
    const grouped = new Map();
    for (const action of forecast.actions) {
      const key = JSON.stringify([action.action, action.reservation, action.task, action.at, action.by]);
      if (!grouped.has(key)) grouped.set(key, { action, plans: [] });
      grouped.get(key).plans.push(names.plans.get(action.plan));
    }
    for (const { action, plans: actionPlans } of grouped.values()) {
      const applicable = forecast.recommendation.length > 1 ? [["対象案", actionPlans.join("、")]] : [];
      if (action.action === "reserve") {
        const reservation = project.reservations.find((item) => item.id === action.reservation);
        const slot = project.tasks.some((task) => task.kind === "acceptance" && task.reservation === reservation.id) ? "受入枠" : "稼働枠";
        actions.push(el("section", { className: "next-action", children: [
          el("h3", { text: `${slot}を確保する` }), badge("予約待ち", "warn"),
          pairs([["予約締切", time(action.by, basis)], [slot, timeRange(reservation.window, basis)],
            ["担当", forecast.resources[reservation.resource].label], ...applicable], "action-facts"),
          actionButton("予約結果を記録", "booking", action.reservation),
        ] }));
      } else if (action.task) {
        actions.push(el("section", { className: "next-action", children: [
          el("h3", { text: action.action === "observe" ? "作業の進捗を確認する" : "次の工程を進める" }),
          el("p", { text: names.tasks.get(action.task) }),
          pairs([["着手の見込み", time(action.at, basis)], ...(action.by ? [["着手期限", time(action.by, basis)]] : []), ...applicable], "action-facts"),
          actionButton("作業・調査結果を記録", "work", action.task),
        ] }));
      } else {
        actions.push(el("p", { text: applicable.length ? `${actionPlans.join("、")}の着手条件を確認してください。` : "着手する工程の前提を確認してください。" }));
      }
    }
    if (forecast.status === "accepted") actions.push(actionButton("受入判定を見る", "tab", "tab-acceptance"));
    if (!actions.length) actions.push(el("p", { text: "予約や調査の記録を確認し、条件が変わった時点で見積もり直します。" }),
      actionButton("観測の記録を開く", "tab", "tab-observations"));
    if (forecast.decision_deadlines.length) actions.push(details("判断を変える期限", el("ul", { children:
      forecast.decision_deadlines.map((deadline) => el("li", { children: [time(deadline.at, basis), " まで ",
        deadline.at_cutoff.map((id) => names.plans.get(id)).join("、") || "推奨案なし", "。1分後 ",
        deadline.one_minute_later.map((id) => names.plans.get(id)).join("、") || "推奨案なし"] })) })));
    $("forecast-actions").replaceChildren(...actions, ...renderStartLimits(forecast.start_limits, names, basis));
  }

  function renderObservations(data, names) {
    const { forecast, case: project } = data;
    const applied = new Set(data.observation_ids);
    const type = { reservation: "予約", work: "作業・調査", unit: "ユニット", test: "試験", approval: "承認", deployment: "導入", effect: "業務効果" };
    const records = data.observations.slice().reverse().map((event) => {
      const target = names.tasks.get(event.task) ?? event.reservation ?? event.check ?? event.owner ?? type[event.kind];
      const result = event.kind === "reservation" ? (event.status === "confirmed" ? "確保" : "確保できず")
        : event.kind === "work" && !event.result ? "進行中"
          : event.result ? labelOutcome(event.result)
            : event.decision === "approved" ? "承認" : event.decision === "rejected" ? "否認" : event.decision ?? "記録あり";
      const known = event.known_at || event.at;
      return row([[badge(type[event.kind]), el("span", { text: target })], result,
        [time(known, project.start_at), !applied.has(event.id) ? badge("基準時刻の後", "warn") : []], event.source]);
    });
    const metrics = pairs([["消化済み原価", yen(forecast.spent_yen)],
      ["残り予算", yen(data.remaining_budget_yen)]], "metrics");
    $("observation-records").replaceChildren(metrics, records.length ? table("観測記録", ["種類・対象", "結果", "判明時刻", "根拠"], records)
      : el("p", { className: "notice", text: "予約、作業、調査の結果を記録すると、見積に反映されます。" }));
    $("save-log").disabled = !records.length;
    $("open-booking").disabled = !project.reservations.length;
    $("as-of").value = data.as_of;
  }

  function renderAcceptance(data) {
    const { case: project, forecast: { observed_acceptance: acceptance } } = data;
    const { quality } = acceptance;
    const checks = new Map(project.quality.checks.map((check) => [check.id, check]));
    const missing = quality.missing_required.map((id) => checks.get(id));
    const accepted = acceptance.status === "accepted";
    const checkStatus = (check) => {
      const observation = quality.evidence.checks[check.id];
      const issue = observation && quality.unusable_results[observation.observation_id];
      if (issue) return issue === "conflicting_test_results" ? "結果が競合" : "証拠を確認";
      return labelOutcome(quality.layers[check.layer].checks[check.id]);
    };
    let reason = acceptanceReasons[acceptance.reason];
    if (missing.length === 1) reason = `必須シナリオ ${checkStatus(missing[0])}`;
    if (missing.length > 1) reason = `必須シナリオ ${missing.length}件の合格を確認してください`;
    $("verdict").className = accepted ? "verdict ok" : "verdict warn";
    $("verdict").replaceChildren(el("strong", { text: accepted ? "受入成立" : "受入保留" }),
      accepted ? time(acceptance.accepted_at, project.start_at) : el("span", { text: reason }));
    const rows = Object.entries(layers).map(([id, label]) => {
      const layer = quality.layers[id];
      const measuredValue = id === "unit" ? layer.observed && !layer.missing_or_mismatched_files.length
        : Object.values(layer.checks ?? {}).some((value) => value != null);
      const measured = layer.total == null ? "—" : `${measuredValue ? count(layer.covered) : "—"} / ${count(layer.total)}`;
      const minimum = layer.minimum_percent == null ? "—" : `${layer.minimum_percent}%`;
      const percent = layer.percent != null ? `${count(layer.percent)}%` : "";
      const displayed = percent === minimum && layer.status === "below_threshold" ? `＜${minimum}` : percent;
      const value = percent && measuredValue ? [measured, el("small", { text: displayed })] : measured;
      return row([label, value, minimum, [badge(verdicts[layer.status], statusTone(layer.status)),
        layer.basis ? el("small", { text: layer.basis }) : []]]);
    });
    $("quality-layers").replaceChildren(table("品質基準", ["試験層", "実測", "基準", "判定"], rows));

    const approval = acceptance.approval;
    const recordPairs = [["対象コミット", el("code", { text: project.quality.target_commit })],
      ["シナリオ一覧の版", project.quality.catalog_revision], ["受入責任者", project.quality.owner],
      ["責任者の承認", approval ? [approval.decision === "approved" ? "承認記録あり " : "否認記録あり ", time(approval.at, project.start_at)]
        : acceptance.reason === "approval_conflict" ? "記録が競合" : "有効な記録なし"]];
    const checkRows = project.quality.checks.map((check) => row([check.expected, layers[check.layer], check.required ? "必須" : "任意", checkStatus(check)]));
    const traceRows = Object.entries(data.report_sha256).map(([file, hash]) => row([file, el("code", { text: hash })]));
    const trace = traceRows.length ? details("参照した試験レポート", table("試験レポート", ["ファイル", "SHA-256"], traceRows)) : null;
    $("quality-records").replaceChildren(pairs(recordPairs),
      ...(checkRows.length ? [details("シナリオ別の結果", table("シナリオ別の結果", ["期待結果", "試験層", "区分", "結果"], checkRows))] : []),
      ...(trace ? [trace] : []));

    const next = [];
    if (accepted) next.push(el("h3", { text: "受入の証拠が揃いました" }));
    else if (missing.length) next.push(el("ul", { className: "missing-checks", children: missing.map((check) =>
      el("li", { children: [el("strong", { text: check.expected }), badge(checkStatus(check), "warn"), el("small", { text: `${layers[check.layer]}の必須シナリオ` })] })) }));
    else next.push(el("h3", { text: reason }),
      ...(quality.blocking_layers.length ? [el("p", { text: quality.blocking_layers.map((id) => layers[id]).join("、") })] : []));
    $("verification-actions").replaceChildren(...next);
  }

  function render(data) {
    const project = data.case;
    const names = { tasks: new Map(project.tasks.map((task) => [task.id, task.label])), plans: new Map(project.plans.map((plan) => [plan.id, plan.label])) };
    text("case-title", project.scope);
    text("case-criterion", project.acceptance);
    text("case-version", `${project.id} · ${project.revision} · ${data.source} · UTC${project.start_at.endsWith("Z") ? "+00:00" : project.start_at.slice(-6)}`);
    $("sample-badge").hidden = !data.synthetic;
    $("case-details").hidden = false;
    $("constraints").hidden = false;
    $("constraints").replaceChildren(...[["受入期限", time(project.deadline, project.start_at)],
      ["原価上限", compactYen(project.budget_yen)], ["達成目標", probability(data.forecast.required_probability)]].map(([key, value]) =>
      el("div", { children: [el("dt", { text: key }), el("dd", { children: value })] })));
    renderComparison(data, names);
    renderObservations(data, names);
    renderAcceptance(data);
    $("workspace").hidden = false;
  }

  globalThis.DevelopmentPlanningView = { render, labelOutcome };
})();
