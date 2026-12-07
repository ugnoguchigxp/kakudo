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

  // Client-size canvas preparation, identical to group-testing's surface.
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

  const api = { setupCanvas, surface, clearCanvas, niceDomain, ticksForRange, observeResize, fitCanvas };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoChart = api;
})();
