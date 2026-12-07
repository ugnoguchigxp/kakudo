const shippingScenario = (() => {
  "use strict";

  const inventory = typeof module === "object" && module.exports ? require("./inventory.js") : destinationInventory;
  const securing = typeof module === "object" && module.exports ? require("./securing.js") : containerSecuring;

  const modes = ["truck", "rail"];
  const modeNames = { truck: "コンテナトラック", rail: "コンテナ鉄道" };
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

  function invalid(label, requirement) {
    throw new Error(`${label}は${requirement}を指定してください。`);
  }

  function record(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid(label, "項目の組");
    return value;
  }

  function integer(value, label, minimum = 0) {
    if (!Number.isSafeInteger(value) || value < minimum) invalid(label, `${minimum}以上の整数`);
    return value;
  }

  function grams(value, label, minimum = 0) {
    const result = Math.round(value * 1000);
    if (typeof value !== "number" || !Number.isSafeInteger(result) || result / 1000 !== value || result < minimum) {
      invalid(label, minimum ? "0より大きいkg値（小数第3位まで）" : "0以上のkg値（小数第3位まで）");
    }
    return result;
  }

  function labelText(value, label) {
    if (typeof value !== "string" || !value.trim()) invalid(label, "空欄でない文字列");
    return value.trim();
  }

  function uniqueEntries(entries, label, convert) {
    if (!Array.isArray(entries) || entries.length === 0) invalid(label, "1件以上の一覧");
    const ids = new Set();
    return entries.map((value) => {
      const entry = record(value, label);
      const { id } = entry;
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(id) || ids.has(id)) {
        invalid(`${label}のコード`, "重複しない半角英数字・ハイフン・アンダースコア");
      }
      ids.add(id);
      return convert(entry, `${label} ${id}`);
    });
  }

  function dimensions(entry, label) {
    const length = integer(entry.length, `${label}の長さ（mm）`, 1);
    const width = integer(entry.width, `${label}の幅（mm）`, 1);
    const height = integer(entry.height, `${label}の高さ（mm）`, 1);
    return { length, width, height, volume: integer(length * width * height, `${label}の体積（mm³）`, 1) };
  }

  function flag(value, label) {
    if (value === undefined) return false;
    if (typeof value !== "boolean") invalid(label, "可否");
    return value;
  }

  function packagedPart(part, label = `部品 ${part.id}`) {
    const unitsPerPack = integer(part.unitsPerPack, `${label}の入数`, 1);
    const unitGrams = grams(part.unitKg, `${label}の部品質量`, 1);
    const base = dimensions(part, label);
    const additional = part.additionalPackaging === undefined ? {} : record(part.additionalPackaging, `${label}の追加梱包材`);
    const packagingGrams = grams(part.packageKg, `${label}の梱包材質量`)
      + grams(additional.kg ?? 0, `${label}の追加梱包材質量`);
    const size = dimensions({
      length: base.length + integer(additional.length ?? 0, `${label}の追加長さ（mm）`),
      width: base.width + integer(additional.width ?? 0, `${label}の追加幅（mm）`),
      height: base.height + integer(additional.height ?? 0, `${label}の追加高さ（mm）`),
    }, `${label}の梱包後`);
    const grossGrams = integer(unitGrams * unitsPerPack + packagingGrams, `${label}の梱包総質量（g）`, 1);
    const stack = integer(part.stack, `${label}の段積み上限`, 1);
    const maxTopGrams = part.maxTopKg === undefined
      ? Math.min(Number.MAX_SAFE_INTEGER, grossGrams * (stack - 1))
      : grams(part.maxTopKg, `${label}の許容上載荷重`);
    const mixedStack = flag(part.mixedStack, `${label}の異品目段積み`);
    const floorOnly = flag(part.floorOnly, `${label}の床置き指定`);
    if (mixedStack && part.maxTopKg === undefined) invalid(`${label}の異品目段積み`, "許容上載荷重も明示");
    if (typeof part.rotate !== "boolean") invalid(`${label}の平面回転`, "可否");
    return { ...part, ...size, name: labelText(part.name, `${label}の名称`), unitsPerPack, stack, grossGrams,
      packagingGrams, maxTopGrams, mixedStack, floorOnly };
  }

  function securingMaterials(value, type, label) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) invalid(label, "一覧");
    const materials = [];
    for (const [index, entry] of value.entries()) {
      const itemLabel = `${label} ${index + 1}件目`;
      const item = record(entry, itemLabel);
      const name = labelText(item.name, `${itemLabel}の名称`);
      const size = dimensions(item, itemLabel);
      const x = integer(item.x, `${itemLabel}の奥からの位置（mm）`);
      const y = integer(item.y, `${itemLabel}の幅方向の位置（mm）`);
      if (x + size.length > type.length || y + size.width > type.width || size.height > type.height) {
        invalid(itemLabel, "コンテナ内寸に収まる寸法と位置");
      }
      if (materials.some((other) => x < other.x + other.length && other.x < x + size.length
          && y < other.y + other.width && other.y < y + size.width)) invalid(itemLabel, "ほかの固定材と重ならない位置");
      materials.push({ name, ...size, x, y, z: 0, grams: grams(item.kg, `${itemLabel}の質量`, 1) });
    }
    return materials;
  }

  function normalizeGroupedRestraint(equipment, label, type, length, capacity) {
    const bayCount = integer(equipment.bayCount, `${label}の最大荷まとめ数`, 1);
    const bayGapMm = length("bayGapMm", "荷まとめ間の離隔");
    const endClearanceMm = length("endClearanceMm", "奥と扉側の各作業余白");
    const sideClearanceMm = length("sideClearanceMm", "左右各側のベルト用余白");
    const postMm = length("postMm", "枠の支柱幅");
    const availableLength = type.length - 2 * endClearanceMm - (bayCount - 1) * bayGapMm;
    const palletWidth = type.width - 2 * sideClearanceMm;
    if (Math.floor(availableLength / bayCount) <= 2 * postMm || palletWidth <= 2 * postMm || palletWidth > type.doorWidth) {
      invalid(label, "開口幅と内寸に収まる荷まとめ数と作業余白");
    }
    const baseMm = length("baseMm", "一体化パレットと滑り止めの厚さ");
    const capMm = length("capMm", "荷重分散天板の厚さ");
    const capGapMm = length("capGapMm", "天板下の上部クリアランス");
    const anchorHeightMm = integer(equipment.anchorHeightMm, `${label}の床リングの高さ（mm）`);
    if (baseMm + capMm + capGapMm >= type.doorHeight || anchorHeightMm >= type.doorHeight) invalid(label, "開口高に収まる取付高さと資材寸法");
    const anchorInsetMm = integer(equipment.anchorInsetMm ?? 0, `${label}の側面から床リングまでの距離（mm）`);
    if (anchorInsetMm >= sideClearanceMm) invalid(`${label}の床リング`, "荷まとめの台座より側面に近い取付位置");
    const friction = capacity("friction", "確認済みの設計摩擦係数");
    if (friction > 1) invalid(`${label}の設計摩擦係数`, "1以下の正の数");
    const beltWidthMm = length("beltWidthMm", "ベルトの幅");
    if (!Array.isArray(equipment.anchorXsMm) || !equipment.anchorXsMm.length) invalid(`${label}の床リング位置`, "コンテナの両側で対になる位置の一覧");
    const anchorXsMm = equipment.anchorXsMm.map((x) => integer(x, `${label}の床リング位置（mm）`, 1)).sort((a, b) => a - b);
    if (anchorXsMm.some((x, index) => x >= type.length || (index > 0 && x - anchorXsMm[index - 1] < beltWidthMm))) {
      invalid(`${label}の床リング位置`, "内寸内でベルトの幅以上離れた位置");
    }
    const kitGrams = grams(equipment.kitKg, `${label}の一体化資材1セットの質量`, 1);
    const unitGrams = grams(equipment.unitKg, `${label}の荷まとめの総質量上限`, 1);
    if (kitGrams >= unitGrams) invalid(`${label}の荷まとめの総質量上限`, "一体化資材1セットの質量を超える値");
    return {
      method: "group", name: labelText(equipment.name, `${label}の名称`), bayCount, bayGapMm, endClearanceMm, sideClearanceMm,
      baseMm, postMm, capMm, capGapMm, friction, anchorHeightMm, anchorInsetMm, anchorXsMm, beltWidthMm,
      unitGrams,
      unitKn: capacity("unitKn", "一体化資材の水平許容力（kN）"),
      kitGrams,
      capKn: capacity("capKn", "天板と枠の許容押付力（kN）"),
      anchorKn: capacity("anchorKn", "床リングの使用角度での許容張力（kN）"),
      sideRailKn: capacity("sideRailKn", "側面レール片側の総許容張力（kN）"),
      stfKn: capacity("stfKn", "ベルトの標準張力 STF（kN）"), beltKn: capacity("beltKn", "ベルトの許容張力（kN）"),
      beltGrams: grams(equipment.beltKg, `${label}のベルトの質量`, 1), beltLengthMm: length("beltLengthMm", "ベルトの使用可能長さ"),
      liftG: capacity("liftG", "上向きの設計荷重（g）"),
      reserveGrams: grams(equipment.reserveKg, `${label}の荷締め資材の重量予約`, 1),
    };
  }

  function normalizeRestraint(value, label, type) {
    if (value === undefined) return null;
    const equipment = record(value, label);
    if (!flag(equipment.enabled, label)) return null;
    const length = (name, heading) => integer(equipment[name], `${label}の${heading}（mm）`, 1);
    const capacity = (name, heading) => {
      const number = equipment[name];
      if (!Number.isFinite(number) || number <= 0) invalid(`${label}の${heading}`, "正の数");
      return number;
    };
    if (equipment.method === "group") return normalizeGroupedRestraint(equipment, label, type, length, capacity);
    if (equipment.method !== undefined && equipment.method !== "individual") invalid(`${label}の固定方式`, "登録済みの固定方式");
    const pitchMm = length("pitchMm", "取付ピッチ");
    const clearanceMm = length("clearanceMm", "各辺の作業余白");
    const blockDepthMm = length("blockDepthMm", "当て木の奥行き");
    if (clearanceMm < Math.max(blockDepthMm, pitchMm + 6)) {
      invalid(`${label}の作業余白`, "当て木の奥行きと取付ピッチに対して十分な幅");
    }
    return {
      name: labelText(equipment.name, `${label}の名称`), pitchMm, clearanceMm, blockDepthMm,
      blockWidthMm: length("blockWidthMm", "当て木の接触幅"), blockHeightMm: length("blockHeightMm", "当て木の高さ"),
      blockOffsetMm: integer(equipment.blockOffsetMm ?? 0, `${label}の当て木の許容偏心（mm）`),
      blockKn: capacity("blockKn", "当て木の許容力（kN）"), blockGrams: grams(equipment.blockKg, `${label}の当て木の質量`, 1),
      beltKn: capacity("beltKn", "ベルトの許容張力（kN）"), beltGrams: grams(equipment.beltKg, `${label}のベルトの質量`, 1),
      beltLengthMm: length("beltLengthMm", "ベルトの使用可能長さ"), lugHeightMm: length("lugHeightMm", "荷姿の取付金具の高さ"),
      lugKn: capacity("lugKn", "荷姿の取付金具の許容力（kN）"), anchorKn: capacity("anchorKn", "床取付点の許容力（kN）"),
      baseStopKn: capacity("baseStopKn", "荷姿の当て面の許容力（kN）"),
      unitGrams: grams(equipment.unitKg, `${label}の一体化荷姿の許容質量`, 1),
      unitKn: capacity("unitKn", "一体化荷姿の許容力（kN）"), liftG: capacity("liftG", "上向きの設計荷重（g）"),
      deckHorizontalKn: capacity("deckHorizontalKn", "固定床全体の水平許容力（kN）"),
      deckVerticalKn: capacity("deckVerticalKn", "固定床全体の鉛直許容力（kN）"),
      reserveGrams: grams(equipment.reserveKg, `${label}の荷締め具用の重量予約`, 1),
    };
  }

  function indexed(value, entries, label, convert) {
    const data = record(value, label);
    if (Object.keys(data).length !== entries.length) invalid(label, "コードごとの値を過不足なく");
    return entries.map(({ id }) => convert(Object.hasOwn(data, id) ? data[id] : undefined, `${label} ${id}`));
  }

  function upgrade(input) {
    record(input, "シナリオ");
    if (input.domestic !== undefined || input.warehouse !== undefined || input.history !== undefined) return input;
    if (!Array.isArray(input.containers) || !Array.isArray(input.factories)) invalid("旧条件のコンテナと工場", "一覧");
    const type = [...input.containers].sort((a, b) => b.length * b.width * b.height - a.length * a.width * a.height)[0];
    return { ...input, domestic: { typeId: type?.id, securingKg: 0, onTimePct: 0 },
      warehouse: { capacityM3: 1000000, handlingDays: 0, yenPerPackDay: 0 },
      history: { source: "旧条件・実績なし", records: [] },
      factories: input.factories.map((factory) => ({ ...factory, transport: {
        truck: { distanceKm: factory.distanceKm, days: factory.roadDays, payloadKg: factory.truckKg, daysOut: [factory.readyDay],
          slots: Object.values(factory.stock ?? {}).reduce((total, count) => total + count, 0), yen: 0 },
        rail: { distanceKm: 0, days: 0, payloadKg: 1, daysOut: [], slots: 0, yen: 0 },
      } })),
    };
  }

  function normalizeHistory(value) {
    const history = record(value, "輸送実績");
    if (!Array.isArray(history.records)) invalid("輸送実績の記録", "一覧");
    return { source: labelText(history.source, "輸送実績の出典"), records: history.records.map((row, index) => {
      const label = `輸送実績 ${index + 1}件目`;
      record(row, label);
      if (!modes.includes(row.mode)) invalid(`${label}の輸送手段`, "truck または rail");
      return { mode: row.mode, distanceKm: integer(row.distanceKm, `${label}の距離`),
        plannedDays: integer(row.plannedDays, `${label}の予定日数`), actualDays: integer(row.actualDays, `${label}の実績日数`) };
    }) };
  }

  function normalizeLocal(value, label, cutoffDay, parts) {
    if (value === undefined) return null;
    const settings = record(value, `${label}の現地在庫条件`);
    if (settings.enabled === false) return null;
    if (settings.enabled !== undefined && settings.enabled !== true) invalid(`${label}の現地在庫試算`, "有効か無効か");
    const departureDay = integer(settings.departureDay, `${label}の出港日`, cutoffDay);
    const seaDays = integer(settings.seaDays, `${label}の船便所要日数`);
    const localDays = integer(settings.localDays, `${label}の現地港から工場までの日数`);
    const portArrivalDay = integer(departureDay + seaDays, `${label}の現地港着日`);
    const arrivalDay = integer(portArrivalDay + localDays, `${label}の工場着日`);
    const horizonDay = integer(settings.horizonDay, `${label}の評価終了日`);
    const days = integer(horizonDay + 1, `${label}の評価日数`);
    if (settings.useForDemand !== undefined && typeof settings.useForDemand !== "boolean") invalid(`${label}の出荷必要数の自動算定`, "有効か無効か");
    const stock = indexed(settings.stock, parts, `${label}の現地在庫条件`, (value, partLabel) => {
      const item = record(value, partLabel);
      const onHand = integer(item.onHand, `${partLabel}の開始時在庫`);
      const dailyUse = integer(item.dailyUse, `${partLabel}の1日あたりの使用量`);
      integer(days * dailyUse, `${partLabel}の評価期間中の総使用量`);
      return { onHand, dailyUse };
    });
    return { departureDay, portArrivalDay, arrivalDay, cutoffDay, horizonDay, useForDemand: settings.useForDemand === true, stock };
  }

  function normalize(conditions) {
    const input = upgrade(conditions);
    const packingParts = uniqueEntries(input.parts, "部品", packagedPart);

    const types = uniqueEntries(input.containers, "コンテナ", (type, label) => {
      const size = dimensions(type, label);
      const doorWidth = integer(type.doorWidth, `${label}の開口幅（mm）`, 1);
      const doorHeight = integer(type.doorHeight, `${label}の開口高（mm）`, 1);
      if (doorWidth > size.width || doorHeight > size.height) invalid(`${label}の開口幅と高さ`, "内寸以下の値");
      const materials = securingMaterials(type.securingMaterials, size, `${label}の固定材`);
      return { ...type, ...size, name: labelText(type.name, `${label}の名称`), doorWidth, doorHeight,
        payloadGrams: grams(type.payloadKg, `${label}の最大積載質量`, 1), tareGrams: grams(type.tareKg, `${label}の自重`),
        restraint: normalizeRestraint(type.restraint, `${label}の荷締め設備`, { ...size, doorWidth, doorHeight }),
        materials, materialGrams: integer(materials.reduce((total, item) => total + item.grams, 0), `${label}の固定材総質量`),
        materialVolume: materials.reduce((total, item) => total + item.volume, 0),
        materialFloor: materials.reduce((total, item) => total + item.length * item.width, 0) };
    });

    const plants = uniqueEntries(input.factories, "工場", (factory, label) => {
      const readyDay = integer(factory.readyDay, `${label}の出荷可能日`);
      const settings = record(factory.transport, `${label}の国内輸送条件`);
      const transport = modes.map((mode) => {
        const prefix = `${label}の${modeNames[mode]}`;
        const item = record(settings[mode], prefix);
        if (!Array.isArray(item.daysOut)) invalid(`${prefix}の出発日`, "日数の一覧");
        const daysOut = item.daysOut.map((value) => integer(value, `${prefix}の出発日`));
        if (new Set(daysOut).size !== daysOut.length) invalid(`${prefix}の出発日`, "重複しない日数");
        return { mode, daysOut, distanceKm: integer(item.distanceKm, `${prefix}の距離（km）`),
          days: integer(item.days, `${prefix}の所要日数`), slots: integer(item.slots, `${prefix}の1日あたり予約枠`),
          payloadGrams: grams(item.payloadKg, `${prefix}の積載上限`, 1), fareYen: integer(item.yen, `${prefix}の1本あたり運賃`) };
      });
      return { ...factory, name: labelText(factory.name, `${label}の名称`), readyDay, transport,
        stock: indexed(factory.stock, packingParts, `${label}の供給梱包数`, (count, stockLabel) => integer(count, stockLabel)) };
    });
    for (const [index, part] of packingParts.entries()) {
      if (part.factoryId === undefined) continue;
      if (!plants.some((plant) => plant.id === part.factoryId)) invalid(`${part.id}の生産工場`, "登録済みの工場コード");
      if (plants.some((plant) => plant.id !== part.factoryId && plant.stock[index])) invalid(`${part.id}の供給`, "生産工場だけに正の梱包数");
    }

    const routes = uniqueEntries(input.destinations, "仕向地", (route, label) => {
      const cutoffDay = integer(route.cutoffDay, `${label}の搬入締切日`);
      const seaArea = route.seaArea ?? "C";
      if (!securing.seaAreas.includes(seaArea)) invalid(`${label}の海域`, "A、B、Cのいずれか");
      const local = normalizeLocal(route.local, label, cutoffDay, packingParts);
      const demand = local?.useForDemand ? inventory.bookingDemand(local) : indexed(route.demand, packingParts, `${label}の需要`, (value, partLabel) => {
        const demand = record(value, partLabel);
        const minimum = integer(demand.minimum, `${partLabel}の最低必要数`);
        const target = integer(demand.target, `${partLabel}の希望数`, minimum);
        return { minimum, target };
      });
      return { ...route, name: labelText(route.name, `${label}の名称`), port: labelText(route.port, `${label}の到着港`), cutoffDay, local, demand, seaArea,
        loadGrams: grams(route.loadKg, `${label}の貨物重量上限`, 1), slots: indexed(route.slots, types, `${label}の予約枠本数`, integer) };
    });
    const domestic = record(input.domestic, "国内コンテナ輸送");
    const type = types.find(({ id }) => id === domestic.typeId);
    if (!type) invalid("国内コンテナの種別", "登録済みの種別コード");
    const onTime = integer(domestic.onTimePct, "締切に間に合う推定確率の下限（%）");
    if (onTime > 100) invalid("締切に間に合う推定確率の下限（%）", "0から100までの整数");
    const warehouse = record(input.warehouse, "名古屋港倉庫");
    const capacityMm3 = Math.round(warehouse.capacityM3 * 1e9);
    if (typeof warehouse.capacityM3 !== "number" || capacityMm3 / 1e9 !== warehouse.capacityM3) invalid("倉庫の有効保管容積（m³）", "小数第9位までの数値");
    return { parts: packingParts, containers: types, factories: plants, destinations: routes,
      securingGrams: grams(input.securingKg, "輸出コンテナ1本の固定材質量"),
      domestic: { type, minOnTime: onTime / 100, securingGrams: grams(domestic.securingKg, "国内コンテナ1本の固定材質量") },
      warehouse: { capacityMm3: integer(capacityMm3, "倉庫の有効保管容積（mm³）"), handlingDays: integer(warehouse.handlingDays, "倉庫の荷役日数"),
        yenPerPackDay: integer(warehouse.yenPerPackDay, "倉庫の1梱包・1日あたり保管費") },
      history: normalizeHistory(input.history),
    };
  }

  return { sample, sampleRestraint, sampleGroupedRestraint, normalize, packagedPart, normalizeHistory, upgrade, modes, modeNames };
})();

if (typeof module === "object" && module.exports) module.exports = shippingScenario;
