(() => {
  "use strict";

  function ticks(maximum, count) {
    const scale = 10 ** Math.floor(Math.log10(maximum / count));
    const step = [1, 2, 2.5, 5, 10].map((value) => value * scale).find((value) => value >= maximum / count);
    if (!step || !Number.isFinite(step)) return [0, maximum];
    return Array.from({ length: Math.floor(maximum / step) + 1 }, (_, index) => index * step);
  }

  function draw(canvas, result, curve, format) {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const ink = "#2e4540";
    const rule = "#dce8e2";
    const green = "#175e4b";
    const amber = "#9c641f";
    const left = width < 430 ? 46 : 58;
    const right = width - 12;
    const top = 23;
    const bottom = height - 42;
    const padded = (value, factor) => Math.min(Number.MAX_VALUE, value * factor);
    const maxRps = padded(Math.max(result.arrivalRps, result.capacityRps), 1.08);
    const p95 = Number.isFinite(result.p95Ms) ? result.p95Ms : 0;
    const maxMs = Math.max(padded(result.targetMs, 1.55), padded(p95, 1.1), padded(result.unloadedP95Ms, 1.15));
    const x = (rps) => left + (right - left) * (rps / maxRps);
    const y = (ms) => bottom - (bottom - top) * Math.min(2, ms / maxMs);

    function line(x1, y1, x2, y2, color, dash = []) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const saturatedAt = x(result.capacityRps);
    ctx.fillStyle = "#f7f0e5";
    ctx.fillRect(saturatedAt, top, right - saturatedAt, bottom - top);
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillStyle = ink;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (const ms of ticks(maxMs, 5)) {
      const py = y(ms);
      line(left, py, right, py, rule);
      ctx.fillText(format(ms), left - 6, py, left - 8);
    }
    ctx.textAlign = "center";
    for (const rps of ticks(maxRps, width < 430 ? 4 : 7)) {
      const px = x(rps);
      line(px, top, px, bottom, rule);
      ctx.fillText(format(rps), px, bottom + 13, width < 430 ? 48 : 65);
    }
    line(left, top, left, bottom, ink);
    line(left, bottom, right, bottom, ink);
    ctx.fillText("負荷（件/秒）", (left + right) / 2, height - 8);
    ctx.textAlign = "left";
    ctx.fillText("p95（ms）", 0, 10);
    ctx.textAlign = "right";
    ctx.fillText("飽和", right, 10);
    line(saturatedAt, top, saturatedAt, bottom, ink, [3, 4]);
    line(left, y(result.targetMs), right, y(result.targetMs), amber, [6, 4]);

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, right - left, bottom - top);
    ctx.clip();
    ctx.strokeStyle = green;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    curve.forEach(({ rps, p95Ms }, index) => {
      if (index === 0) ctx.moveTo(x(rps), y(p95Ms));
      else ctx.lineTo(x(rps), y(p95Ms));
    });
    ctx.stroke();
    ctx.restore();

    function mark(rps, ms, fill) {
      const px = x(rps);
      const py = y(ms);
      line(px, py, px, bottom, green, [2, 4]);
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, 2 * Math.PI);
      ctx.fillStyle = fill;
      ctx.strokeStyle = green;
      ctx.lineWidth = 2;
      ctx.fill();
      ctx.stroke();
    }
    if (result.sloLimitRps !== null) mark(result.sloLimitRps, result.targetMs, "#fff");
    if (p95 > 0) mark(result.arrivalRps, p95, green);
    else line(x(result.arrivalRps), top, x(result.arrivalRps), bottom, amber, [5, 4]);
  }

  globalThis.drawSloChart = draw;
})();
