(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const routes = local ? require("./routes.js") : globalThis.Kakudo.search.routes;
  const spatial = local ? require("./spatial.js") : globalThis.Kakudo.search.spatial;
  const scout = local ? require("./scout.js") : globalThis.Kakudo.search.scout;
  const { sum } = spatial;
  const epsilon = 1e-12;
  const distanceEpsilon = 1e-7;
  const affectedCells = new WeakMap();

  function staffing(settings) {
    const pairs = Math.floor(settings.people / 2);
    return { pairs, availableDogs: Math.min(Math.max(0, pairs - 1), settings.dogs), idlePeople: settings.people % 2 };
  }

  function coveredIndices(misses) {
    let indices = affectedCells.get(misses);
    if (!indices) {
      indices = [];
      for (let i = 0; i < misses.length; i += 1) {
        if (misses[i] !== 1) indices.push(i);
      }
      affectedCells.set(misses, indices);
    }
    return indices;
  }

  function residual(weights, misses, total) {
    let found = 0;
    for (const i of coveredIndices(misses)) found += weights[i] * (1 - misses[i]);
    return total - found;
  }

  function markSeen(previous, actions, key) {
    const seen = previous.slice();
    for (const action of actions) {
      for (const i of coveredIndices(action[key])) seen[i] = 1;
    }
    return seen;
  }

  function linePosition(line, point) {
    return line.x * point.x + line.y * point.y;
  }

  function mergeRange(ranges, low, high) {
    const merged = [];
    for (const [start, stop] of ranges) {
      if (stop < low - distanceEpsilon) merged.push([start, stop]);
      else if (high < start - distanceEpsilon) {
        merged.push([low, high]);
        low = start;
        high = stop;
      } else {
        low = Math.min(low, start);
        high = Math.max(high, stop);
      }
    }
    return [...merged, [low, high]];
  }

  function searchedRanges(progress, paths, end) {
    const covered = new Map(progress);
    for (const path of paths) {
      for (const segment of path.segments) {
        const { line } = segment;
        if (!line || segment.start >= end) continue;
        const stop = routes.clip(segment, segment.start, end).to;
        const a = linePosition(line, segment.from);
        const b = linePosition(line, stop);
        covered.set(line.key, mergeRange(covered.get(line.key) ?? [], Math.min(a, b), Math.max(a, b)));
      }
    }
    return covered;
  }

  function unsearchedLegs(legs, progress) {
    return legs.flatMap((leg) => {
      const { from, to, line } = leg;
      const covered = progress.get(line.key);
      if (!covered) return [leg];
      const a = linePosition(line, from);
      const b = linePosition(line, to);
      const high = Math.max(a, b);
      const remaining = [];
      let low = Math.min(a, b);
      for (const [start, end] of covered) {
        if (end <= low) continue;
        if (start >= high) break;
        if (start > low + distanceEpsilon) remaining.push([low, start]);
        low = Math.min(high, end);
      }
      if (high > low + distanceEpsilon) remaining.push([low, high]);
      const point = (position) => routes.interpolate(from, to, (position - a) / (b - a));
      return (a < b ? remaining : remaining.reverse()).map(([start, end]) => ({
        line, from: point(a < b ? start : end), to: point(a < b ? end : start),
      }));
    });
  }

  function compatible(option, actions) {
    if (!option.reserved) return true;
    for (const other of actions) {
      if (option.expansion && other.areas?.includes(option.expansion)) return false;
      if (other.expansion && option.areas?.includes(other.expansion)) return false;
      const { reserved } = other;
      if (!reserved) continue;
      for (const [key, ranges] of option.reserved) {
        for (const [a, b] of reserved.get(key) ?? []) {
          if (ranges.some(([start, end]) => Math.min(b, end) - Math.max(a, start) > distanceEpsilon)) return false;
        }
      }
    }
    return true;
  }

  function allocate(slots, weights, key, { exactLimit, beamWidth }, count = 1, identical = false) {
    const empty = { actions: [], weights, remaining: sum(weights) };
    const exact = slots.reduce((total, options) => total * options.length, 1) <= exactLimit;
    let best = [empty];

    function insert(kept, state, option, limit, signatures) {
      const misses = option[key];
      const remaining = residual(state.weights, misses, state.remaining);
      if (kept.length === limit && remaining >= kept.at(-1).remaining - epsilon) return;
      const actions = [...state.actions, option];
      if (signatures) {
        const signature = actions.map(({ id }) => id).sort().join(",");
        if (signatures.has(signature)) return;
        signatures.add(signature);
      }
      const entry = { actions, remaining, weights: state.weights.map((mass, i) => mass * misses[i]) };
      const index = kept.findIndex((plan) => remaining < plan.remaining - epsilon);
      kept.splice(index < 0 ? kept.length : index, 0, entry);
      if (kept.length > limit) kept.pop();
    }

    if (!slots.length) return best;
    if (exact) {
      best = [];
      const signatures = identical ? new Set() : null;
      function enumerate(i, state) {
        for (const option of slots[i]) {
          if (!compatible(option, state.actions)) continue;
          if (i === slots.length - 1) insert(best, state, option, count, signatures);
          else {
            const misses = option[key];
            const next = state.weights.map((mass, index) => mass * misses[index]);
            const remaining = residual(state.weights, misses, state.remaining);
            enumerate(i + 1, { actions: [...state.actions, option], weights: next, remaining });
          }
        }
      }
      enumerate(0, empty);
    } else {
      for (const options of slots) {
        const layer = [];
        const signatures = identical ? new Set() : null;
        for (const state of best) {
          for (const option of options) {
            if (compatible(option, state.actions)) insert(layer, state, option, Math.max(beamWidth, count), signatures);
          }
        }
        best = layer;
      }
    }
    return best.slice(0, count);
  }

  function combine(weights, actions, key) {
    const mass = weights.slice();
    for (const action of actions) {
      const factor = action[key];
      for (let i = 0; i < mass.length; i += 1) mass[i] *= factor[i];
    }
    return mass;
  }

  function refine(slots, weights, starting, key) {
    const actions = starting.actions.slice();
    let remaining = starting.remaining;
    let improved;
    do {
      improved = false;
      for (const [team, options] of slots.entries()) {
        const otherActions = actions.filter((_, index) => index !== team);
        const others = combine(weights, otherActions, key);
        const total = sum(others);
        for (const choice of options) {
          if (!compatible(choice, otherActions)) continue;
          const candidate = residual(others, choice[key], total);
          if (candidate < remaining - epsilon) {
            actions[team] = choice;
            remaining = candidate;
            improved = true;
          }
        }
      }
    } while (improved);
    return { actions, remaining };
  }

  function geometry(model, settings, preset, teams) {
    const grid = spatial.gridFor(model, settings, preset);
    const factor = settings.travel / 100;
    const graph = routes.network(model, factor);
    const board = { left: 0, right: model.width, top: 0, bottom: model.height };
    const sweep = (box, reverse) => spatial.sweep(box, 2 * model.sweepRadius * model.spacing, reverse, null);
    const lanes = sweep(board, false);
    const loop = [...lanes, { x: lanes.at(-1).x, y: model.height }, { x: lanes[0].x, y: model.height }];
    const tasks = spatial.tasksFor(model, teams);

    function extend(path, until) {
      if (!path.task) return path;
      let { reversed = false } = path;
      const segments = path.segments.slice();
      let finish = segments.at(-1)?.end ?? path.available;
      while (finish < until) {
        reversed = !reversed;
        const task = path.task;
        const back = task.legs ? {
          ...task, legs: task.legs.toReversed().map(({ from, to, line }) => ({ from: to, to: from, line })),
        } : { ...task, points: task.points.toReversed() };
        const { segments: next } = routes.schedule({
          position: segments.at(-1)?.to ?? path.position, available: finish, dog: path.dog, entry: path.entry,
        }, reversed ? back : task, graph, model.speeds, factor);
        segments.push(...next);
        finish = next.at(-1).end;
      }
      return { ...path, segments, reversed };
    }

    function launch(position, entry, available, task, use = task) {
      return { ...routes.schedule({ position, available, entry }, use, graph, model.speeds, factor), task };
    }

    function nearest(task) {
      return model.entrances.reduce((best, entry) => {
        const time = graph.travel(model.nodes[entry], task.legs[0].from).minutes;
        return time < best.time ? { entry, time } : best;
      }, { time: Infinity }).entry;
    }

    let id = 0;
    function candidate(path, end) {
      const reserved = searchedRanges(null, [path], path.task?.systematic ? end : Infinity);
      const destination = path.followUp?.task.name;
      const expansion = path.followUp?.expanding ? destination : path.expanding ? path.task?.name : undefined;
      const areas = [path.task?.name, destination].filter(Boolean);
      return { id: id++, path, reserved, areas, expansion, full: spatial.gridMiss(model, grid, path, end) };
    }

    function first(task, entry) {
      const path = launch(model.nodes[entry], entry, 0, task);
      return {
        ...candidate(path, model.comparisonTime),
        early: spatial.gridMiss(model, grid, path, model.checkpoint),
      };
    }

    function repeating(option) {
      const path = extend(option.path, model.comparisonTime);
      return {
        ...option, path, full: spatial.gridMiss(model, grid, path, model.comparisonTime),
        early: spatial.gridMiss(model, grid, path, model.checkpoint),
      };
    }

    const initial = preset.uninformed ? [] : tasks.map((task) => first(task, nearest(task)));
    const exterior = model.entrances.toSorted((a, b) => model.nodes[a].x - model.nodes[b].x);
    const roster = [exterior[0], exterior.at(-1), exterior[1]];
    const initialEntry = (i) => roster[Math.min(i, roster.length - 1)];

    function sectors(count) {
      const ordered = Array.from({ length: count }, (_, index) => ({ index, entry: initialEntry(index) }))
        .sort((a, b) => model.nodes[a.entry].x - model.nodes[b.entry].x);
      const assigned = [];
      ordered.forEach(({ index, entry }, partition) => {
        const box = { ...board, left: model.width * partition / count, right: model.width * (partition + 1) / count };
        const variants = [sweep(box, false), sweep(box, true)];
        let points = variants[0];
        for (const lane of variants) {
          if (graph.travel(model.nodes[entry], lane[0]).minutes < graph.travel(model.nodes[entry], points[0]).minutes) points = lane;
        }
        assigned[index] = first({ name: "担当区画" + (partition + 1), mode: "sweep", legs: spatial.sweepLegs(points) }, entry);
      });
      return assigned;
    }

    function nearSystematic(position) {
      let best = { time: Infinity };
      for (let i = 0; i < lanes.length; i += 2) {
        const anchor = routes.projection(position, lanes[i], lanes[i + 1]);
        const { minutes } = graph.travel(position, anchor);
        if (minutes < best.time) best = { time: minutes, anchor, i };
      }
      const { anchor, i } = best;
      const points = [anchor, ...loop.slice(i + 1), ...loop.slice(0, i + 1), anchor];
      return { time: best.time, task: { name: "全域ローラー", mode: "sweep", points, systematic: true } };
    }

    function coverageAssignment(paths, start) {
      const active = paths.findIndex(({ task }) => task?.systematic);
      if (active >= 0) return { index: active, task: paths[active].task };
      if (start < model.systematicAfter || !paths.length) return null;
      return paths.map((path, index) => ({ ...nearSystematic(routes.positionAt(path, start)), index }))
        .sort((a, b) => a.time - b.time)[0];
    }

    function workRemaining(progress, allowRechecks) {
      return tasks.flatMap((task) => {
        const legs = unsearchedLegs(task.legs, progress);
        if (legs.length) return [{ task, legs }];
        return allowRechecks ? [{ task, legs: task.legs }] : [];
      });
    }

    function reachable(work, position, entry, start, end) {
      const paths = [];
      for (const { task, legs } of work) {
        if (start + graph.travel(position, legs[0].from).minutes >= end) continue;
        paths.push(launch(position, entry, start, task, { ...task, legs }));
      }
      return paths;
    }

    function nearbyAreas(progress, origin, position, entry, start, end, occupied) {
      const fresh = workRemaining(progress, false).filter(({ task }) => task.divisions && task.name !== origin && !occupied.has(task.name));
      const paths = reachable(fresh, position, entry, start, end);
      for (const { task, legs } of fresh) {
        const [first, ...rest] = legs;
        const anchor = routes.projection(position, first.from, first.to);
        if (routes.distance(anchor, first.from) < distanceEpsilon || routes.distance(anchor, first.to) < distanceEpsilon) continue;
        const minutes = graph.travel(position, anchor).minutes;
        if (start + minutes >= end || minutes >= graph.travel(position, first.from).minutes) continue;
        const started = { ...first, from: anchor };
        const unchecked = { ...first, to: anchor };
        paths.push(launch(position, entry, start, task, { ...task, legs: [started, ...rest, unchecked] }));
      }
      return paths.sort((a, b) => a.travel - b.travel);
    }

    function afterAssignment(remaining, progress, end, occupied, widening) {
      const last = remaining.segments.at(-1);
      if (!last || last.end >= end || remaining.followUp) return [];
      const searched = searchedRanges(progress, [remaining], last.end);
      const paths = widening ? nearbyAreas(searched, remaining.task.name, last.to, remaining.entry, last.end, end, occupied) :
        reachable(workRemaining(searched, true), last.to, remaining.entry, last.end, end);
      return paths.map((path) => {
        const { task, available, begin } = path;
        return candidate({
          ...remaining, followUp: { task, available, begin, expanding: widening }, segments: [...remaining.segments, ...path.segments],
        }, end);
      });
    }

    function choices(remaining, cover, occupied, context) {
      const { position, entry, task } = remaining;
      const { start, end, fixed, progress, work, direction, widening } = context;
      if (cover) return [candidate(extend(task === cover ? remaining : launch(position, entry, start, cover), end), end)];
      const waiting = launch(position, entry, start, null);
      const wait = { ...candidate(waiting, end), path: { ...waiting, task } };
      if (fixed && task) {
        return [candidate(extend(remaining, end), end), wait];
      }
      const options = [wait];
      const last = remaining.segments.at(-1);
      if (last) {
        options.unshift(candidate(remaining, end));
        const expansions = afterAssignment(remaining, progress, end, occupied, widening);
        options.push(...expansions);
        if (task.divisions && !direction && (widening || remaining.expanding)) return options;
        if (!expansions.length && last.end < end && !remaining.followUp) {
          options.push(candidate(extend(remaining, end), end));
        }
      }
      if (!last && task?.divisions && !direction && widening) {
        const expansions = nearbyAreas(progress, task.name, position, entry, start, end, occupied);
        if (expansions.length) return [...expansions.map((path) => candidate({ ...path, expanding: true }, end)), wait];
      }
      for (const path of reachable(work, position, entry, start, end)) {
        if (!last || path.task !== task) options.push(candidate(path, end));
      }
      return options;
    }

    function followOptions(paths, start, end, fixed, progress = new Map(), { direction = false, widening = true } = {}) {
      const patrol = coverageAssignment(paths, start);
      const work = fixed && paths.every(({ task }) => task) ? [] : workRemaining(progress, true);
      const remaining = paths.map((path) => routes.continuation(path, start));
      const context = { start, end, fixed, progress, work, direction, widening };
      const slots = remaining.map((path, i) => {
        const occupied = new Set(remaining.flatMap((other, index) => index !== i && other.segments.length
          ? [other.task?.name, other.followUp?.task.name] : []));
        return choices(path, i === patrol?.index ? patrol.task : null, occupied, context);
      });
      if (!patrol) return slots;
      return slots.map((slot, i) => i === patrol.index ? slot : slot.filter((option) => compatible(option, slots[patrol.index])));
    }

    return { grid, initial, initialEntry, sectors, launch, repeating, followOptions };
  }

  function retained(weights, slots, model, seen) {
    if (!seen || !slots.some((slot) => slot.some(({ expansion }) => expansion))) {
      const [best] = allocate(slots, weights, "full", model);
      return refine(slots, weights, best, "full");
    }
    const cells = weights.length;
    const total = sum(weights);
    const values = new Float64Array(2 * cells);
    // One additional cell outranks any change in discovery probability. Scale
    // both terms by the map size so comparisons stay numerically well behaved.
    for (let i = 0; i < cells; i += 1) {
      values[i] = weights[i] / total / cells;
      values[cells + i] = seen[i] ? 0 : 2 / cells;
    }
    const options = slots.map((slot) => slot.map((option) => {
      const coverage = new Float64Array(2 * cells).fill(1);
      coverage.set(option.full);
      for (const i of coveredIndices(option.full)) coverage[cells + i] = 0;
      return { ...option, coverage };
    }));
    const [best] = allocate(options, values, "coverage", model);
    const { actions } = refine(options, values, best, "coverage");
    return { actions, remaining: sum(combine(weights, actions, "full")) };
  }

  function reportedDirection(reports) {
    return reports.some(({ direction }) => typeof direction === "number");
  }

  function timings(model, settings) {
    return [
      { at: settings.arrival, chance: 1 - model.lateChance },
      { at: settings.arrival + model.lateMinutes, chance: model.lateChance },
    ];
  }

  function forecast(model, settings, terrain, first, scouts, fixed) {
    const { prior } = terrain.grid;
    const total = sum(prior);
    const remaining = combine(prior, first, "early");
    const mass = sum(remaining);
    const early = 1 - mass / total;
    if (fixed) return { early, end: 1 - sum(combine(prior, first, "full")) / total };

    const paths = first.map(({ path }) => path);
    const progress = searchedRanges(null, paths, model.checkpoint);
    const seen = markSeen(new Uint8Array(prior.length), first, "early");
    const alternatives = new Map();
    function gain(weights, direction = false) {
      if (!alternatives.has(direction)) {
        alternatives.set(direction, terrain.followOptions(paths, model.checkpoint, model.comparisonTime, false, progress, { direction }));
      }
      return sum(weights) - retained(weights, alternatives.get(direction), model, direction ? null : seen).remaining;
    }
    if (!scouts) return { early, end: early + gain(remaining) / total };
    let expected = 0;
    for (const { at, chance } of timings(model, settings)) {
      if (!chance) continue;
      if (at >= model.checkpoint) {
        expected += chance * gain(remaining);
        continue;
      }
      const draw = spatial.random(461);
      for (let i = 0; i < model.forecastDraws; i += 1) {
        const point = terrain.grid.cells[spatial.sampleIndex(remaining, (i + 0.5) / model.forecastDraws)];
        const { reports } = scout.patrols(model, settings, scouts, at, 0, model.checkpoint, [],
          (window) => scout.observe(model, settings, window, point, draw));
        const weights = spatial.applyReports(model, settings, terrain.grid, remaining, reports);
        expected += chance * mass * gain(weights, reportedDirection(reports)) / sum(weights) / model.forecastDraws;
      }
    }
    return { early, end: early + expected / total };
  }

  function compare(model, settings, { grass = false, uninformed = false, baseline = true } = {}) {
    const { pairs, availableDogs } = staffing(settings);
    const terrain = geometry(model, settings, { grass, uninformed }, pairs);
    const { grid } = terrain;
    const areaMass = new Float64Array(model.areas.length);
    grid.cells.forEach(({ area }, i) => { areaMass[area] += grid.prior[i]; });
    const half = sum(grid.prior) / 2;
    const concentratedPrior = !uninformed && areaMass.some((mass) => mass > half);
    const columns = model.sampleColumns ?? model.columns;
    const rows = model.sampleRows ?? model.rows;
    const sampleGrid = columns === model.columns && rows === model.rows ? grid :
      spatial.gridFor({ ...model, columns, rows }, settings, { grass, uninformed });
    const jointWeights = new Float64Array(grid.prior.length * 2);
    jointWeights.set(grid.prior.map((value) => value * model.earlyWeight));
    jointWeights.set(grid.prior.map((value) => value * (1 - model.earlyWeight)), grid.prior.length);
    const starts = terrain.initial.map((action) => {
      const joint = new Float64Array(jointWeights.length);
      joint.set(action.early);
      joint.set(action.full, grid.prior.length);
      return { ...action, joint };
    });
    const plans = [];
    function initialPool(count, options, objective) {
      if (uninformed) return [terrain.sectors(count)];
      const weights = objective === "joint" ? jointWeights : grid.prior;
      return allocate(Array(count).fill(options), weights, objective, model, model.firstChoices, true).map(({ actions }) => actions);
    }
    function register(id, scoutCount, candidates, fixed) {
      let best;
      for (const candidate of candidates) {
        const first = fixed ? candidate.map(terrain.repeating) : candidate;
        const { early, end } = forecast(model, settings, terrain, first, scoutCount, fixed);
        const score = early * model.earlyWeight + end * (1 - model.earlyWeight);
        const preferEarly = concentratedPrior && !fixed;
        const priority = preferEarly ? early : score;
        const previous = best && (preferEarly ? best.early : best.score);
        if (!best || priority > previous + epsilon || (Math.abs(priority - previous) <= epsilon && score > best.score + epsilon)) {
          best = { id, first: first.map(({ path }) => path), scoutCount, fixed, early, end, score };
        }
      }
      plans.push(best);
    }

    const visual = pairs - availableDogs;
    const fixed = initialPool(visual, starts, "joint");
    const adaptive = initialPool(visual, starts, "early");
    const distinct = (options) => [...new Map(options.map((first) => [first.map(({ id }) => id).sort((a, b) => a - b).join(","), first])).values()];
    register("fixed", availableDogs, fixed, true);
    register("adaptive", availableDogs, distinct([...fixed, ...adaptive]), false);
    if (visual > 1) {
      const [first] = initialPool(visual - 1, starts, "early");
      const entrances = uninformed ? [terrain.initialEntry(visual - 1)] : model.entrances;
      const candidates = entrances.map((entry) => {
        const path = terrain.launch(model.nodes[entry], entry, 0, null);
        const early = new Float64Array(grid.prior.length).fill(1);
        return [...first, { path, early, full: early }];
      });
      register("reserve", availableDogs, candidates, false);
    }
    if (availableDogs) {
      register("human", 0, distinct([...initialPool(pairs, starts, "joint"), ...initialPool(pairs, starts, "early")]), false);
    }
    if (baseline && !uninformed) {
      const bands = new Map();
      for (const option of starts) {
        const { task } = option.path;
        if (!task.valley || !task.divisions?.includes(visual)) continue;
        if (!bands.has(task.label)) bands.set(task.label, []);
        bands.get(task.label).push(option);
      }
      const [concentrated] = allocate([...bands.values()], jointWeights, "joint", model);
      register("valley", availableDogs, [concentrated.actions], true);
    }
    const competitors = plans.filter(({ id }) => id !== "valley");
    const highest = Math.max(...competitors.map(({ score }) => score));
    const leaders = competitors.filter(({ score }) => highest - score <= epsilon).map(({ id }) => id);
    return { terrain, grid, sampleGrid, plans, leaders };
  }

  function searchResults(model, grid, round, time) {
    const actions = round.human.map((path) => ({ full: spatial.gridMiss(model, grid, path, time) }));
    return { prior: spatial.normalise(combine(round.prior, actions, "full")), seen: markSeen(round.seen, actions, "full") };
  }

  function begin(model, result, plan) {
    return {
      start: 0, end: model.checkpoint, prior: result.grid.prior, reports: [], progress: new Map(),
      seen: new Uint8Array(result.grid.cells.length), expanded: new Uint8Array(plan.first.length),
      human: plan.first,
    };
  }

  function next(model, settings, result, plan, previous, reports) {
    const start = previous.end;
    const end = start + model.checkpoint;
    const { prior: beforeCue, seen } = searchResults(model, result.grid, previous, start);
    const prior = spatial.normalise(spatial.applyReports(model, settings, result.grid, beforeCue, reports));
    const progress = searchedRanges(previous.progress, previous.human, start);
    const direction = reportedDirection(reports);
    const expanded = previous.expanded.map((done, i) => {
      const { expanding, begin, task, followUp } = previous.human[i];
      return done || task?.systematic || (expanding && begin < start) || (followUp?.expanding && followUp.begin < start);
    });
    const widening = expanded.includes(0);
    const slots = result.terrain.followOptions(previous.human, start, end, plan.fixed, progress, { direction, widening });
    const human = retained(prior, slots, model, widening && !direction ? seen : null).actions.map(({ path }) => path);
    return { start, end, prior, beforeCue, reports, human, progress, seen, expanded };
  }

  const api = { staffing, allocate, compare, begin, next, searchResults, timings };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).search ??= {}).planner = api;
})();
