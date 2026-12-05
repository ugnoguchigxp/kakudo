(function (scenarios) {
  "use strict";

  const taskRates = {
    requirements: 1.31, fit: 1.77, architecture: 2.57, detail: 0.44, implementation: 2.08, review: 0.49,
    unit: 0.29, integration: 0.86, system: 0.74, regression: 0.32, performance: 3.4, security: 0.94,
    migration: 3.2, infrastructure: 3.7, environment: 2.35, release: 2.75, handover: 1.47,
    management: 2.11, coordination: 0.59,
  };
  const domains = {
    web: ["購買申請", "棚卸", "取引先照会"], change: ["請求照合", "発注バッチ", "通知条件"],
    if: ["配送先確認とWebhook認証", "出荷明細マスターデータ照合", "在庫APIの障害復旧・テストデータ作成"],
    cloud: ["検証環境の復旧", "監視構成", "認証 IaC"], migration: ["契約履歴", "製品台帳", "顧客マスター"],
    rollout: ["物流センター展開", "端末初期設定", "拠点別受入"], agents: ["定型クライアント", "照会UI", "型定義とユニットテスト"],
    sdk: ["監査ログ SDK", "認証トークン更新", "共通APIモック"],
  };

  function metadata(project) {
    return {
      family: project.family, stack: project.stack, novelty: project.novelty, complexity: project.complexity, quality: project.quality,
      nonfunctional: project.constraints.join(" "), team: "社内主体", experience: "混成", ai: "off", reuse: project.reuse,
      dependencies: project.external.map(item => item.id), synthetic: true, completed: true,
    };
  }

  const records = [];
  for (const project of scenarios.projects) {
    const tasks = project.requirements.reduce((total, req) => total + req.metrics.units, 0);
    const meta = metadata(project);
    for (let replicate = 0; replicate < 3; replicate++) {
      const variant = domains[project.id][replicate];
      const date = ["2024-09-20", "2025-04-04", "2025-11-14"][replicate];
      const size = Math.max(4, Math.round(tasks * [0.7, 1.2, 0.9][replicate]));
      const projectRate = [8.2, 9.9, 8.6][replicate] + (project.complexity === "高" ? 1.6 : 0);
      records.push({ ...meta, id: `H-${project.id}-${replicate + 1}`, level: "project", text: `${variant} / ${project.title}`,
        availableAt: date, size, unit: "units", effort: +(size * projectRate).toFixed(2) });
      for (const [stage, rate] of Object.entries(taskRates)) {
        const [name, deliverable, , , unit] = scenarios.stages[stage];
        const dimension = project.requirements.map(req => req.metrics[unit] ?? 0).reduce((total, value) => total + value, 0)
          || project.counts[unit] || project.requirements.length;
        const count = Math.max(1, Math.round(dimension * [0.33, 0.48, 0.39][replicate]));
        records.push({ ...meta, id: `H-${project.id}-${replicate + 1}-${stage}`, level: "task", stage,
          text: `${name} / ${variant} / ${deliverable}`, availableAt: date, size: count, unit,
          effort: +(count * rate * [0.91, 1.18, 1.04][replicate] * (project.complexity === "高" ? 1.18 : 1)).toFixed(2) });
      }
    }
  }

  const observations = scenarios.projects.flatMap(project => [
    ["P01", "implementation", 3.5, 5.2, true, true, true, 1.0],
    ["P02", "implementation", 1.8, 6.7, true, true, true, 1.0],
    ["P02", "unit", 1.4, 5.3, true, true, true, 0.95],
    ["P02", "implementation", 1.5, 6.7, true, true, true, 1.0],
    ["P04", "unit", 3.2, 5.3, true, false, false, 0.92],
    ["P01", "implementation", 4.8, 6, false, false, false, 1.0],
    ["P03", "integration", 3.1, 4, true, true, true, 0.62],
  ].map(([personId, stage, generationHumanDays, eligibleDays, generated, completed, accepted, suitability], i) => ({
    id: `T-${project.id}-${i + 1}`, personId, stage, size: i % 3 + 3, difficulty: 1, stack: project.stack,
    model: "demo-standard", harness: "demo-harness", agents: 4, availableAt: `2025-0${5 + i % 4}-2${i + 1}`,
    humanDays: generationHumanDays + 2.5, generationHumanDays, agentDays: 0.5 + i * 0.1, reviewDays: 0.5,
    reworkDays: accepted ? 0.3 : 0.9, testDays: 0.6, aiCost: 900 + i * 220,
    quality: accepted ? 0.99 : 0.65, accepted, completed, generated, suitability, environmentFit: 0.89,
    acceptance: project.quality, synthetic: true,
    control: { eligibleDays, size: i % 3 + 3, difficulty: 1, stack: project.stack, accepted: true,
      acceptance: project.quality, availableAt: "2025-03-20" },
  })));

  const api = { records, observations };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortHistory = api;
})(typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios);
