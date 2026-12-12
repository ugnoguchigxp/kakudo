(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const { linearCongruentialGenerator } = local ? require("../../src/kakudo/js/statistics/probability.js") : globalThis.Kakudo.statistics.probability;
  const { integer } = local ? require("../../src/kakudo/js/warehouse/scenario.js") : globalThis.Kakudo.warehouse.scenario;
  const DEFAULT_SEED = 20261207;
  const MAX_DEMO_ROBOTS = 64;
  const PRESETS = {
    standard: { label: "通常運用", horizon: 3600, robotCount: 4, replenishmentReadyAt: 0 },
    popular: { label: "人気品目への集中", horizon: 3600, robotCount: 4, replenishmentReadyAt: 0 },
    urgent: { label: "短い締切が集中", horizon: 3600, robotCount: 4, replenishmentReadyAt: 0 },
    delayed: { label: "補充台の稼働が遅れる", horizon: 3600, robotCount: 4, replenishmentReadyAt: 660 },
    s07: { label: "手計算例｜棚S07の作業順", horizon: 120, robotCount: 1, replenishmentReadyAt: 15 },
    twoShelves: { label: "手計算例｜補充先の選択", horizon: 120, robotCount: 1, replenishmentReadyAt: 0 },
    traffic: { label: "通路例｜向かい合う2台", horizon: 90, robotCount: 2, replenishmentReadyAt: 0 },
  };

  function grid() {
    const columns = [2, 6, 10, 14, 18, 22];
    const rows = [3, 7, 11, 15];
    const id = (column, row) => "n" + column + "-" + row;
    const nodes = [];
    const edges = [];
    for (const [rowIndex, y] of rows.entries()) {
      for (const [columnIndex, x] of columns.entries()) {
        const to = id(columnIndex, rowIndex);
        nodes.push({ id: to, x, y });
        if (columnIndex) edges.push({ from: id(columnIndex - 1, rowIndex), to, distance: 8 });
        if (rowIndex) edges.push({ from: id(columnIndex, rowIndex - 1), to, distance: 8 });
      }
    }
    return { graph: { nodes, edges }, stations: { pick: id(0, 3), replenish: id(5, 3) } };
  }

  function warehouseInputs(key, seed) {
    const next = linearCongruentialGenerator(seed);
    const random = max => Math.floor(next() * max);
    function sku(index) { return "SKU-" + String(index + 1).padStart(2, "0"); }
    function demandIndex() {
      return key === "popular" && random(10) < 7 ? random(5) : random(20);
    }

    const shelves = Array.from({ length: 12 }, (_, index) => {
      const items = [0, 1, 5, 9, 13].map(offset => sku((index * 3 + offset) % 20));
      const stock = Object.fromEntries(items.map(item => [item, 2 + random(3)]));
      return {
        id: "S" + String(index + 1).padStart(2, "0"),
        node: "n" + (1 + index % 4) + "-" + Math.floor(index / 4),
        capacity: 22,
        stock,
      };
    });
    const orders = Array.from({ length: 100 }, (_, index) => {
      const primary = demandIndex();
      const count = 1 + random(3);
      const items = { [sku(primary)]: 1 };
      for (let line = 1; line < count; line += 1) {
        const item = sku(random(3) ? (primary + line) % 20 : demandIndex());
        items[item] = (items[item] ?? 0) + 1;
      }
      const arrival = index < 4 ? 4 * index : 24 * index + random(20);
      const rush = key === "urgent" && index >= 32 && index < 62;
      return {
        id: "O" + String(index + 1).padStart(3, "0"),
        arrival,
        due: arrival + (rush ? 95 + random(65) : 300 + random(151)),
        items,
      };
    });
    const receipts = Array.from({ length: 34 }, (_, index) => {
      const item = sku(demandIndex());
      const familiar = shelves.filter(shelf => Object.hasOwn(shelf.stock, item));
      const arrival = index < 2 ? 10 + 9 * index : 61 * index + random(41);
      return {
        id: "L" + String(index + 1).padStart(2, "0"),
        arrival,
        due: arrival + 400,
        sku: item,
        quantity: 3 + random(5),
        shelfId: familiar[index % familiar.length].id,
      };
    });
    return { ...grid(), shelves, orders, receipts, pickSeconds: 5, replenishSeconds: 7 };
  }

  function handCalculated(key) {
    const secondShelf = key === "twoShelves";
    const nodes = [
      { id: "home-7", x: secondShelf ? 7 : 10, y: 3 },
      { id: "pick", x: 3, y: 11 },
      { id: "replenish", x: 17, y: 11 },
    ];
    const edges = [
      { from: "home-7", to: "pick", distance: 12 },
      { from: "home-7", to: "replenish", distance: 12 },
      { from: "pick", to: "replenish", distance: 8 },
    ];
    const shelves = [{ id: "S07", node: "home-7", capacity: 3, stock: { A: secondShelf ? 1 : 2 } }];
    const orders = [{ id: "O-AB", arrival: 0, due: secondShelf ? 120 : 90, items: { A: 1, B: 1 } }];
    if (secondShelf) {
      nodes.push({ id: "home-8", x: 13, y: 3 });
      edges.push(
        { from: "home-7", to: "home-8", distance: 4 },
        { from: "home-8", to: "pick", distance: 12 },
        { from: "home-8", to: "replenish", distance: 12 },
      );
      shelves.push({ id: "S08", node: "home-8", capacity: 3, stock: {} });
    } else {
      orders.unshift({ id: "O-A", arrival: 0, due: 40, items: { A: 1 } });
    }
    return {
      graph: { nodes, edges },
      stations: { pick: "pick", replenish: "replenish" },
      shelves,
      orders,
      receipts: [{ id: "L-B", arrival: 0, due: secondShelf ? 120 : 90, sku: "B", quantity: 1, shelfId: secondShelf ? "S08" : "S07" }],
      pickSeconds: 5,
      replenishSeconds: 10,
    };
  }

  function opposingTraffic() {
    const nodes = [
      { id: "west", x: 4, y: 8 },
      { id: "east", x: 16, y: 8 },
      { id: "upper-west", x: 4, y: 3 },
      { id: "upper-east", x: 16, y: 3 },
      { id: "replenish", x: 2, y: 12 },
      { id: "pick", x: 18, y: 12 },
    ];
    const edges = [
      { from: "west", to: "east", distance: 8 },
      { from: "west", to: "upper-west", distance: 4 },
      { from: "upper-west", to: "upper-east", distance: 7 },
      { from: "upper-east", to: "east", distance: 4 },
      { from: "west", to: "replenish", distance: 3 },
      { from: "east", to: "pick", distance: 3 },
    ];
    return {
      graph: { nodes, edges }, stations: { pick: "pick", replenish: "replenish" },
      shelves: [
        { id: "S07", node: "west", capacity: 2, stock: { A: 1 } },
        { id: "S08", node: "east", capacity: 2, stock: {} },
      ],
      orders: [{ id: "O-A", arrival: 0, due: 25, items: { A: 1 } }],
      receipts: [{ id: "L-B", arrival: 0, due: 60, sku: "B", quantity: 1, shelfId: "S08" }],
      pickSeconds: 5,
      replenishSeconds: 7,
    };
  }

  function createScenario(key, options = {}) {
    if (!Object.hasOwn(PRESETS, key)) throw new RangeError("シナリオを選択してください。");
    const preset = PRESETS[key];
    const seed = integer(options.seed ?? DEFAULT_SEED, "乱数シード", 0, 4294967295);
    const robotCount = integer(options.robotCount ?? preset.robotCount, "ロボット台数", 1, MAX_DEMO_ROBOTS);
    const replenishmentReadyAt = integer(
      options.replenishmentReadyAt ?? preset.replenishmentReadyAt, "補充台の初回利用時刻", 0, preset.horizon,
    );
    const avoidCongestion = options.avoidCongestion ?? true;
    if (typeof avoidCongestion !== "boolean") throw new TypeError("通路予約の有効・無効を指定してください。");
    const source = key === "traffic" ? opposingTraffic()
      : key === "s07" || key === "twoShelves" ? handCalculated(key)
        : warehouseInputs(key, seed);
    const robots = Array.from({ length: robotCount }, (_, index) => ({
      id: "R" + String(index + 1).padStart(2, "0"),
      node: source.shelves[index % source.shelves.length].node,
    }));
    return {
      ...source, key, label: preset.label, horizon: preset.horizon, seed, robots, replenishmentReadyAt, avoidCongestion,
      speed: 1, tripOrderLimit: 4,
    };
  }

  const api = { DEFAULT_SEED, MAX_DEMO_ROBOTS, PRESETS, createScenario };
  if (local) module.exports = api;
  else globalThis.WarehousePickingScenario = api;
})();
