(function () {
  "use strict";

  const STAGES = [
    { id: "cut", name: "切断" },
    { id: "machine", name: "加工" },
    { id: "heat", name: "熱処理" },
    { id: "assembly", name: "組み立て" },
    { id: "inspection", name: "検査" },
  ];
  const FURNACE = 2;
  const SHIFT_LENGTH = 480;
  const LATE_START = 30;
  const DAY_END = SHIFT_LENGTH + LATE_START;
  const REST = 45;
  const TRANSFER = 2;
  const HANDLING = 2;
  const PREPARATION = 2;
  const RACK = 24;
  const BREAKS = { together: [240, 240, 240, 240, 240], staggered: [210, 225, 240, 255, 270] };
  const FURNACE_ROTATION = [225, 275];
  const CREW = [
    { id: "cut", label: "切断", stage: 0, start: 0 },
    { id: "machine", label: "加工", stage: 1, start: 0 },
    { id: "heat-a", label: "熱処理 A", stage: FURNACE, start: 0, furnaceRest: 0 },
    { id: "heat-b", label: "段取り・搬送 B", stage: FURNACE, start: LATE_START, furnaceRest: 1 },
    { id: "assembly", label: "組み立て", stage: 3, start: LATE_START },
    { id: "inspection", label: "検査", stage: 4, start: LATE_START },
  ];
  const DEFAULTS = {
    minutes: [3, 4, 28, 4, 3], lot: 5, variation: 0.15, scrapRate: 0.03,
    demand: 52, seed: 23, cards: 6, buffer: 20, breaks: "together", furnaceBreaks: "together",
  };

  function deadlineBatches(demand) {
    return [16, 40, 70, 100].map((percent, index) => ({
      time: 120 * (index + 1),
      cumulative: Math.round(demand * percent / 100),
    }));
  }

  function uniform(seed, part, channel) {
    let value = seed ^ Math.imul(0x9e3779b1, part) ^ Math.imul(0x85ebca77, channel + 1);
    value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
    value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
    return ((value ^ (value >>> 16)) >>> 0) / 2 ** 32;
  }

  function crewFor(policy) {
    return CREW.map(({ furnaceRest, ...worker }) => ({ ...worker, end: worker.start + SHIFT_LENGTH,
      rest: policy.furnaceRests?.[furnaceRest] ?? policy.rests[worker.stage], until: 0, task: "" }));
  }

  function workerStart(worker, time, duration) {
    let start = Math.max(time, worker.start, worker.until);
    const restEnd = worker.rest + REST;
    if (start < restEnd && start + duration > worker.rest) start = restEnd;
    return start + duration <= worker.end ? start : Infinity;
  }

  function operationStart(operators, time, duration) {
    return Math.min(...operators.map((worker) => workerStart(worker, time, duration)));
  }

  function furnaceFinish(operators, heatingEnds) {
    return operationStart(operators, heatingEnds, HANDLING) + HANDLING;
  }

  function crewStatus(worker, time) {
    if (time < worker.start) return "before";
    if (time >= worker.end) return "after";
    if (time >= worker.rest && time < worker.rest + REST) return "rest";
    return time < worker.until ? worker.task : "available";
  }

  function capacityConstraint(config) {
    const cycles = config.minutes.map((minutes, index) => (
      index === FURNACE ? (minutes + 2 * HANDLING) / config.lot : minutes
    ));
    return cycles.indexOf(Math.max(...cycles));
  }

  function roundUpToLot(units, lot) {
    return Math.ceil(units / lot) * lot;
  }

  function buildDrum(config, policy, constraint, operators) {
    const { minutes, lot, demand, scrapRate } = config;
    const upstream = minutes.slice(0, constraint);
    const upstreamLead = upstream.reduce((total, duration, index) => (
      total + duration + TRANSFER + (index === FURNACE ? 2 * HANDLING : 0)
    ), 0);
    const furnaceFeed = constraint >= FURNACE ? (lot - 1) * Math.max(...minutes.slice(0, FURNACE)) + PREPARATION : 0;
    const lead = upstreamLead + furnaceFeed;
    const isFurnace = constraint === FURNACE;
    const operation = isFurnace ? HANDLING : minutes[constraint];
    const drumLot = isFurnace ? lot : 1;
    const required = Math.ceil(demand * 100 / (100 - scrapRate * 100)) + (policy.reserveLots ?? 0) * lot;
    const furnaceDownstream = constraint < FURNACE;
    const units = furnaceDownstream ? roundUpToLot(required, lot) : required;
    const slots = [];
    let time = lead;
    while (slots.length * drumLot < units) {
      const start = operationStart(operators, time, operation);
      const autoEnd = start + operation + minutes[FURNACE];
      time = isFurnace ? furnaceFinish(operators, autoEnd) : start + operation;
      if (time > DAY_END) break;
      const released = (slots.length + 1) * drumLot;
      slots.push({ start, release: Math.max(0, start - lead - policy.buffer),
        units: constraint > FURNACE ? roundUpToLot(released, lot) : released });
    }
    return furnaceDownstream ? slots.slice(0, slots.length - slots.length % lot) : slots;
  }

  function shiftedDuration(config, parts, index) {
    const deviation = parts.reduce((total, { id }) => total + 2 * uniform(config.seed, id, index) - 1, 0);
    return Math.max(1, Math.round(config.minutes[index] * (1 + config.variation * deviation / parts.length)));
  }

  function simulate(config, policy, { record = false } = {}) {
    const { demand, lot, scrapRate } = config;
    const { mode } = policy;
    const crew = crewFor(policy);
    const operators = STAGES.map((_, index) => crew.filter(({ stage }) => stage === index));
    const furnaceCrew = operators[FURNACE];
    const setupCrew = [...furnaceCrew].reverse();
    const constraint = capacityConstraint(config);
    const drum = mode === "dbr" ? buildDrum(config, policy, constraint, operators[constraint]) : [];
    const calendar = [...new Set(crew.flatMap(({ start, end, rest }) => [start, end, rest, rest + REST]))].sort((a, b) => a - b);
    const deadlines = deadlineBatches(demand).map((deadline) => ({ ...deadline, onTime: 0 }));
    const stations = STAGES.map(() => ({
      queue: [], incoming: 0, parts: [], phase: "idle", reason: "input", since: 0,
      until: Infinity,
    }));
    const snapshots = [];
    const moves = [];
    const furnace = stations[FURNACE];
    const preparation = { until: Infinity, ready: false };
    let time = 0;
    let calendarIndex = 0;
    let ropeIndex = 0;
    let drumIndex = 0;
    let authorized = 0;
    let released = 0;
    let good = 0;
    let scrap = 0;
    let onTime = 0;
    let leadTotal = 0;
    let wipMinutes = 0;
    let peakWip = 0;
    let furnaceUnstaffed = 0;
    let furnaceOperatorWait = 0;

    function phase(station, next, duration = Infinity) {
      station.phase = next;
      station.since = time;
      station.until = time + duration;
    }

    function room(index, size, capacity) {
      const next = stations[index + 1];
      return !next || next.queue.length + next.incoming + size <= capacity;
    }

    function assign(eligible, duration, task) {
      const worker = eligible.find((candidate) => workerStart(candidate, time, duration) === time);
      if (!worker) return false;
      worker.until = time + duration;
      worker.task = task;
      return true;
    }

    function completeWork(station) {
      if (station.phase === "load") phase(station, "heat", station.heatingEnds - time);
      else if (station.phase === "heat") phase(station, "ready");
      else phase(station, "output");
    }

    function sendOutput(station, index) {
      if (!room(index, station.parts.length, RACK)) return;
      const next = stations[index + 1];
      if (next) {
        next.incoming += station.parts.length;
        moves.push({ from: index, parts: station.parts, start: time, end: time + TRANSFER });
      } else {
        for (const part of station.parts) {
          if (uniform(config.seed, part.id, STAGES.length) < scrapRate) {
            scrap++;
          } else {
            good++;
            leadTotal += time - part.entered;
            const deadline = deadlines.find(({ cumulative }) => good <= cumulative);
            if (deadline && time <= deadline.time) {
              deadline.onTime++;
              onTime++;
            }
          }
        }
      }
      station.parts = [];
      phase(station, "idle");
    }

    function fitsFurnace(readyAt, heatingMinutes) {
      const loadStart = operationStart(furnaceCrew, readyAt, HANDLING);
      return furnaceFinish(furnaceCrew, loadStart + HANDLING + heatingMinutes) <= DAY_END;
    }

    function startWork(station, index) {
      const isFurnace = index === FURNACE;
      const size = isFurnace ? lot : 1;
      if (mode !== "push" && good >= demand) return "target";
      if (mode === "dbr" && index === 0 && released >= authorized) return "rope";
      if (mode === "dbr" && index === constraint && !(drum[drumIndex]?.start <= time)) return "drum";
      if (index > 0 && station.queue.length < size) return isFurnace ? "lot" : "input";
      if (mode === "kanban" && !room(index, size, policy.cards)) return "card";
      const parts = index === 0 ? [{ id: released + 1, entered: time }] : station.queue.slice(0, size);
      const processMinutes = shiftedDuration(config, parts, index);
      if (isFurnace) {
        let readyAt = time;
        if (!preparation.ready) {
          readyAt = Number.isFinite(preparation.until) ? preparation.until
            : operationStart(setupCrew, time, PREPARATION) + PREPARATION;
        }
        if (!fitsFurnace(readyAt, processMinutes)) return "closing";
        if (!preparation.ready) return "setup";
      }
      const duration = isFurnace ? HANDLING : processMinutes;
      const task = isFurnace ? "load" : "work";
      if (!assign(operators[index], duration, task)) return "operator";
      if (index === 0) released++;
      else station.queue.splice(0, size);
      if (isFurnace) {
        preparation.ready = false;
        station.heatingEnds = time + HANDLING + processMinutes;
      }
      if (mode === "dbr" && index === constraint) drumIndex++;
      station.parts = parts;
      phase(station, task, duration);
      return "";
    }

    function prepareLot() {
      if (mode !== "push" && good >= demand) return;
      if (preparation.ready || preparation.until < Infinity || furnace.queue.length < lot) return;
      const preparedAt = time + PREPARATION;
      let readyAt = preparedAt;
      if (["load", "heat", "ready"].includes(furnace.phase)) {
        readyAt = Math.max(readyAt, furnaceFinish(furnaceCrew, Math.max(time, furnace.heatingEnds)));
      } else if (furnace.phase === "unload") {
        readyAt = Math.max(readyAt, furnace.until);
      }
      const heatingMinutes = shiftedDuration(config, furnace.queue.slice(0, lot), FURNACE);
      if (fitsFurnace(readyAt, heatingMinutes) && assign(setupCrew, PREPARATION, "prepare")) preparation.until = preparedAt;
    }

    while (true) {
      while (calendar[calendarIndex] <= time) calendarIndex++;
      while (drum[ropeIndex]?.release <= time) authorized = drum[ropeIndex++].units;
      while (moves[0]?.end <= time) {
        const { from, parts } = moves.shift();
        const station = stations[from + 1];
        station.incoming -= parts.length;
        station.queue.push(...parts);
      }
      if (preparation.until === time) {
        preparation.until = Infinity;
        preparation.ready = true;
      }
      for (let index = STAGES.length - 1; index >= 0; index--) {
        const station = stations[index];
        if (station.until === time) completeWork(station);
        if (station.phase === "output") sendOutput(station, index);
        if (time === DAY_END) continue;
        if (station.phase === "ready" && assign(operators[index], HANDLING, "unload")) {
          phase(station, "unload", HANDLING);
        }
        if (station.phase === "idle") station.reason = startWork(station, index);
      }
      if (time < DAY_END) prepareLot();

      const wip = released - good - scrap;
      peakWip = Math.max(peakWip, wip);
      if (record) {
        snapshots.push({
          time, released, good, scrap, onTime, wip, nextDrum: drum[drumIndex]?.start,
          crew: crew.map((worker) => crewStatus(worker, time)),
          prepared: preparation.ready ? lot : 0,
          moves: moves.map(({ from, parts, start, end }) => ({ from, count: parts.length, start, end })),
          stations: stations.map(({ phase, reason, queue, incoming, parts, since, until }) => ({
            phase, reason, queue: queue.length, incoming, load: parts.length, since, until,
          })),
        });
      }
      if (time === DAY_END) break;

      const next = Math.min(DAY_END, calendar[calendarIndex] ?? Infinity, moves[0]?.end ?? Infinity, preparation.until,
        drum[ropeIndex]?.release ?? Infinity,
        drum[drumIndex]?.start > time ? drum[drumIndex].start : Infinity,
        ...stations.map(({ until }) => until));
      wipMinutes += wip * (next - time);
      if (furnace.phase === "ready" || (furnace.phase === "idle" && furnace.reason === "operator")) furnaceOperatorWait += next - time;
      if (furnaceCrew.every((worker) => ["before", "rest", "after"].includes(crewStatus(worker, time)))) {
        furnaceUnstaffed += next - time;
      }
      time = next;
    }

    return {
      policy, constraint, drum, snapshots, deadlines,
      crew: crew.map(({ until, task, ...worker }) => worker),
      metrics: { good, scrap, onTime, released, peakWip, endWip: released - good - scrap,
        avgWip: wipMinutes / DAY_END, avgLead: good ? leadTotal / good : null, furnaceOperatorWait, furnaceUnstaffed,
        unfilled: Math.max(0, demand - good), extra: Math.max(0, good - demand) },
    };
  }

  function snapshotAt(snapshots, time) {
    let low = 0;
    let high = snapshots.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (snapshots[middle].time <= time) low = middle;
      else high = middle - 1;
    }
    return snapshots[low];
  }

  const api = { STAGES, FURNACE, SHIFT_LENGTH, DAY_END, REST, RACK, HANDLING, PREPARATION, TRANSFER, BREAKS, DEFAULTS, FURNACE_ROTATION,
    deadlineBatches, simulate, snapshotAt };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.ProductionLine = api;
})();
