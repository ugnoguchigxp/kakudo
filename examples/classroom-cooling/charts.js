(() => {
  "use strict";

  const left = 38;
  const right = 23;
  const colors = {
    grid: "#dfe9ea", label: "#475e67", cursor: "#799195",
    normal: "#a34e27", optimized: "#086b64", outdoor: "#5d6e7d",
    comfort: "#dbefea", classTime: "#f2f8f7", afternoon: "#fff0df", cap: "#9a4319",
  };

  function clock(step, minutesPerStep) {
    const minutes = step * minutesPerStep;
    const pad = (value) => String(value).padStart(2, "0");
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  }

  function temperatureTicks(result) {
    const { outdoor_c: outdoor, normal, optimized, model } = result;
    const temperatures = [...outdoor, ...normal.room_c, ...optimized.room_c, model.comfort_low_c, model.comfort_high_c];
    const low = Math.min(...temperatures);
    const high = Math.max(...temperatures);
    const idealStep = (high - low) / 5;
    const step = [1, 2, 3, 4, 5, 10, 15, 20, 30].find((value) => value >= idealStep) ?? Math.ceil(idealStep);
    const first = Math.floor(low / step);
    const last = Math.ceil(high / step);
    return Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
  }

  function drawLine(ctx, values, x, y, { color, dashed = [], width = 2, stepped = false }) {
    ctx.beginPath();
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.setLineDash(dashed);
    ctx.moveTo(x(0), y(values[0]));
    for (let index = 1; index < values.length; index += 1) {
      if (stepped) ctx.lineTo(x(index), y(values[index - 1]));
      ctx.lineTo(x(index), y(values[index]));
    }
    if (stepped) ctx.lineTo(x(values.length), y(values.at(-1)));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function draw(canvas, result, selected, kind) {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const scale = Math.min(3, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(width * scale);
    const pixelHeight = Math.round(height * scale);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const { scenario, model } = result;
    const steps = result.normal.power_kw.length;
    const top = 12;
    const bottom = height - 26;
    const x = (value) => left + (width - right - left) * value / steps;
    const isRoom = kind === "room";
    const ticks = isRoom ? temperatureTicks(result) : [0, 1, 2, 3, model.rated_kw];
    const least = ticks[0];
    const span = ticks.at(-1) - least;
    const y = (value) => bottom - (bottom - top) * (value - least) / span;
    const shade = (start, end, yTop, yBottom, color) => {
      ctx.fillStyle = color;
      ctx.fillRect(x(start), yTop, x(end) - x(start), yBottom - yTop);
    };
    if (isRoom) {
      shade(scenario.class_start, scenario.class_end, top, bottom, colors.classTime);
      shade(scenario.class_start, scenario.class_end, y(model.comfort_high_c), y(model.comfort_low_c), colors.comfort);
    } else {
      shade(model.afternoon_start, model.afternoon_end, top, bottom, colors.afternoon);
    }

    ctx.font = "12px system-ui, sans-serif";
    ctx.fillStyle = colors.label;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.grid;
    for (const tick of ticks) {
      const position = y(tick);
      ctx.beginPath();
      ctx.moveTo(x(0), position);
      ctx.lineTo(x(steps), position);
      ctx.stroke();
      ctx.fillText(tick, x(0) - 8, position);
    }
    ctx.textAlign = "center";
    const tickEvery = width < 508 ? 24 : 12;
    for (let step = 0; step <= steps; step += tickEvery) {
      ctx.fillText(clock(step, model.step_minutes), x(step), bottom + 15);
    }

    if (isRoom) {
      drawLine(ctx, result.outdoor_c, x, y, { color: colors.outdoor, dashed: [2, 4], width: 1.5 });
    } else if (scenario.afternoon_limit_kw !== null) {
      const limit = y(scenario.afternoon_limit_kw);
      ctx.beginPath();
      ctx.strokeStyle = colors.cap;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 3]);
      ctx.moveTo(x(model.afternoon_start), limit);
      ctx.lineTo(x(model.afternoon_end), limit);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const field = isRoom ? "room_c" : "power_kw";
    const normal = result.normal[field];
    const optimized = result.optimized[field];
    drawLine(ctx, optimized, x, y, { color: colors.optimized, width: 2.6, stepped: !isRoom });
    drawLine(ctx, normal, x, y, { color: colors.normal, dashed: [6, 4], width: 1.8, stepped: !isRoom });

    ctx.beginPath();
    ctx.strokeStyle = colors.cursor;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.moveTo(x(selected), top);
    ctx.lineTo(x(selected), bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const [value, color] of [[optimized[selected], colors.optimized], [normal[selected], colors.normal]]) {
      ctx.beginPath();
      ctx.arc(x(selected), y(value), 3.4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = "#fff";
      ctx.stroke();
    }
  }

  function stepAt(canvas, clientX, steps) {
    const box = canvas.getBoundingClientRect();
    const position = (clientX - box.left - left) / (box.width - right - left);
    return Math.min(steps - 1, Math.max(0, Math.round(position * steps)));
  }

  window.classroomCoolingCharts = { clock, draw, stepAt };
})();
