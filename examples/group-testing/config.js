(function (ledger) {
  "use strict";

  const fields = {
    count: ["E-001", "製品数", 1],
    rate: ["E-002", "基準不良率", "any"],
    maxPool: ["E-003", "設備の最大容量", 1],
    groupSize: ["E-004", "プールサイズ", 1],
    machineCount: ["E-005", "検査設備数", 1],
    individualMinutes: ["E-006", "個別検査時間", "any"],
    poolMinutes: ["E-007", "混合検査時間", "any"],
    individualCost: ["E-008", "個別検査費用", "any"],
    poolCost: ["E-009", "混合検査費用", "any"],
    individualSensitivity: ["E-010", "個別検査の感度", "any"],
    individualSpecificity: ["E-011", "個別検査の特異度", "any"],
    poolSensitivity: ["E-012", "混合検査の基準感度", "any"],
    poolSpecificity: ["E-013", "混合検査の特異度", "any"],
    dilution: ["E-014", "希釈係数", "any"],
    budget: ["E-015", "1日あたりの予算", "any"],
    riskLimit: ["E-016", "見逃しリスク上限", "any"],
    holdLimit: ["E-017", "未確定割合の上限", "any"],
    trials: ["E-018", "選定用の日数", 1],
    validationTrials: ["E-047", "評価用の日数", 1],
    seed: ["E-019", "乱数シード", 1],
    lines: ["E-020", "製造ライン数", 1],
    lotsPerLine: ["E-021", "ラインあたりのロット数", 1],
    faultChance: ["E-025", "設備異常の発生確率", "any"],
  };

  const value = (id) => ledger.estimates[id].typical;
  const assumptions = Object.freeze({
    lineMultiplier: value("E-022"),
    lotMultiplier: value("E-023"),
    faultMultiplier: value("E-024"),
    priorSpread: value("E-026"),
    fastShare: value("E-027"),
    fastCapacity: value("E-028"),
    fastTime: value("E-029"),
    fastCost: value("E-030"),
    collectWork: value("E-031"),
    mixWork: value("E-032"),
    retestWork: value("E-033"),
    wage: value("E-034"),
    collectionCrew: value("E-035"),
    randomPasses: value("E-036"),
    confidence: value("E-037") / 100,
  });

  const defectModels = {
    independent: "一様・独立",
    line: "特定ラインに集中",
    lot: "特定ロットに集中",
    fault: "設備異常による急増",
    prior: "製品別の事前不良確率",
  };
  const defaults = Object.freeze({
    ...Object.fromEntries(Object.entries(fields).map(([key, [id]]) => [key, value(id)])),
    defectModel: "independent",
    defectiveCountMode: "unknown",
    knownDefectives: null,
    ideal: true,
    dilutionModel: "exponential",
    repeats: 1,
    verify: true,
    budgetEnabled: false,
    objective: "cost",
  });

  const presets = [
    { id: "stable", label: "安定した製造工程", description: "低い不良率で、混合検査の効果を比べます。", overrides: {} },
    { id: "fault", label: "設備異常", description: "一部の日に、異常が起きたロットの不良率が上がります。",
      overrides: { defectModel: "fault", groupSize: value("E-038") } },
    { id: "dilution", label: "希釈効果", description: "プールが大きいと、少数の不良品が陽性になりにくくなります。",
      overrides: { ideal: false, dilution: value("E-039"), groupSize: value("E-040") } },
    { id: "speed", label: "高速検査", description: "設備を増やし、検査の待ち時間と完了時間を比べます。",
      overrides: { objective: "time", machineCount: value("E-041"), individualMinutes: value("E-042") } },
    { id: "quality", label: "品質重視", description: "見逃し上限を引き下げ、過半数判定のために反復測定します。",
      overrides: { ideal: false, riskLimit: value("E-043"), dilution: value("E-044"), trials: value("E-045"),
        validationTrials: value("E-045"), repeats: value("E-046") } },
  ];

  function settings(overrides = {}) {
    const config = { ...defaults, ...overrides };
    for (const [key, [id, label, step]] of Object.entries(fields)) {
      const { low, high } = ledger.estimates[id];
      const number = config[key];
      if (!Number.isFinite(number) || number < low || number > high || (step === 1 && !Number.isInteger(number))) {
        throw new RangeError(`${label}は${low}〜${high}の範囲で入力してください。`);
      }
    }
    config.groupSize = Math.min(config.groupSize, config.maxPool);
    if (!Object.hasOwn(defectModels, config.defectModel)) throw new RangeError("不良発生モデルを選んでください。");
    if (config.defectiveCountMode === "known") {
      const known = config.knownDefectives;
      if (!Number.isInteger(known) || known < 0 || known > config.count) {
        throw new RangeError(`既知の不良品数は0〜${config.count}の整数で入力してください。`);
      }
    } else if (config.defectiveCountMode === "unknown") {
      config.knownDefectives = null;
    } else {
      throw new RangeError("不良品数の前提を選んでください。");
    }
    if (!["exponential", "hyperbolic", "none"].includes(config.dilutionModel)) throw new RangeError("希釈モデルを選んでください。");
    if (![1, 3, 5].includes(config.repeats)) throw new RangeError("測定回数は1、3、5から選んでください。");
    if (!["cost", "time"].includes(config.objective)) throw new RangeError("比較する目的を選んでください。");
    return config;
  }

  const api = { assumptions, defaults, defectModels, fields, ledger, presets, settings };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.GroupTestingConfig = api;
})(typeof module === "object" && module.exports ? require("./ledger-data.js") : globalThis.groupTestingLedger);
