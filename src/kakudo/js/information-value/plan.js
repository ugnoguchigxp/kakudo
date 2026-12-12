(function (information, probability, planner) {
  "use strict";

  const { sum } = probability;
  const { createPolicySearch, isUninformative, limitDifference, studyLimit } = planner;
  const VERSION = "kakudo.information-value.v1";
  const MEASUREMENT_VERSION = "kakudo.ledger-measurement.v1";
  const NOW = "now";
  const ROUTE_HISTORY = 3;
  const PROBABILITY_TOLERANCE = 1e-9;
  const hasText = value => typeof value === "string" && value.trim().length > 0;
  const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const nonnegative = value => Number.isFinite(value) && value >= 0;
  const isProbability = value => nonnegative(value) && value <= 1;
  const optional = (value, predicate) => value === null || predicate(value);

  function requireValue(condition, message) {
    if (!condition) throw new Error(message);
  }

  function validRows(rows, valid, minimum = 0) {
    return Array.isArray(rows) && rows.length >= minimum && rows.every(valid);
  }

  function uniqueIds(rows) {
    return rows.every(row => hasText(row.id)) && new Set(rows.map(row => row.id)).size === rows.length;
  }

  function normalized(values) {
    if (!values.every(isProbability)) return null;
    const total = sum(values);
    return Math.abs(total - 1) <= PROBABILITY_TOLERANCE ? values.map(value => value / total) : null;
  }

  function remainingProbability(values) {
    if (!values.every(isProbability)) return null;
    const remaining = 1 - sum(values);
    return remaining >= -PROBABILITY_TOLERANCE ? Math.max(0, remaining) : null;
  }

  function validStudy(study, stateCount) {
    return isObject(study) && study.id !== NOW && hasText(study.title)
      && typeof study.group === "string" && typeof study.basis === "string"
      && (study.purpose === undefined || typeof study.purpose === "string")
      && optional(study.cost, nonnegative) && optional(study.waitCost, nonnegative)
      && optional(study.days, nonnegative)
      && validRows(study.outcomes, outcome => isObject(outcome) && hasText(outcome.label), 2)
      && uniqueIds(study.outcomes) && validRows(study.likelihoods, row =>
        validRows(row, value => optional(value, isProbability)) && row.length === study.outcomes.length)
      && study.likelihoods.length === stateCount;
  }

  function validateSource(source, unit) {
    if (source === null) return;
    requireValue(isObject(source) && hasText(source.name) && hasText(source.designId) && hasText(source.caseId)
      && Number.isInteger(source.version), "比較レポートの出典と版を確認してください。");
    if (source.estimate === null) return;
    const estimate = source.estimate;
    requireValue(isObject(estimate) && /^E-[0-9]{3,}$/.test(estimate.id) && hasText(estimate.statement)
      && hasText(estimate.basis) && estimate.unit === unit
      && ["low", "typical", "high"].every(key => nonnegative(decimal(estimate[key])))
      && decimal(estimate.low) <= decimal(estimate.typical) && decimal(estimate.typical) <= decimal(estimate.high)
      && validRows(estimate.boundaries, nonnegative) && validRows(estimate.decisionIds, hasText),
    "比較レポートの見積範囲と見直し対象を確認してください。");
  }

  function validatePlan(plan) {
    requireValue(isObject(plan) && plan.schema_version === VERSION, "調査計画の形式を確認してください。");
    requireValue(hasText(plan.title) && hasText(plan.unit) && typeof plan.scope === "string"
      && typeof plan.priorBasis === "string" && optional(plan.deadlineDays, nonnegative)
      && (plan.budget == null || nonnegative(plan.budget)),
    "判断の名称、費用単位、期限、調査予算、確率の根拠を確認してください。");
    requireValue(validRows(plan.actions, action => isObject(action) && hasText(action.label), 1) && uniqueIds(plan.actions),
      "採用可能な案の名称と固有のIDを指定してください。");
    requireValue(validRows(plan.states, state => isObject(state) && hasText(state.label)
      && optional(state.probability, isProbability) && validRows(state.costs, value => optional(value, nonnegative))
      && state.costs.length === plan.actions.length, 1) && uniqueIds(plan.states),
    "状態の確率と、各案の費用を確認してください。");
    requireValue(validRows(plan.studies, study => validStudy(study, plan.states.length)) && uniqueIds(plan.studies),
      "調査ID、費用、日数、結果ごとの確率を確認してください。");
    requireValue(validRows(plan.excluded, item => isObject(item) && hasText(item.label) && hasText(item.reason))
      && validRows(plan.checks, item => isObject(item) && hasText(item.id) && hasText(item.question)
        && hasText(item.contact) && (item.fallback == null || typeof item.fallback === "string"))
      && Array.isArray(plan.observations), "採用条件と観測の記録を確認してください。");
    validateSource(plan.source, plan.unit);
    const { current } = replayObservations(plan);
    if (plan.decision != null) {
      requireValue(isObject(plan.decision) && current
        && plan.decision.actionId === plan.actions[current.action].id, "記録した決定と調査計画が一致しません。");
    }
    return plan;
  }

  function studyInputs(study) {
    if (![study.cost, study.waitCost, study.days].every(nonnegative) || !hasText(study.group) || !hasText(study.basis)) {
      return { issue: "費用・日数・情報源と判定の根拠を入力してください。" };
    }
    const likelihoods = study.likelihoods.map(normalized);
    if (likelihoods.some(row => row === null)) {
      return { issue: "各状態の結果確率を入力し、合計を100%にしてください。" };
    }
    return { likelihoods };
  }

  function measurementValue(value) {
    if (nonnegative(value)) return value;
    if (typeof value !== "string" || !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return null;
    const approximation = Number(value);
    if (!nonnegative(approximation) || (value.startsWith("-") && /[1-9]/.test(value.split(/e/i)[0]))) return null;
    return String(approximation) === value ? approximation : value;
  }

  function validateObservation(plan, record) {
    requireValue(isObject(record) && hasText(record.studyId) && hasText(record.outcomeId)
      && hasText(record.document) && hasText(record.location) && nonnegative(record.days),
    "調査結果、資料名、該当箇所、実際の日数を入力してください。");
    const { measurement } = record;
    if (measurement === null) return;
    const date = isObject(measurement) ? measurement.date : "";
    const calendar = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date) : null;
    requireValue(plan.source?.estimate && isObject(measurement) && measurementValue(measurement.value) !== null
      && hasText(measurement.author) && calendar && Number.isFinite(calendar.getTime())
      && date === calendar.toISOString().slice(0, 10) && !date.startsWith("0000"),
    "実測値を渡すには、対象の見積、実測値、記録者、正しい記録日が必要です。");
  }

  function replayObservations(plan) {
    const costs = plan.states.map(state => state.costs);
    const hasCosts = costs.every(row => row.every(nonnegative));
    let weights = hasText(plan.priorBasis) ? normalized(plan.states.map(state => state.probability)) : null;
    let current = weights && hasCosts ? information.prepare(costs, weights) : null;
    const completed = new Set();
    const groups = new Set();
    const evidence = new Set();
    const history = [];
    const routeSnapshots = [];
    const configured = plan.studies.map(study => ({ study, ...studyInputs(study) }));
    const available = () => configured.filter(({ study, likelihoods }) => likelihoods && !groups.has(study.group.trim()));
    let elapsedDays = 0;
    let spent = 0;
    for (const record of plan.observations) {
      validateObservation(plan, record);
      const option = configured.find(item => item.study.id === record.studyId);
      const study = option?.study;
      const outcome = study?.outcomes.findIndex(item => item.id === record.outcomeId);
      requireValue(current && study && outcome >= 0, "観測に対応する調査結果、事前確率、費用を確認してください。");
      const { likelihoods, issue } = option;
      requireValue(likelihoods, issue);
      const evidenceKey = JSON.stringify([record.document.trim(), record.location.trim()]);
      const group = study.group.trim();
      requireValue(!completed.has(study.id) && !groups.has(group) && !evidence.has(evidenceKey),
        "同じ調査または情報源の結果が登録済みです。");
      const updated = information.posterior(weights, likelihoods.map(row => row[outcome]));
      requireValue(updated, "入力した結果の確率が0です。調査の判定条件と観測を確認してください。");
      if (plan.observations.length - history.length <= ROUTE_HISTORY) {
        routeSnapshots.push({ current, available: available(), elapsedDays, spent, record });
      }
      const next = information.prepare(costs, updated);
      history.push({ record, study, outcome: study.outcomes[outcome], before: current.action, after: next.action });
      weights = updated;
      current = next;
      elapsedDays += record.days;
      spent += study.cost;
      completed.add(study.id);
      groups.add(group);
      evidence.add(evidenceKey);
    }
    return { current, weights, hasCosts, completed, groups, history, configured, available, elapsedDays, spent, routeSnapshots };
  }

  function analyze(plan) {
    const { current, weights, hasCosts, completed, groups, history, configured, available, elapsedDays, spent,
      routeSnapshots } = replayObservations(plan);
    const remainingDays = plan.deadlineDays === null ? null : limitDifference(plan.deadlineDays, elapsedDays);
    const remainingBudget = plan.budget == null ? null : limitDifference(plan.budget, spent);
    const studies = configured.map(({ study, likelihoods, issue }) => {
      if (completed.has(study.id)) return { study, status: "observed", issue: "結果を記録済み" };
      if (groups.has(study.group.trim())) return { study, status: "overlap", issue: "同じ情報源の結果を反映済み" };
      if (!likelihoods || !current) return { study, status: "pending",
        issue: issue ?? (hasCosts ? "状態確率と根拠を入力してください。" : "各状態での案の費用を入力してください。") };
      const result = information.evaluate(current, likelihoods);
      const total = result.afterCost + study.cost + study.waitCost;
      if (!Number.isFinite(total)) return { study, status: "pending", issue: "期待総費用を扱える金額の範囲で入力してください。" };
      const difference = result.evsi - study.cost - study.waitCost;
      const rounding = 16 * Number.EPSILON * Math.max(current.currentCost, total);
      const net = Math.abs(difference) <= rounding ? 0 : difference;
      const values = { study, ...result, net, total, maxStudyCost: Math.max(0, result.evsi - study.waitCost) };
      if (isUninformative(weights, likelihoods)) {
        return { ...values, status: "uninformative", issue: "結果で状態確率が変わらないため、調査順の比較から除外" };
      }
      return { ...values, ...(studyLimit(plan, study, elapsedDays, spent) ?? { status: "ready" }) };
    });
    const ranked = studies.filter(row => row.status === "ready");
    if (current) ranked.unshift({ study: { id: NOW }, status: "ready", net: 0, total: current.currentCost });
    ranked.sort((left, right) => right.net - left.net);
    const search = current && !plan.decision ? createPolicySearch(plan, current, available(), elapsedDays, spent) : null;
    const planning = search ? {
      depth: search.depth, exhaustive: search.exhaustive, uninformativeCount: search.uninformativeCount, ...search.ranked(),
    } : null;
    const policy = planning?.policy ?? (current && {
      kind: "decision", action: current.action, total: current.currentCost, lowerBound: current.currentCost,
    });
    let recordedRoutes;
    return {
      current, weights, hasCosts, history, remainingDays, remainingBudget, studies, ranked, recommendation: ranked[0] ?? null,
      policy, planning,
      forecast(studyId, duration, replan) {
        return search?.forecast(studyId, duration, replan) ?? null;
      },
      route(next = policy) {
        recordedRoutes ??= routeSnapshots.map(({ current, available, elapsedDays, spent, record }) => ({
          ...createPolicySearch(plan, current, available, elapsedDays, spent).forecast(record.studyId), record,
        }));
        return recordedRoutes.reduceRight((child, step) => ({
          ...step,
          branches: step.branches.map(branch => branch.outcome.id === step.record.outcomeId ? { ...branch, next: child } : branch),
        }), next);
      },
    };
  }

  function recordObservation(plan, record) {
    requireValue(!plan.decision, "この計画は決定済みです。");
    const next = { ...plan, observations: [...plan.observations, record] };
    validatePlan(next);
    return next;
  }

  function recordDecision(plan) {
    requireValue(!plan.decision, "この計画は決定済みです。");
    const { policy } = analyze(plan);
    requireValue(policy?.kind !== "uncertain", "推奨未確定です。期待費用の上下界が重なっているため、決定を確定できません。");
    requireValue(policy?.kind === "decision", "調査結果を記録してから決定してください。");
    return { ...plan, decision: { actionId: plan.actions[policy.action].id } };
  }

  function measurementDraft(plan, record) {
    const estimate = plan.source?.estimate;
    if (!estimate || !record.measurement) return null;
    const { value, author, date } = record.measurement;
    return {
      schema_version: MEASUREMENT_VERSION,
      estimate_id: estimate.id,
      expected: { low: estimate.low, typical: estimate.typical, high: estimate.high, unit: estimate.unit,
        statement: estimate.statement, basis: estimate.basis },
      measurement: { value, unit: estimate.unit },
      author: author.trim(), recorded_on: date,
      evidence: [{ document: record.document.trim(), location: record.location.trim() }],
    };
  }

  function decimal(value) {
    const amount = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
    return nonnegative(amount) ? amount : NaN;
  }

  function draftsFromComparison(report, name) {
    const comparison = report?.comparison;
    requireValue(report?.schema_version === 1 && hasText(report.title) && hasText(report.design_id) && hasText(report.case_id)
      && validRows(comparison?.plans, isObject, 1) && Array.isArray(comparison.next_measurements),
    "kakudo design --compare --format json で出力した比較レポートを選んでください。");
    const eligible = comparison.plans.filter(row => row.adoption === "adoptable" && hasText(row.cost?.unit)
      && nonnegative(decimal(row.cost.scenarios?.typical?.total)));
    const unit = eligible[0]?.cost.unit;
    requireValue(unit && eligible.every(row => row.cost.unit === unit),
      "同じ費用単位で比較できる採用可能な案がありません。");
    const names = new Map((report.candidates ?? []).map(item => [item.id, item.statement]));
    const common = eligible[0].selected_candidate_ids?.filter(id => eligible.every(plan => plan.selected_candidate_ids?.includes(id))) ?? [];
    const label = row => {
      const ids = (row.selected_candidate_ids ?? []).filter(id => !common.includes(id));
      return ids.map(id => names.get(id) || id).join("、") || row.id;
    };
    const actions = eligible.map(row => ({ id: row.id, label: label(row) }));
    const excluded = comparison.plans.filter(row => !eligible.includes(row)).map(row => ({
      label: label(row), reason: row.adoption === "adoptable" ? "費用が未確定" : "採用条件を確認",
    }));
    const checks = (report.confirmations ?? []).filter(item => item.status === "active");
    const actionIds = new Set(actions.map(action => action.id));
    const estimates = comparison.next_measurements.flatMap(item => {
      const boundaries = item.crossings.filter(row =>
        row.affects_adoption_rank && actionIds.has(row.below) && actionIds.has(row.above)).map(row => decimal(row.value));
      return boundaries.length ? [{
        id: item.estimate_id, unit: item.unit, low: item.low, typical: item.typical, high: item.high,
        statement: item.statement, basis: item.basis, boundaries: [...new Set(boundaries)].sort((a, b) => a - b),
        decisionIds: item.review_decision_ids,
      }] : [];
    });

    return (estimates.length ? estimates : [null]).map(estimate => {
      const levels = estimate ? [["low", "下限"], ["typical", "標準"], ["high", "上限"]] : [["typical", "標準"]];
      const seen = new Set();
      const states = levels.flatMap(([key, label]) => {
        const value = estimate ? decimal(estimate[key]) : null;
        if (seen.has(value)) return [];
        seen.add(value);
        const costs = eligible.map(row => estimate
          ? sum(row.cost.items.map(item => decimal(item.values[item.ledger_id === estimate.id ? key : "typical"])))
          : decimal(row.cost.scenarios.typical.total));
        return [{ id: key, label: estimate ? `${label} ${value}${unit}` : label, costs, probability: null }];
      });
      return validatePlan({
        schema_version: VERSION, title: report.title, scope: report.decision ?? report.scope ?? "",
        unit, deadlineDays: null, priorBasis: "", source: {
          name, version: report.schema_version, designId: report.design_id, caseId: report.case_id, estimate,
        },
        actions, states, studies: [], excluded, checks, observations: [],
      });
    });
  }

  function draftStudy(id, number, states) {
    const outcomes = [
      { id: "within", label: "見込み内" }, { id: "above", label: "見込み超過" }, { id: "unclear", label: "判定不能" },
    ];
    return { id, title: `調査候補 ${number}`, cost: null, waitCost: 0, days: null,
      group: "", basis: "", outcomes, likelihoods: states.map(() => outcomes.map(() => null)) };
  }

  function draftPlan() {
    return {
      schema_version: VERSION, title: "新しい調査計画", scope: "", unit: "万円",
      deadlineDays: null, budget: null, priorBasis: "", source: null,
      actions: [{ id: "action-1", label: "案1" }, { id: "action-2", label: "案2" }],
      states: [
        { id: "state-1", label: "状態1", probability: null, costs: [null, null] },
        { id: "state-2", label: "状態2", probability: null, costs: [null, null] },
      ],
      studies: [], excluded: [], checks: [], observations: [],
    };
  }

  const api = { VERSION, NOW, analyze, validatePlan, recordObservation, recordDecision, measurementDraft, draftsFromComparison, draftPlan, draftStudy,
    remainingProbability, measurementValue };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).informationValue ??= {}).plan = api;
})(
  typeof module === "object" && module.exports ? require("./value.js") : globalThis.Kakudo.informationValue.value,
  typeof module === "object" && module.exports ? require("../statistics/probability.js") : globalThis.Kakudo.statistics.probability,
  typeof module === "object" && module.exports ? require("./policy.js") : globalThis.Kakudo.informationValue.policy,
);
