(function () {
  "use strict";

  const ink = "#496780";
  const grid = "#dce7ee";
  const teal = "#087069";
  const palette = ["#0a827a", "#58749b", "#9a5812"];
  const labels = globalThis.KakudoFormat.numberFormat({ maximumFractionDigits: 1 });

  function plot(canvas, xDomain, yDomain, xLabel, yLabel, options = {}) {
    if (canvas.offsetWidth === 0 || canvas.offsetHeight === 0) return null;
    const { width, height } = canvas.getBoundingClientRect();
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const left = 42;
    const right = width - 12;
    const top = 24;
    const bottom = height - 39;
    const [xMin, xMax] = xDomain;
    const [yMin, yMax] = yDomain;
    const x = v => left + (right - left) * (v - xMin) / (xMax - xMin || 1);
    const y = v => bottom - (bottom - top) * (v - yMin) / (yMax - yMin || 1);
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillStyle = ink;
    ctx.strokeStyle = grid;
    ctx.textAlign = "left";
    ctx.fillText(yLabel, 2, 13);
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const v = yMin + (yMax - yMin) * i / 4;
      const line = y(v);
      ctx.beginPath();
      ctx.moveTo(left, line);
      ctx.lineTo(right, line);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.fillText(options.yFormat ? options.yFormat(v) : labels.format(v), left - 6, line);
    }
    ctx.textAlign = "center";
    const tickCount = width < 380 ? 5 : 7;
    const tickValues = options.xTicks ?? Array.from({ length: tickCount }, (_, i) =>
      xMin + (xMax - xMin) * i / (tickCount - 1));
    for (const v of tickValues) ctx.fillText(options.xFormat ? options.xFormat(v) : labels.format(v), x(v), bottom + 13);
    ctx.fillText(xLabel, left + (right - left) / 2, height - 9);
    return { ctx, x, y, top, bottom, left, right };
  }

  function effort(canvas, samples, summary, budget, cumulative) {
    const values = samples.map(sample => sample.effort).sort((a, b) => a - b);
    const span = Math.max(8, values.at(-1) - values[0]);
    const lo = Math.max(0, Math.floor((values[0] - span * 0.035) / 10) * 10);
    const hi = Math.ceil((values.at(-1) + span * 0.035) / 10) * 10;
    const count = 25;
    const binWidth = (hi - lo) / count;
    const bins = new Array(count).fill(0);
    for (const value of values) bins[Math.min(count - 1, Math.floor((value - lo) / binWidth))]++;
    const ceiling = cumulative ? 1 : Math.max(4, Math.ceil(Math.max(...bins) / 4) * 4);
    const graph = plot(canvas, [lo, hi], [0, ceiling], "人日", cumulative ? "累積確率" : "試行数", {
      yFormat: cumulative ? v => Math.round(v * 100) + "%" : v => labels.format(v),
    });
    if (!graph) return;
    const { ctx, x, y, top, bottom, left, right } = graph;
    if (cumulative) {
      ctx.fillStyle = "#daeeec";
      ctx.beginPath();
      ctx.moveTo(left, bottom);
      for (let i = 0; i < values.length; i++) {
        ctx.lineTo(x(values[i]), y(i / values.length));
        ctx.lineTo(x(values[i]), y((i + 1) / values.length));
      }
      ctx.lineTo(right, top);
      ctx.lineTo(right, bottom);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = teal;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(left, bottom);
      values.forEach((value, i) => {
        ctx.lineTo(x(value), y(i / values.length));
        ctx.lineTo(x(value), y((i + 1) / values.length));
      });
      ctx.lineTo(right, top);
      ctx.stroke();
    } else {
      bins.forEach((value, i) => {
        ctx.fillStyle = lo + (i + 0.5) * binWidth >= summary.p80 ? "#a3cfcd" : "#73b8b4";
        const bx = x(lo + i * binWidth);
        const w = x(lo + (i + 1) * binWidth) - bx;
        ctx.fillRect(bx + 1, y(value), Math.max(1, w - 2), bottom - y(value));
      });
    }

    function marker(value, title, color, dash, position) {
      if (value < lo || value > hi) return;
      const px = x(value);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = "bold 11px system-ui, sans-serif";
      ctx.fillStyle = color;
      ctx.textAlign = position;
      ctx.fillText(title, px + (position === "left" ? 5 : -5), top + 8);
    }
    marker(summary.p80, "P80", teal, [], summary.p80 >= budget ? "left" : "right");
    marker(budget, "予算", "#9a580c", [4, 3], budget <= summary.p80 ? "right" : "left");
  }

  function abilityRows(rows) {
    if (rows.length <= 8) return rows;
    const edges = [0.5, 1, 2, 3, 5, 8, 12, 16, 20];
    const bins = edges.slice(0, -1).map((low, i) => ({
      multiplier: (low + edges[i + 1]) / 2, probability: 0,
      label: `${low}〜${edges[i + 1]}`,
    }));
    for (const row of rows) {
      const index = edges.slice(1).findIndex(upper => row.multiplier < upper);
      bins[index < 0 ? bins.length - 1 : index].probability += row.probability;
    }
    return bins;
  }

  function ability(canvas, sourceRows) {
    const rows = abilityRows(sourceRows);
    const topValue = Math.min(1, Math.max(0.2, Math.ceil(Math.max(...rows.map(row => row.probability)) * 5 - 1e-9) / 5));
    const chart = plot(canvas, [-0.5, rows.length - 0.5], [0, topValue], "倍率", "出現確率", {
      xTicks: rows.map((_, i) => i), xFormat: i => rows[i].label?.includes("〜") ? rows[i].label : rows[i].multiplier + "×",
      yFormat: value => Math.round(value * 100) + "%",
    });
    if (!chart) return;
    const { ctx, x, y, bottom } = chart;
    const width = Math.min(43, (x(1) - x(0)) * 0.6);
    rows.forEach((row, i) => {
      ctx.fillStyle = row.multiplier >= 5 ? teal : "#7abebb";
      ctx.fillRect(x(i) - width / 2, y(row.probability), width, bottom - y(row.probability));
    });
  }

  function ranges(points) {
    const min = Math.min(...points);
    const max = Math.max(...points);
    const gap = Math.max((max - min) / 10, Math.abs(max) * 0.025, 0.25);
    return [min - gap, max + gap];
  }

  function lines(canvas, xs, series, xLabel, yLabel) {
    if (!xs.length) return;
    const graph = plot(canvas, ranges(xs), ranges(series.flat()), xLabel, yLabel, { xTicks: xs.length <= 8 ? xs : undefined });
    if (!graph) return;
    const { ctx, x, y } = graph;
    series.forEach((values, col) => {
      ctx.strokeStyle = ctx.fillStyle = palette[col];
      ctx.lineWidth = 2;
      ctx.beginPath();
      values.forEach((value, i) => i ? ctx.lineTo(x(xs[i]), y(value)) : ctx.moveTo(x(xs[i]), y(value)));
      ctx.stroke();
      values.forEach((value, i) => {
        ctx.beginPath();
        ctx.arc(x(xs[i]), y(value), 3.5, 0, Math.PI * 2);
        ctx.fill();
      });
    });
  }

  function pareto(canvas, rows, frontier, best) {
    if (!rows.length) return;
    const xValues = rows.map(row => row.cost / 1e6);
    const yValues = rows.map(row => row.days);
    const chart = plot(canvas, ranges(xValues), ranges(yValues), "原価（百万円）", "P80暦日");
    if (!chart) return;
    const { ctx, x, y } = chart;
    for (const [i, row] of rows.entries()) {
      ctx.fillStyle = frontier.includes(row.id) ? teal : "#8eabba";
      ctx.beginPath();
      ctx.arc(x(xValues[i]), y(yValues[i]), row.id === best ? 6 : 4, 0, Math.PI * 2);
      ctx.fill();
      if (row.id === best) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = teal;
        ctx.beginPath();
        ctx.arc(x(xValues[i]), y(yValues[i]), 9, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  function dependencies(canvas, tasks, criticalPath) {
    if (!canvas.offsetParent) return;
    if (!tasks.length) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.style.width = "0px";
      canvas.style.height = "0px";
      return;
    }
    const depths = new Map();
    const columns = new Map();
    const positions = new Map();
    for (const task of tasks) {
      const depth = Math.max(-1, ...task.dependencies.map(id => depths.get(id) ?? -1)) + 1;
      const row = columns.get(depth) ?? 0;
      depths.set(task.id, depth);
      columns.set(depth, row + 1);
      positions.set(task.id, { x: 8 + depth * 92, y: 10 + row * 38 });
    }
    const height = 20 + 38 * Math.max(...columns.values());
    const width = Math.max(canvas.parentElement.clientWidth, 92 * columns.size);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    for (const task of tasks) {
      const to = positions.get(task.id);
      for (const prior of task.dependencies) {
        const from = positions.get(prior);
        if (!from) continue;
        const start = from.x + 66;
        const middle = to.x - 12;
        const critical = criticalPath.includes(prior) && criticalPath.includes(task.id);
        ctx.strokeStyle = ctx.fillStyle = critical ? teal : "#a7b9c9";
        ctx.globalAlpha = critical ? 0.82 : 0.54;
        ctx.beginPath();
        ctx.moveTo(start, from.y + 12);
        ctx.bezierCurveTo(Math.max(start + 5, middle - 12), from.y + 12, middle, to.y + 12, to.x, to.y + 12);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(to.x, to.y + 12);
        ctx.lineTo(to.x - 4, to.y + 9);
        ctx.lineTo(to.x - 4, to.y + 15);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const [id, { x, y }] of positions) {
      ctx.fillStyle = criticalPath.includes(id) ? "#d8efeb" : "#edf3f7";
      ctx.fillRect(x, y, 65, 24);
      ctx.fillStyle = ink;
      ctx.fillText(id, x + 32, y + 12);
    }
  }

  globalThis.EffortCharts = { effort, ability, abilityRows, lines, pareto, dependencies };
})();
