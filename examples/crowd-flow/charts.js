const crowdCharts = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const fundamental = local ? require("./fundamental.js") : crowdFundamental;

  const fontFamily = 'system-ui, -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic", sans-serif';

  const POLICY_COLORS = {
    free: "#7a8580",
    route: "#3d7a99",
    stagger: "#b57233",
    adaptive: "#6c5299",
    transit: "#2d8a68",
    composite: "#174c3e",
  };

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

  function drawCompletionChart(canvas, comparison, currentMinute, activePolicyId) {
    const { ctx, w, h } = setupCanvas(canvas, 440, 210);
    const pad = { left: 46, right: 16, top: 18, bottom: 32 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const total = Math.max(1, comparison.byId.free.metrics.totalPeople);
    const maxMin = Math.max(90, ...comparison.policies.map((p) => p.timeSeries.minutes[p.timeSeries.minutes.length - 1] || 120));

    const xOf = (m) => pad.left + (m / maxMin) * plotW;
    const yOf = (cnt) => pad.top + plotH - (cnt / total) * plotH;

    // Gridlines
    ctx.strokeStyle = "#e3ebe5";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#51665e";
    ctx.font = `500 10.5px ${fontFamily}`;
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const y = yOf(total * frac);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(`${Math.round(frac * 100)}%`, pad.left - 6, y);
    }

    // 95% reference line
    const y95 = yOf(total * 0.95);
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "#b0beb5";
    ctx.beginPath();
    ctx.moveTo(pad.left, y95);
    ctx.lineTo(w - pad.right, y95);
    ctx.stroke();
    ctx.restore();

    // X-axis ticks
    const stepM = maxMin > 160 ? 40 : 30;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let m = 0; m <= maxMin; m += stepM) {
      const x = xOf(m);
      ctx.fillText(`${m}分`, x, pad.top + plotH + 6);
    }

    // Policy curves
    for (const p of comparison.policies) {
      const isActive = p.policyId === activePolicyId;
      ctx.save();
      ctx.strokeStyle = POLICY_COLORS[p.policyId] || "#205e50";
      ctx.lineWidth = isActive ? 2.8 : 1.5;
      ctx.globalAlpha = isActive ? 1 : 0.65;
      ctx.beginPath();
      const mins = p.timeSeries.minutes;
      const comps = p.timeSeries.completed;
      for (let i = 0; i < mins.length; i += 1) {
        const x = xOf(mins[i]);
        const y = yOf(comps[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      if (mins[mins.length - 1] < maxMin) {
        ctx.lineTo(xOf(maxMin), yOf(comps[comps.length - 1]));
      }
      ctx.stroke();
      ctx.restore();
    }

    // Current time cursor
    const cx = xOf(Math.min(maxMin, currentMinute));
    ctx.save();
    ctx.strokeStyle = "#963c56";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, pad.top);
    ctx.lineTo(cx, pad.top + plotH);
    ctx.stroke();
    ctx.restore();

    ctx.restore();
  }

  function drawFundamentalChart(canvas, params, activeFrame, graph, highThreshold) {
    const { ctx, w, h } = setupCanvas(canvas, 440, 210);
    const pad = { left: 46, right: 42, top: 18, bottom: 32 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const diagram = fundamental.sampleDiagram(params, 72);
    const rhoMax = diagram.params.rhoMax;
    const qAxisMax = Math.max(1.6, diagram.qMax * 1.2);
    const vAxisMax = Math.max(1.8, diagram.params.v0 * 1.15);

    const xOf = (rho) => pad.left + (rho / rhoMax) * plotW;
    const yOfQ = (q) => pad.top + plotH - (q / qAxisMax) * plotH;
    const yOfV = (v) => pad.top + plotH - (v / vAxisMax) * plotH;

    // Shaded model high-density zone
    if (highThreshold < rhoMax) {
      ctx.fillStyle = "rgba(184, 59, 68, 0.08)";
      ctx.fillRect(xOf(highThreshold), pad.top, xOf(rhoMax) - xOf(highThreshold), plotH);
    }

    // Grid
    ctx.strokeStyle = "#e3ebe5";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#51665e";
    ctx.font = `500 10px ${fontFamily}`;
    for (let q = 0; q <= 1.51; q += 0.5) {
      const y = yOfQ(q);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(q.toFixed(1), pad.left - 5, y);
    }

    // Right axis ticks (speed)
    ctx.textAlign = "left";
    for (let v = 0; v <= 1.51; v += 0.5) {
      const y = yOfV(v);
      ctx.fillText(`${v.toFixed(1)}m/s`, w - pad.right + 4, y);
    }

    // X ticks (density)
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let r = 0; r <= Math.floor(rhoMax); r += 1) {
      ctx.fillText(`${r}`, xOf(r), pad.top + plotH + 6);
    }
    ctx.fillText("歩行者密度 (人/m²)", pad.left + plotW / 2, pad.top + plotH + 18);

    // Critical density marker
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "#8ca198";
    ctx.beginPath();
    ctx.moveTo(xOf(diagram.rhoC), pad.top);
    ctx.lineTo(xOf(diagram.rhoC), pad.top + plotH);
    ctx.stroke();
    ctx.fillStyle = "#48655a";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`臨界 ${diagram.rhoC.toFixed(2)}`, xOf(diagram.rhoC) + 4, pad.top + 2);
    ctx.restore();

    // Speed v(rho) dashed curve
    ctx.save();
    ctx.strokeStyle = "#4c7a96";
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    diagram.points.forEach((pt, idx) => {
      const x = xOf(pt.rho);
      const y = yOfV(pt.v);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    // Flow q(rho) solid curve
    ctx.save();
    ctx.strokeStyle = "#174c3e";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    diagram.points.forEach((pt, idx) => {
      const x = xOf(pt.rho);
      const y = yOfQ(pt.q);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    // Live operating dots from current frame's links
    if (activeFrame && graph) {
      for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
        const link = graph.links[lIdx];
        if (link.closed) continue;
        const rhos = activeFrame.cellDensity[lIdx];
        const flows = activeFrame.cellFlow[lIdx];
        if (!rhos || !flows) continue;
        let maxR = 0;
        let avgF = 0;
        for (let c = 0; c < rhos.length; c += 1) {
          if (rhos[c] > maxR) maxR = rhos[c];
          avgF += flows[c];
        }
        avgF /= Math.max(1, rhos.length);
        if (maxR < 0.03) continue;
        ctx.fillStyle = fundamental.densityColor(maxR, rhoMax);
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(xOf(Math.min(rhoMax, maxR)), yOfQ(Math.min(qAxisMax, avgF)), 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  function drawParetoChart(canvas, comparison, activePolicyId) {
    const { ctx, w, h } = setupCanvas(canvas, 440, 210);
    const pad = { left: 46, right: 18, top: 18, bottom: 34 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const allPts = [
      ...comparison.paretoCandidates.map((c) => ({ x: c.meanMin, y: c.maxDensity, isPareto: c.isPareto })),
      ...comparison.policies.map((p) => ({ x: p.metrics.meanMin, y: p.metrics.maxDensity })),
    ];
    const minX = Math.max(0, Math.floor((Math.min(...allPts.map((p) => p.x)) - 4) / 5) * 5);
    const maxX = Math.ceil((Math.max(...allPts.map((p) => p.x)) + 4) / 5) * 5;
    const minY = Math.max(0.5, Math.floor((Math.min(...allPts.map((p) => p.y)) - 0.3) * 2) / 2);
    const maxY = Math.ceil((Math.max(...allPts.map((p) => p.y)) + 0.3) * 2) / 2;

    const xOf = (x) => pad.left + ((x - minX) / Math.max(1, maxX - minX)) * plotW;
    const yOf = (y) => pad.top + plotH - ((y - minY) / Math.max(0.5, maxY - minY)) * plotH;

    // Grid
    ctx.strokeStyle = "#e3ebe5";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#51665e";
    ctx.font = `500 10px ${fontFamily}`;
    for (let i = 0; i <= 4; i += 1) {
      const valY = minY + ((maxY - minY) * i) / 4;
      const y = yOf(valY);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(valY.toFixed(1), pad.left - 5, y);
    }

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = 0; i <= 4; i += 1) {
      const valX = minX + ((maxX - minX) * i) / 4;
      ctx.fillText(`${Math.round(valX)}分`, xOf(valX), pad.top + plotH + 6);
    }
    ctx.fillText("平均帰宅時間（左下が理想）", pad.left + plotW / 2, pad.top + plotH + 19);

    // Search cloud
    for (const c of comparison.paretoCandidates) {
      ctx.fillStyle = c.isPareto ? "rgba(32, 94, 80, 0.36)" : "rgba(120, 140, 130, 0.18)";
      ctx.beginPath();
      ctx.arc(xOf(c.meanMin), yOf(c.maxDensity), c.isPareto ? 3.8 : 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Pareto frontier curve (2D projection of non-dominated candidates)
    const front = comparison.paretoCandidates
      .filter((c) => c.isPareto)
      .sort((a, b) => a.meanMin - b.meanMin);
    if (front.length >= 2) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#205e5088";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      front.forEach((pt, idx) => {
        const x = xOf(pt.meanMin);
        const y = yOf(pt.maxDensity);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }

    // Named 6 policies
    const shortNames = { free: "自由", route: "分散", stagger: "時差", adaptive: "連動", transit: "増強", composite: "複合" };
    for (const p of comparison.policies) {
      const x = xOf(p.metrics.meanMin);
      const y = yOf(p.metrics.maxDensity);
      const isActive = p.policyId === activePolicyId;
      ctx.save();
      ctx.fillStyle = POLICY_COLORS[p.policyId] || "#205e50";
      ctx.strokeStyle = isActive ? "#1d342e" : "#ffffff";
      ctx.lineWidth = isActive ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.arc(x, y, isActive ? 6.5 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#1d342e";
      ctx.font = `${isActive ? "750" : "650"} 10.5px ${fontFamily}`;
      ctx.textAlign = x > w - 65 ? "right" : "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(shortNames[p.policyId], x + (x > w - 65 ? -7 : 7), y - 3);
      ctx.restore();
    }

    ctx.restore();
  }

  return {
    POLICY_COLORS,
    drawCompletionChart,
    drawFundamentalChart,
    drawParetoChart,
  };
})();

if (typeof module === "object" && module.exports) module.exports = crowdCharts;
