(function (legacyInput, engine, legacy, scenarios, ledger, estimateInput) {
  "use strict";

  const { getInput, previewWbs, defaultProject, defaultTeam } = estimateInput;
  const studyNames = [
    ["Q-001", "外部APIの仕様と回答予定を確認", "external", 2, 120000, 4, 0.87, 0.90, "外部待ち長期化"],
    ["Q-002", "既存コードの影響範囲を調査", "technology", 3, 190000, 5, 0.82, 0.79, "技術的な追加作業"],
    ["Q-003", "移行データをサンプリング", "technology", 3, 210000, 6, 0.74, 0.84, "データ処理の追加作業"],
    ["Q-004", "非機能要件と受入条件を合意", "scope", 2, 95000, 5, 0.89, 0.92, "スコープの追加"],
    ["Q-005", "同品質の作業を対照試行", "ability", 4, 290000, 8, 0.8, 0.82, "高度人材の不足"],
    ["Q-006", "モデルとハーネスのPoC", "tools", 3, 180000, 5, 0.78, 0.85, "ツールの利用制約"],
  ];
  const studies = studyNames.map(([id, label, signal, effort, cost, days, sensitivity, specificity, information]) => ({
    id, label, signal, effort, cost, days, sensitivity, specificity, information,
    decision: "追加レビュー・外部調整の予備枠を事前購入するか",
  }));

  const options = {
    reserveCost: 1050000, lateLoss: 2900000, budgetLoss: 1660000, protectedLate: 0.55, protectedBudget: 0.35,
  };
  const investmentOptions = { initial: 4200000, maintenance: 850000, annualProjects: 4, years: 4, discount: 0.08 };

  function estimate(config = {}) {
    return legacy.estimateLegacy(getInput(config), { ledger, studies, decision: { ...options, ...config.decision } });
  }

  function comparisons(config = {}, count = 350) {
    const context = getInput(config);
    const { project, input, departed } = context;
    const base = { ...config, project: config.project ?? project.templateId ?? (project.imported ? defaultProject : project.id), departed: false };
    const make = (id, label, changes = {}) => ({ id, label, input: getInput({ ...base, ...changes }).input });
    const candidates = Object.entries(scenarios.teamModes).map(([id, label]) => make("team-" + id, label, {
      team: id, departed: false,
      preset: config.preset === "departure" ? undefined : config.preset, fixed: undefined, people: undefined,
      headcount: Math.min({ small: 3, specialists: 4 }[id] ?? 6, project.people.length),
    }));
    candidates.push({ id: "current", label: "今回の設定", input });
    for (const reviewers of [1, 2, 4]) {
      candidates.push({ id: "review-" + reviewers, label: `レビュー同時${reviewers}枠`, input: {
        ...input, settings: { ...input.settings, resources: { ...input.settings.resources, review: reviewers } },
      } });
    }
    const agentCount = [1, 2, 4, 8, 16, 32];
    for (const agents of agentCount) {
      candidates.push({ id: "agent-" + agents, label: `${agents} エージェント`,
        input: { ...input, settings: { ...input.settings, ai: true, agents, resources: { ...input.settings.resources, agent: agents } } } });
    }
    for (const n of [3, 4, 6, 8].filter(n => n <= project.people.length)) {
      candidates.push(make("count-" + n, `${n} 人で配置`, { headcount: n, preset: config.preset === "departure" ? undefined : config.preset,
        fixed: undefined, people: undefined }));
    }
    const fullRoster = departed
      ? getInput({ ...config, departed: false }).input : input;
    const withoutId = departed ?? legacyInput.departureCandidate(input.people);
    candidates.push({ id: "absence-base", label: "離脱前", input: fullRoster });
    if (fullRoster.people.length > 1) candidates.push({ id: "absence", label: withoutId + "が離脱",
      input: { ...fullRoster, fixed: {}, people: fullRoster.people.filter(person => person.id !== withoutId) } });
    for (const profile of [{ id: "speed", speed: 1.25, quality: 0.98, pricing: 2.5, label: "高性能モデル" },
      { id: "lowcost", speed: 0.76, quality: 0.66, pricing: 0.4, label: "低単価モデル" }]) {
      candidates.push({ id: profile.id, label: profile.label, input: { ...fullRoster, settings: {
        ...fullRoster.settings, ai: true,
        environment: { ...fullRoster.settings.environment, modelSpeed: profile.speed, modelQuality: profile.quality,
          model: "demo-" + profile.id },
        costs: { ...fullRoster.settings.costs, modelPerMillion: fullRoster.settings.costs.modelPerMillion * profile.pricing },
      } } });
    }
    const countTrials = Math.max(1, Math.min(count, input.settings.trials));
    const comparison = engine.compare(candidates, input.settings.objective, countTrials, input.settings.seed);
    for (const row of comparison.rows) {
      const other = candidates.find(c => c.id === row.id).input;
      const changes = [];
      for (const [key, label] of [["people", "担当者・能力"], ["fixed", "固定割当"]]) {
        if (JSON.stringify(other[key]) !== JSON.stringify(input[key])) changes.push(label);
      }
      for (const [key, label] of [["ai", "AI利用"], ["agents", "エージェント数"], ["resources", "同時枠"],
        ["environment", "開発環境"], ["costs", "単価"], ["objective", "配置目的"]]) {
        if (JSON.stringify(other.settings[key]) !== JSON.stringify(input.settings[key])) changes.push(label);
      }
      row.changes = changes;
    }
    const relevant = comparison.rows.filter(row => !/^(?:agent|review|absence|count)-/.test(row.id) && row.id !== "absence");
    const frontier = engine.pareto(relevant).map(row => row.id);
    return { ...comparison, teamFrontier: frontier, withoutId };
  }

  function investment(config = {}, trials = 350) {
    return legacy.compareInvestment(getInput(config).input, {
      environment: { docs: 1.10, tests: 1.18, structure: 1.06, harness: 1.12, harnessId: "demo-sdk-harness" },
      budget: { ...investmentOptions, ...config.investment }, trials,
    });
  }

  const api = { estimate, getInput, previewWbs, comparisons, investment, studies, options, investmentOptions, defaultProject, defaultTeam };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortWorkspace = api;
})(
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/legacy-input.js") : globalThis.Kakudo.effort.legacyInput,
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/simulation.js") : globalThis.Kakudo.effort.simulation,
  typeof module === "object" && module.exports ? require("../../src/kakudo/js/effort/legacy-estimate.js") : globalThis.Kakudo.effort.legacyEstimate,
  typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios,
  typeof module === "object" && module.exports ? require("./ledger-data.js") : globalThis.effortLedger,
  typeof module === "object" && module.exports ? require("./estimate-input.js") : globalThis.EffortEstimateInput,
);
