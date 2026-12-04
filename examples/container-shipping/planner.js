const shippingPlanner = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const { normalize } = local ? require("./scenario.js") : shippingScenario;
  const packing = local ? require("./packing.js") : containerPacking;
  const inland = local ? require("./inland.js") : inlandShipping;
  const inventory = local ? require("./inventory.js") : destinationInventory;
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
      return b.part.volume - a.part.volume || a.route.cutoffDay - b.route.cutoffDay;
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
      return pool.bins.flatMap((bin) => bin.columns.flatMap(({ partId, sources }) => {
        const partIndex = partIndexes.get(partId);
        return sources.map((id) => ({ factory: factoryIndexes.get(id), destination, partIndex, part: model.parts[partIndex],
          cutoffDay: route.cutoffDay, required: required[partIndex]-- > 0 }));
      }));
    });
  }

  function applyAssignment(candidate, assignment, model, partIndexes, factoryIndexes) {
    const delivered = new Map(assignment.delivered);
    const inventory = model.factories.map((factory) => [...factory.stock]);
    const rows = candidate.rows.map((row) => ({ ...row, proposed: row.loaded, loaded: 0 }));
    const pools = candidate.pools.map((pool, destination) => ({ bins: pool.bins.flatMap((bin) => {
      const counts = new Map();
      const columns = bin.columns.flatMap((column) => {
        const index = partIndexes.get(column.partId);
        const row = rows[destination * model.parts.length + index];
        const sources = column.sources.filter((id) => {
          const factory = factoryIndexes.get(id);
          const code = inland.key(factory, destination, index);
          const remaining = delivered.get(code) ?? 0;
          if (!remaining) return false;
          delivered.set(code, remaining - 1);
          inventory[factory][index] -= 1;
          row.loaded += 1;
          return true;
        });
        if (!sources.length) return [];
        counts.set(column.partId, (counts.get(column.partId) ?? 0) + sources.length);
        return [{ ...column, sources }];
      });
      if (!columns.length) return [];
      return [{ ...bin, columns, counts,
        grams: sum(columns, (column) => column.sources.length * model.parts[partIndexes.get(column.partId)].grossGrams),
        volume: sum(columns, (column) => column.sources.length * model.parts[partIndexes.get(column.partId)].volume) }];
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
        if (available >= bins.length - 1) add(counts.map((_, type) => type === index ? bins.length - 1 : 0));
      }
    }
    return [...configurations.values()];
  }

  function consolidate(bins, route, model, partsById) {
    if (!bins.length) return bins;
    const manifest = bins.flatMap((bin) => bin.columns.flatMap((column) => column.sources.map((factoryId) => ({
      factoryId, part: partsById.get(column.partId),
    })))).sort((a, b) => b.part.volume - a.part.volume);
    const charge = sum(manifest, ({ part }) => part.grossGrams);
    const cargoVolume = sum(manifest, ({ part }) => part.volume);
    let best = bins;
    let score = binScore(best);
    for (const counts of smallerConfigurations(bins, route)) {
      if (sum(counts, (count, index) => count * (packing.payload(model.containers[index], route) - model.securingGrams)) < charge
        || sum(counts, (count, index) => count * model.containers[index].volume) < cargoVolume) continue;
      for (const mode of ["large", "mix"]) {
        const pool = packing.makePool(model.containers, route, model.securingGrams, counts);
        if (!manifest.every(({ factoryId, part }) => packing.place(pool, part, factoryId, mode))) continue;
        const trial = binScore(pool.bins);
        if (packing.compare(trial, score) < 0) {
          best = pool.bins;
          score = trial;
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

  function containerLowerBound(model, route, demand) {
    const offers = model.containers.flatMap((type, index) => route.slots[index] ? [{ type, slots: route.slots[index] }] : []);
    const floor = sum(demand, ({ packages }, index) => {
      if (!packages) return 0;
      const part = model.parts[index];
      const tallest = Math.max(...offers.map(({ type }) => Math.floor(type.height / part.height)));
      return Math.ceil(packages / Math.min(tallest, part.stack)) * part.length * part.width;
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
    return Math.max(bound(floor, (type) => type.length * type.width), bound(volume, (type) => type.volume),
      bound(charge, (type) => packing.payload(type, route) - model.securingGrams));
  }

  function report(model, best, partsById, timetable) {
    const domestic = inland.report(best.assignment, model, timetable);
    const origins = new Map(model.factories.map(({ id }) => [id, { masses: [], destinations: new Map() }]));
    const destinations = model.destinations.map((route, destination) => {
      const demand = best.rows.filter((row) => row.destination === destination).map((row) => rowReport(row, model, best.inventory));
      const bins = consolidate(best.pools[destination].bins, route, model, partsById);
      const containers = bins.map((bin, index) => {
        const { center, columns } = packing.centerCargo(bin, partsById);
        for (const column of columns) {
          for (const factoryId of column.sources) {
            const origin = origins.get(factoryId);
            origin.masses.push(partsById.get(column.partId).grossGrams);
            origin.destinations.set(route.id, (origin.destinations.get(route.id) ?? 0) + 1);
          }
        }
        return { id: `${route.id}-${String(index + 1).padStart(2, "0")}`, typeId: bin.type.id, columns, center,
          packages: sum(columns, (column) => column.sources.length), variety: bin.counts.size, cargoGrams: bin.grams,
          securingGrams: bin.securingGrams, grossGrams: bin.grams + bin.securingGrams + bin.type.tareGrams, limitGrams: bin.limitGrams,
          cargoVolume: sum(columns, (column) => partsById.get(column.partId).volume * column.sources.length),
          insideVolume: bin.type.volume };
      });
      return { id: route.id, containers, demand, inventory: inventory.forecast(route.local, model.parts, demand),
        containerLowerBound: containerLowerBound(model, route, demand),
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
        const { grams: mass, volume, packages, counts } = packing.inspect(type, container.columns, partsById, assert, container.id);
        for (const column of container.columns) {
          const partIndex = partIndexes.get(column.partId);
          const part = model.parts[partIndex];
          for (const origin of column.sources) {
            const factoryIndex = plantIndexes.get(origin);
            assert(factoryIndex !== undefined && (part.factoryId === undefined || part.factoryId === origin), `${origin}の生産品目`);
            assert(remaining[factoryIndex][partIndex]-- > 0, `${origin}の供給数`);
            collectedGrams[factoryIndex] += part.grossGrams;
            const key = inland.key(factoryIndex, index, partIndex);
            shipped.set(key, (shipped.get(key) ?? 0) + 1);
          }
          loaded[partIndex] += column.sources.length;
        }
        const limit = Math.min(type.payloadGrams, route.loadGrams);
        assert(packages > 0 && packages === container.packages && volume === container.cargoVolume && counts.size === container.variety,
          `${container.id}の梱包集計`);
        assert(mass + model.securingGrams <= limit && limit === container.limitGrams && mass === container.cargoGrams
          && container.securingGrams === model.securingGrams && container.grossGrams === mass + model.securingGrams + type.tareGrams,
        `${container.id}の重量`);
      }
      for (const [partIndex, { minimum, target }] of route.demand.entries()) {
        const item = planned.demand[partIndex];
        const units = loaded[partIndex] * model.parts[partIndex].unitsPerPack;
        assert(item.partId === model.parts[partIndex].id && item.minimum === minimum && item.target === target
          && item.packages === loaded[partIndex] && item.units === units && loaded[partIndex] <= Math.ceil(target / model.parts[partIndex].unitsPerPack)
          && item.minimumShortfall === Math.max(0, minimum - units) && item.targetShortfall === Math.max(0, target - units), `${route.id}の品目別数量`);
      }
      assert(planned.containerLowerBound === containerLowerBound(model, route, planned.demand)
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
      { mode: "large" }, { mode: "small" },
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
    const result = report(model, best, new Map(model.parts.map((part) => [part.id, part])), timetable);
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
