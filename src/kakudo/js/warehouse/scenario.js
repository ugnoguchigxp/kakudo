// Generated from src/kakudo/ts/warehouse/scenario.ts. Do not edit.
// Rebuild: bun development/build_typescript.mjs
(() => {
  "use strict";
  const local = typeof module === "object" && module.exports;
  const own = { exports: {} };
  const sources = {
  };
  ((module, exports, require) => {
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true
    });
};

// src/kakudo/ts/warehouse/scenario.ts
var exports_scenario = {};
__export(exports_scenario, {
  compareId: () => compareId,
  integer: () => integer,
  prepareRouting: () => prepareRouting,
  prepareScenario: () => prepareScenario
});
module.exports = __toCommonJS(exports_scenario);

// src/kakudo/ts/warehouse/_lookup.ts
function required(map, key) {
  const value = map.get(key);
  if (value === undefined)
    throw new RangeError(String(key) + "が見つかりません。");
  return value;
}
function itemAt(list, index) {
  const value = list[index];
  if (value === undefined)
    throw new RangeError("一覧の" + index + "番目がありません。");
  return value;
}

// src/kakudo/ts/warehouse/scenario.ts
function compareId(left, right) {
  if (left === right)
    return 0;
  return left < right ? -1 : 1;
}
function integer(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? min + "以上" : min + "〜" + max;
    throw new RangeError(label + "は" + range + "の整数を指定してください。");
  }
  return value;
}
function indexed(records, label) {
  if (!Array.isArray(records))
    throw new TypeError(label + "の一覧を指定してください。");
  const byId = new Map;
  for (const record of records) {
    const id = record?.id;
    if (typeof id !== "string" || !id.trim() || byId.has(id)) {
      throw new TypeError(label + "のIDは空でない一意の文字列で指定してください。");
    }
    byId.set(id, record);
  }
  return byId;
}
function itemQuantities(items, label, minimum) {
  if (!items || typeof items !== "object" || Array.isArray(items)) {
    throw new TypeError(label + "には品目別の数量を指定してください。");
  }
  let total = 0;
  for (const [sku, quantity] of Object.entries(items)) {
    if (!sku.trim())
      throw new TypeError(label + "に空の品目IDがあります。");
    total += integer(quantity, label + "の数量", minimum);
  }
  return total;
}
function makeRoutes(graph, speed, origins) {
  const nodes = indexed(graph?.nodes, "通路の地点");
  const links = new Map([...nodes.keys()].map((id) => [id, []]));
  for (const origin of origins) {
    if (!nodes.has(origin))
      throw new RangeError("設備またはロボットの地点 " + origin + " が通路にありません。");
  }
  for (const node of nodes.values()) {
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y))
      throw new RangeError("通路の座標が無効です。");
  }
  if (!Array.isArray(graph.edges))
    throw new TypeError("通路の接続を指定してください。");
  for (const { from, to, distance } of graph.edges) {
    if (!nodes.has(from) || !nodes.has(to) || from === to || !Number.isFinite(distance) || distance <= 0) {
      throw new RangeError("通路の接続先または距離が無効です。");
    }
    required(links, from).push({ to, distance });
    required(links, to).push({ to: from, distance });
  }
  const routes = new Map;
  for (const origin of origins) {
    const distances = new Map([[origin, 0]]);
    const previous = new Map;
    const unvisited = [...nodes.keys()].sort(compareId);
    while (unvisited.length) {
      let best = 0;
      for (let index = 1;index < unvisited.length; index += 1) {
        const candidate = distances.get(itemAt(unvisited, index)) ?? Infinity;
        if (candidate < (distances.get(itemAt(unvisited, best)) ?? Infinity))
          best = index;
      }
      const node = itemAt(unvisited, best);
      unvisited.splice(best, 1);
      const distance = distances.get(node);
      if (distance === undefined)
        break;
      for (const link of required(links, node)) {
        const nextDistance = distance + link.distance;
        if (nextDistance < (distances.get(link.to) ?? Infinity)) {
          distances.set(link.to, nextDistance);
          previous.set(link.to, node);
        }
      }
    }
    const destinations = new Map;
    for (const destination of origins) {
      const distance = distances.get(destination);
      if (distance === undefined)
        throw new RangeError(origin + "から" + destination + "へ移動できません。");
      const path = [];
      for (let node = destination;node !== undefined; node = previous.get(node)) {
        path.push({ node, offset: required(distances, node) });
      }
      destinations.set(destination, {
        path: path.reverse(),
        distance,
        duration: distance === 0 ? 0 : integer(Math.max(1, Math.ceil(distance / speed)), "移動時間", 1)
      });
    }
    routes.set(origin, destinations);
  }
  return { route: (from, to) => required(routes, from).get(to), links };
}
function prepareRouting(scenario) {
  const horizon = integer(scenario.horizon, "試算終了時刻");
  integer(scenario.replenishmentReadyAt, "補充台の初回利用時刻", 0, horizon);
  integer(scenario.pickSeconds, "1個のピック時間", 1);
  integer(scenario.replenishSeconds, "1個の補充時間", 1);
  integer(scenario.tripOrderLimit, "1便の注文件数上限", 1);
  if (scenario.avoidCongestion !== undefined && typeof scenario.avoidCongestion !== "boolean") {
    throw new TypeError("通路予約の有効・無効を指定してください。");
  }
  if (!Number.isFinite(scenario.speed) || scenario.speed <= 0) {
    throw new RangeError("移動速度は正の数値を指定してください。");
  }
  const shelves = indexed(scenario.shelves, "棚");
  const robots = indexed(scenario.robots, "ロボット");
  const orders = indexed(scenario.orders, "注文");
  const receipts = indexed(scenario.receipts, "入荷ロット");
  if (!shelves.size || !robots.size)
    throw new RangeError("棚とロボットをそれぞれ1台以上指定してください。");
  const { pick, replenish } = scenario.stations || {};
  if (typeof pick !== "string" || typeof replenish !== "string" || pick === replenish) {
    throw new RangeError("ピック台と補充台は異なる地点を指定してください。");
  }
  const equipmentNodes = new Set([pick, replenish]);
  for (const shelf of shelves.values()) {
    const used = itemQuantities(shelf.stock, shelf.id + "の初期在庫", 0);
    if (used > integer(shelf.capacity, shelf.id + "の容量", 1)) {
      throw new RangeError(shelf.id + "の初期在庫が容量を超えています。");
    }
    if (equipmentNodes.has(shelf.node))
      throw new RangeError("棚と作業台の地点は重複させずに指定してください。");
    equipmentNodes.add(shelf.node);
  }
  for (const order of orders.values()) {
    integer(order.due, order.id + "の締切", integer(order.arrival, order.id + "の到着時刻"));
    if (!itemQuantities(order.items, order.id + "の明細", 1)) {
      throw new RangeError(order.id + "に注文品目がありません。");
    }
  }
  for (const receipt of receipts.values()) {
    integer(receipt.due, receipt.id + "の補充期限", integer(receipt.arrival, receipt.id + "の入荷時刻"));
    integer(receipt.quantity, receipt.id + "の入荷数量", 1);
    if (typeof receipt.sku !== "string" || !receipt.sku.trim() || !shelves.has(receipt.shelfId)) {
      throw new RangeError(receipt.id + "の品目または補充先が無効です。");
    }
  }
  const origins = new Set([...equipmentNodes, ...Array.from(robots.values(), (robot) => robot.node)]);
  return makeRoutes(scenario.graph, scenario.speed, origins);
}
function prepareScenario(scenario) {
  return prepareRouting(scenario).route;
}
  })(own, own.exports, id => sources[id]());
  if (local) module.exports = own.exports;
  else ((globalThis.Kakudo ??= {}).warehouse ??= {}).scenario = own.exports;
})();
