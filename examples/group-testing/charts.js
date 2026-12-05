(function () {
  "use strict";

  const ink = "#28423b";
  const muted = "#4b655e";
  const grid = "#dbe7df";
  const teal = "#137664";
  const blue = "#285d85";
  const ochre = "#a65a24";
  const grey = "#86968f";
  const states = ["#cbd7d0", "#3889bd", "#69ad8f", "#e9a848", "#a57bc6", "#b93d4c", "#687d84"];
  const format = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const compact = new Intl.NumberFormat("ja-JP", { notation: "compact", maximumFractionDigits: 1 });

  function surface(canvas) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return null;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.lineWidth = 1;
    return { ctx, width, height };
  }

  function drawLayout(canvas, layout, replay, { line, focus, truth, product }) {
    const drawing = surface(canvas);
    if (!drawing) return [];
    const { ctx, width, height } = drawing;
    const lanes = line < 0 ? layout.lines : [layout.lines[line]];
    const boxHeight = Math.min(95, (height - 12) / lanes.length);
    const labelWidth = width < 420 ? 29 : 63;
    const focusSet = new Set(focus ?? []);
    const boxes = [];
    lanes.forEach((lane, index) => {
      const y = 6 + index * boxHeight;
      ctx.fillStyle = ink;
      ctx.fillText(width < 420 ? lane.label.at(-1) : lane.label, 8, y + boxHeight / 2);
      const gap = 4;
      const boxWidth = (width - labelWidth - 8 - gap * (lane.lots.length - 1)) / lane.lots.length;
      lane.lots.forEach((lot, lotIndex) => {
        const x = labelWidth + lotIndex * (boxWidth + gap);
        ctx.fillStyle = "#eaf1ec";
        ctx.fillRect(x, y + 3, boxWidth, boxHeight - 6);
        ctx.fillStyle = muted;
        ctx.fillText(lot.label, x + 3, y + 10);
        const count = lot.end - lot.start;
        const columns = Math.max(1, Math.min(count, Math.floor((boxWidth - 6) / 4)));
        const rows = Math.ceil(count / columns);
        const cellWidth = Math.min(13, (boxWidth - 6) / columns);
        const cellHeight = Math.min(13, (boxHeight - 21) / rows);
        const left = x + 3;
        const top = y + 17;
        boxes.push({ lot, left, top, columns, rows, cellWidth, cellHeight });
        for (let offset = 0; offset < count; offset++) {
          const id = lot.start + offset;
          const cx = left + (offset % columns) * cellWidth;
          const cy = top + Math.floor(offset / columns) * cellHeight;
          const w = Math.max(.8, cellWidth - .7);
          const h = Math.max(.65, cellHeight - .65);
          ctx.fillStyle = states[replay.stateOf(id)];
          ctx.fillRect(cx, cy, w, h);
          if (truth?.[id] || id === product || focusSet.has(id)) {
            ctx.strokeStyle = truth?.[id] ? "#84184e" : id === product ? "#142923" : "#165f89";
            ctx.lineWidth = truth?.[id] ? 1.5 : 1;
            ctx.strokeRect(cx - .35, cy - .35, w + .7, h + .7);
          }
        }
      });
    });
    return boxes;
  }

  function drawTimeline(canvas, replay, schedule) {
    canvas.style.height = `${34 + schedule.equipment.length * 15}px`;
    const drawing = surface(canvas);
    if (!drawing) return null;
    const { ctx, width, height } = drawing;
    const left = 56;
    const right = width - 10;
    const span = Math.max(1, right - left);
    const end = Math.max(schedule.time, 1);
    const x = (time) => left + (time / end) * span;
    ctx.textAlign = "center";
    for (let tick = 0; tick <= 4; tick++) {
      const time = end * tick / 4;
      const tx = x(time);
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(tx, 6);
      ctx.lineTo(tx, height - 24);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.fillText(format.format(time), Math.max(left + 4, Math.min(width - 24, tx)), height - 12);
    }
    ctx.textAlign = "left";
    for (const device of schedule.equipment) {
      const y = 7 + device.id * 15;
      ctx.fillStyle = muted;
      ctx.fillText(device.label, 3, y + 5);
      ctx.fillStyle = "#f0f5f1";
      ctx.fillRect(left, y, span, 10);
      if (!replay.started) continue;
      for (const test of replay.byMachine[device.id]) {
        if (test.start > replay.time) break;
        const start = x(test.start);
        const finish = x(Math.min(test.end, replay.time));
        ctx.fillStyle = test.rework ? ochre : test.items.length > 1 ? blue : teal;
        ctx.fillRect(start, y, Math.max(1, finish - start), 10);
      }
    }
    ctx.strokeStyle = teal;
    ctx.beginPath();
    ctx.moveTo(x(replay.time), 4);
    ctx.lineTo(x(replay.time), height - 24);
    ctx.stroke();
    return { left, span };
  }

  function axes(canvas, options) {
    const drawing = surface(canvas);
    if (!drawing) return null;
    const { ctx, width, height } = drawing;
    const yTick = options.yTick ?? compact.format;
    const xTick = options.xTick ?? format.format;
    const xMin = options.xMin ?? 0;
    const leftLabels = Array.from({ length: 5 }, (_, tick) => yTick(options.yMax * tick / 4));
    const left = Math.max(45, ...leftLabels.map((label) => ctx.measureText(label).width + 8));
    const lastLabelWidth = ctx.measureText(xTick(xMin + options.xSpan)).width;
    const right = width - Math.max(options.right ?? 16, lastLabelWidth / 2 + 3);
    const top = 15;
    const bottom = height - 40;
    const plotWidth = Math.max(1, right - left);
    const plotHeight = Math.max(1, bottom - top);
    const x = (value) => left + ((value - xMin) / options.xSpan) * plotWidth;
    const y = (value) => bottom - (value / options.yMax) * plotHeight;
    ctx.textAlign = "right";
    for (let tick = 0; tick <= 4; tick++) {
      const value = options.yMax * tick / 4;
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(left, y(value));
      ctx.lineTo(right, y(value));
      ctx.stroke();
      ctx.fillStyle = options.yColor ?? muted;
      ctx.fillText(leftLabels[tick], left - 5, y(value));
      if (options.rightTick) {
        ctx.textAlign = "left";
        ctx.fillStyle = teal;
        ctx.fillText(options.rightTick(tick / 4), right + 4, y(value));
        ctx.textAlign = "right";
      }
    }
    ctx.textAlign = "center";
    ctx.fillStyle = muted;
    for (let tick = 0; tick <= 4; tick++) {
      const value = xMin + options.xSpan * tick / 4;
      ctx.fillText(xTick(value), x(value), bottom + 11);
    }
    ctx.fillText(options.xLabel, (left + right) / 2, height - 8);
    return { ctx, x, y, top, bottom, right, left };
  }

  function line(plot, points, color, stepped = false) {
    if (!points.length) return;
    const { ctx, x, y } = plot;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x(points[0][0]), y(points[0][1]));
    for (let index = 1; index < points.length; index++) {
      const [px, py] = points[index];
      if (stepped) ctx.lineTo(x(px), y(points[index - 1][1]));
      ctx.lineTo(x(px), y(py));
    }
    ctx.stroke();
  }

  function dot(plot, px, py, color, radius = 3) {
    const { ctx, x, y } = plot;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x(px), y(py), radius, 0, Math.PI * 2);
    ctx.fill();
  }

  function history(canvas, replay, duration) {
    const tests = Math.max(4, Math.ceil(replay.tests / 4) * 4);
    const detects = Math.max(4, Math.ceil(replay.detections / 4) * 4);
    const plot = axes(canvas, { xSpan: Math.max(1, duration), yMax: tests, yColor: blue, xLabel: "経過時間（分）",
      right: 38, rightTick: (fraction) => compact.format(detects * fraction) });
    if (!plot) return;
    const stride = Math.ceil(replay.series.length / Math.max(1, plot.right - plot.left));
    const points = replay.series.filter((_, index) => index % stride === 0);
    points.push({ time: replay.time, tests: replay.tests, detections: replay.detections });
    line(plot, points.map((point) => [point.time, point.tests]), blue, true);
    line(plot, points.map((point) => [point.time, point.detections / detects * tests]), teal, true);
  }

  function optimum(canvas, points, selected, sizeCap) {
    const plot = axes(canvas, { xSpan: points.at(-1)[0], yMax: Math.ceil(sizeCap / 4) * 4, xLabel: "基準不良率（%）" });
    if (!plot) return;
    line(plot, points, teal, true);
    dot(plot, selected[0], selected[1], ochre, 4);
  }

  function cost(canvas, points, maxSize) {
    const ymax = Math.max(1, ...points.map(([, value]) => value)) * 1.06;
    const plot = axes(canvas, { xSpan: Math.max(1, maxSize), yMax: ymax, xLabel: "プールサイズ（個）",
      yTick: (value) => compact.format(value) + "円" });
    if (!plot) return;
    line(plot, points, teal);
    for (const [size, value] of points) dot(plot, size, value, teal, 2.7);
  }

  function pareto(canvas, entries, frontier, riskLimit) {
    const plot = axes(canvas, {
      xSpan: Math.max(1, ...entries.map((entry) => entry.mean.cost)) * 1.12, yMax: 100,
      yTick: (value) => format.format(value) + "%", xTick: compact.format, xLabel: "平均費用（円）",
    });
    if (!plot) return;
    const { ctx, left, right, y } = plot;
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = ochre;
    ctx.beginPath();
    ctx.moveTo(left, y(riskLimit));
    ctx.lineTo(right, y(riskLimit));
    ctx.stroke();
    ctx.setLineDash([]);
    line(plot, frontier.map((entry) => [entry.mean.cost, entry.upper * 100]), teal, true);
    for (const entry of entries) {
      const edge = frontier.includes(entry);
      dot(plot, entry.mean.cost, entry.upper * 100, edge ? teal : entry.eligible ? blue : grey, edge ? 4 : 2.5);
    }
  }

  function histogram(canvas, values, label, tickFormat) {
    const min = values[0] ?? 0;
    const max = values.at(-1) ?? 1;
    const bins = Math.max(1, Math.min(12, Math.ceil(Math.sqrt(values.length))));
    const single = min === max;
    const low = single ? Math.max(0, min - 1) : min;
    const span = single ? (min > 0 ? 2 : 1) : max - min;
    const counts = Array(single ? 1 : bins).fill(0);
    for (const value of values) {
      const index = single ? 0 : Math.min(bins - 1, Math.floor((value - min) / span * bins));
      counts[index]++;
    }
    const plot = axes(canvas, { xMin: low, xSpan: span, yMax: Math.max(4, Math.ceil(Math.max(...counts) / 4) * 4),
      xLabel: label, xTick: tickFormat });
    if (!plot) return;
    const { ctx, x, y, bottom } = plot;
    ctx.fillStyle = teal;
    counts.forEach((count, index) => {
      const start = x(low + span * index / counts.length);
      const end = x(low + span * (index + 1) / counts.length);
      ctx.fillRect(start + 2, y(count), Math.max(1, end - start - 4), bottom - y(count));
    });
  }

  function bound(canvas, bars) {
    const drawing = surface(canvas);
    if (!drawing) return;
    const { ctx, width, height } = drawing;
    const max = Math.max(1, ...bars.map(({ value }) => value));
    const span = Math.max(1, width - 44);
    ctx.fillStyle = ink;
    bars.forEach(({ label, value }, index) => {
      const y = 20 + index * ((height - 20) / bars.length);
      ctx.fillStyle = ink;
      ctx.fillText(label, 3, y);
      ctx.textAlign = "right";
      ctx.fillText(format.format(value) + " 回", width - 4, y);
      ctx.textAlign = "left";
      ctx.fillStyle = grid;
      ctx.fillRect(4, y + 10, span, 11);
      ctx.fillStyle = index === 0 ? ochre : index === 1 ? teal : blue;
      ctx.fillRect(4, y + 10, span * value / max, 11);
    });
  }

  globalThis.GroupTestingCharts = { states, drawLayout, drawTimeline, history, optimum, cost, pareto, histogram, bound };
})();
