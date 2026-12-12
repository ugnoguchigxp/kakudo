const shippingPlanner = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const { normalize } = local ? require("./scenario.js") : globalThis.Kakudo.shipping.scenario;
  const packing = local ? require("./packing.js") : containerPacking;
  const inland = local ? require("./inland.js") : inlandShipping;
  const inventory = local ? require("./inventory.js") : destinationInventory;
  const { matches } = local ? require("./securing.js") : containerSecuring;
  const sum = (items, value) => items.reduce((total, item, index) => total + value(item, index), 0);

  function prepare(model, timetable) {
    const factoryOrder = model.factories.map((_, index) => index).sort((a, b) => {
      const left = model.factories[a];
      const right = model.factories[b];
      return right.readyDay - left.readyDay || left.transport[0].distanceKm - right.transport[0].distanceKm;
    });
    return model.destinations.flatMap((route, destination) => model.parts.map((part, index) => ({
      destination, part, index, route, ...route.demand[index],
      fits: model.containers.some((type, typeIndex) => route.slots[typeIndex] > 0
        && packing.canLoad(type, route, part, model.securingGrams)),
      sources: factoryOrder.filter((factoryIndex) => model.factories[factoryIndex].stock[index]
        && inland.eligible(model, timetable, factoryIndex, route, part)),
    })));
  }

  function loadPhase(rows, pools, inventory, model, phase, strategy) {
    const units = ({ part, loaded }) => part.unitsPerPack * loaded;
    const pending = rows.filter((row) => row.fits && row.sources.length && row[phase] > units(row));
    pending.sort((a, b) => {
      if (strategy.first !== undefined) {
        const rank = (row) => (row.destination - strategy.first + pools.length) % pools.length;
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
      }
      return (strategy.heavy ? Number(b.part.floorOnly) - Number(a.part.floorOnly) || b.part.grossGrams - a.part.grossGrams : 0)
        || b.part.volume - a.part.volume || a.route.cutoffDay - b.route.cutoffDay;
    });

    while (pending.length) {
      let next = 0;
      if (strategy.balanced) {
        for (let index = 1; index < pending.length; index += 1) {
          if (units(pending[index]) / pending[index][phase] < units(pending[next]) / pending[next][phase]) next = index;
        }
      }
      const row = pending[next];
      const factoryIndex = row.sources.find((index) => inventory[index][row.index] > 0);
      if (factoryIndex === undefined || !packing.place(pools[row.destination], row.part, model.factories[factoryIndex].id, strategy.mode)) {
        pending.splice(next, 1);
        continue;
      }
      inventory[factoryIndex][row.index] -= 1;
      row.loaded += 1;
      if (units(row) >= row[phase]) pending.splice(next, 1);
    }
  }

  function binScore(bins) {
    const variety = bins.map((bin) => bin.counts.size);
    return [bins.length, sum(bins, (bin) => bin.type.volume), -Math.min(...variety, Infinity), -sum(variety, (count) => count)];
  }

  function candidate(model, entries, strategy) {
    const rows = entries.map((entry) => ({ ...entry, loaded: 0 }));
    const inventory = model.factories.map((factory) => [...factory.stock]);
    const pools = model.destinations.map((route) => packing.makePool(model.containers, route, model.securingGrams));
    loadPhase(rows, pools, inventory, model, "minimum", strategy);
    if (!strategy.minimumOnly) loadPhase(rows, pools, inventory, model, "target", strategy);
    return { rows, pools };
  }

  function solutionScore(rows, pools, costYen) {
    const required = rows.filter((row) => row.minimum);
    const shortRoutes = new Set(required.filter((row) => row.loaded * row.part.unitsPerPack < row.minimum).map((row) => row.destination));
    const fill = (row, phase) => Math.min(1, row.loaded * row.part.unitsPerPack / row[phase]);
    const lowestMinimums = required.map((row) => fill(row, "minimum")).sort((a, b) => a - b);
    const targets = sum(rows.filter((row) => row.target), (row) => fill(row, "target"));
    const bins = pools.flatMap((pool) => pool.bins);
    return [shortRoutes.size, ...lowestMinimums.map((filled) => -filled), -targets, bins.length, costYen, ...binScore(bins).slice(1)];
  }

  function domesticPackages(candidate, model, partIndexes, factoryIndexes) {
    return candidate.pools.flatMap((pool, destination) => {
      const route = model.destinations[destination];
      const required = model.parts.map((part, index) => Math.ceil(route.demand[index].minimum / part.unitsPerPack));
      return pool.bins.flatMap((bin) => bin.placements.map(({ partId, factoryId }) => {
        const partIndex = partIndexes.get(partId);
        return { factory: factoryIndexes.get(factoryId), destination, partIndex, part: model.parts[partIndex],
          cutoffDay: route.cutoffDay, required: required[partIndex]-- > 0 };
      }));
    });
  }

  function applyAssignment(candidate, assignment, model, partIndexes, factoryIndexes) {
    const delivered = new Map(assignment.delivered);
    const inventory = model.factories.map((factory) => [...factory.stock]);
    const rows = candidate.rows.map((row) => ({ ...row, proposed: row.loaded, loaded: 0 }));
    const pools = candidate.pools.map((pool, destination) => ({ bins: pool.bins.flatMap((bin) => {
      const retained = packing.retainLoad(bin, ({ partId, factoryId }) => {
        const index = partIndexes.get(partId);
        const row = rows[destination * model.parts.length + index];
        const factory = factoryIndexes.get(factoryId);
        const code = inland.key(factory, destination, index);
        const remaining = delivered.get(code) ?? 0;
        if (!remaining) return false;
        delivered.set(code, remaining - 1);
        inventory[factory][index] -= 1;
        row.loaded += 1;
        return true;
      });
      return retained.placements.length ? [retained] : [];
    }) }));
    return { rows, pools, inventory, assignment, score: solutionScore(rows, pools, assignment.costYen) };
  }

  function countsFor(bins, length) {
    const counts = Array(length).fill(0);
    for (const { index } of bins) counts[index] += 1;
    return counts;
  }

  function smallerConfigurations(bins, route) {
    const counts = countsFor(bins, route.slots.length);
    const configurations = new Map();
    const add = (value) => configurations.set(value.join(","), value);
    add(counts);
    for (const [index, quantity] of counts.entries()) {
      if (!quantity) continue;
      const fewer = [...counts];
      fewer[index] -= 1;
      add(fewer);
      for (const [replacement, available] of route.slots.entries()) {
        if (replacement === index || fewer[replacement] >= available) continue;
        const swapped = [...fewer];
        swapped[replacement] += 1;
        add(swapped);
      }
    }
    if (bins.length > 1) {
      for (const [index, available] of route.slots.entries()) {
        if (available) add(counts.map((_, type) => Number(type === index)));
        if (available >= bins.length - 1) add(counts.map((_, type) => type === index ? bins.length - 1 : 0));
      }
    }
    return [...configurations.values()];
  }

  function* alternateOrders(manifest) {
    const dimensions = [(part) => part.grossGrams, (part) => part.volume, (part) => part.width, (part) => part.height];
    const scales = dimensions.map((measure) => manifest.reduce((largest, { part }) => Math.max(largest, measure(part)), 1));
    const items = manifest.map((item) => ({ item, sizes: dimensions.map((measure, index) => measure(item.part) / scales[index]) }));
    let state = 8191;
    const random = () => ((state = Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
    for (let attempt = 0; attempt < 384; attempt += 1) {
      const weights = dimensions.map(() => random());
      const spread = random() * 0.15;
      yield items.map(({ item, sizes }) => ({
        item, score: sum(sizes, (size, index) => size * weights[index]) + random() * (spread + (item.part.floorOnly ? 0.2 : 0)),
      })).sort((a, b) => b.score - a.score).map(({ item }) => item);
    }
  }

  function consolidate(bins, route, model) {
    if (!bins.length) return bins;
    const manifest = bins.flatMap((bin) => bin.placements);
    const orders = [
      (a, b) => b.volume - a.volume,
      (a, b) => b.grossGrams - a.grossGrams,
      (a, b) => b.length * b.width - a.length * a.width || b.grossGrams - a.grossGrams,
      (a, b) => b.height - a.height || b.grossGrams - a.grossGrams,
    ].map((compareParts) => [...manifest].sort((a, b) => Number(b.part.floorOnly) - Number(a.part.floorOnly)
      || compareParts(a.part, b.part)));
    const charge = sum(manifest, ({ part }) => part.grossGrams);
    const cargoVolume = sum(manifest, ({ part }) => part.volume);
    const hasEquipment = model.containers.some((type, index) => route.slots[index] && type.restraint);
    const hasGrouping = model.containers.some((type, index) => route.slots[index] && type.restraint?.method === "group");
    function layoutScore(trial) {
      const plans = hasEquipment ? trial.map((bin) => packing.report(bin, true, { mode: "sea", seaArea: route.seaArea }).securingPlan) : [];
      const unfinished = plans.filter(({ status }) => status !== "calculated").length;
      const equipment = hasGrouping ? sum(plans, (plan) => plan.blocks.length + plan.belts.length + (plan.groups?.length ?? 0)) : 0;
      return [unfinished, trial.length, equipment, ...binScore(trial).slice(1)];
    }
    let best = bins;
    let score = layoutScore(best);
    for (const counts of smallerConfigurations(bins, route)) {
      if (sum(counts, (count, index) => count * Math.max(0, packing.cargoLimit(model.containers[index], route, model.securingGrams))) < charge
        || sum(counts, (count, index) => count * (model.containers[index].volume - model.containers[index].materialVolume)) < cargoVolume) continue;
      function tryOrder(order, mode) {
        const pool = packing.makePool(model.containers, route, model.securingGrams, counts);
        if (!order.every(({ factoryId, part }) => packing.place(pool, part, factoryId, mode))) return false;
        const trial = layoutScore(pool.bins);
        if (packing.compare(trial, score) >= 0) return false;
        best = pool.bins;
        score = trial;
        return trial[0] === 0;
      }
      for (const order of orders) {
        for (const mode of ["large", "mix"]) {
          tryOrder(order, mode);
        }
      }
      if (hasEquipment && sum(counts, (count) => count) < best.length) {
        for (const order of alternateOrders(manifest)) {
          if (tryOrder(order, "large")) break;
        }
      }
    }
    return best;
  }

  function rowReport(row, model, inventory) {
    const { part, index, route, minimum, target, loaded } = row;
    const units = loaded * part.unitsPerPack;
    const minimumShortfall = Math.max(0, minimum - units);
    const targetShortfall = Math.max(0, target - units);
    const onTime = sum(row.sources, (origin) => inventory[origin][index]);
    const tooLate = sum(model.factories, (factory, origin) => factory.readyDay + model.warehouse.handlingDays > route.cutoffDay
      ? inventory[origin][index] : 0);
    const withoutRoute = sum(model.factories, (_, origin) => row.sources.includes(origin) ? 0 : inventory[origin][index]) - tooLate;
    const notes = [];
    if (targetShortfall) {
      const pending = Math.ceil((minimumShortfall || targetShortfall) / part.unitsPerPack);
      if (!route.slots.some(Boolean)) notes.push("予約枠なし");
      else if (!row.fits) notes.push("梱包が予約枠の寸法・重量上限外");
      if (row.proposed > loaded) notes.push("国内便または倉庫に割り当てられなかった梱包あり");
      if (onTime < pending) notes.push(`国内輸送の条件を満たす未割当 ${onTime}梱包`);
      else if (row.fits && row.proposed === loaded) notes.push("今回の積付け案で未積載");
      if (tooLate) notes.push(`出荷準備と荷役が締切後になる在庫 ${tooLate}梱包`);
      if (withoutRoute) notes.push(`締切・積載条件に合う国内便がない在庫 ${withoutRoute}梱包`);
    }
    return { partId: part.id, minimum, target, packages: loaded, units, minimumShortfall, targetShortfall,
      overTarget: Math.max(0, units - target), notes };
  }

  function capacityBounds(model, route, demand) {
    const offers = model.containers.flatMap((type, index) => route.slots[index] ? [{ type, slots: route.slots[index] }] : []);
    const floor = sum(demand, ({ packages }, index) => {
      const part = model.parts[index];
      return part.floorOnly ? packages * part.length * part.width : 0;
    });
    const volume = sum(demand, ({ packages }, index) => packages * model.parts[index].volume);
    const charge = sum(demand, ({ packages }, index) => packages * model.parts[index].grossGrams);
    function bound(amount, capacity) {
      let count = 0;
      const sizes = offers.map(({ type, slots }) => ({ slots, limit: capacity(type) }))
        .filter(({ limit }) => limit > 0).sort((a, b) => b.limit - a.limit);
      for (const { slots, limit } of sizes) {
        const used = Math.min(slots, Math.ceil(amount / limit));
        amount -= used * limit;
        count += used;
        if (amount <= 0) break;
      }
      return count;
    }
    // Each bound favors the most capacious booked equipment for that measure independently.
    return {
      floor: bound(floor, (type) => type.length * type.width - type.materialFloor),
      volume: bound(volume, (type) => type.volume - type.materialVolume),
      weight: bound(charge, (type) => packing.cargoLimit(type, route, model.securingGrams)),
    };
  }

  function report(model, best, timetable) {
    const domestic = inland.report(best.assignment, model, timetable);
    const origins = new Map(model.factories.map(({ id }) => [id, { masses: [], destinations: new Map() }]));
    const destinations = model.destinations.map((route, destination) => {
      const demand = best.rows.filter((row) => row.destination === destination).map((row) => rowReport(row, model, best.inventory));
      const bins = consolidate(best.pools[destination].bins, route, model);
      const containers = bins.map((bin, index) => {
        const layout = packing.report(bin, true, { mode: "sea", seaArea: route.seaArea });
        const securingGrams = bin.securingGrams + layout.securingPlan.grams;
        for (const { factoryId, grossGrams } of layout.placements) {
          const origin = origins.get(factoryId);
          origin.masses.push(grossGrams);
          origin.destinations.set(route.id, (origin.destinations.get(route.id) ?? 0) + 1);
        }
        return { id: `${route.id}-${String(index + 1).padStart(2, "0")}`, typeId: bin.type.id, ...layout,
          packages: layout.placements.length, variety: bin.counts.size, cargoGrams: bin.grams,
          securingGrams, grossGrams: bin.grams + securingGrams + bin.type.tareGrams, limitGrams: bin.limitGrams,
          cargoVolume: bin.volume, materialVolume: bin.type.materialVolume + layout.securingPlan.volume, insideVolume: bin.type.volume };
      });
      const bounds = capacityBounds(model, route, demand);
      return { id: route.id, containers, demand, inventory: inventory.forecast(route.local, model.parts, demand),
        readiness: inland.readiness(domestic, route, model.warehouse.handlingDays),
        capacityBounds: bounds, containerLowerBound: Math.max(...Object.values(bounds)),
        requiredKinds: demand.filter((row) => row.minimum).length,
        coveredKinds: demand.filter((row) => row.minimum && !row.minimumShortfall).length,
        minimumShortfall: sum(demand, (row) => row.minimumShortfall), targetShortfall: sum(demand, (row) => row.targetShortfall) };
    });
    const factories = model.factories.map((factory, index) => {
      const { masses, destinations: allocations } = origins.get(factory.id);
      const loads = domestic.loads.filter(({ factoryId }) => factoryId === factory.id);
      const trucks = loads.filter(({ mode }) => mode === "truck").map(({ cargoGrams, packages }) => ({ grams: cargoGrams, packages }));
      const rails = loads.filter(({ mode }) => mode === "rail").map(({ cargoGrams, packages }) => ({ grams: cargoGrams, packages }));
      return { id: factory.id, arrivalDay: loads.length ? Math.min(...loads.map((load) => load.arrivalDay)) : null, packages: masses.length,
        unassigned: sum(best.inventory[index], (stock) => stock), grams: sum(masses, (mass) => mass), trucks,
        rails, allocations: Object.fromEntries(allocations) };
    });
    return { destinations, factories, domestic };
  }

  function verify(model, timetable, result) {
    const assert = (condition, detail) => {
      if (!condition) throw new Error(`積付け案の検証に失敗しました（${detail}）。`);
    };
    const partIndexes = new Map(model.parts.map((item, index) => [item.id, index]));
    const partsById = new Map(model.parts.map((part) => [part.id, part]));
    const plantIndexes = new Map(model.factories.map((item, index) => [item.id, index]));
    const typeIndexes = new Map(model.containers.map((item, index) => [item.id, index]));
    const remaining = model.factories.map((factory) => [...factory.stock]);
    const collectedGrams = model.factories.map(() => 0);
    const shipped = new Map();

    assert(result.destinations.length === model.destinations.length && result.factories.length === model.factories.length, "計画対象");
    for (const [index, route] of model.destinations.entries()) {
      const planned = result.destinations[index];
      assert(planned.id === route.id && planned.demand.length === model.parts.length, route.id);
      const slots = [...route.slots];
      const loaded = model.parts.map(() => 0);
      for (const container of planned.containers) {
        const typeIndex = typeIndexes.get(container.typeId);
        const type = model.containers[typeIndex];
        assert(type && slots[typeIndex]-- > 0, `${route.id}の予約枠`);
        const { grams: mass, volume, packages, counts } = packing.inspect(type, container, partsById, assert, container.id,
          { mode: "sea", seaArea: route.seaArea });
        for (const { partId, factoryId } of container.placements) {
          const partIndex = partIndexes.get(partId);
          const part = model.parts[partIndex];
          const factoryIndex = plantIndexes.get(factoryId);
          assert(factoryIndex !== undefined && (part.factoryId === undefined || part.factoryId === factoryId), `${factoryId}の生産品目`);
          assert(remaining[factoryIndex][partIndex]-- > 0, `${factoryId}の供給数`);
          collectedGrams[factoryIndex] += part.grossGrams;
          const key = inland.key(factoryIndex, index, partIndex);
          shipped.set(key, (shipped.get(key) ?? 0) + 1);
          loaded[partIndex] += 1;
        }
        const limit = packing.payload(type, route);
        const securingGrams = model.securingGrams + type.materialGrams + container.securingPlan.grams;
        assert(packages > 0 && packages === container.packages && volume === container.cargoVolume && counts.size === container.variety
          && container.materialVolume === type.materialVolume + container.securingPlan.volume && container.insideVolume === type.volume,
          `${container.id}の梱包集計`);
        assert(mass <= packing.cargoLimit(type, route, model.securingGrams) && mass + securingGrams <= limit
          && limit === container.limitGrams && mass === container.cargoGrams
          && container.securingGrams === securingGrams && container.grossGrams === mass + securingGrams + type.tareGrams,
        `${container.id}の重量`);
      }
      for (const [partIndex, { minimum, target }] of route.demand.entries()) {
        const item = planned.demand[partIndex];
        const units = loaded[partIndex] * model.parts[partIndex].unitsPerPack;
        assert(item.partId === model.parts[partIndex].id && item.minimum === minimum && item.target === target
          && item.packages === loaded[partIndex] && item.units === units && loaded[partIndex] <= Math.ceil(target / model.parts[partIndex].unitsPerPack)
          && item.minimumShortfall === Math.max(0, minimum - units) && item.targetShortfall === Math.max(0, target - units), `${route.id}の品目別数量`);
      }
      const bounds = capacityBounds(model, route, planned.demand);
      assert(Object.entries(bounds).every(([key, value]) => planned.capacityBounds?.[key] === value)
        && planned.containerLowerBound === Math.max(...Object.values(bounds))
        && planned.containerLowerBound <= planned.containers.length, `${route.id}のコンテナ本数下限`);
    }
    for (const [index, factory] of model.factories.entries()) {
      const planned = result.factories[index];
      const left = sum(remaining[index], (count) => count);
      const count = sum(factory.stock, (stock) => stock) - left;
      const loads = [...planned.trucks, ...planned.rails];
      assert(planned.id === factory.id && planned.packages === count && planned.unassigned === left && planned.grams === collectedGrams[index]
        && sum(loads, (load) => load.grams) === planned.grams && sum(loads, (load) => load.packages) === count, `${factory.id}の陸送集計`);
    }
    inland.verify(model, timetable, result.domestic, shipped, assert);
    for (const [index, route] of model.destinations.entries()) {
      const planned = result.destinations[index];
      const readiness = inland.readiness(result.domestic, route, model.warehouse.handlingDays);
      assert(matches(readiness, planned.readiness) && readiness.packages === sum(planned.demand, ({ packages }) => packages)
        && planned.minimumShortfall === sum(planned.demand, ({ minimumShortfall }) => minimumShortfall), `${route.id}の荷揃い`);
    }
    return true;
  }

  function planShipment(input) {
    const model = normalize(input);
    const timetable = inland.prepare(model);
    const entries = prepare(model, timetable);
    const partIndexes = new Map(model.parts.map(({ id }, index) => [id, index]));
    const factoryIndexes = new Map(model.factories.map(({ id }, index) => [id, index]));
    const strategies = [
      { balanced: true, mode: "large" }, { balanced: true, mode: "small" }, { balanced: true, mode: "mix" },
      { mode: "large" }, { mode: "small" }, { heavy: true, mode: "large" }, { heavy: true, balanced: true, mode: "mix" },
      ...model.destinations.map((_, first) => ({ first, mode: "large" })),
      { balanced: true, mode: "large", minimumOnly: true },
    ];
    const layouts = [{}, { larger: true }, { byCutoff: true }, { byCutoff: true, larger: true }];
    const transportPlans = new Map();
    let best = null;
    for (const strategy of strategies) {
      const proposed = candidate(model, entries, strategy);
      const packages = domesticPackages(proposed, model, partIndexes, factoryIndexes);
      const signature = packages.map(({ factory, destination, partIndex, required }) => (
        `${inland.key(factory, destination, partIndex)}:${Number(required)}`
      )).sort().join(",");
      if (!transportPlans.has(signature)) {
        transportPlans.set(signature, layouts.map((layout) => inland.assign(packages, model, timetable, layout)));
      }
      for (const assignment of transportPlans.get(signature)) {
        const plan = applyAssignment(proposed, assignment, model, partIndexes, factoryIndexes);
        if (!best || packing.compare(plan.score, best.score) < 0) best = plan;
      }
    }
    const result = report(model, best, timetable);
    verify(model, timetable, result);
    return result;
  }

  function verifyShipment(input, result) {
    const model = normalize(input);
    return verify(model, inland.prepare(model), result);
  }

  return { planShipment, verifyShipment };
})();

if (typeof module === "object" && module.exports) module.exports = shippingPlanner;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).planner = shippingPlanner;
