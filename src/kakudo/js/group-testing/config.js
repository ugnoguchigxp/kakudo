(() => {
  "use strict";

  const fields = (names, low, high, integer) => Object.fromEntries(names.split(" ").map(key => [key, { low, high, integer }]));
  const bounds = {
    ...fields("count maxPool groupSize machineCount trials validationTrials lines lotsPerLine", 1, Infinity, true),
    ...fields("seed", 0, 4294967295, true),
    ...fields("rate riskLimit holdLimit individualSensitivity individualSpecificity poolSensitivity poolSpecificity faultChance", 0, 100, false),
    ...fields("individualMinutes poolMinutes", 0, Infinity, false),
    ...fields("individualCost poolCost dilution budget", 0, Infinity, false),
  };

  const defectModels = new Set(["independent", "line", "lot", "fault", "prior"]);

  function normalizeSettings(input, inputBounds = {}) {
    const config = { ...input };
    for (const [key, defaultBounds] of Object.entries(bounds)) {
      const { low, high, label, integer } = { ...defaultBounds, label: key, ...inputBounds[key] };
      const number = config[key];
      if (!Number.isFinite(number) || number < low || number > high || (integer && !Number.isInteger(number))) {
        throw new RangeError(`${label}は${low}〜${high}の範囲で入力してください。`);
      }
    }
    const assumptions = config.assumptions;
    for (const key of ["lineMultiplier", "lotMultiplier", "faultMultiplier", "priorSpread", "fastShare", "fastCapacity",
      "fastTime", "fastCost", "collectWork", "mixWork", "retestWork", "wage"]) {
      if (!Number.isFinite(assumptions?.[key]) || assumptions[key] < 0) {
        throw new RangeError(key + " は0以上の数値を指定してください。");
      }
    }
    if (assumptions.fastShare > 1 || assumptions.fastCapacity > 1 || assumptions.priorSpread > 1 ||
        !Number.isInteger(assumptions.randomPasses) || assumptions.randomPasses < 1 ||
        !Number.isInteger(assumptions.collectionCrew) || assumptions.collectionCrew < 1 ||
        !(assumptions.confidence > 0 && assumptions.confidence < 1)) {
      throw new RangeError("検査計画の比率、人数、試行数、信頼水準を確認してください。");
    }
    config.groupSize = Math.min(config.groupSize, config.maxPool);
    if (!defectModels.has(config.defectModel)) throw new RangeError("不良発生モデルを選んでください。");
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

  const api = { normalizeSettings };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).groupTesting ??= {}).config = api;
})();
