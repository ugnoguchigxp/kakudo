const shippingScenario = (() => {
  "use strict";

  const inventory = typeof module === "object" && module.exports ? require("./inventory.js") : destinationInventory;

  const modes = ["truck", "rail"];
  const modeNames = { truck: "コンテナトラック", rail: "コンテナ鉄道" };
  const factoryId = (index) => `F${String(index + 1).padStart(2, "0")}`;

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
    const result = structuredClone({ securingKg: 150, parts, factories, destinations, containers,
      domestic: { typeId: "20GP", securingKg: 80, onTimePct: 90 },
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
    const packingParts = uniqueEntries(input.parts, "部品", (part, label) => {
      const unitsPerPack = integer(part.unitsPerPack, `${label}の入数`, 1);
      const unitGrams = grams(part.unitKg, `${label}の部品質量`, 1);
      const grossGrams = integer(unitGrams * unitsPerPack + grams(part.packageKg, `${label}の梱包材質量`), `${label}の梱包総質量（g）`, 1);
      if (typeof part.rotate !== "boolean") invalid(`${label}の平面回転`, "可否");
      return { ...part, ...dimensions(part, label), name: labelText(part.name, `${label}の名称`), unitsPerPack,
        stack: integer(part.stack, `${label}の段積み上限`, 1), grossGrams };
    });

    const types = uniqueEntries(input.containers, "コンテナ", (type, label) => {
      const size = dimensions(type, label);
      const doorWidth = integer(type.doorWidth, `${label}の開口幅（mm）`, 1);
      const doorHeight = integer(type.doorHeight, `${label}の開口高（mm）`, 1);
      if (doorWidth > size.width || doorHeight > size.height) invalid(`${label}の開口幅と高さ`, "内寸以下の値");
      return { ...type, ...size, name: labelText(type.name, `${label}の名称`), doorWidth, doorHeight,
        payloadGrams: grams(type.payloadKg, `${label}の最大積載質量`, 1), tareGrams: grams(type.tareKg, `${label}の自重`) };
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
      const local = normalizeLocal(route.local, label, cutoffDay, packingParts);
      const demand = local?.useForDemand ? inventory.bookingDemand(local) : indexed(route.demand, packingParts, `${label}の需要`, (value, partLabel) => {
        const demand = record(value, partLabel);
        const minimum = integer(demand.minimum, `${partLabel}の最低必要数`);
        const target = integer(demand.target, `${partLabel}の希望数`, minimum);
        return { minimum, target };
      });
      return { ...route, name: labelText(route.name, `${label}の名称`), port: labelText(route.port, `${label}の到着港`), cutoffDay, local, demand,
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

  return { sample, normalize, normalizeHistory, upgrade, modes, modeNames };
})();

if (typeof module === "object" && module.exports) module.exports = shippingScenario;
