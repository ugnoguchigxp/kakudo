"use strict";

const fs = require("node:fs");
const path = require("node:path");

function effort(root, input) {
  const sdk = path.join(root, "src/kakudo/js/effort");
  const { toBundle } = require(path.join(sdk, "intake.js"));
  const { prepareLegacyInput } = require(path.join(sdk, "legacy-input.js"));
  const { simulate } = require(path.join(sdk, "simulation.js"));
  // This versioned calibration preserves the assumptions of the public v1 MCP result.
  const { project: baseProject, ledger, smallTeamSkills } = require("./legacy-effort-settings.json");
  const bundle = { ...toBundle(input), history: [], observations: [] };
  const settings = {
    start: input.startDate, deadline: input.startDate, holidays: [], effortBudget: 0,
    trials: 10000, seed: 481516, useCalibration: false,
  };
  const { input: simulation } = prepareLegacyInput({ bundle, headcount: input.teamSize, settings },
    { baseProject, ledger, smallTeamSkills, team: "traditional" });
  const result = simulate(simulation);
  const quantiles = ({ p50, p80 }) => ({ p50, p80 });
  return {
    data: {
      wbs: result.wbs.map(({ id, name, stage, effort, basis }) => ({ id, name, stage, effort, basis })),
      acceptedPersonDays: quantiles(result.summary.acceptedEffort),
      completionCalendarDays: quantiles(result.summary.completion),
      acceptanceRate: result.summary.accepted,
    },
    assumptions: [...bundle.intake.assumptions,
      "既存の従来開発用の合成人材と単位工数を使用。土日は休み。"],
    seed: settings.seed,
    trials: settings.trials,
  };
}

function slo(root, input) {
  const { evaluateSlo } = require(path.join(root, "src/kakudo/js/performance/slo.js"));
  const { p95Ms, sloLimitRps, serviceLimitMs, status } = evaluateSlo(input);
  return {
    data: { p95Ms, sloLimitRps, serviceLimitMs, status },
    assumptions: ["ポアソン到着・指数サービス時間、同等な並列ワーカーを仮定。"],
  };
}

function system(root, input) {
  const sdk = path.join(root, "src/kakudo/js/effort");
  try {
    const record = require(path.join(sdk, "system-record.js"));
    if (input.draft) {
      const { buildBundleFromDraft } = require(path.join(sdk, "system-draft-builder.js"));
      const bundle = buildBundleFromDraft(input.draft);
      return record.summary({
        bundle,
        scenarioId: input.scenarioId,
        confirmed: input.confirmed,
        validUntil: input.validUntil,
      });
    }
    return record.summary(input);
  } catch (error) {
    return {
      error: "invalid_input",
      message: error?.message || "invalid_input",
      fields: Array.isArray(error?.fields) ? error.fields : [],
    };
  }
}

function findFermiPath(plan, label, fieldHint) {
  for (let m = 0; m < plan.methods.length; m++) {
    const method = plan.methods[m];
    if (method.name === label) return `methods.${m}`;
    for (let s = 0; s < method.steps.length; s++) {
      if (method.steps[s].label === label) {
        return fieldHint ? `methods.${m}.steps.${s}.${fieldHint}` : `methods.${m}.steps.${s}`;
      }
    }
    for (let a = 0; a < method.assumptions.length; a++) {
      if (method.assumptions[a].label === label) {
        return fieldHint ? `methods.${m}.assumptions.${a}.${fieldHint}` : `methods.${m}.assumptions.${a}`;
      }
    }
  }
  return fieldHint || "";
}

function parseFermiError(plan, message) {
  let match = /^「(.+?)」の式から得られる単位は「(.+?)」です。指定された「(.+?)」に必要な換算を式に含めてください。$/.exec(message);
  if (match) {
    const [, label, expected, actual] = match;
    return [{
      path: findFermiPath(plan, label, "unit"),
      code: "unit_mismatch",
      message,
      expected,
      actual,
      hint: `単位換算ステップを式に追加するか、unit を「${expected}」に修正してください。`,
    }];
  }
  match = /^「(.+?)」の足し引きは単位をそろえてください。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1], "inputs"),
      code: "unit_mismatch",
      message,
      hint: "add / subtract の全入力を同じ単位に揃えてください。",
    }];
  }
  match = /^「(.+?)」の分母が取り得る範囲に0があります。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1], "inputs"),
      code: "division_by_zero_range",
      message,
      hint: "divide の第2入力（分母）の [low, high] が 0 を跨がない範囲になるよう修正してください。",
    }];
  }
  match = /^「(.+?)」に未定義の入力(?:「(.+?)」)?があります。/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1], "inputs"),
      code: "undefined_input",
      message,
      actual: match[2] ?? undefined,
      hint: "仮定または先行ステップの ID を指定してください。",
    }];
  }
  match = /^「(.+?)」の結果の単位が推定対象と一致しません。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1], "steps"),
      code: "target_unit_mismatch",
      message,
      expected: plan.unit,
      hint: `最終ステップの単位を推定対象「${plan.unit}」と一致させてください。`,
    }];
  }
  match = /^「(.+?)」は結果の計算に使われていません。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1]),
      code: "unused_node",
      message,
      hint: "不要な仮定・ステップを削除するか、最終ステップに至る計算に接続してください。",
    }];
  }
  match = /^「(.+?)」の単位の書き方を確認してください。$/.exec(message);
  if (match) {
    return [{
      path: "unit",
      code: "invalid_unit",
      message,
      actual: match[1],
      hint: "例: 円/月, 人, 件/日, ms, GiB/(秒*台)",
    }];
  }
  match = /^「(.+?)」は 下限 ≤ 中心 ≤ 上限 で指定してください。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1]),
      code: "invalid_range",
      message,
    }];
  }
  match = /^「(.+?)」のIDが重複しています。$/.exec(message);
  if (match) {
    return [{
      path: findFermiPath(plan, match[1], "id"),
      code: "duplicate_id",
      message,
    }];
  }
  return [];
}

function projectDistribution(dist, includeBins) {
  const { p10, p50, p90, min, max, bins } = dist;
  return includeBins ? { p10, p50, p90, min, max, bins } : { p10, p50, p90, min, max, bins: null };
}

function fermi(root, input) {
  const engine = require(path.join(root, "src/kakudo/js/estimation/fermi.js"));
  const plan = {
    scope: input.scope,
    unit: input.unit,
    methods: input.methods,
    checks: input.checks ?? [],
  };
  const includeBins = Boolean(input.includeBins);
  let evaluated;
  try {
    evaluated = engine.evaluate(plan);
  } catch (error) {
    const message = error?.message || "invalid_input";
    return { error: "invalid_input", message, fields: parseFermiError(plan, message) };
  }

  const methods = evaluated.methods.map((method, idx) => ({
    name: method.name,
    central: method.value,
    distribution: projectDistribution(method.distribution, includeBins),
    sensitivity: method.sensitivity,
    trace: method.trace,
    inputBasis: plan.methods[idx].assumptions.map(({ id, label, kind, unit, low, base, high, note }) => ({
      id, label, kind, unit, low, base, high, note,
    })),
  }));

  let methodComparison = null;
  if (methods.length === 2) {
    const [first, second] = methods;
    const rangesOverlap = Math.max(first.distribution.p10, second.distribution.p10)
      <= Math.min(first.distribution.p90, second.distribution.p90);
    methodComparison = {
      ratio: first.central !== 0 ? second.central / first.central : null,
      delta: second.central - first.central,
      rangesOverlap,
    };
  }

  const scenarios = [];
  for (let i = 0; i < (input.scenarios ?? []).length; i++) {
    const scenario = input.scenarios[i];
    const methodIndex = scenario.methodIndex ?? 0;
    const targetMethod = plan.methods[methodIndex];
    let updated = plan;
    for (const [assumptionId, range] of Object.entries(scenario.overrides)) {
      if (!targetMethod.assumptions.some(a => a.id === assumptionId)) {
        const message = `シナリオ「${scenario.id}」の上書き対象「${assumptionId}」が methods[${methodIndex}] の仮定にありません。`;
        return {
          error: "invalid_input",
          message,
          fields: [{
            path: `scenarios.${i}.overrides.${assumptionId}`,
            code: "unknown_assumption",
            message,
            expected: targetMethod.assumptions.map(a => a.id).join(", "),
            actual: assumptionId,
          }],
        };
      }
      try {
        updated = engine.withInputRange(updated, [{ methodIndex, assumptionId }], range);
      } catch (error) {
        const message = error?.message || "invalid_input";
        return {
          error: "invalid_input",
          message,
          fields: [{
            path: `scenarios.${i}.overrides.${assumptionId}`,
            code: "invalid_scenario_override",
            message,
          }],
        };
      }
    }
    let scenarioEval;
    try {
      scenarioEval = engine.evaluate(updated).methods[methodIndex];
    } catch (error) {
      const message = error?.message || "invalid_input";
      return {
        error: "invalid_input",
        message,
        fields: [{
          path: `scenarios.${i}`,
          code: "scenario_evaluation_failed",
          message,
        }],
      };
    }
    const baseline = methods[methodIndex].central;
    scenarios.push({
      id: scenario.id,
      label: scenario.label,
      methodIndex,
      central: scenarioEval.value,
      delta: scenarioEval.value - baseline,
      ratio: baseline !== 0 ? scenarioEval.value / baseline : null,
      distribution: projectDistribution(scenarioEval.distribution, includeBins),
    });
  }

  const assumedItems = plan.methods.flatMap(m => m.assumptions.filter(a => a.kind === "assumed"));
  const rangedItems = plan.methods.flatMap(m => m.assumptions.filter(a => a.low < a.high));
  const status = assumedItems.length || rangedItems.length ? "conditional" : "complete";
  const assumptions = [
    `三角分布モンテカルロ（試行数 ${evaluated.simulation.count}、シード ${evaluated.simulation.seed}）を使用。`,
    ...(assumedItems.length
      ? [`仮定（assumed）を含む項目: ${assumedItems.map(a => a.label).join("、")}`]
      : []),
    ...(rangedItems.length && !assumedItems.length
      ? [`レンジ指定（low < high）を含む項目: ${rangedItems.map(a => a.label).join("、")}`]
      : []),
  ];

  return {
    status,
    data: {
      scope: input.scope,
      unit: input.unit,
      methods,
      methodComparison,
      scenarios,
    },
    assumptions,
    seed: evaluated.simulation.seed,
    trials: evaluated.simulation.count,
  };
}

function information_value(root, input) {
  const planner = require(path.join(root, "src/kakudo/js/information-value/plan.js"));
  const plan = {
    schema_version: planner.VERSION,
    title: input.title,
    unit: input.unit,
    scope: input.scope ?? "",
    priorBasis: input.priorBasis ?? "仮定",
    deadlineDays: input.deadlineDays ?? null,
    budget: input.budget ?? null,
    source: null,
    actions: input.actions,
    states: input.states,
    studies: (input.studies ?? []).map(s => ({
      ...s,
      group: (s.group || "").trim() || s.id,
    })),
    excluded: [],
    checks: [],
    observations: [],
  };

  let analyzed;
  try {
    planner.validatePlan(plan);
    analyzed = planner.analyze(plan);
  } catch (error) {
    return { error: "invalid_input", message: error?.message || "invalid_input", fields: [] };
  }

  const { current, policy, planning } = analyzed;
  const actions = plan.actions;
  const baseline = {
    recommendedActionId: actions[current.action].id,
    recommendedActionLabel: actions[current.action].label,
    expectedCost: current.currentCost,
    perfectInfoCost: current.perfectCost,
    evpi: current.evpi,
    actionExpectedCosts: actions.map((action, idx) => ({
      actionId: action.id,
      label: action.label,
      expectedCost: current.expectedCosts[idx],
    })),
  };

  const recommendation = {
    kind: policy.kind,
    actionId: policy.action != null ? actions[policy.action].id : null,
    actionLabel: policy.action != null ? actions[policy.action].label : null,
    studyId: policy.study?.id ?? null,
    studyTitle: policy.study?.title ?? null,
    expectedTotalCost: policy.total,
    lowerBound: policy.lowerBound,
    researchCost: policy.researchCost,
    netBenefitVsNow: current.currentCost - policy.total,
    exhaustive: planning?.exhaustive ?? true,
  };

  const studies = analyzed.studies.map(row => ({
    id: row.study.id,
    title: row.study.title,
    group: row.study.group,
    status: row.status,
    issue: row.issue ?? null,
    cost: row.study.cost,
    waitCost: row.study.waitCost,
    days: row.study.days,
    evsi: row.evsi ?? null,
    afterCost: row.afterCost ?? null,
    totalCost: row.total ?? null,
    netBenefit: row.net ?? null,
    maxStudyCost: row.maxStudyCost ?? null,
    branches: Array.isArray(row.branches)
      ? row.branches.map((branch, idx) => ({
          outcomeId: row.study.outcomes[idx].id,
          outcomeLabel: row.study.outcomes[idx].label,
          probability: branch.probability,
          recommendedActionId: actions[branch.action].id,
          recommendedActionLabel: actions[branch.action].label,
          expectedCost: branch.cost,
        }))
      : [],
  }));

  const policyRanking = (planning?.alternatives ?? []).map(route => {
    const isStudy = route.kind === "study";
    return {
      kind: route.kind,
      id: isStudy ? route.study.id : (route.action != null ? actions[route.action].id : "now"),
      label: isStudy ? route.study.title : (route.action != null ? actions[route.action].label : "今決める"),
      expectedTotalCost: route.total,
      lowerBound: route.lowerBound,
      researchCost: route.researchCost,
      netBenefitVsNow: current.currentCost - route.total,
    };
  });

  const status = policy.kind === "uncertain" ? "partial" : "conditional";
  const assumptions = [
    `事前確率の根拠: ${plan.priorBasis}`,
    "期待費用最小化モデルで EVPI / EVSI と逐次調査ポリシーを評価。",
    ...(planning
      ? [`探索深さ: ${planning.depth}（${planning.exhaustive ? "網羅探索" : "上下界による部分探索"}）`]
      : []),
  ];

  return {
    status,
    data: {
      title: input.title,
      unit: input.unit,
      baseline,
      recommendation,
      studies,
      policyRanking,
    },
    assumptions,
  };
}

function findMinWorkers(slo, arrivalRps, serviceMs, targetMs, latencyModel) {
  const unloadedP95Ms = latencyModel ? serviceMs * latencyModel.unloadedP95 : -Math.log(0.05) * serviceMs;
  if (targetMs < unloadedP95Ms) {
    return null;
  }
  const passes = workers => {
    const res = slo.evaluateSlo({ arrivalRps, workers, serviceMs, targetMs, latencyModel });
    return res.status === "within";
  };
  if (arrivalRps === 0) {
    return passes(1) ? 1 : null;
  }
  let low = Math.max(1, Math.floor(arrivalRps * serviceMs / 1000) + 1);
  if (low > slo.MAX_WORKERS || !passes(slo.MAX_WORKERS)) {
    return null;
  }
  let high = slo.MAX_WORKERS;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (passes(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

function projectSloMetrics(slo, raw, withMinWorkers) {
  const {
    arrivalRps, workers, serviceMs, targetMs, capacityRps, utilization,
    p95Ms, unloadedP95Ms, sloLimitRps, serviceLimitMs, onTimeRatio, status, latencyModel,
  } = raw;
  return {
    arrivalRps,
    workers,
    serviceMs,
    targetMs,
    capacityRps,
    utilization,
    p95Ms: p95Ms ?? null,
    unloadedP95Ms,
    sloLimitRps: sloLimitRps ?? null,
    serviceLimitMs: serviceLimitMs ?? null,
    onTimeRatio: onTimeRatio ?? null,
    status,
    minWorkersForSlo: withMinWorkers
      ? findMinWorkers(slo, arrivalRps, serviceMs, targetMs, latencyModel ?? null)
      : null,
  };
}

function slo_scenarios(root, input) {
  const slo = require(path.join(root, "src/kakudo/js/performance/slo.js"));
  const findMin = Boolean(input.findMinWorkers);
  const scenarios = input.scenarios ?? [];
  try {
    if (input.workloadProfile) {
      const profile = input.workloadProfile;
      const arrivalMode = input.arrivalMode ?? "measured";
      const parsed = slo.readProfile(profile);
      const review = slo.reviewProfile(profile, parsed);
      const base = input.baseline;
      const baseArrival = base.arrivalRps ?? parsed.peakRps;
      const baseService = base.serviceMs ?? parsed.service?.base ?? null;
      const pending = [...review.pending];
      const conditions = [...review.conditions];
      let baselineResult = null;
      let baselineMetrics = null;
      let resolvedArrivalMode = null;

      if (baseArrival == null || baseService == null) {
        if (baseArrival == null) pending.push("想定ピーク負荷が未確認です。");
        if (baseService == null) pending.push("平均処理時間が未確認です。");
      } else {
        const evaluated = slo.evaluateParsedProfile(
          parsed,
          { arrivalRps: baseArrival, workers: base.workers, serviceMs: baseService, targetMs: base.targetMs },
          { arrivalMode, review },
        );
        baselineResult = evaluated.result;
        resolvedArrivalMode = evaluated.arrivalMode;
        pending.splice(0, pending.length, ...evaluated.pending);
        conditions.splice(0, conditions.length, ...evaluated.conditions);
        baselineMetrics = baselineResult ? projectSloMetrics(slo, baselineResult, findMin) : null;
      }

      const scenarioResults = [];
      for (let i = 0; i < scenarios.length; i++) {
        const sc = scenarios[i];
        const scArrival = sc.arrivalRps ?? baseArrival;
        const scService = sc.serviceMs ?? baseService;
        if (scArrival == null || scService == null) {
          const missingField = scArrival == null ? "arrivalRps" : "serviceMs";
          const message = `シナリオ「${sc.id}」の評価に ${missingField} が必要です（Workload Profile にも未設定）。`;
          return {
            error: "invalid_input",
            message,
            fields: [{ path: `scenarios.${i}.${missingField}`, code: "missing_required", message }],
          };
        }
        const scEval = slo.evaluateParsedProfile(
          parsed,
          {
            arrivalRps: scArrival,
            workers: sc.workers ?? base.workers,
            serviceMs: scService,
            targetMs: sc.targetMs ?? base.targetMs,
          },
          { arrivalMode, review },
        );
        const metrics = projectSloMetrics(slo, scEval.result, findMin);
        scenarioResults.push({
          id: sc.id,
          label: sc.label,
          metrics,
          p95DeltaMs: baselineMetrics && baselineMetrics.p95Ms != null && metrics.p95Ms != null
            ? metrics.p95Ms - baselineMetrics.p95Ms : null,
          sloLimitDeltaRps: baselineMetrics && baselineMetrics.sloLimitRps != null && metrics.sloLimitRps != null
            ? metrics.sloLimitRps - baselineMetrics.sloLimitRps : null,
        });
      }
      const rangeInput = base.serviceMsRange ?? parsed.service;
      const serviceRange = baselineResult && rangeInput
        ? slo.evaluateServiceRange(rangeInput, baselineResult)
            .map(({ id, result }) => ({ id, metrics: projectSloMetrics(slo, result, false) }))
        : [];
      return {
        status: pending.length > 0 ? "partial" : "conditional",
        data: {
          mode: "workload_profile",
          baseline: baselineMetrics,
          scenarios: scenarioResults,
          serviceRange,
          profileReview: {
            pending,
            conditions,
            arrivalMode: resolvedArrivalMode,
          },
        },
        assumptions: conditions.length ? conditions : ["Workload Profile の設定・計測条件に基づいて評価。"],
      };
    }

    const base = input.baseline ?? null;
    const baseRaw = base
      ? slo.evaluateSlo({
          arrivalRps: base.arrivalRps,
          workers: base.workers,
          serviceMs: base.serviceMs,
          targetMs: base.targetMs,
        })
      : null;
    const baselineMetrics = baseRaw ? projectSloMetrics(slo, baseRaw, findMin) : null;
    const scenarioResults = scenarios.map(sc => {
      const params = {
        arrivalRps: sc.arrivalRps ?? base?.arrivalRps,
        workers: sc.workers ?? base?.workers,
        serviceMs: sc.serviceMs ?? base?.serviceMs,
        targetMs: sc.targetMs ?? base?.targetMs,
      };
      const metrics = projectSloMetrics(slo, slo.evaluateSlo(params), findMin);
      return {
        id: sc.id,
        label: sc.label,
        metrics,
        p95DeltaMs: baselineMetrics && baselineMetrics.p95Ms != null && metrics.p95Ms != null
          ? metrics.p95Ms - baselineMetrics.p95Ms : null,
        sloLimitDeltaRps: baselineMetrics && baselineMetrics.sloLimitRps != null && metrics.sloLimitRps != null
          ? metrics.sloLimitRps - baselineMetrics.sloLimitRps : null,
      };
    });
    const serviceRange = baseRaw && base.serviceMsRange
      ? slo.evaluateServiceRange(base.serviceMsRange, baseRaw)
          .map(({ id, result }) => ({ id, metrics: projectSloMetrics(slo, result, false) }))
      : [];
    return {
      status: "conditional",
      data: {
        mode: "analytical",
        baseline: baselineMetrics,
        scenarios: scenarioResults,
        serviceRange,
        profileReview: null,
      },
      assumptions: ["ポアソン到着・指数サービス時間、同等な並列ワーカーを仮定。"],
    };
  } catch (error) {
    return { error: "invalid_input", message: error?.message || "invalid_input", fields: [] };
  }
}

function toTriple(range) {
  return [range.low, range.base, range.high];
}

function convertCalibration(cal) {
  if (!cal) return {};
  const out = {};
  for (const [key, val] of Object.entries(cal)) {
    if (val != null) out[key] = toTriple(val);
  }
  return out;
}

function workload(root, input) {
  const sim = require(path.join(root, "src/kakudo/js/workload/simulation.js"));
  const preset = input.preset ?? "standard";
  const limits = sim.defaults(preset);
  for (const [key, range] of Object.entries(input.limits ?? {})) {
    if (!Object.hasOwn(sim.ranges, key)) {
      const message = `未知の負荷パラメータ「${key}」です。`;
      return {
        error: "invalid_input",
        message,
        fields: [{
          path: `limits.${key}`,
          code: "unknown_limit",
          message,
          expected: Object.keys(sim.ranges).join(", "),
          actual: key,
        }],
      };
    }
    limits[key] = toTriple(range);
  }

  let scan = input.scan ?? null;
  let sourceKind = "project_scan";
  let weights = {};
  let calibrations = {};
  let simOperations = [];
  let deploymentService = "";

  if (!scan) {
    sourceKind = "synthetic";
    const spec = input.synthetic;
    if (!spec || !Array.isArray(spec.operations) || !spec.operations.length) {
      return {
        error: "invalid_input",
        message: "projectId または synthetic.operations を指定してください。",
        fields: [{ path: "synthetic.operations", code: "missing_required", message: "1 件以上の操作を指定してください。" }],
      };
    }
    deploymentService = spec.deploymentService ?? "";
    const processes = [];
    for (let i = 0; i < spec.operations.length; i++) {
      const op = spec.operations[i];
      const id = `p${i + 1}`;
      const isHttpRoute = op.trigger === "http" && op.frequency == null;
      processes.push({
        id,
        name: op.name,
        file: "synthetic",
        line: i + 1,
        kind: op.trigger === "background" ? "batch" : "api",
        inputs: { n: "items" },
        time: { category: "O(1)", expression: "O(1)", terms: [[]] },
        space: { category: "O(1)", expression: "O(1)", terms: [[]] },
        notes: [],
        routes: isHttpRoute ? [{ method: "POST", line: i + 1 }] : [],
        events: [],
      });
      const cal = convertCalibration(op.calibration);
      if (isHttpRoute) {
        weights[`${id}:1`] = op.weight ?? 1;
        if (Object.keys(cal).length) calibrations[id] = cal;
      } else {
        simOperations.push({
          process: id,
          name: op.name,
          trigger: op.trigger,
          frequency: toTriple(op.frequency),
          calibration: cal,
        });
      }
    }
    scan = {
      project: {
        name: spec.name || "synthetic-service",
        source: ".",
        source_directories: ["."],
        primary_language: "Synthetic",
        languages: [],
        runtime: [],
      },
      api_count: processes.reduce((sum, p) => sum + p.routes.length, 0),
      sql_sites: 0,
      processes,
      manifest_evidence: [],
      unanalysed: [],
      coverage: {
        status: "complete",
        inventory_incomplete: false,
        analysis_detail: "full",
        omitted_processes: 0,
        limited_processes: 0,
        unresolved_http_registrations: 0,
        eligible_files: 0,
        analysed_files: 0,
        skipped_files: 0,
        source_files: 0,
        analysed_source_files: 0,
        skipped_reasons: {},
        excluded_directories: {},
        outside_directories: [],
        redacted_directory_count: 0,
        excluded_files: [],
        bytes_read: 0,
        analysed_fraction: 1,
      },
      scan: { elapsed_ms: 0 },
    };
  }

  let profile;
  try {
    profile = sim.simulate(scan, {
      preset,
      limits,
      trials: input.trials ?? 2000,
      seed: input.seed ?? 42,
      reference_items: input.referenceItems ?? 100,
      weights,
      calibrations,
      operations: simOperations,
      database: input.database ?? {},
      ...(deploymentService ? { deployment_service: deploymentService } : {}),
    });
  } catch (error) {
    return { error: "invalid_input", message: error?.message || "invalid_input", fields: [] };
  }

  const estimates = Object.fromEntries(
    Object.entries(profile.estimates ?? {}).map(([key, value]) => {
      if (!value) return [key, null];
      const { unit, mean, p50, p80, p90, min, max } = value;
      return [key, { unit, mean, p50, p80, p90, min, max }];
    }),
  );

  const status = (profile.estimate_status === "partial" || profile.estimate_status === "analysis_only")
    ? "partial"
    : "conditional";

  return {
    status,
    data: {
      name: profile.name,
      source: sourceKind,
      estimateStatus: profile.estimate_status,
      apiCount: profile.api_count ?? 0,
      sqlSites: profile.sql_sites ?? 0,
      coverage: profile.scan_coverage ?? {},
      estimates,
      unverified: profile.unverified ?? [],
      workloadProfile: input.includeProfile ? { ...profile, trials: [] } : null,
    },
    assumptions: profile.assumptions ?? profile.simulation?.notes ?? [],
    seed: input.seed ?? 42,
    trials: input.trials ?? 2000,
  };
}

const operations = { effort, system, slo, fermi, information_value, slo_scenarios, workload };
try {
  const [, , operation, root] = process.argv;
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(operations[operation](root, input)));
} catch (error) {
  process.stdout.write(JSON.stringify({
    error: error instanceof RangeError ? "invalid_input" : "execution_failed",
    message: error?.message,
  }));
}
