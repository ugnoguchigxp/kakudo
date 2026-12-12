(() => {
  "use strict";

  const routes = typeof module === "object" && module.exports ? require("./routes.js") : globalThis.Kakudo.search.routes;
  const square = (value) => value * value;
  const sum = (values) => values.reduce((total, value) => total + value, 0);

  function areaAt(model, point) {
    let best = Infinity;
    let area = 0;
    for (const [index, { node }] of model.areas.entries()) {
      const center = model.nodes[node];
      const d = square(center.x - point.x) + square(center.y - point.y);
      if (d < best) {
        best = d;
        area = index;
      }
    }
    return area;
  }

  function gridFor(model, settings, { grass, uninformed } = {}) {
    const dx = model.width / model.columns;
    const dy = model.height / model.rows;
    const cells = Array.from({ length: model.columns * model.rows }, (_, index) => {
      const point = { x: (index % model.columns + 0.5) * dx, y: (Math.floor(index / model.columns) + 0.5) * dy };
      const area = areaAt(model, point);
      return { ...point, area, visibility: settings.visibility[area] / 100 };
    });
    if (uninformed) return { dx, dy, cells, prior: new Float64Array(cells.length).fill(1 / cells.length) };
    function smooth(center, spread) {
      const values = Float64Array.from(cells, ({ x, y }) => Math.exp(-(square(x - center.x) + square(y - center.y)) / (2 * square(spread))));
      const total = sum(values);
      return values.map((value) => value / total);
    }
    const known = model.areas.map(({ node, lastKnown }) => ({
      values: smooth(model.nodes[node], model.priorSpread),
      weight: lastKnown * (1 - model.sightingWeight) / sum(model.areas.map((area) => area.lastKnown)),
    }));
    const sighting = { values: smooth(model.sighting, model.priorSpread), weight: model.sightingWeight };
    const base = known.concat(sighting);
    if (grass) {
      for (const distribution of base) distribution.weight *= 1 - model.grassWeight;
      base.push({ values: smooth(model.grassKnown, model.grassSpread), weight: model.grassWeight });
    }
    const prior = Float64Array.from(cells, (_, i) => (
      model.uniformWeight / cells.length + (1 - model.uniformWeight) * sum(base.map(({ values, weight }) => values[i] * weight))
    ));
    return { dx, dy, cells, prior };
  }

  function radius(model, mode) {
    if (mode === "recon") return model.scoutRadius;
    return mode === "sweep" ? model.sweepRadius : model.routeRadius;
  }

  function sweep(box, maxSpacing, reverse, centered) {
    const { left, right, top, bottom } = box;
    const horizontal = right - left >= bottom - top;
    const [lo, hi, start, stop] = horizontal ? [top, bottom, left, right] : [left, right, top, bottom];
    const count = Math.ceil((hi - lo) / maxSpacing);
    const lanes = Array.from({ length: count }, (_, i) => lo + (hi - lo) * (i + 0.5) / count);
    if (reverse) lanes.reverse();
    if (centered) {
      const center = horizontal ? centered.y : centered.x;
      lanes.sort((a, b) => Math.abs(a - center) - Math.abs(b - center));
    }
    return lanes.flatMap((lane, index) => {
      const line = (index + Number(reverse)) % 2 ? [stop, start] : [start, stop];
      return line.map((across) => horizontal ? { x: across, y: lane } : { x: lane, y: across });
    });
  }

  function sweepLegs(points) {
    const legs = [];
    for (let i = 0; i < points.length; i += 2) legs.push(routes.searchLeg(points[i], points[i + 1]));
    return legs;
  }

  function sweepTasks(model, name, box, area, teams) {
    const spacing = 2 * radius(model, "sweep") * model.spacing;
    const lanes = sweepLegs(sweep(box, spacing, false, null));
    const bands = new Map();
    for (let count = 1; count <= Math.min(teams, lanes.length); count += 1) {
      for (let i = 0; i < count; i += 1) {
        const start = Math.ceil(i * lanes.length / count);
        const end = Math.ceil((i + 1) * lanes.length / count);
        const key = `${start}:${end}`;
        if (!bands.has(key)) bands.set(key, { start, end, divisions: [] });
        bands.get(key).divisions.push(count);
      }
    }
    return [...bands.values()].flatMap(({ start, end, divisions }) => {
      const band = lanes.slice(start, end);
      const label = band.length === lanes.length ? name : `${name}・${start + 1}${end === start + 1 ? "" : "〜" + end}列目`;
      const orders = band.length === 1 ? [band] : [band, band.toReversed()];
      return orders.flatMap((order) => [false, true].map((reverse) => {
        const legs = order.map(({ from, to, line }, i) => {
          const backwards = (from.x > to.x || from.y > to.y) !== Boolean((i + Number(reverse)) % 2);
          return backwards ? { from: to, to: from, line } : { from, to, line };
        });
        return { name, label, area, mode: "sweep", valley: name === "谷", divisions, legs };
      }));
    });
  }

  function tasksFor(model, teams = 1) {
    const x = [0, 150, 350, 530, 770, model.width];
    const y = [0, 205, 365, model.height];
    const names = [
      ["北西斜面", "谷の北斜面", "尾根の分岐", "草地", "北東斜面"],
      ["西斜面", "谷", "鞍部の斜面", "林道の森", "東斜面"],
      ["西口の南斜面", "谷の南斜面", "南口の斜面", "森の南斜面", "東口の南斜面"],
    ];
    const tasks = names.flatMap((row, iy) => row.flatMap((name, ix) => {
      const box = { left: x[ix], right: x[ix + 1], top: y[iy], bottom: y[iy + 1] };
      const area = areaAt(model, { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
      return sweepTasks(model, name, box, area, teams);
    }));
    const tracks = [...model.tracks, ["谷の登山道", ["west", "valley", "saddle"]]];
    for (const [name, nodes] of tracks) {
      const points = nodes.map((id) => model.nodes[id]);
      const area = areaAt(model, points[1]);
      for (const path of [points, points.toReversed()]) {
        const legs = path.slice(1).map((to, index) => routes.searchLeg(path[index], to));
        tasks.push({ name, label: name, area, mode: "route", valley: name === "谷の登山道", legs });
      }
    }
    return tasks;
  }

  // Intersect the moving searcher's line segment with a circle centered on the target.
  function minutesInRange(line, point, r) {
    const vx = line.to.x - line.from.x;
    const vy = line.to.y - line.from.y;
    const length2 = vx * vx + vy * vy;
    if (!length2) return 0;
    const dx = point.x - line.from.x;
    const dy = point.y - line.from.y;
    const cross = dx * vy - dy * vx;
    const remaining = r * r * length2 - cross * cross;
    if (remaining <= 0) return 0;
    const projection = (dx * vx + dy * vy) / length2;
    const half = Math.sqrt(remaining) / length2;
    const portion = Math.min(1, projection + half) - Math.max(0, projection - half);
    return Math.max(0, portion) * (line.end - line.start);
  }

  function searchLines(path, end) {
    return path.segments.flatMap((segment) => segment.mode === "route" || segment.mode === "sweep"
      ? routes.clip(segment, 0, end) ?? [] : []);
  }

  function doseAt(model, path, point, end, visibility) {
    let minutes = 0;
    for (const segment of searchLines(path, end)) {
      minutes += minutesInRange(segment, point, radius(model, segment.mode));
    }
    return model.detectionRate * visibility * minutes;
  }

  function gridMiss(model, grid, path, end) {
    const dose = new Float64Array(grid.cells.length);
    for (const segment of searchLines(path, end)) {
      const reach = radius(model, segment.mode);
      const firstColumn = Math.max(0, Math.floor((Math.min(segment.from.x, segment.to.x) - reach) / grid.dx));
      const lastColumn = Math.min(model.columns - 1, Math.floor((Math.max(segment.from.x, segment.to.x) + reach) / grid.dx));
      const firstRow = Math.max(0, Math.floor((Math.min(segment.from.y, segment.to.y) - reach) / grid.dy));
      const lastRow = Math.min(model.rows - 1, Math.floor((Math.max(segment.from.y, segment.to.y) + reach) / grid.dy));
      for (let y = firstRow; y <= lastRow; y += 1) {
        for (let x = firstColumn; x <= lastColumn; x += 1) {
          const i = y * model.columns + x;
          const cell = grid.cells[i];
          dose[i] += model.detectionRate * cell.visibility * minutesInRange(segment, cell, reach);
        }
      }
    }
    return dose.map((value) => Math.exp(-value));
  }

  function normalise(mass) {
    const denominator = sum(mass);
    return mass.map((value) => value / denominator);
  }

  function scentMiss(model, segments, point) {
    const reach = radius(model, "recon");
    const exposure = segments.reduce((minutes, segment) => minutes + minutesInRange(segment, point, reach), 0);
    return Math.exp(-model.scentRate * exposure);
  }

  function scentWindow(model, segment) {
    return {
      segments: [segment], time: segment.end, origin: segment.to,
      noise: 1 - (1 - model.noiseChance) ** ((segment.end - segment.start) / model.checkpoint),
    };
  }

  function bearingSector(model, origin, point) {
    if (routes.distance(origin, point) < 1e-10) return null;
    const turn = Math.atan2(point.x - origin.x, origin.y - point.y) / (Math.PI * 2);
    return (Math.round(turn * model.directionCount) + model.directionCount) % model.directionCount;
  }

  function reportDistribution(model, reliability, window, point) {
    const count = model.directionCount;
    const noScent = scentMiss(model, window.segments, point);
    const sector = bearingSector(model, window.origin, point);
    const guided = sector === null ? 0 : (1 - noScent) * reliability / 100;
    const uninformative = (1 - noScent - guided + noScent * window.noise) / count;
    const chances = new Float64Array(count + 1).fill(uninformative);
    if (guided) {
      for (const neighbor of [-1, 0, 1]) chances[(sector + neighbor + count) % count] += guided / 3;
    }
    chances[count] = noScent * (1 - window.noise);
    return chances;
  }

  function applyReports(model, settings, grid, mass, reports) {
    const observed = reports.filter(({ outcome }) => outcome !== null);
    if (!observed.length) return mass;
    return mass.map((value, i) => observed.reduce((p, report) => {
      const distribution = reportDistribution(model, settings.reliability, report.window, grid.cells[i]);
      const likelihood = report.outcome === "signal" ? 1 - distribution[model.directionCount] : distribution[report.outcome];
      return p * likelihood;
    }, value));
  }

  function sampleIndex(weights, quantile) {
    let remaining = quantile * sum(weights);
    for (let i = 0; i < weights.length; i += 1) {
      remaining -= weights[i];
      if (remaining < 0) return i;
    }
    return weights.length - 1;
  }

  function random(seed) {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return (state + 0.5) / 4294967296;
    };
  }

  const api = { sum, areaAt, gridFor, radius, sweep, sweepLegs, tasksFor, minutesInRange, searchLines, doseAt, gridMiss, normalise,
    scentWindow, bearingSector, reportDistribution, applyReports, sampleIndex, random };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).search ??= {}).spatial = api;
})();
