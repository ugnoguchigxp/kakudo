(() => {
  "use strict";

  const theme = getComputedStyle(document.documentElement);
  const colors = ["--demo-accent", "--demo-warn", "--spectrum-day-three"].map((name) => theme.getPropertyValue(name).trim());
  const gridColor = theme.getPropertyValue("--rule").trim();
  const textColor = theme.getPropertyValue("--muted").trim();
  const dailyDashes = [[], [5, 2], [2, 2]];

  function draw(canvas, { xMin = 0, xMax, xTicks, xLabel, formatX, y, lines, references = [] }) {
    const surface = KakudoChart.prepareCanvas(canvas);
    if (!surface) return;

    const { ctx, width, height } = surface;
    const left = 34, right = width - 14, top = 10, bottom = height - 34;
    const xScale = (value) => left + (value - xMin) * (right - left) / (xMax - xMin);
    const yScale = (value) => bottom - value * (bottom - top) / y.upper;

    KakudoChart.drawAxes(ctx, {
      left, right, top, bottom, xTicks, yTicks: y.ticks, xScale, yScale, formatX,
      gridColor, textColor,
    });

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top - 1, right - left, bottom - top + 2);
    ctx.clip();
    for (const { x, values, color, dashed = [], step } of lines) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.55;
      ctx.setLineDash(dashed);
      ctx.beginPath();
      ctx.moveTo(xScale(x?.[0] ?? 0), yScale(values[0]));
      for (let index = 1; index < values.length; index += 1) {
        const currentX = xScale(x?.[index] ?? index);
        if (step) ctx.lineTo(currentX, yScale(values[index - 1]));
        ctx.lineTo(currentX, yScale(values[index]));
      }
      ctx.stroke();
    }
    for (const { axis, value } of references) {
      ctx.strokeStyle = textColor;
      ctx.lineWidth = 1;
      ctx.setLineDash(axis === "x" ? [5, 3] : [2, 3]);
      ctx.beginPath();
      if (axis === "x") {
        ctx.moveTo(xScale(value), top);
        ctx.lineTo(xScale(value), bottom);
      } else {
        ctx.moveTo(left, yScale(value));
        ctx.lineTo(right, yScale(value));
      }
      ctx.stroke();
    }
    ctx.restore();

    ctx.font = '11px system-ui, "Hiragino Sans", sans-serif';
    ctx.textAlign = "center";
    ctx.fillStyle = textColor;
    ctx.fillText(xLabel, (left + right) / 2, height - 2);
  }

  function countDomain(maximum) {
    return KakudoChart.niceDomain(0, Math.max(4, maximum), 4);
  }

  function waiting(canvas, values, minutes, y) {
    draw(canvas, {
      xMax: minutes, xTicks: [0, 60, 120, 180, 240, 300, 360], xLabel: "経過時間（時間）",
      formatX: (minute) => String(minute / 60), y,
      lines: [{ values, color: colors[0], step: true }],
    });
  }

  function spectrum(canvas, comparison, threshold, period) {
    const x = comparison.periods;
    const references = [{ axis: "y", value: threshold }];
    if (period !== null) references.push({ axis: "x", value: period });
    draw(canvas, {
      xMin: Math.min(...x), xMax: Math.max(...x), xTicks: [30, 60, 90, 120, 150, 180],
      xLabel: "周期（分）", y: { upper: 100, ticks: [0, 25, 50, 75, 100] }, references,
      lines: comparison.daily_power_percent.map((values, day) => ({ x, values, color: colors[day], dashed: dailyDashes[day] })),
    });
  }

  function cycle(canvas, profile) {
    const { arrivals, completed, growth_minute: growthMinute } = profile;
    const period = arrivals.length;
    const xTicks = KakudoChart.ticksForRange(0, period).filter((minute) => minute <= period);
    draw(canvas, {
      xMax: period, xTicks, xLabel: "周期内の経過分（分）",
      y: countDomain(Math.max(...arrivals, ...completed)),
      lines: [{ values: arrivals, color: colors[0] }, { values: completed, color: colors[1] }],
      references: [{ axis: "x", value: growthMinute }],
    });
  }

  globalThis.WorkflowPeriodicityCharts = { countDomain, waiting, spectrum, cycle };
})();
