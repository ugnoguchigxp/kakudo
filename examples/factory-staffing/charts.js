(() => {
  "use strict";

  const chartLib = typeof module === "object" && module.exports
    ? require("../shared/chart.js")
    : globalThis.KakudoChart;

  function drawForecastChart(canvas, validationRows, shiftFilter, optimalDetails, lineCount = 1) {
    if (!canvas || !canvas.clientWidth) return;
    const height = canvas.clientWidth < 520 ? 250 : 290;
    const { width, ctx } = chartLib.fitCanvas(canvas, height);

    const indices = [];
    for (let i = 0; i < validationRows.length; i++) {
      if (shiftFilter === "all" || validationRows[i].shift === shiftFilter) indices.push(i);
    }
    if (indices.length === 0) return;

    const L = Math.max(1, lineCount);
    const resScale = L <= 1 ? 1 : Math.sqrt(L * (1 + (L - 1) * 0.35));
    const rows = indices.map((i) => validationRows[i]);
    const optRows = indices.map((i) => optimalDetails[i]);
    const scaledP10 = rows.map((r) => Math.max(8 * L, L * r.regMean + (r.predP10 - r.regMean) * resScale));
    const scaledP50 = rows.map((r) => Math.max(10 * L, L * r.regMean + (r.predP50 - r.regMean) * resScale));
    const scaledP90 = rows.map((r) => Math.max(10 * L, L * r.regMean + (r.predP90 - r.regMean) * resScale));

    const minRaw = Math.min(...scaledP10, ...optRows.map((d) => Math.min(d.demand, d.regularCap)));
    const maxRaw = Math.max(...scaledP90, ...optRows.map((d) => Math.max(d.demand, d.withReserveCap)));
    const domain = chartLib.niceDomain(Math.max(0, minRaw * 0.85), maxRaw * 1.08, 4);

    const pad = { top: 28, right: 16, bottom: 38, left: 50 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);
    const xAt = (idx) => pad.left + (rows.length === 1 ? plotW / 2 : (idx / (rows.length - 1)) * plotW);
    const yAt = (val) => pad.top + ((domain.upper - val) / (domain.upper - domain.lower)) * plotH;

    // Grid & Y ticks
    ctx.strokeStyle = "#e3ece7";
    ctx.fillStyle = "#4c635d";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (const tick of domain.ticks) {
      const y = yAt(tick);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillText(Math.round(tick) + "h", pad.left - 6, y);
    }

    // X ticks
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const tickCount = width < 480 ? 4 : 6;
    const step = Math.max(1, Math.floor((rows.length - 1) / tickCount));
    for (let i = 0; i < rows.length; i += step) {
      const x = xAt(i);
      const label = rows[i].date.slice(5);
      ctx.fillText(label, x, pad.top + plotH + 8);
    }

    // P10-P90 uncertainty band
    ctx.fillStyle = "rgba(23, 94, 75, 0.14)";
    ctx.beginPath();
    for (let i = 0; i < rows.length; i++) {
      const x = xAt(i);
      const y = yAt(scaledP90[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      ctx.lineTo(xAt(i), yAt(scaledP10[i]));
    }
    ctx.closePath();
    ctx.fill();

    // Planned regular + reserve capacity stepped line
    ctx.strokeStyle = "#1d6fa5";
    ctx.lineWidth = 1.6;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    for (let i = 0; i < optRows.length; i++) {
      const x = xAt(i);
      const y = yAt(optRows[i].withReserveCap);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // P50 forecast line
    ctx.strokeStyle = "#175e4b";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    for (let i = 0; i < rows.length; i++) {
      const x = xAt(i);
      const y = yAt(scaledP50[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Actual required hours solid line
    ctx.strokeStyle = "#192e2a";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < optRows.length; i++) {
      const x = xAt(i);
      const y = yAt(optRows[i].demand);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Mark stopped shifts (if any under optimal plan)
    ctx.fillStyle = "#b83324";
    for (let i = 0; i < optRows.length; i++) {
      if (optRows[i].stopped) {
        ctx.beginPath();
        ctx.arc(xAt(i), yAt(optRows[i].demand), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Legend
    const legend = [
      { label: "実績必要人時", color: "#192e2a", kind: "line" },
      { label: "予測P50", color: "#175e4b", kind: "dash" },
      { label: "予測P10–P90帯", color: "rgba(23, 94, 75, 0.28)", kind: "box" },
      { label: "通常＋予備能力", color: "#1d6fa5", kind: "dash" },
    ];
    let lx = pad.left;
    const ly = 11;
    ctx.font = "11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const item of legend) {
      if (lx + 92 > width) break;
      if (item.kind === "box") {
        ctx.fillStyle = item.color;
        ctx.fillRect(lx, ly - 5, 12, 10);
      } else {
        ctx.strokeStyle = item.color;
        ctx.lineWidth = 2;
        if (item.kind === "dash") ctx.setLineDash([4, 2]);
        ctx.beginPath();
        ctx.moveTo(lx, ly);
        ctx.lineTo(lx + 14, ly);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = "#192e2a";
      ctx.fillText(item.label, lx + 18, ly);
      lx += ctx.measureText(item.label).width + 28;
    }
  }

  function drawPolicyCostChart(canvas, policyResults) {
    if (!canvas || !canvas.clientWidth) return;
    const height = canvas.clientWidth < 520 ? 240 : 265;
    const { width, ctx } = chartLib.fitCanvas(canvas, height);

    const maxCost = Math.max(...policyResults.map((p) => p.totalCost), 1);
    const domain = chartLib.niceDomain(0, maxCost * 1.14 / 10000, 4); // in 万円
    const pad = { top: 30, right: 16, bottom: 48, left: 58 };
    const plotW = Math.max(40, width - pad.left - pad.right);
    const plotH = Math.max(40, height - pad.top - pad.bottom);
    const yAt = (manYen) => pad.top + ((domain.upper - manYen) / (domain.upper - domain.lower)) * plotH;

    // Y grid
    ctx.strokeStyle = "#e3ece7";
    ctx.fillStyle = "#4c635d";
    ctx.font = "11px system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const tick of domain.ticks) {
      const y = yAt(tick);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillText(Math.round(tick).toLocaleString("ja-JP") + "万", pad.left - 6, y);
    }

    const segments = [
      { key: "regularCost", label: "通常人件費", color: "#2d6a5c" },
      { key: "reserveNetCost", label: "予備純コスト", color: "#3b82a6" },
      { key: "overtimeCost", label: "残業費", color: "#d9822b" },
      { key: "stopPenaltyCost", label: "停止損失", color: "#c23b2b" },
    ];
    const shortLabels = {
      legacy_baseline: "現行慣行",
      point_forecast_only: "点予測のみ",
      fixed_overstaff: "固定増員",
      optimal_with_reserve: "最適+予備",
    };

    const slotW = plotW / policyResults.length;
    const barW = Math.min(54, slotW * 0.56);

    policyResults.forEach((policy, idx) => {
      const cx = pad.left + slotW * (idx + 0.5);
      const x = cx - barW / 2;
      let accMan = 0;

      for (const seg of segments) {
        const valMan = policy[seg.key] / 10000;
        if (valMan <= 0) continue;
        const yBottom = yAt(accMan);
        const yTop = yAt(accMan + valMan);
        ctx.fillStyle = seg.color;
        ctx.fillRect(x, yTop, barW, Math.max(1, yBottom - yTop));
        accMan += valMan;
      }

      if (policy.id === "optimal_with_reserve") {
        ctx.strokeStyle = "#124739";
        ctx.lineWidth = 2;
        ctx.strokeRect(x - 1, yAt(accMan) - 1, barW + 2, yAt(0) - yAt(accMan) + 2);
      }

      ctx.fillStyle = "#192e2a";
      ctx.font = "bold 11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(Math.round(accMan).toLocaleString("ja-JP") + "万", cx, yAt(accMan) - 3);

      ctx.font = "11px system-ui, sans-serif";
      ctx.textBaseline = "top";
      ctx.fillText(shortLabels[policy.id] ?? policy.label, cx, pad.top + plotH + 8);
      ctx.fillStyle = policy.lineStopShifts > 0 ? "#a32e21" : "#175e4b";
      ctx.fillText(`停止 ${policy.lineStopShifts}回`, cx, pad.top + plotH + 23);
    });

    // Legend
    let lx = pad.left;
    const ly = 11;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = "11px system-ui, sans-serif";
    for (const seg of segments) {
      if (lx + 75 > width) break;
      ctx.fillStyle = seg.color;
      ctx.fillRect(lx, ly - 5, 10, 10);
      ctx.fillStyle = "#192e2a";
      ctx.fillText(seg.label, lx + 14, ly);
      lx += ctx.measureText(seg.label).width + 24;
    }
  }

  const api = { drawForecastChart, drawPolicyCostChart };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.FactoryStaffingCharts = api;
})();
