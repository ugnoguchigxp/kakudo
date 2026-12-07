(() => {
  "use strict";

  const colors = {
    ink: "#1d414b", text: "#526d75", grid: "#dce7e7", teal: "#087569",
    orange: "#ab562d", navy: "#1e5369", violet: "#725b8b", muted: "#849c9c",
  };
  const plotters = new WeakMap();
  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) draw(target);
  });
  const percent = (x, digits = 1) => `${(100 * x).toFixed(digits)}%`;
  const pointLabel = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(2)} pp`;

  function draw(canvas) {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(bounds.width * ratio);
    canvas.height = Math.round(bounds.height * ratio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.scale(ratio, ratio);
    context.font = '11px "Hiragino Sans", "Yu Gothic", sans-serif';
    context.lineJoin = "round";
    context.lineCap = "round";
    plotters.get(canvas)(context, bounds.width, bounds.height);
  }

  function paint(canvas, plot) {
    if (!plotters.has(canvas)) observer.observe(canvas);
    plotters.set(canvas, plot);
    draw(canvas);
  }

  function text(context, value, x, y, { color = colors.text, align = "center", bold = false } = {}) {
    context.save();
    if (bold) context.font = `700 ${context.font}`;
    context.fillStyle = color;
    context.textAlign = align;
    context.textBaseline = "middle";
    context.fillText(value, x, y);
    context.restore();
  }

  function line(context, points, color, width = 1, dash = []) {
    if (!points.length) return;
    context.beginPath();
    context.setLineDash(dash);
    context.strokeStyle = color;
    context.lineWidth = width;
    context.moveTo(...points[0]);
    for (const point of points.slice(1)) context.lineTo(...point);
    context.stroke();
    context.setLineDash([]);
  }

  function dot(context, x, y, color, radius = 3) {
    context.fillStyle = color;
    context.beginPath();
    context.arc(x, y, radius, 0, 2 * Math.PI);
    context.fill();
  }

  function domain(min, max) {
    if (max === min) max += 0.001;
    const ideal = (max - min) / 3.5;
    const magnitude = 10 ** Math.floor(Math.log10(ideal));
    const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate >= ideal / magnitude) * magnitude;
    const lower = Math.floor(min / step + 1e-8) * step;
    const upper = Math.ceil(max / step - 1e-8) * step;
    const ticks = Array.from({ length: Math.round((upper - lower) / step) + 1 }, (_, i) => lower + step * i);
    return { lower, upper, ticks, decimals: step < .001 ? 3 : step < .005 ? 2 : 1 };
  }

  function plotArea(context, width, height, min, max, { legendHeight = 0, units = null } = {}) {
    const scale = domain(min, max);
    const left = scale.decimals > 1 || units ? 54 : 43;
    const right = width - 13;
    const top = 17;
    const bottom = height - 27 - legendHeight;
    const x = (share) => left + share * (right - left);
    const y = (value) => bottom - (value - scale.lower) / (scale.upper - scale.lower) * (bottom - top);
    function grid() {
      for (const value of scale.ticks) {
        line(context, [[left, y(value)], [right, y(value)]], colors.grid, Math.abs(value) < 1e-12 ? 1.5 : 1);
        const label = units ? units(value) : percent(Math.abs(value) < 1e-12 ? 0 : value, scale.decimals);
        text(context, label, left - 6, y(value), { align: "right" });
      }
    }
    return { left, right, top, bottom, x, y, grid };
  }

  function trend(canvas, values, { before, after }, units) {
    paint(canvas, (context, width, height) => {
      const minimumUpperBound = units ? 5 : .005;
      const upperBound = Math.max(minimumUpperBound, ...values.filter(Number.isFinite)) * 1.05;
      const plot = plotArea(context, width, height, 0, upperBound, { units });
      const { x, y, top, bottom } = plot;
      const fractions = (i) => (i + 0.5) / values.length;
      for (const [index, [start, end]] of [before, after].entries()) {
        context.fillStyle = index ? "#e5f2ee" : "#edf2f5";
        context.fillRect(x(start / values.length), top, x((end + 1) / values.length) - x(start / values.length), bottom - top);
      }
      plot.grid();
      let segment = [];
      for (const [i, value] of values.entries()) {
        if (value === null) {
          line(context, segment, colors.navy, 2);
          segment = [];
        } else segment.push([x(fractions(i)), y(value)]);
      }
      line(context, segment, colors.navy, 2);
      values.forEach((value, i) => { if (value !== null) dot(context, x(fractions(i)), y(value), colors.navy, 2.15); });
      const monthLabels = width < 390 ? [[0, "24/01"], [11, "24/12"], [23, "25/12"]]
        : [[0, "24/01"], [5, "24/06"], [11, "24/12"], [17, "25/06"], [23, "25/12"]];
      for (const [i, label] of monthLabels) text(context, label, x(fractions(i)), bottom + 14);
    });
  }

  function waterfall(canvas, decomposition) {
    paint(canvas, (context, width, height) => {
      if (!decomposition) {
        text(context, "両期間の実績が必要です", width / 2, height / 2);
        return;
      }
      const { before, after, rateEffect, mixEffect } = decomposition;
      const step = before + rateEffect;
      const components = [
        { from: 0, to: before, label: "比較前", value: percent(before, 2), color: colors.navy },
        { from: before, to: step, label: "率の変化", value: pointLabel(rateEffect), color: rateEffect > 0 ? colors.orange : colors.teal },
        { from: step, to: after, label: "構成の変化", value: pointLabel(mixEffect), color: mixEffect > 0 ? colors.orange : colors.teal },
        { from: 0, to: after, label: "比較後", value: percent(after, 2), color: colors.navy },
      ];
      const plot = plotArea(context, width, height, Math.min(0, step), Math.max(0.001, before, step, after) * 1.15);
      plot.grid();
      const center = (i) => plot.x((i + 0.5) / components.length);
      const barWidth = Math.min(82, (plot.right - plot.left) / (components.length * 1.8));
      for (const [i, component] of components.entries()) {
        const x = center(i);
        const { from, to, value, label, color } = component;
        const top = Math.min(plot.y(from), plot.y(to));
        const barHeight = Math.max(2, Math.abs(plot.y(from) - plot.y(to)));
        context.fillStyle = color;
        context.fillRect(x - barWidth / 2, top, barWidth, barHeight);
        text(context, value, x, top - 8, { color, bold: true });
        text(context, label, x, plot.bottom + 15);
        if (i < components.length - 1) {
          line(context, [[x + barWidth / 2, plot.y(to)], [center(i + 1) - barWidth / 2, plot.y(to)]], colors.muted, 1, [3, 3]);
        }
      }
    });
  }

  function sensitivity(canvas, { series = [], points = [], references, ranges = [], selected }) {
    paint(canvas, (context, width, height) => {
      const observations = [...series.flat(), ...points];
      if (!observations.length) {
        text(context, "計算に使える生産数量がありません", width / 2, height / 2);
        return;
      }
      const values = [...observations.map(([, rate]) => rate), ...references.map(({ value }) => value)];
      const min = Math.min(...values), max = Math.max(...values);
      const padding = Math.max(0.00006, (max - min) * 0.08);
      const plot = plotArea(context, width, height, Math.max(0, min - padding), max + padding, { legendHeight: 14 });
      for (const range of ranges) {
        context.fillStyle = "#e5f2ec";
        context.fillRect(plot.x(range[0]), plot.top, Math.max(1, plot.x(range[1]) - plot.x(range[0])), plot.bottom - plot.top);
      }
      plot.grid();
      for (const [index, { value, name }] of references.entries()) {
        const color = index ? colors.violet : colors.muted;
        line(context, [[plot.left, plot.y(value)], [plot.right, plot.y(value)]], color, 1.4, [4, 3]);
        const labelX = plot.left + index * 111;
        line(context, [[labelX, height - 8], [labelX + 15, height - 8]], color, 1.4, [4, 3]);
        text(context, name, labelX + 20, height - 8, { align: "left" });
      }
      for (const segment of series) {
        const pixels = segment.map(([share, rate]) => [plot.x(share), plot.y(rate)]);
        if (pixels.some(([x]) => x !== pixels[0][0])) line(context, pixels, colors.teal, 2.3);
        else dot(context, ...pixels[0], colors.teal, 2);
      }
      for (const [share, rate] of points) dot(context, plot.x(share), plot.y(rate), colors.teal, 1.6);
      if (selected) dot(context, plot.x(selected[0]), plot.y(selected[1]), colors.navy, 4);
      for (const share of [0, 0.25, 0.5, 0.75, 1]) text(context, percent(share, 0), plot.x(share), plot.bottom + 14);
    });
  }

  function dag(canvas, nodes, edges) {
    paint(canvas, (context, width, height) => {
      const boxes = Object.fromEntries(Object.entries(nodes).map(([id, node]) => {
        const halfWidth = Math.max(33, context.measureText(node.label).width / 2 + 10);
        return [id, { x: node.x * width, y: 13 + node.y * (height - 33), halfWidth, halfHeight: 14, label: node.label }];
      }));
      const causal = new Set(["action", "unstable"]);
      const selected = new Set(["inspection", "shock"]);
      const important = (a, b) => causal.has(a) || selected.has(a) || selected.has(b);
      const ordered = [...edges].sort((a, b) => Number(important(...a)) - Number(important(...b)));
      const boundary = (source, target) => {
        const dx = target.x - source.x, dy = target.y - source.y;
        const scale = 1 / Math.max(Math.abs(dx) / source.halfWidth, Math.abs(dy) / source.halfHeight);
        return [source.x + dx * scale, source.y + dy * scale];
      };
      for (const [from, to] of ordered) {
        const color = selected.has(from) || selected.has(to) ? colors.violet : causal.has(from) ? colors.teal : "#9aafba";
        const end = boundary(boxes[to], boxes[from]);
        const start = boundary(boxes[from], boxes[to]);
        line(context, [start, end], color, important(from, to) ? 1.7 : 1, from === "shock" ? [4, 3] : []);
        const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
        const tip = (offset) => [end[0] - 6 * Math.cos(angle + offset), end[1] - 6 * Math.sin(angle + offset)];
        line(context, [tip(-0.50), end, tip(0.50)], color, 1.4);
      }
      for (const [key, { x, y, halfWidth, halfHeight, label }] of Object.entries(boxes)) {
        const palette = selected.has(key) ? ["#f1edf6", colors.violet]
          : causal.has(key) ? ["#e0f2eb", colors.teal] : ["#eef4f5", "#809ba3"];
        context.beginPath();
        context.roundRect(x - halfWidth, y - halfHeight, halfWidth * 2, halfHeight * 2, 6);
        context.fillStyle = palette[0];
        context.fill();
        context.lineWidth = 1;
        context.strokeStyle = palette[1];
        context.stroke();
        text(context, label, x, y, { color: colors.ink, bold: true });
      }
    });
  }

  globalThis.qualityCharts = { trend, waterfall, sensitivity, dag };
})();
