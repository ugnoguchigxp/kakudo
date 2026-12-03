const wasteMap = (() => {
  "use strict";

  const { AREA, GRID, NODES, DEPOT, HILL_RADIUS, excludedAt } = wasteRouting;
  const COLORS = ["#137253", "#315fba", "#8546a0", "#a4541d", "#067486", "#aa4563", "#4e6832", "#5c5699"];

  function circle(context, x, y, radius, fill, stroke) {
    context.beginPath();
    context.arc(x, y, radius, 0, 2 * Math.PI);
    if (fill) {
      context.fillStyle = fill;
      context.fill();
    }
    if (stroke) {
      context.strokeStyle = stroke;
      context.stroke();
    }
  }

  function ground(context) {
    const gradient = context.createLinearGradient(0, 0, AREA.width, AREA.height);
    gradient.addColorStop(0, "#edf0e5");
    gradient.addColorStop(0.6, "#eef1e6");
    gradient.addColorStop(1, "#e7eddf");
    context.fillStyle = gradient;
    context.fillRect(0, 0, AREA.width, AREA.height);
    context.fillStyle = "#e4ebdc";
    context.beginPath();
    context.moveTo(0, 0);
    context.lineTo(AREA.width, 0);
    context.lineTo(AREA.width, 88);
    context.bezierCurveTo(888, 66, 882, 12, 711, 48);
    context.bezierCurveTo(552, 85, 438, 10, 306, 41);
    context.bezierCurveTo(149, 76, 119, 23, 0, 61);
    context.closePath();
    context.fill();
    context.beginPath();
    context.moveTo(0, 492);
    context.bezierCurveTo(98, 503, 146, 520, 282, 503);
    context.bezierCurveTo(486, 481, 554, 563, 740, 538);
    context.bezierCurveTo(930, 518, 940, 460, AREA.width, 485);
    context.lineTo(AREA.width, AREA.height);
    context.lineTo(0, AREA.height);
    context.fill();
  }

  function hill(context, settings) {
    const { hillX: x, hillY: y, hillHeight: height, reserveRadius } = settings;
    if (height > 0) {
      circle(context, x, y, HILL_RADIUS, "rgba(180,198,132,.14)");
      const interval = height < 45 ? 5 : (height < 85 ? 10 : 20);
      context.lineWidth = 0.9;
      for (let elevation = interval; elevation < height; elevation += interval) {
        const radius = HILL_RADIUS * Math.sqrt(1 - Math.sqrt(elevation / height));
        circle(context, x, y, radius, "rgba(176,194,126,.14)", "rgba(120,142,71,.40)");
      }
    }
    if (reserveRadius > 0) {
      context.save();
      circle(context, x, y, reserveRadius, "rgba(154,174,102,.26)");
      context.clip();
      context.lineWidth = 1;
      context.strokeStyle = "rgba(109,126,66,.26)";
      context.beginPath();
      for (let offset = -2 * reserveRadius; offset < 2 * reserveRadius; offset += 9) {
        context.moveTo(x - reserveRadius, y + offset);
        context.lineTo(x + reserveRadius, y + offset - 2 * reserveRadius);
      }
      context.stroke();
      context.restore();
      context.save();
      context.lineWidth = 1.5;
      context.setLineDash([5, 4]);
      circle(context, x, y, reserveRadius, null, "#819657");
      context.restore();
    }
  }

  function pond(context, settings) {
    const { pondX: x, pondY: y, pondRadius: radius } = settings;
    if (!radius) return;
    context.lineWidth = 1.1;
    circle(context, x, y, radius + 4, "#d8e7d7");
    circle(context, x, y, radius, "#c0dfe5", "#83b6c3");
    circle(context, x, y, radius * 0.93, "#b3d6df", "#cbe5ea");
    circle(context, x, y, radius * 0.72, null, "#c9e3e9");
    circle(context, x, y, radius * 0.50, null, "#c3e0e8");
    context.save();
    circle(context, x, y, radius, null);
    context.clip();
    context.strokeStyle = "rgba(235,247,248,.7)";
    for (let line = 0; line < 5; line += 1) {
      const startX = x - radius * 0.48 + (line % 3) * radius * 0.17;
      const startY = y + (line - 2) * radius * 0.25;
      context.beginPath();
      context.moveTo(startX, startY);
      context.lineTo(startX + radius * (0.30 + (line % 2) * 0.21), startY);
      context.stroke();
    }
    context.restore();
  }

  function parcels(context, result) {
    const { settings } = result;
    for (const road of result.terrain.roads) {
      for (const { x, y, width, height, tone } of road.plots) {
        const left = x - width / 2;
        const top = y - height / 2;
        context.fillStyle = tone ? "#dedecb" : "#e4d7c5";
        context.fillRect(left, top, width, height);
        context.lineWidth = 0.9;
        context.strokeStyle = "#bdc2b0";
        context.strokeRect(left, top, width, height);
      }
    }

    for (let index = 0; index < 135; index += 1) {
      const x = 18 + (index * 97 % 1044);
      const y = 17 + (index * 137 % 526);
      if (excludedAt(x, y, settings, 3)) continue;
      if ((x < 48 || x > 1033 || y < 36 || y > 526) || Math.hypot(x - settings.hillX, y - settings.hillY) < 204) {
        const nearRoad = ((x - GRID.left + AREA.width) % GRID.dx < 8)
          || ((y - GRID.top + 10 * GRID.dy) % GRID.dy < 8);
        if (!nearRoad) circle(context, x, y, 1.7 + index % 3 * 0.6, "#a5b79175");
      }
    }
  }

  function roadLines(context, roads, predicate, width, color, dash = []) {
    context.beginPath();
    context.lineWidth = width;
    context.strokeStyle = color;
    context.setLineDash(dash);
    for (const road of roads) {
      if (!predicate(road)) continue;
      const { from, to } = road;
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
    }
    context.stroke();
    context.setLineDash([]);
  }

  function drawRoads(context, roads) {
    context.lineCap = "round";
    roadLines(context, roads, (road) => !road.avenue && !road.closed, 7, "#d6dccd");
    roadLines(context, roads, (road) => !road.avenue && !road.closed, 5, "#fbfcf5");
    roadLines(context, roads, (road) => road.avenue && !road.closed, 10, "#cfd7c8");
    roadLines(context, roads, (road) => road.avenue && !road.closed, 8, "#fffff9");
    roadLines(context, roads, (road) => road.closed === "grade", 1.7, "#ab8a63", [3, 4]);
  }

  function strokeBetween(context, from, to, width, color) {
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.lineWidth = width;
    context.strokeStyle = color;
    context.stroke();
  }

  function unloadingYard(context) {
    const x = DEPOT.x + 6;
    const y = DEPOT.y - GRID.dy + 6;
    context.fillStyle = "#d7dfd5";
    context.fillRect(x, y, 48, 40);
    context.strokeStyle = "#9cae9d";
    context.lineWidth = 1.3;
    context.strokeRect(x, y, 48, 40);
    context.fillStyle = "#708a7c";
    context.fillRect(x + 19, y + 5, 23, 16);
    context.fillStyle = "#9eafa2";
    context.fillRect(x + 19, y + 5, 23, 4);
    context.strokeStyle = "#f6f8ee";
    context.lineWidth = 1;
    context.beginPath();
    for (let offset = 7; offset < 35; offset += 9) {
      context.moveTo(x + offset, y + 27);
      context.lineTo(x + offset, y + 36);
    }
    context.stroke();
  }

  function drawArrow(context, from, to) {
    context.save();
    context.translate((from.x + to.x) / 2, (from.y + to.y) / 2);
    context.rotate(Math.atan2(to.y - from.y, to.x - from.x));
    context.beginPath();
    context.moveTo(-2.8, -2.1);
    context.lineTo(3.8, 0);
    context.lineTo(-2.8, 2.1);
    context.closePath();
    context.fillStyle = "#f1faf2";
    context.fill();
    context.restore();
  }

  function drawFocusedTrip(context, steps, color) {
    const first = NODES[steps[0].from];
    const counts = new Map();
    context.beginPath();
    context.moveTo(first.x, first.y);
    for (const step of steps) {
      const to = NODES[step.to];
      context.lineTo(to.x, to.y);
      counts.set(step.roadId, (counts.get(step.roadId) ?? 0) + 1);
    }
    context.lineJoin = "round";
    context.lineWidth = 8.5;
    context.strokeStyle = "#fbfcf7";
    context.stroke();
    context.lineWidth = 5.4;
    context.strokeStyle = color;
    context.stroke();
    for (const [index, step] of steps.entries()) {
      if (index % 6 === 2 && counts.get(step.roadId) === 1) drawArrow(context, NODES[step.from], NODES[step.to]);
    }
  }

  function drawTrips(context, result, focusedTrip) {
    const selected = result.trips?.[focusedTrip];
    const segments = new Map();
    for (const [trip, journey] of (result.trips ?? []).entries()) {
      if (journey === selected) continue;
      for (const [index, step] of journey.steps.entries()) {
        if (!segments.has(step.roadId)) segments.set(step.roadId, new Map());
        const travelers = segments.get(step.roadId);
        if (travelers.has(trip)) travelers.get(trip).arrow = false;
        else travelers.set(trip, { ...step, arrow: index % 6 === 2 });
      }
    }
    const layers = [];
    for (const travelers of segments.values()) {
      let lane = 0;
      for (const [trip, step] of travelers) {
        const from = NODES[step.from];
        const to = NODES[step.to];
        const lateral = (lane - (travelers.size - 1) / 2) * 4.2;
        const offsetX = from.x === to.x ? lateral : 0;
        const offsetY = from.y === to.y ? lateral : 0;
        layers.push({
          from: { x: from.x + offsetX, y: from.y + offsetY },
          to: { x: to.x + offsetX, y: to.y + offsetY },
          color: COLORS[trip],
          arrow: step.arrow && travelers.size === 1,
        });
        lane += 1;
      }
    }
    context.lineCap = "round";
    context.globalAlpha = selected ? 0.12 : 1;
    for (const layer of layers) {
      strokeBetween(context, layer.from, layer.to, 7.5, "#fbfcf7");
    }
    context.globalAlpha = selected ? 0.17 : 1;
    for (const { from, to, color, arrow } of layers) {
      strokeBetween(context, from, to, 4.4, color);
      if (arrow && !selected) drawArrow(context, from, to);
    }
    context.globalAlpha = 1;
    if (selected?.steps.length) drawFocusedTrip(context, selected.steps, COLORS[focusedTrip]);
  }

  function draw(canvas, result, focusedTrip) {
    const ratio = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width * ratio));
    const height = Math.max(1, Math.round(rect.height * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext("2d");
    context.setTransform(width / AREA.width, 0, 0, height / AREA.height, 0, 0);
    ground(context);
    hill(context, result.settings);
    parcels(context, result);
    unloadingYard(context);
    drawRoads(context, result.terrain.roads);
    pond(context, result.settings);
    drawTrips(context, result, focusedTrip);
  }

  return { COLORS, draw };
})();
