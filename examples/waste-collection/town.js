const wasteTown = (() => {
  "use strict";

  const AREA = Object.freeze({ width: 1080, height: 560 });
  const HILL_RADIUS = 262;
  const GRID = { columns: 17, rows: 10, left: 60, top: 46, dx: 60, dy: 52 };
  const NODES = Array.from({ length: GRID.columns * GRID.rows }, (_, id) => ({
    id,
    x: GRID.left + (id % GRID.columns) * GRID.dx,
    y: GRID.top + Math.floor(id / GRID.columns) * GRID.dy,
  }));
  const nodeAt = (column, row) => NODES[row * GRID.columns + column];
  const DEPOT = { ...nodeAt(1, 8), name: "ごみ集積場" };
  const DISTRICTS = [
    { ...nodeAt(2, 2), name: "西町" },
    { ...nodeAt(5, 1), name: "北町" },
    { ...nodeAt(10, 1), name: "並木町" },
    { ...nodeAt(15, 2), name: "東町" },
    { ...nodeAt(14, 6), name: "池端町" },
    { ...nodeAt(12, 8), name: "南町" },
    { ...nodeAt(6, 8), name: "桜町" },
    { ...nodeAt(8, 7), name: "中央町" },
  ].map((district, index) => ({ ...district, index }));
  const LIMITS = Object.freeze({
    hillHeight: [0, 120, 1],
    reserveRadius: [0, 200, 1],
    pondRadius: [0, 240, 1],
    maxGrade: [4, 35, 1],
    hillX: [0, AREA.width, 1],
    hillY: [0, AREA.height, 1],
    pondX: [0, AREA.width, 1],
    pondY: [0, AREA.height, 1],
    householdPercent: [25, 180, 5],
    dailyKg: [0.2, 2, 0.05],
    intervalDays: [1, 7, 1],
    fluctuation: [0, 80, 1],
    capacityKg: [500, 6000, 50],
    riskLimit: [0, 50, 1],
    maxTrips: [1, 8, 1],
  });
  const DEFAULTS = Object.freeze({
    hillHeight: 32,
    reserveRadius: 64,
    pondRadius: 91,
    maxGrade: 20,
    hillX: 508,
    hillY: 251,
    pondX: 790,
    pondY: 318,
    householdPercent: 100,
    dailyKg: 0.9,
    intervalDays: 3,
    fluctuation: 30,
    capacityKg: 1000,
    riskLimit: 15,
    maxTrips: 4,
    priority: "time",
  });

  function settingsFor(overrides) {
    const settings = { ...DEFAULTS, ...overrides };
    for (const [key, [min, max, step]] of Object.entries(LIMITS)) {
      const value = settings[key];
      const ticks = (value - min) / step;
      if (!Number.isFinite(value) || value < min || value > max || Math.abs(ticks - Math.round(ticks)) > 1e-8) {
        throw new RangeError(`${key} must be between ${min} and ${max} in steps of ${step}`);
      }
    }
    if (!["time", "distance"].includes(settings.priority)) {
      throw new RangeError("priority must be time or distance");
    }
    return settings;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function excludedAt(x, y, settings, margin = 0) {
    if (settings.pondRadius && Math.hypot(x - settings.pondX, y - settings.pondY) <= settings.pondRadius + margin) {
      return "pond";
    }
    if (settings.reserveRadius && Math.hypot(x - settings.hillX, y - settings.hillY) <= settings.reserveRadius + margin) {
      return "reserve";
    }
    return null;
  }

  function projection(from, to, x, y) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    const offset = ((x - from.x) * dx + (y - from.y) * dy) / length;
    const perpendicular = Math.abs((x - from.x) * dy - (y - from.y) * dx) / length;
    return { length, offset, perpendicular };
  }

  function crossesCircle(line, radius) {
    const along = line.offset - clamp(line.offset, 0, line.length);
    return radius > 0 && Math.hypot(along, line.perpendicular) <= radius;
  }

  function hillProfile(line, height) {
    const radiusSquared = HILL_RADIUS ** 2;
    const available = radiusSquared - line.perpendicular ** 2;
    if (available <= 0 || height === 0) return { grade: 0, forwardRise: 0, backwardRise: 0 };
    const start = -line.offset;
    const end = line.length - line.offset;
    const elevationFactor = (along) => Math.max(0, available - along ** 2) / radiusSquared;
    const elevation = (along) => height * elevationFactor(along) ** 2;
    const grade = (along) => 4 * height * Math.abs(along) * elevationFactor(along) / radiusSquared;
    const peakGradeAt = Math.sqrt(available / 3);
    const maximum = elevation(clamp(0, start, end));
    return {
      grade: Math.max(grade(start), grade(end), grade(clamp(peakGradeAt, start, end)), grade(clamp(-peakGradeAt, start, end))),
      forwardRise: maximum - elevation(start),
      backwardRise: maximum - elevation(end),
    };
  }

  function nearest(points, x, y) {
    let best = null;
    let distance = Infinity;
    for (const point of points) {
      const candidate = (point.x - x) ** 2 + (point.y - y) ** 2;
      if (candidate < distance) {
        best = point;
        distance = candidate;
      }
    }
    return best;
  }

  function layout() {
    const streets = [];
    const streetByEndpoints = new Map();
    for (let row = 0; row < GRID.rows; row += 1) {
      for (let column = 0; column < GRID.columns; column += 1) {
        const from = nodeAt(column, row);
        const connections = [];
        if (column + 1 < GRID.columns) connections.push([nodeAt(column + 1, row), [1, 4, 8].includes(row)]);
        if (row + 1 < GRID.rows) connections.push([nodeAt(column, row + 1), [1, 5, 11, 15].includes(column)]);
        for (const [to, avenue] of connections) {
          const x = (from.x + to.x) / 2;
          const y = (from.y + to.y) / 2;
          const street = { id: streets.length, from, to, x, y, avenue, plots: [] };
          streets.push(street);
          streetByEndpoints.set(`${from.id}:${to.id}`, street);
        }
      }
    }

    for (let row = 0; row < GRID.rows - 1; row += 1) {
      for (let column = 0; column < GRID.columns - 1; column += 1) {
        if (column === 1 && row === 7) continue; // The unloading facility occupies this block.
        for (let lot = 0; lot < 4; lot += 1) {
          const pattern = (row * 47 + column * 113 + lot * 31) % 23;
          if (pattern === 0) continue;
          const side = lot % 2;
          const end = Math.floor(lot / 2);
          const centerX = GRID.left + (column + (side ? 0.73 : 0.27)) * GRID.dx;
          const centerY = GRID.top + (row + (end ? 0.73 : 0.27)) * GRID.dy;
          // Each parcel has a single fronting street. Alternate frontage across the blocks.
          const vertical = pattern % 7 < 3;
          const [from, to] = vertical
            ? [nodeAt(column + side, row), nodeAt(column + side, row + 1)]
            : [nodeAt(column, row + end), nodeAt(column + 1, row + end)];
          const street = streetByEndpoints.get(`${from.id}:${to.id}`);
          // The town blueprint leaves a green belt around the original hill and pond.
          if (crossesCircle(projection(from, to, 508, 251), 116)
              || crossesCircle(projection(from, to, 790, 318), 103)) continue;
          const width = 10 + pattern % 7;
          const height = 8 + pattern % 6;
          street.plots.push({
            x: centerX, y: centerY, width, height, tone: pattern % 3,
            households: 1 + Number(pattern % 5 !== 0) + Number(pattern % 7 === 0),
          });
        }
      }
    }
    return streets;
  }

  const STREETS = layout();
  const SPOTS = [];
  const residentialStreets = STREETS.filter((street) => street.plots.length);
  for (const row of [1, 3, 5, 7, 9]) {
    for (const column of [1, 3, 5, 7, 9, 11, 13, 15]) {
      const node = nodeAt(column, row === 9 ? row : row - Number((row + column) % 4 === 0));
      if (node.id === DEPOT.id || excludedAt(node.x, node.y, DEFAULTS, 12)) continue;
      if (!residentialStreets.some((street) => Math.hypot(node.x - street.x, node.y - street.y) <= 85)) continue;
      SPOTS.push({
        ...node, index: SPOTS.length, code: String(SPOTS.length + 1).padStart(2, "0"),
        district: nearest(DISTRICTS, node.x, node.y).index,
      });
    }
  }
  // Each fronting street maps to a fixed neighborhood drop-off spot.
  for (const street of residentialStreets) street.spot = nearest(SPOTS, street.x, street.y).index;

  function buildTerrain(settings) {
    const roads = [];
    const neighbors = NODES.map(() => []);
    const scale = settings.householdPercent / 100;
    for (const street of STREETS) {
      const { id, from, to, avenue } = street;
      const hill = projection(from, to, settings.hillX, settings.hillY);
      const pond = projection(from, to, settings.pondX, settings.pondY);
      const { grade, forwardRise, backwardRise } = hillProfile(hill, settings.hillHeight);
      let closed = null;
      if (crossesCircle(pond, settings.pondRadius)) closed = "pond";
      else if (crossesCircle(hill, settings.reserveRadius)) closed = "reserve";
      else if (grade * 100 > settings.maxGrade) closed = "grade";

      const plots = street.plots.filter((plot) => !excludedAt(plot.x, plot.y, settings, Math.hypot(plot.width, plot.height) / 2));
      const count = (blocks) => Math.round(scale * blocks.reduce((sum, plot) => sum + plot.households, 0));
      const households = count(plots);
      const meters = hill.length;
      const speed = avenue ? 24 : 16;
      const baseSeconds = meters * 3.6 / speed;
      const forwardMs = Math.round((baseSeconds + 1.5 * forwardRise) * 1000);
      const backwardMs = Math.round((baseSeconds + 1.5 * backwardRise) * 1000);
      roads.push({
        ...street, plots, closed, grade, households, meters,
        excludedHouseholds: count(street.plots) - households,
      });
      if (!closed) {
        neighbors[from.id].push({ id: to.id, roadId: id, meters, ms: forwardMs });
        neighbors[to.id].push({ id: from.id, roadId: id, meters, ms: backwardMs });
      }
    }
    return { roads, neighbors };
  }

  return { AREA, HILL_RADIUS, GRID, NODES, DEPOT, DISTRICTS, SPOTS, LIMITS, DEFAULTS, settingsFor, excludedAt, buildTerrain };
})();

if (typeof module === "object" && module.exports) module.exports = wasteTown;
