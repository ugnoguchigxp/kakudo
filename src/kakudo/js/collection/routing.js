(() => {
  "use strict";

  const node = typeof module === "object" && module.exports;
  const { linearCongruentialGenerator } = node ? require("../statistics/probability.js")
    : globalThis.Kakudo.statistics.probability;
  const TRIALS = 2048;
  const UNLOAD_TIME_MS = 240_000;

  function planCollection({
    depot: DEPOT, districts: DISTRICTS, grid: GRID, spots: SPOTS, terrain, settings, depotClosed = null,
    seed = 1729, pickupSetupMs: PICKUP_SETUP_MS = 35_000, pickupHouseholdMs: PICKUP_HOUSEHOLD_MS = 4_000,
  }) {
    const neighbors = terrain?.neighbors;
    if (!Array.isArray(neighbors) || !Array.isArray(neighbors[DEPOT?.id]) || !Array.isArray(DISTRICTS) ||
        !DISTRICTS.length || !Array.isArray(SPOTS) || SPOTS.some(spot =>
          !Array.isArray(neighbors[spot.id]) || !Number.isSafeInteger(spot.district) || spot.district < 0 || spot.district >= DISTRICTS.length)) {
      throw new RangeError("道路網、収集拠点、地区、収集地点を確認してください。");
    }
    if (!["time", "distance"].includes(settings?.priority) ||
        ![settings.capacityKg, settings.dailyKg, settings.intervalDays].every(value => Number.isFinite(value) && value > 0) ||
        !Number.isFinite(settings.fluctuation) || settings.fluctuation < 0 || settings.fluctuation > 100 ||
        !Number.isFinite(settings.riskLimit) || settings.riskLimit < 0 || settings.riskLimit > 100 ||
        !Number.isSafeInteger(settings.maxTrips) || settings.maxTrips < 1) {
      throw new RangeError("収集量、積載量、積載リスクと往復回数を確認してください。");
    }

    function compare(left, right, priority) {
      return priority === "time"
        ? left.ms - right.ms || left.meters - right.meters
        : left.meters - right.meters || left.ms - right.ms;
    }

    function addCost(left, right) {
      return { ms: left.ms + right.ms, meters: left.meters + right.meters };
    }

    function shortestPaths(neighbors, start, priority) {
      const costs = Array(neighbors.length).fill(null);
      const previous = new Int16Array(neighbors.length).fill(-1);
      const settled = new Uint8Array(neighbors.length);
      costs[start] = { ms: 0, meters: 0 };
      for (;;) {
        let next = -1;
        for (let id = 0; id < costs.length; id += 1) {
          if (!settled[id] && costs[id] && (next < 0 || compare(costs[id], costs[next], priority) < 0)) next = id;
        }
        if (next === -1) return { costs, previous };
        settled[next] = 1;
        for (const edge of neighbors[next]) {
          const candidate = addCost(costs[next], edge);
          if (!costs[edge.id] || compare(candidate, costs[edge.id], priority) < 0) {
            costs[edge.id] = candidate;
            previous[edge.id] = next;
          }
        }
      }
    }

    function pathTo(previous, target) {
      const path = [];
      for (let id = target; id !== -1; id = previous[id]) path.push(id);
      return path.reverse();
    }

    function bitsSet(value) {
      value -= (value >>> 1) & 0x55555555;
      value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
      return (Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
    }

    function summarize(grams) {
      const sorted = grams.slice().sort();
      const kgAt = (fraction) => sorted[Math.ceil(TRIALS * fraction) - 1] / 1000;
      return {
        minimumKg: sorted[0] / 1000,
        p10Kg: kgAt(0.1),
        medianKg: kgAt(0.5),
        p90Kg: kgAt(0.9),
        maximumKg: sorted[TRIALS - 1] / 1000,
      };
    }

    function districtHouseholds(spots) {
      const counts = DISTRICTS.map(() => 0);
      for (const spot of spots) counts[spot.district] += spot.households;
      return counts;
    }

    function demandModel(gramsPerHousehold, fluctuation, capacity) {
      const random = linearCongruentialGenerator(seed);
      const basis = DISTRICTS.map(() => new Int32Array(TRIALS));
      const spread = fluctuation / 100;
      const maximumGrams = Math.ceil(gramsPerHousehold * (100 + fluctuation) / 100);
      for (let day = 0; day < TRIALS; day += 1) {
        const shared = 0.75 * (random() - random());
        for (const values of basis) {
          const local = 0.25 * (random() - random());
          values[day] = Math.round(gramsPerHousehold * (1 + spread * (shared + local)));
        }
      }

      function samples(counts) {
        const totals = new Int32Array(TRIALS);
        for (const [district, households] of counts.entries()) {
          if (!households) continue;
          for (let day = 0; day < TRIALS; day += 1) totals[day] += households * basis[district][day];
        }
        return totals;
      }

      const overflows = new Map();
      function overflowFlags(counts) {
        const key = counts.join(",");
        if (overflows.has(key)) return overflows.get(key);
        const total = counts.reduce((sum, value) => sum + value, 0);
        const flags = new Uint32Array(TRIALS / 32);
        if (total * maximumGrams > capacity) {
          for (const [day, load] of samples(counts).entries()) {
            if (load > capacity) flags[day >>> 5] |= 1 << (day & 31);
          }
        }
        overflows.set(key, flags);
        return flags;
      }

      function failures(trips) {
        const union = new Uint32Array(TRIALS / 32);
        for (const trip of trips) {
          const flags = overflowFlags(districtHouseholds(trip));
          for (let index = 0; index < union.length; index += 1) union[index] |= flags[index];
        }
        return union.reduce((sum, word) => sum + bitsSet(word), 0);
      }
      return { samples, failures, maximumGrams };
    }

    function nearestOrder(spots, pathFrom, priority) {
      const remaining = [...spots];
      const order = [];
      let current = DEPOT.id;
      while (remaining.length) {
        const { costs } = pathFrom(current, priority);
        let next = 0;
        for (let index = 1; index < remaining.length; index += 1) {
          if (compare(costs[remaining[index].id], costs[remaining[next].id], priority) < 0) next = index;
        }
        const [spot] = remaining.splice(next, 1);
        order.push(spot);
        current = spot.id;
      }
      return order;
    }

    function visitOrders(spots, pathFrom) {
      const polarAngle = (spot) => Math.atan2(spot.y - DEPOT.y, spot.x - DEPOT.x);
      const serpentine = (major, minor, origin, spacing) => [...spots].sort((left, right) => left[major] - right[major]
        || (((left[major] - origin) / spacing) % 2 ? right[minor] - left[minor] : left[minor] - right[minor])
        || left.index - right.index);
      const orders = [
        nearestOrder(spots, pathFrom, "time"),
        nearestOrder(spots, pathFrom, "distance"),
        [...spots].sort((left, right) => polarAngle(left) - polarAngle(right)),
        ...(GRID ? [serpentine("y", "x", GRID.top, GRID.dy), serpentine("x", "y", GRID.left, GRID.dx)] : []),
      ];
      return orders.flatMap((order) => [order, [...order].reverse()]);
    }

    function pickups(spot, budget) {
      const count = Math.ceil(spot.households / budget);
      const each = Math.floor(spot.households / count);
      return Array.from({ length: count }, (_, index) => ({
        ...spot, households: each + Number(index < spot.households % count),
      }));
    }

    function packedOrder(stops, budget, pathFrom) {
      const bins = [];
      for (const stop of [...stops].sort((left, right) => right.households - left.households)) {
        let best = null;
        for (const bin of bins) {
          if (bin.remaining >= stop.households && (!best || bin.remaining < best.remaining)) best = bin;
        }
        if (!best) {
          best = { remaining: budget, stops: [] };
          bins.push(best);
        }
        best.remaining -= stop.households;
        best.stops.push(stop);
      }
      return bins.flatMap((bin) => nearestOrder(bin.stops, pathFrom, "distance"));
    }

    function pickupTime(households) {
      return PICKUP_SETUP_MS + households * PICKUP_HOUSEHOLD_MS;
    }

    function splitOrder(order, budget, pathFrom, settings) {
      const count = order.length;
      const states = Array.from({ length: settings.maxTrips + 1 }, () => Array(count + 1).fill(null));
      states[0][0] = { ms: 0, meters: 0 };
      for (let end = 1; end <= count; end += 1) {
        const stop = order[end - 1];
        const returnCost = pathFrom(stop.id).costs[DEPOT.id];
        let households = 0;
        let onboardCost = returnCost;
        for (let start = end - 1; start >= 0; start -= 1) {
          const first = order[start];
          households += first.households;
          if (households > budget) break;
          const link = start + 1 < end ? pathFrom(first.id).costs[order[start + 1].id] : { ms: 0, meters: 0 };
          onboardCost = addCost(onboardCost, { ms: link.ms + pickupTime(first.households), meters: link.meters });
          const trip = addCost(onboardCost, pathFrom(DEPOT.id).costs[first.id]);
          for (let visits = 1; visits <= settings.maxTrips; visits += 1) {
            const previous = states[visits - 1][start];
            if (!previous) continue;
            const cost = addCost(previous, { ms: trip.ms + UNLOAD_TIME_MS, meters: trip.meters });
            if (!states[visits][end] || compare(cost, states[visits][end], settings.priority) < 0) {
              states[visits][end] = { ...cost, start };
            }
          }
        }
      }
      const complete = [];
      for (let visits = 1; visits <= settings.maxTrips; visits += 1) {
        const cost = states[visits][count];
        if (!cost) continue;
        const trips = [];
        for (let remaining = visits, end = count; remaining > 0; remaining -= 1) {
          const { start } = states[remaining][end];
          trips.push(order.slice(start, end));
          end = start;
        }
        complete.push({ ...cost, trips: trips.reverse() });
      }
      return complete;
    }

    function fillTrips(order, budget) {
      const trips = [[]];
      let free = budget;
      for (const spot of order) {
        let remaining = spot.households;
        while (remaining > 0) {
          if (free === 0) {
            trips.push([]);
            free = budget;
          }
          const households = Math.min(remaining, free);
          trips.at(-1).push({ ...spot, households });
          free -= households;
          remaining -= households;
        }
      }
      return trips;
    }

    function roundTripCost(stops, pathFrom) {
      let cost = { ms: UNLOAD_TIME_MS, meters: 0 };
      let current = DEPOT.id;
      for (const stop of stops) {
        const travel = pathFrom(current).costs[stop.id];
        cost = addCost(cost, { ms: travel.ms + pickupTime(stop.households), meters: travel.meters });
        current = stop.id;
      }
      return addCost(cost, pathFrom(current).costs[DEPOT.id]);
    }

    function choosePlan(spots, gramsPerHousehold, pathFrom, demand, settings) {
      const orders = visitOrders(spots, pathFrom);
      const totalHouseholds = spots.reduce((sum, spot) => sum + spot.households, 0);
      const capacity = settings.capacityKg * 1000;
      const budgets = new Set([0, 0.18, 0.36, 0.6, 0.8, 1].map((buffer) =>
        Math.floor(capacity / (gramsPerHousehold * (1 + buffer * settings.fluctuation / 100)))));
      let best = null;
      let safest = null;

      function consider(candidate) {
        if (best && compare(candidate, best, settings.priority) >= 0) return;
        const failures = demand.failures(candidate.trips);
        const scored = { ...candidate, failures };
        if (failures * 100 <= settings.riskLimit * TRIALS) best = scored;
        if (!safest || failures < safest.failures
            || (failures === safest.failures && compare(scored, safest, settings.priority) < 0)) safest = scored;
      }

      for (const budget of budgets) {
        if (budget * settings.maxTrips < totalHouseholds) continue;
        const bySpot = new Map(spots.map((spot) => [spot.id, pickups(spot, budget)]));
        const sequences = orders.map((order) => order.flatMap((spot) => bySpot.get(spot.id)));
        sequences.push(packedOrder([...bySpot.values()].flat(), budget, pathFrom));
        const compared = new Set();
        for (const sequence of sequences) {
          const signature = sequence.map((stop) => `${stop.index}:${stop.households}`).join(",");
          if (compared.has(signature)) continue;
          compared.add(signature);
          for (const candidate of splitOrder(sequence, budget, pathFrom, settings)) consider(candidate);
        }
      }
      if (!best) {
        // When whole stops leave unusable space, split their households across trip boundaries.
        budgets.add(Math.floor(capacity / demand.maximumGrams));
        for (const budget of budgets) {
          if (budget * settings.maxTrips < totalHouseholds) continue;
          for (const order of orders) {
            const trips = fillTrips(order, budget);
            const cost = trips.reduce((sum, stops) => addCost(sum, roundTripCost(stops, pathFrom)), { ms: 0, meters: 0 });
            consider({ ...cost, trips });
          }
        }
      }
      return { best, safest };
    }

    function describeTrip(stops, pathFrom, terrain, gramsPerHousehold, demand, capacity) {
      const steps = [];
      let current = DEPOT.id;
      for (const target of [...stops, DEPOT]) {
        const paths = pathFrom(current);
        const nodes = pathTo(paths.previous, target.id);
        for (let index = 1; index < nodes.length; index += 1) {
          const from = nodes[index - 1];
          const to = nodes[index];
          const edge = terrain.neighbors[from].find((candidate) => candidate.id === to);
          steps.push({ from, to, roadId: edge.roadId });
        }
        current = target.id;
      }
      const { meters, ms: durationMs } = roundTripCost(stops, pathFrom);
      const households = stops.reduce((sum, stop) => sum + stop.households, 0);
      const samples = demand.samples(districtHouseholds(stops));
      const failures = samples.reduce((count, load) => count + Number(load > capacity), 0);
      const trip = {
        stops, steps, meters, durationMs, households,
        nominalKg: households * gramsPerHousehold / 1000,
        load: summarize(samples), failures,
      };
      return { trip, samples };
    }

    function plan() {
      const paths = { time: new Map(), distance: new Map() };
      function pathFrom(id, priority = settings.priority) {
        const cache = paths[priority];
        if (!cache.has(id)) cache.set(id, shortestPaths(terrain.neighbors, id, priority));
        return cache.get(id);
      }

      const fromDepot = pathFrom(DEPOT.id);
      const spots = SPOTS.map((spot, index) => ({
        ...spot, index, households: spot.households ?? 0,
        unavailable: depotClosed ? "depot" : (spot.unavailable ?? (fromDepot.costs[spot.id] ? null : "access")),
      }));
      let excludedHouseholds = 0;
      for (const road of terrain.roads) {
        if (road.spot !== undefined) spots[road.spot].households += road.households ?? 0;
        excludedHouseholds += road.excludedHouseholds ?? 0;
      }

      const targets = spots.filter((spot) => spot.households > 0);
      const active = targets.filter((spot) => !spot.unavailable);
      const targetHouseholds = targets.reduce((sum, spot) => sum + spot.households, 0);
      const capacity = settings.capacityKg * 1000;
      const gramsPerHousehold = Math.round(settings.dailyKg * settings.intervalDays * 1000);
      const demand = demandModel(gramsPerHousehold, settings.fluctuation, capacity);
      const activeHouseholds = active.reduce((sum, spot) => sum + spot.households, 0);
      const minimumTrips = Math.ceil(activeHouseholds / Math.floor(capacity / gramsPerHousehold));
      const coverage = {
        targetSpots: targets.length, targetHouseholds, excludedHouseholds, servedSpots: 0, servedHouseholds: 0,
      };
      const base = {
        settings, terrain, spots, depotClosed, coverage, minimumTrips,
        nominalKg: targetHouseholds * gramsPerHousehold / 1000,
        totalLoad: summarize(demand.samples(districtHouseholds(targets))),
      };
      if (depotClosed) return { ...base, status: "depot_closed" };
      if (!targets.length) return { ...base, status: "empty" };
      if (!active.length) return { ...base, status: "unreachable" };
      if (minimumTrips > settings.maxTrips) return { ...base, status: "capacity_unavailable" };

      const { best, safest } = choosePlan(active, gramsPerHousehold, pathFrom, demand, settings);
      const selected = best ?? safest;
      if (!selected) return { ...base, status: "capacity_unavailable" };

      const collected = SPOTS.map(() => 0);
      const peakLoads = new Int32Array(TRIALS);
      const trips = selected.trips.map((stops) => {
        const { trip, samples } = describeTrip(stops, pathFrom, terrain, gramsPerHousehold, demand, capacity);
        for (const stop of trip.stops) collected[stop.index] += stop.households;
        for (let day = 0; day < TRIALS; day += 1) peakLoads[day] = Math.max(peakLoads[day], samples[day]);
        return trip;
      });
      coverage.servedSpots = targets.filter((spot) => collected[spot.index] === spot.households).length;
      coverage.servedHouseholds = collected.reduce((sum, count) => sum + count, 0);
      const status = coverage.servedSpots < coverage.targetSpots ? "partial" : (best ? "ok" : "risk_exceeded");
      return {
        ...base, status, trips, riskSatisfied: Boolean(best),
        meters: selected.meters, durationMs: selected.ms, failures: selected.failures,
        oneTripFailures: demand.failures([active]), peakLoads, peakLoad: summarize(peakLoads),
      };
    }

    return plan();
  }

  const api = { planCollection, TRIALS, UNLOAD_TIME_MS };
  if (node) module.exports = api;
  else ((globalThis.Kakudo ??= {}).collection ??= {}).routing = api;
})();
