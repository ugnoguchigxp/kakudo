"use strict";
// Canvas描画：推移・ヒートマップ・主効果。6次元を無理に3次元化せず2因子断面のみ表示する。
(function () {
  function setupCanvas(cv) {
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, cv.width, cv.height);
    return ctx;
  }
  function drawProgress(cv, history) {
    const ctx = setupCanvas(cv);
    const W = cv.width, H = cv.height, pad = 44;
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = "#d6e2dc"; ctx.strokeRect(pad, 10, W - pad - 10, H - pad - 10);
    const scores = history.filter((h) => h.score !== null).map((h) => h.score);
    if (!scores.length) { ctx.fillStyle = "#4c635d"; ctx.fillText("実験を実行すると推移を表示します", pad + 8, 30); return; }
    let best = -Infinity; const pts = history.map((h, i) => { if (h.score !== null) best = Math.max(best, h.score); return [i + 1, best]; });
    const ymax = Math.max(80, ...scores) + 5, ymin = Math.min(30, ...scores) - 5;
    ctx.beginPath();
    pts.forEach(([x, y], i) => {
      const px = pad + (x / Math.max(1, history.length)) * (W - pad - 20), py = 10 + (1 - (y - ymin) / (ymax - ymin)) * (H - pad - 20);
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    });
    ctx.strokeStyle = "#175e4b"; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = "#192e2a"; ctx.font = "12px sans-serif";
    ctx.fillText(`最高 ${best.toFixed(1)}`, pad + 6, 24);
    ctx.fillText("実験回数 →", W - 110, H - 12);
  }
  function colorFor(t) { // 緑(良)→黄→赤(悪)。不確実性表示では呼び出し側で反転する
    const r = Math.round(210 - 130 * t), g = Math.round(80 + 120 * t), b = 60;
    return `rgb(${r},${g},${b})`;
  }
  function drawHeatmap(cv, grid, labels) {
    const ctx = setupCanvas(cv);
    const n = grid.length, m = grid[0].length;
    const cw = (cv.width - 90) / m, ch = (cv.height - 70) / n;
    let mn = Infinity, mx = -Infinity;
    grid.flat().forEach((v) => { mn = Math.min(mn, v); mx = Math.max(mx, v); });
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
      const t = mx > mn ? (grid[i][j] - mn) / (mx - mn) : 0.5;
      ctx.fillStyle = colorFor(t);
      ctx.fillRect(70 + j * cw, 20 + i * ch, cw - 1, ch - 1);
    }
    ctx.fillStyle = "#192e2a"; ctx.font = "12px sans-serif";
    ctx.fillText(labels.x, cv.width / 2 - 30, cv.height - 12);
    ctx.save(); ctx.translate(16, cv.height / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(labels.y, -30, 0); ctx.restore();
    ctx.fillText(`最小 ${mn.toFixed(1)} / 最大 ${mx.toFixed(1)}`, 70, cv.height - 28);
  }
  function drawMainEffects(el, factors, history) {
    el.innerHTML = "";
    factors.forEach((f, fi) => {
      const wrap = document.createElement("div"); wrap.className = "effect-row";
      const title = document.createElement("span"); title.textContent = `${f.label}（${f.unit}）`; wrap.appendChild(title);
      const means = f.levels.map((lv) => {
        const vals = history.filter((h) => h.score !== null && h.candidate.values[fi] === lv).map((h) => h.score);
        return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
      });
      const bar = document.createElement("span"); bar.className = "effect-bars";
      bar.textContent = means.map((v, i) => `${f.levels[i]}: ${v === null ? "未測定" : v.toFixed(1)}`).join(" / ");
      wrap.appendChild(bar); el.appendChild(wrap);
    });
  }
  const api = { drawProgress, drawHeatmap, drawMainEffects };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.expCharts = api;
})();
