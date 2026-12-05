(() => {
  "use strict";

  const paint = {
    ink: "#1a2b3d", soft: "#496176", grid: "#e1e9f0", work: "#dcefeb",
    batch: "#118474", current: "#526d93", service: "#32698f", danger: "#aa343e", conflict: "rgba(227, 162, 66, .28)",
  };
  const labelFormats = new Map();

  function timeLabel(time, zone, date = false) {
    const key = zone + String(date);
    if (!labelFormats.has(key)) labelFormats.set(key, new Intl.DateTimeFormat("ja-JP", {
      timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      ...(date ? { month: "numeric", day: "numeric" } : {}),
    }));
    return labelFormats.get(key).format(time);
  }

  function offsetLabel(time, zone) {
    const minutes = Math.round((BatchTime.localStamp(time, zone) - time) / 60000);
    const magnitude = Math.abs(minutes), pad = (value) => String(value).padStart(2, "0");
    return "UTC" + (minutes < 0 ? "−" : "+") + pad(Math.floor(magnitude / 60)) + ":" + pad(magnitude % 60);
  }

  function canvasContext(canvas, height) {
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

  function columnGrid(ctx, from, to, zone, margin, width, height, count = 8) {
    for (let index = 0; index <= count; index++) {
      const x = margin + (width - margin - 18) * index / count;
      ctx.fillStyle = paint.grid;
      ctx.fillRect(x, 28, 1, height - 36);
      ctx.fillStyle = paint.soft;
      ctx.textAlign = index === count ? "right" : index === 0 ? "left" : "center";
      ctx.fillText(timeLabel(from + (to - from) * index / count, zone), x, 17);
    }
    ctx.textAlign = "left";
  }

  function resourceMarkers(resources, from, to) {
    const output = [];
    for (const resource of Object.values(resources)) {
      for (const point of resource.hotspots) {
        if (point.from < to && point.to > from) output.push([point.from, point.to]);
      }
      for (const check of resource.checks) {
        if (check.kind !== "capacity" && check.excess > 1e-8 && from <= check.at && check.at < to) output.push([check.at, check.at + 1000]);
      }
    }
    return output;
  }

  function gantt(canvas, { groups, plans, from, to, zone, selectedSite, moment }) {
    const compact = canvas.clientWidth < 680;
    const top = compact ? 29 : 51, rowHeight = compact ? 56 : 29, groupHeight = 23;
    const sites = groups.flatMap((group) => group.sites);
    const { ctx, width, height } = canvasContext(canvas, top + groupHeight * groups.length + rowHeight * sites.length + 6);
    const left = compact ? 43 : 210, right = width - 14, gap = 16;
    const span = compact ? right - left : (right - left - gap) / 2;
    const positions = compact ? [left, left] : [left, left + span + gap];
    const x = (time, side) => positions[side] + span * (Math.max(from, Math.min(to, time)) - from) / (to - from);
    const displayZone = zone === "Asia/Tokyo" ? zone : "UTC";
    const rowIndex = new Map();
    const label = (at, y, value, color = paint.ink, maxWidth = width - at - 4) => {
      ctx.fillStyle = color;
      if (maxWidth > 0) ctx.fillText(value, at, y, maxWidth);
    };
    const bandY = (y, side) => y + (compact ? 23 + 15 * side : 7);
    let y = top;
    for (const group of groups) {
      ctx.fillStyle = "#e7eef5";
      ctx.fillRect(0, y, width, groupHeight);
      ctx.font = "bold 11px system-ui, sans-serif";
      label(9, y + 15, group.label + "　" + group.sites.length + "拠点");
      y += groupHeight;
      for (const [index, site] of group.sites.entries()) {
        rowIndex.set(site.id, y);
        ctx.fillStyle = site.id === selectedSite ? "#eaf5f2" : index % 2 ? "#f8fafd" : "#fff";
        ctx.fillRect(0, y, width, rowHeight);
        ctx.fillStyle = paint.grid;
        ctx.fillRect(0, y + rowHeight - 1, width, 1);
        ctx.font = "bold 11px system-ui, sans-serif";
        const nameWidth = compact ? Math.min(119, width / 2) : left - 12;
        label(9, y + (compact ? 16 : 12), site.name, paint.ink, nameWidth);
        const first = offsetLabel(from, site.timeZone), last = offsetLabel(to - 1, site.timeZone);
        const offset = first === last ? first : first + " → " + last;
        const local = zone === "local" ? "  " + timeLabel(moment ?? from, site.timeZone, true) : "";
        ctx.font = "10px system-ui, sans-serif";
        const country = site.country ? site.country + " · " : "";
        label(compact ? 9 + nameWidth : 9, y + (compact ? 16 : 24), country + offset + local,
          paint.soft, compact ? width - nameWidth - 15 : left - 12);
        if (compact) {
          label(9, bandY(y, 0) + 9, "現行", paint.current, 33);
          label(9, bandY(y, 1) + 9, "調整後", paint.batch, 33);
        }
        for (const [begin, end] of site.business) {
          if (begin >= to || end <= from) continue;
          for (const side of [0, 1]) {
            const at = x(begin, side), size = x(end, side) - at;
            ctx.fillStyle = paint.work;
            ctx.fillRect(at, bandY(y, side) - 2, size, compact ? 14 : 19);
          }
        }
        y += rowHeight;
      }
    }

    const ticks = compact ? 4 : 6;
    ctx.font = "11px system-ui, sans-serif";
    for (const side of compact ? [0] : [0, 1]) {
      ctx.textAlign = "left";
      if (!compact) {
        label(positions[side], 16, side === 0 ? "Before  現行計画" : "After  時差を考慮した計画", side === 0 ? paint.current : paint.batch);
      }
      for (let index = 0; index <= ticks; index++) {
        const time = from + (to - from) * index / ticks, at = x(time, side);
        ctx.textAlign = index === 0 ? "left" : index === ticks ? "right" : "center";
        label(at, top - 6, timeLabel(time, displayZone), paint.soft, span);
        ctx.fillStyle = time % 86400000 === 0 ? "#9eafbf" : "#dbe4ec";
        ctx.fillRect(Math.round(at), top, 1, height - top - 4);
      }
    }
    ctx.textAlign = "left";
    if (!compact) label(9, top - 6, "拠点 / UTCオフセット", paint.soft, left - 12);

    for (const [side, plan] of plans.entries()) {
      const markers = resourceMarkers(plan.resources, from, to);
      ctx.fillStyle = paint.conflict;
      for (const [begin, end] of markers) {
        const at = x(begin, side), size = Math.max(2, x(end, side) - at);
        if (compact) {
          for (const y of rowIndex.values()) ctx.fillRect(at, bandY(y, side) - 2, size, 14);
        } else ctx.fillRect(at, top, size, height - top - 4);
      }
      const visible = new Map();
      for (const run of plan.schedule.occurrences) {
        const row = rowIndex.get(run.siteId);
        if (row === undefined) continue;
        const bar = bandY(row, side) + 1;
        for (const activity of run.attempts) {
          const begin = Date.parse(activity.start), end = Date.parse(activity.end);
          if (end <= from || begin >= to) continue;
          ctx.fillStyle = run.meetsDeadline && run.meetsFreshness && activity.status === "completed" ?
            (side === 0 ? paint.current : paint.batch) : paint.danger;
          const left = x(begin, side), right = x(end, side);
          ctx.fillRect(left, bar, Math.max(1.4, right - left), compact ? 9 : 13);
          visible.set(run.index, { y: bar + 5, left, right, parents: run.predecessorIndices });
        }
        const release = Date.parse(run.releaseUtc);
        if (!run.attempts.length && !run.meetsDeadline && release >= from && release < to) {
          ctx.fillStyle = paint.danger;
          ctx.fillRect(x(release, side) - 1, bar, 3, 9);
        }
      }
      ctx.strokeStyle = "rgba(26, 43, 61, .55)";
      ctx.beginPath();
      for (const point of visible.values()) {
        for (const parent of point.parents) {
          const dependency = visible.get(parent);
          if (!dependency || dependency.right > point.left) continue;
          const bend = (point.left + dependency.right) / 2;
          ctx.moveTo(dependency.right, dependency.y);
          ctx.lineTo(bend, dependency.y);
          ctx.lineTo(bend, point.y);
          ctx.lineTo(point.left, point.y);
        }
      }
      ctx.stroke();
    }

    if (moment !== null && moment >= from && moment < to) {
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#243b55";
      for (const side of compact ? [0] : [0, 1]) {
        const at = x(moment, side);
        ctx.beginPath();
        ctx.moveTo(at, top);
        ctx.lineTo(at, height - 4);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    return (x, y) => {
      const site = sites.find(({ id }) => rowIndex.get(id) <= y && y < rowIndex.get(id) + rowHeight);
      const pane = positions.find((left) => left <= x && x <= left + span);
      const time = pane === undefined ? null : Math.min(to - 1, Math.round(from + (to - from) * (x - pane) / span));
      return { siteId: site?.id, time };
    };
  }

  function load(canvas, metric) {
    const { from, to, service, batch, points, limit, reference, unit } = metric;
    const { ctx, width, height } = canvasContext(canvas, 236);
    const left = 52, bottom = height - 25;
    const peak = points.reduce((max, row) => Math.max(max, row[2]), Math.max(reference ?? 0, limit ?? 0, 0.01));
    const x = (time) => left + (width - left - 18) * (time - from) / (to - from);
    const scale = (amount) => bottom - (bottom - 33) * amount / (peak * 1.1);
    columnGrid(ctx, from, to, "UTC", left, width, height);
    ctx.fillStyle = paint.soft;
    ctx.fillText(unit, 7, 17);
    for (let index = 0; index <= 4; index++) {
      const value = peak * index / 4;
      const y = scale(value);
      ctx.fillStyle = paint.grid;
      ctx.fillRect(left, y, width - left - 18, 1);
      ctx.fillStyle = paint.soft;
      ctx.fillText(value.toLocaleString("ja-JP", { maximumFractionDigits: 1 }), 7, y + 4);
    }
    function stairs(series, color, lower) {
      ctx.fillStyle = color;
      for (let index = 0; index < series.length; index++) {
        const [start, end, value] = series[index];
        const min = lower?.[index][2] ?? 0;
        ctx.fillRect(x(start), scale(value), x(end) - x(start), scale(min) - scale(value));
      }
    }
    if (service) {
      stairs(points, paint.batch, service);
      stairs(service, paint.service);
    } else stairs(points, paint.batch);
    for (const [value, color] of [[reference, "#9b4c56"], [limit, "#915515"]]) {
      if (value == null) continue;
      ctx.strokeStyle = color;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(left, scale(value));
      ctx.lineTo(width - 18, scale(value));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (batch) canvas.setAttribute("aria-label", "UTC時系列。ServiceとBatchの" + unit + "を積み上げ表示");
    else canvas.setAttribute("aria-label", "UTC時系列。共有資源の " + unit);
  }

  globalThis.BatchCharts = { gantt, load, timeLabel, offsetLabel };
})();
