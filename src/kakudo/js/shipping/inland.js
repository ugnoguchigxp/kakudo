const inlandShipping = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const packing = local ? require("./packing.js") : containerPacking;
  const predictor = local ? require("./prediction.js") : delayPrediction;
  const scheduler = local ? require("./schedule.js") : containerSchedule;
  const { matches } = local ? require("./securing.js") : containerSecuring;
  const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
  const key = (factory, destination, part) => `${factory}/${destination}/${part}`;

  function prepare(model) {
    const learned = predictor.train(model.history);
    const latest = Math.max(...model.destinations.map(({ cutoffDay }) => cutoffDay));
    const byFactory = model.factories.map((factory, origin) => factory.transport.flatMap((service) => {
      if (!service.slots) return [];
      const outcomes = learned.predict({ mode: service.mode, distanceKm: service.distanceKm, plannedDays: service.days });
      const reserve = predictor.buffer(outcomes, model.domestic.minOnTime);
      return service.daysOut.flatMap((departureDay) => {
        const arrivalDay = departureDay + service.days;
        const nominalReady = arrivalDay + model.warehouse.handlingDays;
        if (departureDay < factory.readyDay || nominalReady > latest) return [];
        return [{ ...service, id: `${origin}/${service.mode}/${departureDay}`, departureDay, arrivalDay, nominalReady,
          readyBy: nominalReady + reserve, outcomes, limitGrams: Math.min(model.domestic.type.payloadGrams, service.payloadGrams) }];
      });
    }));
    const days = [...new Set([...byFactory.flatMap((slots) => slots.map(({ arrivalDay }) => arrivalDay)),
      ...model.destinations.map(({ cutoffDay }) => cutoffDay)])].sort((a, b) => a - b);
    return { byFactory, days, prediction: learned.metrics };
  }

  function eligible(model, timetable, factory, route, part) {
    return part.volume <= model.warehouse.capacityMm3 && timetable.byFactory[factory].some((slot) => slot.readyBy <= route.cutoffDay
      && packing.canLoad(model.domestic.type, { loadGrams: slot.limitGrams }, part, model.domestic.securingGrams));
  }

  function handling(slot, cutoffs, model) {
    const packDays = sum(cutoffs, ({ cutoffDay, packages }) => packages * (cutoffDay - slot.arrivalDay + 1));
    const storageYen = packDays * model.warehouse.yenPerPackDay;
    const probability = predictor.onTime(slot.outcomes, cutoffs[0].cutoffDay - slot.nominalReady);
    return { packDays, storageYen, probability, cost: slot.fareYen + storageYen,
      risk: probability === null ? 1000000 : Math.round((1 - probability) * 1000000) };
  }

  function cutoffManifest(packages) {
    const map = new Map();
    for (const { cutoffDay, part, quantity = 1 } of packages) {
      if (!map.has(cutoffDay)) map.set(cutoffDay, { cutoffDay, packages: 0, volume: 0 });
      const entry = map.get(cutoffDay);
      entry.packages += quantity;
      entry.volume += quantity * part.volume;
    }
    return [...map.values()].sort((a, b) => a.cutoffDay - b.cutoffDay);
  }

  function destinationProbabilities(slot, manifest, model) {
    const counts = new Map();
    for (const { destinationId, packages } of manifest) {
      counts.set(destinationId, (counts.get(destinationId) ?? 0) + packages);
    }
    return model.destinations.filter(({ id }) => counts.has(id)).map(({ id, cutoffDay }) => {
      const slackDays = cutoffDay - slot.nominalReady;
      return { destinationId: id, packages: counts.get(id), slackDays,
        probability: slot.outcomes.length ? predictor.onTime(slot.outcomes, slackDays) : null };
    });
  }

  function readiness(domestic, route, handlingDays) {
    const loads = domestic.loads.flatMap(({ id, factoryId, mode, arrivalDay, byDestination }) => {
      const entry = byDestination.find(({ destinationId }) => destinationId === route.id);
      return entry ? [{ id, factoryId, mode, arrivalDay, packages: entry.packages,
        slackDays: entry.slackDays, probability: entry.probability }] : [];
    });
    const status = !loads.length ? "no-loads" : loads.some(({ probability }) => probability === null) ? "no-history" : "estimated";
    let bounds = null;
    if (status === "estimated") {
      const upper = Math.min(...loads.map(({ probability }) => probability));
      const lower = Math.min(upper, Math.max(0, 1 - sum(loads, ({ probability }) => 1 - probability)));
      bounds = { lower, upper };
    }
    return { cutoffDay: route.cutoffDay, handlingDays, packages: sum(loads, ({ packages }) => packages),
      status, bounds, loads, prediction: domestic.prediction };
  }

  function departureOptions(batch, model, timetable) {
    const cutoffs = cutoffManifest(batch.packages);
    const options = timetable.byFactory[batch.factory].flatMap((slot) => {
      if (slot.readyBy > cutoffs[0].cutoffDay
        || batch.bin.grams + batch.bin.securingGrams + packing.securingReserve(batch.bin.type) > slot.limitGrams) return [];
      const space = timetable.days.flatMap((day, index) => {
        if (day < slot.arrivalDay) return [];
        const volume = sum(cutoffs, (item) => item.cutoffDay >= day ? item.volume : 0);
        return volume ? [[index, volume]] : [];
      });
      return [{ slot, space, ...handling(slot, cutoffs, model) }];
    }).sort((a, b) => a.cost - b.cost || a.risk - b.risk || b.slot.departureDay - a.slot.departureDay);
    if (batch.bin.type.restraint?.method !== "group") return options;
    const modes = [...new Set(options.map(({ slot }) => slot.mode))];
    const cleared = new Set(modes.filter((mode) => packing.report(batch.bin, true, { mode }).securingPlan.status === "calculated"));
    // Keep an unresolved plan visible when no route passes its restraint check.
    return cleared.size ? options.filter(({ slot }) => cleared.has(slot.mode)) : options;
  }

  function batchesFor(packages, model, timetable, variant) {
    const groups = new Map();
    for (const item of packages) {
      const group = variant.byCutoff ? `${item.factory}/${item.cutoffDay}` : `${item.factory}`;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    }
    const batches = [];
    for (const items of groups.values()) {
      items.sort((a, b) => a.cutoffDay - b.cutoffDay || Number(b.required) - Number(a.required) || b.part.volume - a.part.volume);
      const { factory, cutoffDay } = items[0];
      const limits = timetable.byFactory[factory].filter((slot) => slot.readyBy <= cutoffDay).map(({ limitGrams }) => limitGrams);
      if (!limits.length) continue;
      const loadGrams = variant.larger ? Math.max(...limits) : Math.min(...limits);
      const pool = packing.makePool([model.domestic.type], { loadGrams, slots: [items.length] },
        model.domestic.securingGrams, undefined, model.warehouse.capacityMm3);
      const contents = new Map();
      for (const item of items) {
        const bin = packing.placePackage(pool, item.part, model.factories[factory].id, "small");
        if (!bin) continue;
        if (!contents.has(bin)) contents.set(bin, []);
        contents.get(bin).push(item);
      }
      for (const [bin, assigned] of contents) {
        const batch = { factory, bin, packages: assigned, required: assigned.filter(({ required }) => required).length };
        batches.push({ ...batch, options: departureOptions(batch, model, timetable) });
      }
    }
    return batches;
  }

  function assign(packages, model, timetable, variant) {
    const batches = batchesFor(packages, model, timetable, variant);
    const schedule = scheduler.solve(batches, timetable.days.length, model.warehouse.capacityMm3);
    const delivered = new Map();
    for (const { batch } of schedule.allocations) {
      for (const item of batch.packages) {
        const code = key(item.factory, item.destination, item.partIndex);
        delivered.set(code, (delivered.get(code) ?? 0) + 1);
      }
    }
    return { ...schedule, delivered, costYen: sum(schedule.allocations, ({ option }) => option.cost) };
  }

  function warehouseReport(loads, model) {
    const partsById = new Map(model.parts.map((part) => [part.id, part]));
    const routes = new Map(model.destinations.map((route) => [route.id, route]));
    const events = new Map();
    function at(day) {
      if (!events.has(day)) events.set(day, { day, inbound: 0, inboundVolume: 0, outbound: 0, outboundVolume: 0 });
      return events.get(day);
    }
    for (const load of loads) {
      const received = at(load.arrivalDay);
      for (const item of load.manifest) {
        const volume = partsById.get(item.partId).volume * item.packages;
        const released = at(routes.get(item.destinationId).cutoffDay);
        received.inbound += item.packages;
        received.inboundVolume += volume;
        released.outbound += item.packages;
        released.outboundVolume += volume;
      }
    }
    let inventory = 0;
    let volume = 0;
    const days = [...events.values()].sort((a, b) => a.day - b.day).map((event) => {
      const peak = volume + event.inboundVolume;
      volume = peak - event.outboundVolume;
      inventory += event.inbound - event.outbound;
      return { ...event, peak, closingVolume: volume, closingPackages: inventory };
    });
    return { days, peak: Math.max(0, ...days.map((event) => event.peak)), capacity: model.warehouse.capacityMm3,
      packageDays: sum(loads, (load) => load.packDays), costYen: sum(loads, (load) => load.storageYen) };
  }

  function report(assignment, model, timetable) {
    const loads = assignment.allocations.map(({ batch, option }) => {
      const manifest = new Map();
      for (const item of batch.packages) {
        const id = key(item.factory, item.destination, item.partIndex);
        if (!manifest.has(id)) manifest.set(id, { partId: item.part.id, destinationId: model.destinations[item.destination].id, packages: 0 });
        manifest.get(id).packages += 1;
      }
      const { slot } = option;
      const layout = packing.report(batch.bin, true, { mode: slot.mode });
      const items = [...manifest.values()];
      return { factoryId: model.factories[batch.factory].id, mode: slot.mode,
        typeId: model.domestic.type.id, distanceKm: slot.distanceKm, departureDay: slot.departureDay, arrivalDay: slot.arrivalDay,
        readyBy: slot.readyBy, probability: option.probability, cargoGrams: batch.bin.grams, payloadGrams: slot.limitGrams,
        packages: batch.packages.length, securingGrams: batch.bin.securingGrams + layout.securingPlan.grams,
        ...layout, manifest: items, byDestination: destinationProbabilities(slot, items, model),
        packDays: option.packDays, fareYen: slot.fareYen, storageYen: option.storageYen };
    }).sort((a, b) => a.departureDay - b.departureDay || a.factoryId.localeCompare(b.factoryId))
      .map((load, index) => ({ id: `IN-${String(index + 1).padStart(2, "0")}`, ...load }));
    return { loads, warehouse: warehouseReport(loads, model), prediction: timetable.prediction,
      fareYen: sum(loads, (load) => load.fareYen), costYen: assignment.costYen, proven: assignment.proven, visited: assignment.visited };
  }

  function verify(model, timetable, domestic, shipped, assert) {
    const plantIndexes = new Map(model.factories.map(({ id }, index) => [id, index]));
    const routeIndexes = new Map(model.destinations.map(({ id }, index) => [id, index]));
    const partIndexes = new Map(model.parts.map(({ id }, index) => [id, index]));
    const partsById = new Map(model.parts.map((part) => [part.id, part]));
    const usedSlots = new Map();
    const delivered = new Map();
    const { type, securingGrams } = model.domestic;
    const ids = new Set();
    assert(matches(timetable.prediction, domestic.prediction), "国内輸送実績の出典・評価");
    for (const load of domestic.loads) {
      const factory = plantIndexes.get(load.factoryId);
      const slot = timetable.byFactory[factory]?.find((item) => item.mode === load.mode && item.departureDay === load.departureDay);
      assert(slot && load.typeId === type.id && !ids.has(load.id), `${load.id}の国内便`);
      ids.add(load.id);
      const used = (usedSlots.get(slot.id) ?? 0) + 1;
      usedSlots.set(slot.id, used);
      assert(used <= slot.slots && load.arrivalDay === slot.arrivalDay && load.readyBy === slot.readyBy
        && load.fareYen === slot.fareYen && load.distanceKm === slot.distanceKm, `${load.id}の予約・入庫`);
      const layout = packing.inspect(type, load, partsById, assert, load.id, { mode: slot.mode });
      assert(layout.packages > 0 && layout.packages === load.packages && layout.grams === load.cargoGrams
        && layout.grams <= packing.cargoLimit(type, { loadGrams: slot.limitGrams }, securingGrams)
        && load.securingGrams === securingGrams + type.materialGrams + load.securingPlan.grams
        && layout.grams + load.securingGrams <= slot.limitGrams
        && load.payloadGrams === slot.limitGrams && load.placements.every(({ factoryId }) => factoryId === load.factoryId),
      `${load.id}の積載・供給元`);

      const packages = load.manifest.map((item) => {
        const partIndex = partIndexes.get(item.partId);
        const destination = routeIndexes.get(item.destinationId);
        assert(partIndex !== undefined && destination !== undefined && Number.isSafeInteger(item.packages) && item.packages > 0,
          `${load.id}の出庫明細`);
        const cutoffDay = model.destinations[destination].cutoffDay;
        assert(slot.readyBy <= cutoffDay, `${load.id}の倉庫荷役・締切`);
        const code = key(factory, destination, partIndex);
        delivered.set(code, (delivered.get(code) ?? 0) + item.packages);
        layout.counts.set(item.partId, (layout.counts.get(item.partId) ?? 0) - item.packages);
        return { cutoffDay, part: model.parts[partIndex], quantity: item.packages };
      });
      assert([...layout.counts.values()].every((count) => count === 0), `${load.id}の入出庫数量`);
      const expected = handling(slot, cutoffManifest(packages), model);
      assert(expected.packDays === load.packDays && expected.storageYen === load.storageYen && expected.probability === load.probability,
        `${load.id}の保管費・定時確率`);
      assert(matches(destinationProbabilities(slot, load.manifest, model), load.byDestination), `${load.id}の仕向地別の荷揃い`);
    }
    assert(shipped.size === delivered.size && [...shipped].every(([code, count]) => delivered.get(code) === count), "倉庫と輸出の品目・供給元・数量");
    const warehouse = warehouseReport(domestic.loads, model);
    assert(warehouse.peak <= warehouse.capacity && warehouse.days.every(({ closingVolume }) => closingVolume >= 0)
      && (warehouse.days.at(-1)?.closingVolume ?? 0) === 0, "倉庫の容量・在庫収支");
    assert(warehouse.days.length === domestic.warehouse.days.length && warehouse.days.every((event, index) => (
      Object.entries(event).every(([name, value]) => domestic.warehouse.days[index][name] === value)
    )) && ["peak", "capacity", "packageDays", "costYen"].every((name) => warehouse[name] === domestic.warehouse[name]), "倉庫の集計");
    assert(domestic.fareYen === sum(domestic.loads, (load) => load.fareYen) && domestic.costYen === domestic.fareYen + warehouse.costYen, "国内輸送と保管の費用");
  }

  return { key, prepare, eligible, assign, report, verify, readiness };
})();

if (typeof module === "object" && module.exports) module.exports = inlandShipping;
else ((globalThis.Kakudo ??= {}).shipping ??= {}).inland = inlandShipping;
