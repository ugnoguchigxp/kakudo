((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const api = factory(common ? require("./ledger-data.js") : root.qualityLedgerData);
  if (common) module.exports = api;
  else root.qualityData = api;
})(globalThis, (ledger) => {
  "use strict";

  const settings = [
    ["E-001", "qualityScale", "基準不良リスク"],
    ["E-002", "difficultyScale", "製品難易度の強さ"],
    ["E-003", "capacityScale", "月産能力"],
    ["E-004", "historyScale", "過去の品質変化"],
    ["E-005", "transferCost", "移管費用"],
    ["E-006", "projectEffect", "改善プロジェクトの低減率"],
    ["E-007", "projectCost", "改善プロジェクトの基準額"],
    ["E-008", "budget", "改善投資の総予算"],
    ["E-009", "transferLimit", "発地・製品ごとの移管上限"],
    ["E-010", "target", "全社不良率の目標上限"],
    ["E-011", "directEffect", "施策の直接効果（合成研究）"],
    ["E-012", "unstableEffect", "工程不安定の影響（合成研究）"],
    ["E-013", "stabilityGain", "工程の安定化（合成研究）"],
    ["E-014", "costScale", "製造原価"],
    ["E-015", "shockEffect", "工程異常の影響（合成研究）"],
  ].map(([id, key, label]) => ({ id, key, label, ...ledger.estimates[id] }));

  const defaults = Object.fromEntries(settings.map(({ key, typical }) => [key, typical]));
  const utilizationBands = [
    { start: 0, factor: 1 },
    { start: ledger.estimates["E-016"].typical, factor: ledger.estimates["E-018"].typical },
    { start: ledger.estimates["E-017"].typical, factor: ledger.estimates["E-019"].typical },
  ];
  const seed = 314159;
  const months = Array.from({ length: 24 }, (_, index) =>
    `${2024 + Math.floor(index / 12)}/${String(index % 12 + 1).padStart(2, "0")}`);

  const periods = {
    annual: { label: "12か月ずつ", before: [0, 11], after: [12, 23] },
    quarter: { label: "第4四半期どうし", before: [9, 11], after: [21, 23] },
    month: { label: "12月どうし", before: [11, 11], after: [23, 23] },
    rollout: { label: "移管直前と直後の3か月", before: [9, 11], after: [12, 14] },
  };

  // Rates and costs refer to the same product and nominal equipment.
  const factories = [
    ["F01", "名古屋", 0.011, 13500, 1250, 1.30, []],
    ["F02", "ブルノ", 0.015, 11700, 1080, 1.12, ["P03", "P07"]],
    ["F03", "ペナン", 0.020, 11600, 950, 1.05, ["P04", "P08"]],
    ["F04", "蘇州", 0.027, 12200, 840, 0.94, ["P02", "P07"]],
    ["F05", "モンテレイ", 0.037, 12800, 730, 0.90, ["P03", "P10"]],
    ["F06", "バクニン", 0.049, 14000, 650, 0.82, []],
  ].map(([id, name, quality, capacity, cost, projectFactor, unavailable]) =>
    ({ id, name, quality, capacity, cost, projectFactor, unavailable }));

  const products = [
    ["P01", "標準ハウジング", 0.46, 1.60],
    ["P02", "取付ブラケット", 0.62, 1.29],
    ["P03", "伝動シャフト", 0.76, 1.12],
    ["P04", "放熱プレート", 0.91, 1.10],
    ["P05", "制御ボックス", 1.08, 1.05],
    ["P06", "精密ギア", 1.38, 0.91],
    ["P07", "計測センサー", 1.64, 0.85],
    ["P08", "耐圧バルブ", 1.89, 0.77],
    ["P09", "光学モジュール", 2.60, 0.72],
    ["P10", "新型アクチュエータ", 2.35, 0.68, 16],
  ].map(([id, name, difficulty, weight, launch = 0]) =>
    ({ id, name, difficulty, weight, launch, precision: difficulty > 1.2 }));

  const origins = [10400, 8600, 6800, 4900, 2700, 1600];
  const destinations = [2800, 4100, 5300, 7100, 9000, 10400];
  const presets = {
    improve: {
      label: "全工場で改善、全社で悪化",
      description: "低不良率の工場から、基準不良率が高い工場へ生産を移管しました。各工場では工程改善を進めています。",
      before: origins,
      after: destinations,
      rateShift: [-0.20, -0.21, -0.19, -0.20, -0.22, -0.21],
      demandShift: 0.08,
    },
    worsen: {
      label: "全工場で悪化、全社で改善",
      description: "生産を基準不良率の低い工場へ移しました。同じ時期に各工場で不良リスクが上がっています。",
      before: destinations,
      after: origins,
      rateShift: [0.22, 0.24, 0.22, 0.25, 0.26, 0.24],
      demandShift: -0.06,
    },
    hotspot: {
      label: "全社で改善、一部工場で深刻な悪化",
      description: "複数の工場で改善しましたが、バクニンでは工程不良が急増し、生産数量が減りました。",
      before: [8300, 7300, 6600, 5700, 4900, 3500],
      after: [10500, 8200, 7200, 5800, 4600, 1600],
      rateShift: [-0.33, -0.30, -0.34, -0.31, -0.30, 0.91],
      demandShift: 0.04,
    },
    ranking: {
      label: "担当製品の難易度で工場評価が逆転",
      description: "名古屋は難しい製品を、バクニンは比較的作りやすい製品を主に担当します。両工場を同じ製品構成で比べます。",
      before: [6900, 7200, 6700, 6900, 6700, 7200],
      after: [7800, 7000, 6500, 6800, 6600, 7900],
      rateShift: [-0.06, -0.06, -0.06, -0.06, -0.06, -0.06],
      demandShift: 0.04,
    },
  };

  const clamp = (value, lower, upper) => Math.min(upper, Math.max(lower, value));
  const rankingQuality = { F01: 0.018, F06: 0.023 };
  const plantQuality = (plant, preset) => preset === "ranking" ? rankingQuality[plant.id] ?? plant.quality : plant.quality;

  function randomSource(initialSeed) {
    let state = initialSeed >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), state | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  function binomial(n, probability, random) {
    if (probability <= 0 || n === 0) return 0;
    if (probability >= 1) return n;
    if (probability > 0.5) return n - binomial(n, 1 - probability, random);
    // The count of geometric gaps that fit in n Bernoulli trials has a binomial distribution.
    const logFailure = Math.log1p(-probability);
    let count = 0;
    let position = 0;
    while (true) {
      position += 1 + Math.floor(Math.log1p(-random()) / logFailure);
      if (position > n) return count;
      count += 1;
    }
  }

  function apportion(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (!sum) {
      if (total) throw new RangeError("A positive quantity requires positive weights");
      return weights.map(() => 0);
    }
    const quotas = weights.map((weight) => total * weight / sum);
    const counts = quotas.map(Math.floor);
    const remainder = total - counts.reduce((a, b) => a + b, 0);
    const order = quotas.map((quota, i) => ({ i, fraction: quota - counts[i] }))
      .sort((a, b) => b.fraction - a.fraction || a.i - b.i);
    for (const { i } of order.slice(0, remainder)) counts[i] += 1;
    return counts;
  }

  function generate({ model = "network", preset = "improve", assumptions = defaults, initialSeed = seed } = {}) {
    const scenario = presets[preset];
    const simple = model === "simple";
    const plantList = simple ? [factories[0], factories[5]] : factories;
    const productList = simple ? [products[0], products[8]] : products;
    const rows = [];
    for (let month = 0; month < months.length; month += 1) {
      const rollout = month < 12 ? 0 : [0.80, 0.90][month - 12] ?? 1;
      const seasonal = 1 + 0.045 * Math.sin((month % 12 + 0.5) * Math.PI / 6);
      for (const plant of plantList) {
        const fi = factories.indexOf(plant);
        const monthSeed = (initialSeed + (month + 1) * 45599 + fi * 1097) >>> 0;
        const random = randomSource(monthSeed);
        const intended = scenario.before[fi] * (1 - rollout) + scenario.after[fi] * rollout;
        const total = Math.round(intended * seasonal * (0.975 + random() * 0.05));
        const family = productList.filter(({ id, launch }) => month >= launch && !plant.unavailable.includes(id));
        const weights = family.map((product) => {
          const demand = product.precision ? 1 + scenario.demandShift * rollout : 1;
          let assignment = 1 + 0.16 * Math.sin(fi + products.indexOf(product));
          if (preset === "ranking" && (fi === 0 || fi === 5)) {
            assignment = product.precision === (fi === 0) ? 9 : 1;
          }
          return product.weight * demand * assignment * (0.98 + random() * 0.04);
        });
        const counts = apportion(total, weights);
        const load = total / plant.capacity;
        const quality = plantQuality(plant, preset);
        for (const [pi, product] of family.entries()) {
          const difficulty = product.difficulty ** (assumptions.difficultyScale / 100);
          const shift = 1 + scenario.rateShift[fi] * rollout * assumptions.historyScale / 100;
          const routeRate = quality * assumptions.qualityScale / 100 * difficulty * shift * (0.99 + 0.025 * load);
          const lineWeights = simple ? [1] : product.precision ? [0.28, 0.72] : [0.74, 0.26];
          const lineCounts = apportion(counts[pi], lineWeights);
          for (const [li, count] of lineCounts.entries()) {
            const equipment = simple ? 1 : [1.12, 0.83][li];
            const expectedRate = clamp(routeRate * equipment, 0, 1);
            const cellRandom = randomSource(monthSeed + (products.indexOf(product) + 1) * 683 + li * 211);
            rows.push({ month, factory: plant.id, product: product.id, line: `${plant.id}-L${li + 1}`,
              count, defects: binomial(count, expectedRate, cellRandom), expectedRate, difficulty, load, equipment });
          }
        }
      }
    }
    return { rows, factories: plantList.map((plant) => ({ ...plant, quality: plantQuality(plant, preset) })),
      products: productList, initialSeed };
  }

  function periodRows(rows, [first, last]) {
    return rows.filter(({ month }) => month >= first && month <= last);
  }

  return { ledger, settings, defaults, utilizationBands, seed, months, periods, presets, generate, periodRows, randomSource, binomial, apportion, clamp };
});
