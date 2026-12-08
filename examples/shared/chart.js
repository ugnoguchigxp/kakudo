(() => {
  "use strict";

  // Logical-size canvas preparation, identical to crowd-flow's setupCanvas.
  function setupCanvas(canvas, logicalW, logicalH) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = logicalW * dpr;
    const h = logicalH * dpr;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, logicalW, logicalH);
    return { ctx, w: logicalW, h: logicalH };
  }

  // Unified DPR-aware canvas preparation. Returns null when client dimensions are empty.
  function prepareCanvas(canvas, {
    width = null,
    height = null,
    dprMax = 2,
    clear = true,
    font = null,
    resetTransform = true,
    cssHeight = null,
    textBaseline = null,
    textAlign = null,
    lineWidth = null,
  } = {}) {
    const w = width ?? canvas.clientWidth;
    const h = height ?? canvas.clientHeight;
    if (!w || !h) return null;
    const dpr = Math.min(dprMax, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    const pixelW = Math.round(w * dpr);
    const pixelH = Math.round(h * dpr);
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    if (cssHeight != null) canvas.style.height = `${cssHeight}px`;
    const ctx = canvas.getContext("2d");
    if (resetTransform) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    else {
      ctx.save();
      ctx.scale(dpr, dpr);
    }
    if (clear) ctx.clearRect(0, 0, w, h);
    if (font != null) ctx.font = font;
    if (textBaseline != null) ctx.textBaseline = textBaseline;
    if (textAlign != null) ctx.textAlign = textAlign;
    if (lineWidth != null) ctx.lineWidth = lineWidth;
    return { ctx, width: w, height: h, w, h, dpr };
  }

  // Client-size canvas preparation, identical to group-testing's surface.
  function surface(canvas) {
    const prepared = prepareCanvas(canvas, {
      font: "11px system-ui, sans-serif",
      textBaseline: "middle",
      textAlign: "left",
      lineWidth: 1,
    });
    return prepared ? { ctx: prepared.ctx, width: prepared.width, height: prepared.height } : null;
  }

  // Nice axis domain, identical to quality-decomposition's domain().
  function niceDomain(min, max, divisions = 3.5) {
    if (max === min) max += 0.001;
    const ideal = (max - min) / divisions;
    const magnitude = 10 ** Math.floor(Math.log10(ideal));
    const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate >= ideal / magnitude) * magnitude;
    const lower = Math.floor(min / step + 1e-8) * step;
    const upper = Math.ceil(max / step - 1e-8) * step;
    const ticks = Array.from({ length: Math.round((upper - lower) / step) + 1 }, (_, i) => lower + step * i);
    return { lower, upper, ticks, decimals: step < .001 ? 3 : step < .005 ? 2 : 1 };
  }

  // Tick values from a candidate step list, as in classroom-cooling.
  function ticksForRange(low, high, steps = [1, 2, 3, 4, 5, 10, 15, 20, 30], divisions = 5) {
    const idealStep = (high - low) / divisions;
    const step = steps.find((value) => value >= idealStep) ?? Math.ceil(idealStep);
    const first = Math.floor(low / step);
    const last = Math.ceil(high / step);
    return Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
  }

  function observeResize(onResize) {
    return new ResizeObserver((entries) => {
      for (const { target } of entries) onResize(target);
    });
  }

  // Client-width canvas with explicit CSS height, as in global-batch-scheduling.
  function fitCanvas(canvas, height) {
    const width = canvas.clientWidth;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.style.height = height + "px";
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.font = "11px system-ui, sans-serif";
    return { width, height, ctx };
  }

  function clearCanvas(canvas) {
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return ctx;
  }

  function drawAxes(ctx, {
    left,
    right,
    top,
    bottom,
    xTicks = [],
    yTicks = [],
    xScale = null,
    yScale = null,
    formatX = String,
    formatY = String,
    gridColor = "#dce8e2",
    axisColor = "#9db0a8",
    textColor = "#4c635d",
    font = "11px system-ui, sans-serif",
    tickSize = 4,
  } = {}) {
    ctx.save();
    ctx.font = font;
    ctx.lineWidth = 1;
    if (yScale && yTicks.length) {
      ctx.strokeStyle = gridColor;
      ctx.fillStyle = textColor;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const tick of yTicks) {
        const y = yScale(tick);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
        ctx.fillText(formatY(tick), left - 6, y);
      }
    }
    ctx.strokeStyle = axisColor;
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(left, bottom);
    ctx.lineTo(right, bottom);
    ctx.stroke();
    if (xScale && xTicks.length) {
      ctx.fillStyle = textColor;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const tick of xTicks) {
        const x = xScale(tick);
        ctx.beginPath();
        ctx.moveTo(x, bottom);
        ctx.lineTo(x, bottom + tickSize);
        ctx.stroke();
        ctx.fillText(formatX(tick), x, bottom + tickSize + 2);
      }
    }
    ctx.restore();
  }

  const api = {
    setupCanvas, prepareCanvas, surface, clearCanvas, niceDomain, ticksForRange,
    observeResize, fitCanvas, drawAxes,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoChart = api;
})();
