const shippingScenario = (() => {
  "use strict";

  const input = typeof module === "object" && module.exports
    ? require("../../src/kakudo/js/shipping/scenario.js") : globalThis.Kakudo.shipping.scenario;
  const { modes } = input;
  const factoryId = (index) => `F${String(index + 1).padStart(2, "0")}`;

  function sampleRestraint() {
    return { enabled: true, name: "実演用・取付グリッド付き固定床", pitchMm: 10, clearanceMm: 28,
      blockDepthMm: 28, blockWidthMm: 60, blockHeightMm: 90, blockOffsetMm: 5, blockKn: 5, blockKg: 0.5,
      beltKn: 8, beltKg: 0.45, beltLengthMm: 600, lugHeightMm: 250, lugKn: 9, anchorKn: 10,
      baseStopKn: 8, unitKg: 1800, unitKn: 18, liftG: 0.2, deckHorizontalKn: 260, deckVerticalKn: 200, reserveKg: 330 };
  }

  function sampleGroupedRestraint(type) {
    const bayCount = type.length < 7000 ? 2 : 4;
    const pairs = bayCount === 2 ? 8 : 12;
    return {
      enabled: true, method: "group", name: "実演用・床リング付きドライコンテナ",
      bayCount, bayGapMm: 24, endClearanceMm: 50, sideClearanceMm: 65, baseMm: 60, postMm: 30, capMm: 30, capGapMm: 10,
      unitKg: 4300, unitKn: 48, kitKg: 160, friction: 0.7, capKn: bayCount === 2 ? 40 : 30,
      anchorKn: 7, sideRailKn: pairs * 7, anchorHeightMm: 30, anchorInsetMm: 20,
      anchorXsMm: Array.from({ length: pairs }, (_, index) => Math.round((index + 0.5) * type.length / pairs)),
      stfKn: 5, beltKn: 8, beltKg: 1.8, beltLengthMm: 8000, beltWidthMm: 50, liftG: 0.2,
      reserveKg: bayCount * 160 + pairs * 1.8,
    };
  }

  const containers = [
    { id: "20GP", name: "20 ft 標準", length: 5900, width: 2352, height: 2395, doorWidth: 2340, doorHeight: 2292, tareKg: 2350, payloadKg: 28130 },
    { id: "40GP", name: "40 ft 標準", length: 12032, width: 2352, height: 2395, doorWidth: 2340, doorHeight: 2292, tareKg: 3750, payloadKg: 28750 },
    { id: "40HC", name: "40 ft 背高", length: 12032, width: 2350, height: 2700, doorWidth: 2340, doorHeight: 2597, tareKg: 3900, payloadKg: 28600 },
  ];

  const parts = [
    ["駆動軸", 980, 760, 500, 24, 9.2, 24, 2],
    ["軸受ユニット", 820, 620, 470, 36, 4.8, 18, 3],
    ["歯車セット", 930, 710, 620, 30, 8.7, 24, 2],
    ["ブラケット", 760, 580, 410, 60, 2.6, 16, 3],
    ["モーター部品", 1120, 820, 610, 18, 19.8, 31, 2],
    ["ハーネス", 860, 680, 570, 40, 3.2, 21, 2],
    ["バルブ本体", 980, 750, 640, 24, 17.5, 29, 2],
    ["シールキット", 660, 520, 360, 100, 1.2, 14, 3],
    ["ハウジング", 1200, 800, 1240, 12, 25.5, 30, 2],
    ["放熱プレート", 1040, 780, 560, 30, 8.8, 22, 2],
    ["ポンプ部品", 1080, 790, 680, 20, 18.4, 30, 2],
    ["フィルター", 780, 690, 720, 48, 3.6, 20, 3],
    ["制御モジュール", 920, 720, 650, 24, 7.8, 21, 1],
    ["端子台", 650, 470, 380, 96, 1.7, 15, 3],
    ["位置センサー", 620, 480, 430, 80, 1.5, 15, 2],
    ["操作パネル", 1150, 830, 710, 16, 11.3, 27, 1],
    ["ガイドレール", 1780, 430, 400, 24, 6.8, 22, 2],
    ["取付金具", 780, 600, 450, 60, 2.9, 18, 3],
    ["スペーサー", 680, 500, 360, 100, 1.3, 16, 3],
    ["保護カバー", 1060, 790, 700, 18, 5.5, 22, 1],
  ].map(([name, length, width, height, unitsPerPack, unitKg, packageKg, stack], index) => ({
    id: `P${String(index + 1).padStart(2, "0")}`,
    name, length, width, height, unitsPerPack, unitKg, packageKg, stack, rotate: name !== "ガイドレール",
    maxTopKg: Math.round((unitKg * unitsPerPack + packageKg) * (stack - 1) * 1000) / 1000,
    mixedStack: stack > 1, floorOnly: name === "ハウジング",
    factoryId: factoryId(index % 10),
  }));

  const factories = [
    ["仙台", 720, 0, 2], ["郡山", 610, 0, 2], ["宇都宮", 510, 1, 1], ["太田", 440, 0, 1],
    ["横浜", 345, 0, 1], ["諏訪", 240, 1, 1], ["浜松", 125, 1, 1], ["豊田", 45, 1, 1],
    ["東大阪", 180, 0, 1], ["倉敷", 430, 0, 2],
  ].map(([name, distanceKm, readyDay, roadDays], index) => ({
    id: factoryId(index), name, readyDay,
    transport: {
      truck: { distanceKm, days: roadDays, payloadKg: 12000, daysOut: [0, 1, 2, 3, 4, 5, 6], slots: 2, yen: 35000 + distanceKm * 180 },
      rail: { distanceKm: Math.round(distanceKm * 1.12), days: roadDays + 1, payloadKg: 14000, daysOut: [0, 2, 4, 6], slots: 2, yen: 54000 + distanceKm * 75 },
    },
    stock: Object.fromEntries(parts.map((part, partIndex) => [part.id, part.factoryId === factoryId(index) ? 26 + partIndex % 4 : 0])),
  }));

  const destinations = [
    ["US", "アメリカ", "ロサンゼルス", 6, 20500, 5],
    ["EU", "ヨーロッパ", "ロッテルダム", 8, 23500, 4],
    ["SA", "南米", "サントス", 8, 22000, 3],
    ["TH", "タイ", "レムチャバン", 5, 22000, 3],
  ].map(([id, name, port, cutoffDay, loadKg, scale], index) => ({
    id, name, port, cutoffDay, loadKg,
    slots: { "20GP": 1, "40GP": 1, "40HC": 1 },
    demand: Object.fromEntries(parts.map(({ id: partId, unitsPerPack }, partIndex) => {
      const cases = scale + (partIndex + index) % 3 - 1;
      return [partId, { minimum: cases * unitsPerPack - index * 2, target: (cases + 1 + partIndex % 2) * unitsPerPack }];
    })),
  }));

  function sampleHistory() {
    let state = 1729;
    const random = () => ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32);
    return Array.from({ length: 40 }, () => factories.flatMap((factory) => modes.map((mode) => {
      const { distanceKm, days } = factory.transport[mode];
      // Synthetic patterns give the two modes different distance effects, including short rail transfers.
      const late = mode === "rail" ? 0.08 + 0.27 * Math.exp(-distanceKm / 230) : 0.05 + Math.min(0.34, distanceKm / 2100);
      const delay = random() < late ? (random() < 0.72 ? 1 : random() < 0.86 ? 2 : 3) : 0;
      return { mode, distanceKm, plannedDays: days, actualDays: days + delay };
    }))).flat();
  }

  function sample(preset = "standard") {
    const types = containers.map((type) => ({
      ...type, restraint: preset === "individual" ? sampleRestraint() : sampleGroupedRestraint(type),
      securingMaterials: preset === "individual" ? [0, type.width - 160].map((y) => ({
        name: "扉側の木製当て木", x: type.length - 200, y, length: 200, width: 160, height: 120, kg: 2,
      })) : [],
    }));
    const result = structuredClone({ securingKg: 146, parts, factories, destinations, containers: types,
      domestic: { typeId: "20GP", securingKg: 76, onTimePct: 90 },
      warehouse: { capacityM3: 145, handlingDays: 1, yenPerPackDay: 110 },
      history: { source: "合成実績", records: sampleHistory() },
    });
    if (preset === "late") result.factories.find(({ name }) => name === "豊田").readyDay = 8;
    if (preset === "limited") result.destinations[0].slots = { "20GP": 1, "40GP": 0, "40HC": 0 };
    if (preset === "warehouse") result.warehouse.capacityM3 = 45;
    const seaDays = [16, 30, 37, 9];
    const localDays = [3, 3, 4, 2];
    for (const [index, route] of result.destinations.entries()) {
      const departureDay = route.cutoffDay + (route.id === "TH" ? 1 : 2);
      const arrivalDay = departureDay + seaDays[index] + localDays[index];
      route.local = { enabled: true, departureDay, seaDays: seaDays[index], localDays: localDays[index], horizonDay: arrivalDay + 17,
        useForDemand: preset === "inventory", stock: Object.fromEntries(parts.map((part, partIndex) => {
          const dailyUse = Math.ceil(route.demand[part.id].target / 15);
          const onHand = dailyUse * (arrivalDay + [-3, 0, 3, 7, 12][partIndex % 5]);
          return [part.id, { onHand, dailyUse }];
        })) };
    }
    return result;
  }

  return { ...input, sample, sampleRestraint, sampleGroupedRestraint };
})();

if (typeof module === "object" && module.exports) module.exports = shippingScenario;
