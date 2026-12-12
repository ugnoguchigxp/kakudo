(() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const routes = local ? require("./routes.js") : globalThis.Kakudo.search.routes;
  const spatial = local ? require("./spatial.js") : globalThis.Kakudo.search.spatial;
  const task = { name: "方向探査", mode: "recon" };
  const epsilon = 1e-8;

  function turnDistance(a, b, count) {
    const delta = Math.abs(a - b);
    return Math.min(delta, count - delta);
  }

  function stepIn(model, point, bearing, length) {
    const radians = bearing / model.directionCount * Math.PI * 2;
    const dx = Math.sin(radians);
    const dy = -Math.cos(radians);
    const xLimit = dx > epsilon ? (model.width - point.x) / dx : dx < -epsilon ? -point.x / dx : Infinity;
    const yLimit = dy > epsilon ? (model.height - point.y) / dy : dy < -epsilon ? -point.y / dy : Infinity;
    const distance = Math.max(0, Math.min(length, xLimit, yLimit));
    const to = {
      x: Math.max(0, Math.min(model.width, point.x + dx * distance)),
      y: Math.max(0, Math.min(model.height, point.y + dy * distance)),
    };
    return { bearing, to, distance };
  }

  function sampleStrip(grid, line, reach, visit) {
    const { columns, rows, dx, dy } = grid;
    const { from, to } = line;
    const left = Math.max(0, Math.floor((Math.min(from.x, to.x) - reach) / dx));
    const right = Math.min(columns - 1, Math.floor((Math.max(from.x, to.x) + reach) / dx));
    const top = Math.max(0, Math.floor((Math.min(from.y, to.y) - reach) / dy));
    const bottom = Math.min(rows - 1, Math.floor((Math.max(from.y, to.y) + reach) / dy));
    for (let y = top; y <= bottom; y += 1) {
      for (let x = left; x <= right; x += 1) {
        const point = { x: (x + 0.5) * dx, y: (y + 0.5) * dy };
        const minutes = spatial.minutesInRange(line, point, reach);
        if (minutes > 0) visit(y * columns + x, minutes);
      }
    }
  }

  function chooseStep(model, point, heading, hint, trail, grid, exposure, speed) {
    const maxLength = speed * model.scoutWindow;
    const usefulLength = speed * model.observationMinutes;
    const candidates = Array.from({ length: model.directionCount }, (_, direction) =>
      stepIn(model, point, direction, maxLength)).filter(({ distance }) => distance > epsilon);
    const usable = candidates.filter(({ distance }) => distance >= usefulLength - epsilon);
    const options = usable.length ? usable : candidates;
    const clearance = Math.min(usefulLength, Math.hypot(grid.dx, grid.dy)) / 2;
    const open = options.filter(({ to }) => trail.every((line) =>
      routes.distance(to, routes.projection(to, line.from, line.to)) > clearance));
    const directed = hint === null ? [] : open.filter(({ bearing }) => turnDistance(bearing, hint, model.directionCount) <= 1);
    const following = directed.length > 0;
    const pool = following ? directed : open.length ? open : options;
    const toward = following ? hint : heading;
    const scored = pool.map((step) => {
      let gain = 0;
      sampleStrip(grid, { from: point, to: step.to, start: 0, end: step.distance / speed }, model.scoutRadius, (i, minutes) => {
        gain += -Math.expm1(-model.scentRate * minutes) / (1 + exposure[i]);
      });
      return { ...step, gain, following };
    });
    const best = Math.max(...scored.map(({ gain }) => gain));
    // Prefer a steady course when the gain differs by less than one sample cell.
    return scored.filter(({ gain }) => gain >= best - 1).sort((a, b) =>
      turnDistance(a.bearing, toward, model.directionCount) - turnDistance(b.bearing, toward, model.directionCount) || b.gain - a.gain)[0];
  }

  function observe(model, settings, window, point, draw) {
    const chances = spatial.reportDistribution(model, settings.reliability, window, point);
    const outcome = spatial.sampleIndex(chances, draw());
    return { window, outcome, direction: outcome === model.directionCount ? "quiet" : outcome,
      origin: window.origin, time: window.time, arrived: true };
  }

  function patrols(model, settings, count, at, start, end, previous, sense) {
    const speed = model.speeds.recon / (settings.travel / 100);
    const recent = Math.ceil(model.checkpoint / model.scoutWindow);
    const columns = model.sampleColumns ?? model.columns;
    const rows = model.sampleRows ?? model.rows;
    const grid = { columns, rows, dx: model.width / columns, dy: model.height / rows };
    const reports = [];
    const scouts = Array.from({ length: count }, (_, index) => {
      const old = previous[index];
      const entry = old?.entry ?? model.entrances[(index + 1) % model.entrances.length];
      const position = old ? routes.positionAt(old, start) : model.nodes[entry];
      const available = Math.max(start, at);
      let heading = old?.heading ?? spatial.bearingSector(model, position, { x: model.width / 2, y: model.height / 2 }) ?? 0;
      let hint = old?.hint ?? null;
      let lastBearing = old?.lastBearing ?? null;
      let pending = old?.pending ?? null;
      let trail = old?.trail ?? [];
      const exposure = old?.exposure?.slice() ?? new Float64Array(columns * rows);
      let now = available;
      let point = position;
      const segments = [];
      const firstReport = reports.length;
      while (now < end - epsilon) {
        if (!pending) {
          const step = chooseStep(model, point, heading, hint, trail, grid, exposure, speed);
          pending = {
            from: point, to: step.to, start: now, end: now + step.distance / speed, mode: "recon", bearing: step.bearing,
            following: step.following, checking: lastBearing !== null && !step.following,
          };
        }
        const segment = routes.clip(pending, now, end);
        segment.from = point;
        if (segment.end === pending.end) segment.to = pending.to;
        segments.push(segment);
        point = segment.to;
        now = segment.end;
        heading = segment.bearing;
        // A reporting checkpoint may split a probe. Finish it before choosing another direction.
        if (now < pending.end) continue;
        const probe = pending;
        pending = null;
        trail = [...trail, probe].slice(-recent);
        sampleStrip(grid, probe, model.scoutRadius, (i, minutes) => { exposure[i] += model.scentRate * minutes; });
        if (probe.end - probe.start >= model.observationMinutes - epsilon) {
          const report = sense(spatial.scentWindow(model, probe));
          const bearing = typeof report.direction === "number" ? report.direction : null;
          const confirmed = bearing !== null && lastBearing !== null && turnDistance(bearing, lastBearing, model.directionCount) <= 1;
          hint = confirmed ? bearing : null;
          lastBearing = bearing;
          reports.push({ ...report, index, confirmed });
        }
      }
      if (reports.length === firstReport) reports.push({ index, direction: null, outcome: null, arrived: at <= end });
      return { position, available, entry, dogArrival: at, task, dog: true, segments, travel: 0, heading, hint, lastBearing, pending, trail, exposure };
    });
    return { scouts, reports };
  }

  const api = { observe, patrols };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).search ??= {}).scout = api;
})();
