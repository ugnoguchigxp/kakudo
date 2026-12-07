const polymerCharts = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const schema = local ? require("./schema.js") : globalThis.polymerSchema;

  const FONT = 'system-ui, -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic", sans-serif';

  function setupCanvas(canvas, logicalW, logicalH) {
    if (!canvas) return null;
    const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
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

  function drawEmpty(ctx, w, h, msg) {
    ctx.fillStyle = "#5a6e67";
    ctx.font = `500 13px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(msg, w / 2, h / 2);
  }

  /**
   * 1. 材料フロー サンキーダイアグラム
   */
  function drawSankey(canvas, sankey) {
    const s = setupCanvas(canvas, 680, 310);
    if (!s) return;
    const { ctx, w, h } = s;

    if (!sankey || !sankey.links.length) {
      drawEmpty(ctx, w, h, "材料フローがありません");
      ctx.restore();
      return;
    }

    const cols = [[], [], [], [], []];
    const nodeMap = {};
    for (const n of sankey.nodes) {
      const copy = { ...n, inSum: 0, outSum: 0, val: 0 };
      nodeMap[n.id] = copy;
    }
    for (const l of sankey.links) {
      if (nodeMap[l.source]) nodeMap[l.source].outSum += l.value;
      if (nodeMap[l.target]) nodeMap[l.target].inSum += l.value;
    }
    for (const id of Object.keys(nodeMap)) {
      const n = nodeMap[id];
      n.val = Math.max(n.inSum, n.outSum);
      if (n.val > 1e-6) cols[n.col].push(n);
    }

    const padX = 24;
    const padY = 26;
    const nodeW = 16;
    const colGap = (w - padX * 2 - nodeW) / 4;
    const maxColTotal = Math.max(1, ...cols.map((c) => c.reduce((acc, n) => acc + n.val, 0)));
    const scaleY = (h - padY * 2 - 42) / maxColTotal;

    for (let c = 0; c < cols.length; c += 1) {
      let y = padY;
      const x = padX + c * colGap;
      for (const n of cols[c]) {
        const nh = Math.max(8, n.val * scaleY);
        n.x = x;
        n.y = y;
        n.h = nh;
        n.inCursor = y;
        n.outCursor = y;
        y += nh + 12;
      }
    }

    // リンク曲線
    for (const l of sankey.links) {
      const src = nodeMap[l.source];
      const dst = nodeMap[l.target];
      if (!src || !dst || src.val <= 0 || dst.val <= 0) continue;
      const lhSrc = (l.value / src.val) * src.h;
      const lhDst = (l.value / dst.val) * dst.h;
      const y0 = src.outCursor;
      const y1 = dst.inCursor;
      src.outCursor += lhSrc;
      dst.inCursor += lhDst;

      const x0 = src.x + nodeW;
      const x1 = dst.x;
      const cx = (x0 + x1) / 2;

      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.bezierCurveTo(cx, y0, cx, y1, x1, y1);
      ctx.lineTo(x1, y1 + lhDst);
      ctx.bezierCurveTo(cx, y1 + lhDst, cx, y0 + lhSrc, x0, y0 + lhSrc);
      ctx.closePath();
      ctx.fillStyle = src.color + "44";
      ctx.fill();
      ctx.strokeStyle = src.color + "88";
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }

    // ノード矩形とラベル
    ctx.font = `600 10.5px ${FONT}`;
    for (const col of cols) {
      for (const n of col) {
        ctx.fillStyle = n.color;
        ctx.fillRect(n.x, n.y, nodeW, n.h);
        ctx.fillStyle = "#192e2a";
        const alignRight = n.col >= 3;
        ctx.textAlign = alignRight ? "right" : "left";
        ctx.textBaseline = "middle";
        const tx = alignRight ? n.x - 5 : n.x + nodeW + 5;
        ctx.fillText(`${n.label} (${Math.round(n.val)}g)`, tx, n.y + n.h / 2);
      }
    }
    ctx.restore();
  }

  /**
   * 2. 重量内訳（製品・サポート・パージ・不良・再利用）積み上げ比較
   */
  function drawBreakdown(canvas, baseline, optimized) {
    const s = setupCanvas(canvas, 540, 260);
    if (!s) return;
    const { ctx, w, h } = s;

    const bars = [
      { label: "従来 (1個・受注順)", plan: baseline },
      { label: "最適化案", plan: optimized },
    ];
    const segs = [
      { key: "goodPartsG", label: "良品", color: "#1d7a52" },
      { key: "supportG", label: "サポート材", color: "#4e89a8" },
      { key: "purgeDischargedG", label: "排出パージ", color: "#d68c32" },
      { key: "towerBrimRaftG", label: "タワー/ブリム", color: "#8869ad" },
      { key: "defectPartsG", label: "不良品損失", color: "#c2444d" },
      { key: "equipmentResidueG", label: "機器残留", color: "#68726e" },
    ];

    const maxTotal = Math.max(1, ...bars.map((b) => b.plan.balance.grossProcessExtrudedG));
    const pad = { left: 140, right: 32, top: 24, bottom: 72 };
    const plotW = w - pad.left - pad.right;
    const barH = 38;

    bars.forEach((b, idx) => {
      const y = pad.top + idx * 66;
      ctx.fillStyle = "#192e2a";
      ctx.font = `650 12px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(b.label, pad.left - 12, y + barH / 2);

      let x = pad.left;
      for (const seg of segs) {
        const val = b.plan.balance[seg.key] || 0;
        const bw = (val / maxTotal) * plotW;
        if (bw > 0.5) {
          ctx.fillStyle = seg.color;
          ctx.fillRect(x, y, bw, barH);
          if (bw > 34) {
            ctx.fillStyle = "#ffffff";
            ctx.font = `600 10px ${FONT}`;
            ctx.textAlign = "center";
            ctx.fillText(`${Math.round(val)}g`, x + bw / 2, y + barH / 2);
          }
          x += bw;
        }
      }
      ctx.fillStyle = "#4c635d";
      ctx.font = `600 11px ${FONT}`;
      ctx.textAlign = "left";
      ctx.fillText(
        `工程合計 ${Math.round(b.plan.balance.grossProcessExtrudedG)}g (内部再生 ${Math.round(b.plan.balance.internalRecycledReusedG)}g)`,
        pad.left,
        y + barH + 14
      );
    });

    // 凡例
    let lx = 20;
    const ly = h - 30;
    ctx.font = `500 10.5px ${FONT}`;
    for (const seg of segs) {
      ctx.fillStyle = seg.color;
      ctx.fillRect(lx, ly - 5, 10, 10);
      ctx.fillStyle = "#192e2a";
      ctx.textAlign = "left";
      ctx.fillText(seg.label, lx + 14, ly);
      lx += 82;
    }
    ctx.restore();
  }

  /**
   * 3. 施策ごとの新品材料削減ウォーターフォール
   */
  function drawWaterfall(canvas, waterfall) {
    const s = setupCanvas(canvas, 540, 260);
    if (!s) return;
    const { ctx, w, h } = s;

    const pad = { left: 56, right: 20, top: 24, bottom: 58 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const maxV = Math.max(100, ...waterfall.map((d) => d.virginG));
    const stepW = plotW / Math.max(1, waterfall.length);

    ctx.strokeStyle = "#e2ebe6";
    for (let i = 0; i <= 4; i += 1) {
      const y = pad.top + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(`${Math.round(maxV * (1 - i / 4))}g`, pad.left - 6, y);
    }

    waterfall.forEach((d, idx) => {
      const bw = stepW * 0.56;
      const x = pad.left + idx * stepW + (stepW - bw) / 2;
      const bh = (d.virginG / maxV) * plotH;
      const y = pad.top + plotH - bh;
      ctx.fillStyle = idx === 0 ? "#6b7d77" : d.savingG > 0 ? "#1f7a53" : "#3a7ca5";
      ctx.fillRect(x, y, bw, bh);

      ctx.fillStyle = "#192e2a";
      ctx.font = `700 10.5px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText(`${Math.round(d.virginG)}g`, x + bw / 2, y - 3);
      if (idx > 0 && d.savingG !== 0) {
        ctx.fillStyle = d.savingG > 0 ? "#175e4b" : "#8b2635";
        ctx.font = `600 9.5px ${FONT}`;
        ctx.fillText(`${d.savingG > 0 ? "-" : "+"}${Math.abs(Math.round(d.savingG))}g`, x + bw / 2, y - 16);
      }

      ctx.fillStyle = "#364b45";
      ctx.font = `500 9.5px ${FONT}`;
      ctx.textBaseline = "top";
      const short = d.step.replace(/\s*\(.+\)/, "");
      ctx.fillText(short.slice(0, 8), x + bw / 2, pad.top + plotH + 8);
      if (short.length > 8) ctx.fillText(short.slice(8, 16), x + bw / 2, pad.top + plotH + 21);
    });
    ctx.restore();
  }

  /**
   * 4. 2D ビルドプレート配置図（簡易矩形表現）
   */
  function drawPlate2D(canvas, batchSize, maxPlateCapacity, jobColorHex = "#3895b8") {
    const s = setupCanvas(canvas, 280, 260);
    if (!s) return;
    const { ctx, w, h } = s;

    const plateSize = 200;
    const ox = (w - plateSize) / 2;
    const oy = 24;

    ctx.fillStyle = "#eff4f1";
    ctx.strokeStyle = "#5c756c";
    ctx.lineWidth = 2;
    ctx.fillRect(ox, oy, plateSize, plateSize);
    ctx.strokeRect(ox, oy, plateSize, plateSize);

    // 簡易格子線
    ctx.strokeStyle = "#dce6e0";
    ctx.lineWidth = 1;
    for (let i = 1; i < 5; i += 1) {
      const p = (plateSize * i) / 5;
      ctx.beginPath();
      ctx.moveTo(ox + p, oy);
      ctx.lineTo(ox + p, oy + plateSize);
      ctx.moveTo(ox, oy + p);
      ctx.lineTo(ox + plateSize, oy + p);
      ctx.stroke();
    }

    const cols = Math.max(1, Math.ceil(Math.sqrt(maxPlateCapacity)));
    const rows = Math.max(1, Math.ceil(maxPlateCapacity / cols));
    const cellW = (plateSize - 28) / cols;
    const cellH = (plateSize - 38) / rows;
    const count = Math.max(1, Math.min(batchSize, maxPlateCapacity));

    // パージタワー矩形（右上）
    ctx.fillStyle = "#d68c32";
    ctx.fillRect(ox + plateSize - 38, oy + 8, 30, 14);
    ctx.fillStyle = "#fff";
    ctx.font = `600 8px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("塔", ox + plateSize - 23, oy + 15);

    for (let i = 0; i < count; i += 1) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      const px = ox + 10 + c * cellW + 2;
      const py = oy + 28 + r * cellH + 2;
      const rw = Math.max(6, cellW - 5);
      const rh = Math.max(6, cellH - 5);
      ctx.fillStyle = jobColorHex;
      ctx.fillRect(px, py, rw, rh);
      ctx.strokeStyle = "#192e2a";
      ctx.lineWidth = 0.8;
      ctx.strokeRect(px, py, rw, rh);
    }

    ctx.fillStyle = "#192e2a";
    ctx.font = `650 11.5px ${FONT}`;
    ctx.textAlign = "center";
    ctx.fillText(`プレート配置: ${count} / 最大 ${maxPlateCapacity} 個`, w / 2, oy + plateSize + 18);
    ctx.restore();
  }

  /**
   * 5 & 6. バッチサイズ vs 材料消費量 / 造形失敗リスク
   */
  function drawBatchCurves(canvasMaterial, canvasRisk, batchCurve, activeBatchSize) {
    const pts = batchCurve?.points || [];
    if (!pts.length) return;

    // A: 材料消費量（決定論 + モンテカルロ期待値）
    const s1 = setupCanvas(canvasMaterial, 520, 260);
    if (s1) {
      const { ctx, w, h } = s1;
      const pad = { left: 58, right: 20, top: 24, bottom: 38 };
      const plotW = w - pad.left - pad.right;
      const plotH = h - pad.top - pad.bottom;
      const maxX = Math.max(2, pts[pts.length - 1].batchSize);
      const maxY = Math.max(
        100,
        ...pts.map((p) => Math.max(p.deterministic.totalResinG, p.expectedResinPerGoodPartG * p.deterministic.requiredGoodQty))
      );
      const xOf = (b) => pad.left + ((b - 1) / Math.max(1, maxX - 1)) * plotW;
      const yOf = (val) => pad.top + plotH - (val / maxY) * plotH;

      ctx.strokeStyle = "#e3ebe6";
      for (let i = 0; i <= 4; i += 1) {
        const y = pad.top + (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();
        ctx.fillStyle = "#4c635d";
        ctx.font = `500 10px ${FONT}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(`${Math.round(maxY * (1 - i / 4))}g`, pad.left - 6, y);
      }

      // 決定論ライン（破線）
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "#627b73";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const x = xOf(p.batchSize);
        const y = yOf(p.deterministic.totalResinG);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();

      // MC 期待樹脂量ライン（実線）
      ctx.strokeStyle = "#175e4b";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const x = xOf(p.batchSize);
        const y = yOf(p.expectedTotalResinG);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 選択バッチ垂直線
      const ax = xOf(Math.min(maxX, activeBatchSize));
      ctx.strokeStyle = "#c94943";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ax, pad.top);
      ctx.lineTo(ax, pad.top + plotH);
      ctx.stroke();

      // X軸ラベル
      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const b of [1, 5, 10, 15, 20].filter((v) => v <= maxX)) {
        ctx.fillText(`${b}個`, xOf(b), pad.top + plotH + 8);
      }

      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.fillText("実線: MC期待総樹脂 / 破線: 全成功理論値", w - pad.right, 12);
      ctx.restore();
    }

    // B: 失敗リスクと大規模失敗損失
    const s2 = setupCanvas(canvasRisk, 520, 260);
    if (s2) {
      const { ctx, w, h } = s2;
      const pad = { left: 54, right: 54, top: 24, bottom: 38 };
      const plotW = w - pad.left - pad.right;
      const plotH = h - pad.top - pad.bottom;
      const maxX = Math.max(2, pts[pts.length - 1].batchSize);
      const maxRisk = Math.max(0.15, ...pts.map((p) => p.nominalBatchFailureProb));
      const maxLoss = Math.max(50, ...pts.map((p) => p.catastrophicLossG));

      const xOf = (b) => pad.left + ((b - 1) / Math.max(1, maxX - 1)) * plotW;
      const yRisk = (r) => pad.top + plotH - (r / maxRisk) * plotH;
      const yLoss = (g) => pad.top + plotH - (g / maxLoss) * plotH;

      ctx.strokeStyle = "#e3ebe6";
      for (let i = 0; i <= 4; i += 1) {
        const y = pad.top + (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();
        ctx.fillStyle = "#a63a45";
        ctx.font = `500 10px ${FONT}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(`${Math.round(maxRisk * (1 - i / 4) * 100)}%`, pad.left - 6, y);

        ctx.fillStyle = "#2c6b8e";
        ctx.textAlign = "left";
        ctx.fillText(`${Math.round(maxLoss * (1 - i / 4))}g`, w - pad.right + 6, y);
      }

      // 失敗率ライン
      ctx.strokeStyle = "#c2444d";
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const x = xOf(p.batchSize);
        const y = yRisk(p.nominalBatchFailureProb);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 大規模単発損失ライン
      ctx.strokeStyle = "#2c6b8e";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      pts.forEach((p, idx) => {
        const x = xOf(p.batchSize);
        const y = yLoss(p.catastrophicLossG);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const b of [1, 5, 10, 15, 20].filter((v) => v <= maxX)) {
        ctx.fillText(`${b}個`, xOf(b), pad.top + plotH + 8);
      }

      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.fillText("赤: バッチ失敗確率 / 青: 単発失敗損失(g)", w - pad.right, 12);
      ctx.restore();
    }
  }

  /**
   * 7. 非対称 色・材質切替コスト ヒートマップ
   */
  function drawChangeoverHeatmap(canvas, matrices, activeStates) {
    const s = setupCanvas(canvas, 500, 320);
    if (!s) return;
    const { ctx, w, h } = s;

    const states = activeStates && activeStates.length ? activeStates : ["PLA:white", "PLA:red", "PLA:blue", "PLA:black", "PETG:white"];
    const n = states.length;
    const pad = { left: 96, top: 64, right: 16, bottom: 16 };
    const cellW = Math.min(62, (w - pad.left - pad.right) / n);
    const cellH = Math.min(40, (h - pad.top - pad.bottom) / n);

    let maxG = 1;
    for (const a of states) {
      for (const b of states) {
        const g = matrices.purgeG?.[a]?.[b] ?? 0;
        if (g > maxG) maxG = g;
      }
    }

    ctx.font = `600 10px ${FONT}`;
    for (let r = 0; r < n; r += 1) {
      const from = states[r];
      ctx.fillStyle = "#192e2a";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(schema.formatStateLabel(from), pad.left - 8, pad.top + r * cellH + cellH / 2);

      for (let c = 0; c < n; c += 1) {
        const to = states[c];
        if (r === 0) {
          ctx.save();
          ctx.translate(pad.left + c * cellW + cellW / 2, pad.top - 8);
          ctx.rotate(-0.45);
          ctx.textAlign = "left";
          ctx.fillStyle = "#192e2a";
          ctx.fillText(schema.formatStateLabel(to), 0, 0);
          ctx.restore();
        }
        const g = matrices.purgeG?.[from]?.[to] ?? 0;
        const ratio = g / maxG;
        const x = pad.left + c * cellW;
        const y = pad.top + r * cellH;
        const red = Math.round(240 - ratio * 65);
        const green = Math.round(247 - ratio * 155);
        const blue = Math.round(243 - ratio * 165);
        ctx.fillStyle = r === c ? "#eef3f0" : `rgb(${red},${green},${blue})`;
        ctx.fillRect(x, y, cellW - 2, cellH - 2);
        ctx.fillStyle = ratio > 0.55 ? "#ffffff" : "#192e2a";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${Math.round(g)}g`, x + (cellW - 2) / 2, y + (cellH - 2) / 2);
      }
    }
    ctx.restore();
  }

  /**
   * 9. スプール別樹脂在庫・割当バー
   */
  function drawSpools(canvas, spoolResult) {
    const s = setupCanvas(canvas, 540, 270);
    if (!s) return;
    const { ctx, w, h } = s;

    const spools = (spoolResult?.spoolsAfter || []).slice(0, 9);
    if (!spools.length) {
      drawEmpty(ctx, w, h, "スプール在庫なし");
      ctx.restore();
      return;
    }

    const pad = { left: 138, right: 26, top: 20, bottom: 26 };
    const plotW = w - pad.left - pad.right;
    const maxG = Math.max(500, ...spools.map((sp) => sp.initialG));
    const rowH = Math.min(24, (h - pad.top - pad.bottom) / spools.length);

    spools.forEach((sp, i) => {
      const y = pad.top + i * rowH;
      const usedG = Math.max(0, sp.initialG - sp.remainingG);
      const uw = (usedG / maxG) * plotW;
      const rw = (sp.remainingG / maxG) * plotW;
      const colorHex = schema.COLORS[sp.color]?.hex || "#7a8580";

      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(`${sp.id} ${sp.resin}/${schema.COLORS[sp.color]?.label || sp.color}`, pad.left - 8, y + (rowH - 6) / 2);

      // 使用済み
      ctx.fillStyle = "#175e4b";
      ctx.fillRect(pad.left, y + 2, uw, rowH - 8);
      // 残量
      ctx.fillStyle = sp.isDried === false ? "#d8b4b8" : colorHex;
      ctx.fillRect(pad.left + uw, y + 2, rw, rowH - 8);
      ctx.strokeStyle = "#5c756c";
      ctx.strokeRect(pad.left, y + 2, uw + rw, rowH - 8);

      ctx.fillStyle = "#364b45";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "left";
      ctx.fillText(
        `使用 ${Math.round(usedG)}g / 残 ${Math.round(sp.remainingG)}g${sp.isDried === false ? " (要乾燥)" : ""}`,
        pad.left + uw + rw + 6,
        y + (rowH - 6) / 2
      );
    });
    ctx.restore();
  }

  /**
   * 10 & 11. 再生配合比率バー ＆ 再生回数別品質劣化曲線
   */
  function drawRecyclingCharts(canvasBlend, canvasDegrade, blendResult) {
    const s1 = setupCanvas(canvasBlend, 520, 260);
    if (s1 && blendResult) {
      const { ctx, w, h } = s1;
      const items = blendResult.products || [];
      const pad = { left: 150, right: 56, top: 22, bottom: 26 };
      const plotW = w - pad.left - pad.right;
      const rowH = Math.min(32, (h - pad.top - pad.bottom) / Math.max(1, items.length));

      items.forEach((p, idx) => {
        const y = pad.top + idx * rowH;
        const r = p.assignedRatio;
        const rW = r * plotW;
        const vW = (1 - r) * plotW;

        ctx.fillStyle = "#192e2a";
        ctx.font = `600 10.5px ${FONT}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(p.name.slice(0, 12), pad.left - 8, y + (rowH - 6) / 2);

        ctx.fillStyle = "#2d8a68";
        ctx.fillRect(pad.left, y + 3, rW, rowH - 10);
        ctx.fillStyle = "#cbd8d1";
        ctx.fillRect(pad.left + rW, y + 3, vW, rowH - 10);

        ctx.fillStyle = "#192e2a";
        ctx.font = `600 10px ${FONT}`;
        ctx.textAlign = "left";
        ctx.fillText(`${Math.round(r * 100)}% 再生`, pad.left + plotW + 6, y + (rowH - 6) / 2);
      });
      ctx.restore();
    }

    const s2 = setupCanvas(canvasDegrade, 520, 260);
    if (s2 && blendResult) {
      const { ctx, w, h } = s2;
      const curve = blendResult.generationCurve || [];
      const pad = { left: 48, right: 20, top: 24, bottom: 38 };
      const plotW = w - pad.left - pad.right;
      const plotH = h - pad.top - pad.bottom;
      const maxGen = Math.max(1, curve.length - 1);
      const baseImpact = curve[0]?.impactKJm2 || 18;
      const baseTensile = curve[0]?.tensileMPa || 58;

      const xOf = (g) => pad.left + (g / maxGen) * plotW;
      const yOf = (pct) => pad.top + plotH - (pct / 110) * plotH;

      ctx.strokeStyle = "#e3ebe6";
      for (const pct of [25, 50, 75, 100]) {
        const y = yOf(pct);
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(w - pad.right, y);
        ctx.stroke();
        ctx.fillStyle = "#4c635d";
        ctx.font = `500 10px ${FONT}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(`${pct}%`, pad.left - 6, y);
      }

      // 引張強さ保持率
      ctx.strokeStyle = "#2c6b8e";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      curve.forEach((pt, idx) => {
        const x = xOf(pt.generation);
        const y = yOf((pt.tensileMPa / baseTensile) * 100);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 衝撃強さ保持率
      ctx.strokeStyle = "#c94943";
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      curve.forEach((pt, idx) => {
        const x = xOf(pt.generation);
        const y = yOf((pt.impactKJm2 / baseImpact) * 100);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 最大再生世代境界
      const maxX = xOf(blendResult.maxAllowedGen);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "#7a8580";
      ctx.beginPath();
      ctx.moveTo(maxX, pad.top);
      ctx.lineTo(maxX, pad.top + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      curve.forEach((pt) => {
        ctx.fillText(`第${pt.generation}世代${pt.usable ? "" : "(禁止)"}`, xOf(pt.generation), pad.top + plotH + 8);
      });

      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.fillText("青: 引張強さ残存% / 赤: 衝撃強さ残存%", w - pad.right, 12);
      ctx.restore();
    }
  }

  /**
   * 12. プリンター別製造タイムライン ガントチャート
   */
  function drawTimeline(canvas, printerSchedule) {
    const s = setupCanvas(canvas, 680, 230);
    if (!s) return;
    const { ctx, w, h } = s;

    const printers = printerSchedule || [];
    const maxMin = Math.max(120, ...printers.map((p) => p.freeAtMin || 0));
    const pad = { left: 158, right: 24, top: 24, bottom: 34 };
    const plotW = w - pad.left - pad.right;
    const rowH = (h - pad.top - pad.bottom) / Math.max(1, printers.length);

    ctx.strokeStyle = "#e3ebe6";
    for (let i = 0; i <= 4; i += 1) {
      const m = (maxMin * i) / 4;
      const x = pad.left + (m / maxMin) * plotW;
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, h - pad.bottom);
      ctx.stroke();
      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(`${Math.round(m)}分`, x, h - pad.bottom + 8);
    }

    printers.forEach((p, rIdx) => {
      const y = pad.top + rIdx * rowH;
      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(p.printerName.split(" ")[0], pad.left - 8, y + rowH / 2);

      for (const task of p.tasks) {
        const x0 = pad.left + (task.startMin / maxMin) * plotW;
        const xSetup = pad.left + ((task.startMin + task.setupMin) / maxMin) * plotW;
        const x1 = pad.left + (task.endMin / maxMin) * plotW;
        const bh = Math.max(14, rowH - 16);
        const by = y + (rowH - bh) / 2;

        // 段取り・パージ時間
        ctx.fillStyle = "#d68c32";
        ctx.fillRect(x0, by, Math.max(2, xSetup - x0), bh);
        // 造形時間
        const colorInfo = schema.COLORS[schema.parseStateKey(task.stateKey).color];
        ctx.fillStyle = task.late ? "#c2444d" : colorInfo?.hex === "#f5f6f3" ? "#89a398" : colorInfo?.hex || "#2c6b8e";
        ctx.fillRect(xSetup, by, Math.max(4, x1 - xSetup), bh);
        ctx.strokeStyle = "#192e2a";
        ctx.lineWidth = 0.8;
        ctx.strokeRect(x0, by, Math.max(6, x1 - x0), bh);

        if (x1 - xSetup > 28) {
          ctx.fillStyle = "#ffffff";
          ctx.font = `600 9.5px ${FONT}`;
          ctx.textAlign = "center";
          ctx.fillText(task.jobId, (xSetup + x1) / 2, by + bh / 2);
        }
      }
    });
    ctx.restore();
  }

  /**
   * 13. 材料費 vs 生産時間 パレートフロント
   */
  function drawPareto(canvas, comparison) {
    const s = setupCanvas(canvas, 520, 260);
    if (!s) return;
    const { ctx, w, h } = s;

    const all = comparison?.candidates || [];
    const pareto = comparison?.pareto || [];
    const selected = comparison?.selected;
    if (!all.length) {
      drawEmpty(ctx, w, h, "パレート候補なし");
      ctx.restore();
      return;
    }

    const pad = { left: 64, right: 24, top: 24, bottom: 38 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const minX = Math.min(...all.map((c) => c.metrics.makespanMin)) * 0.95;
    const maxX = Math.max(...all.map((c) => c.metrics.makespanMin)) * 1.05;
    const minY = Math.min(...all.map((c) => c.metrics.materialCostYen)) * 0.92;
    const maxY = Math.max(...all.map((c) => c.metrics.materialCostYen)) * 1.05;

    const xOf = (t) => pad.left + ((t - minX) / Math.max(1, maxX - minX)) * plotW;
    const yOf = (c) => pad.top + plotH - ((c - minY) / Math.max(1, maxY - minY)) * plotH;

    ctx.strokeStyle = "#e3ebe6";
    for (let i = 0; i <= 4; i += 1) {
      const y = pad.top + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = "#4c635d";
      ctx.font = `500 10px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      const val = maxY - ((maxY - minY) * i) / 4;
      ctx.fillText(`¥${Math.round(val)}`, pad.left - 6, y);
    }

    // 劣解
    for (const c of all) {
      ctx.fillStyle = "#9cb0a8";
      ctx.beginPath();
      ctx.arc(xOf(c.metrics.makespanMin), yOf(c.metrics.materialCostYen), 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // パレートライン
    const sortedPareto = [...pareto].sort((a, b) => a.metrics.makespanMin - b.metrics.makespanMin);
    ctx.strokeStyle = "#175e4b";
    ctx.lineWidth = 2;
    ctx.beginPath();
    sortedPareto.forEach((c, idx) => {
      const x = xOf(c.metrics.makespanMin);
      const y = yOf(c.metrics.materialCostYen);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    for (const c of sortedPareto) {
      ctx.fillStyle = "#175e4b";
      ctx.beginPath();
      ctx.arc(xOf(c.metrics.makespanMin), yOf(c.metrics.materialCostYen), 5.5, 0, Math.PI * 2);
      ctx.fill();
    }

    if (selected) {
      ctx.strokeStyle = "#c94943";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(xOf(selected.metrics.makespanMin), yOf(selected.metrics.materialCostYen), 8.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.fillStyle = "#4c635d";
    ctx.font = `500 10px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(`完了時間 (${Math.round(minX)}〜${Math.round(maxX)} 分)`, pad.left + plotW / 2, pad.top + plotH + 12);
    ctx.restore();
  }

  /**
   * 14. 実測値 vs 予測値 比較チャート
   */
  function drawCalibrationComparison(canvas, calibration) {
    const s = setupCanvas(canvas, 520, 240);
    if (!s) return;
    const { ctx, w, h } = s;

    const rows = calibration?.comparisons || [];
    if (!rows.length) {
      drawEmpty(ctx, w, h, "比較できる重量の記録がありません");
      ctx.restore();
      return;
    }

    const pad = { left: 132, right: 24, top: 24, bottom: 26 };
    const plotW = w - pad.left - pad.right;
    const maxG = Math.max(100, ...rows.flatMap((r) => [r.estimatedG, r.actualG]));
    const rowH = Math.min(44, (h - pad.top - pad.bottom) / rows.length);

    rows.forEach((r, idx) => {
      const y = pad.top + idx * rowH;
      ctx.fillStyle = "#192e2a";
      ctx.font = `600 10.5px ${FONT}`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(r.label.slice(0, 16), pad.left - 8, y + rowH / 2);

      const ew = (r.estimatedG / maxG) * plotW;
      const aw = (r.actualG / maxG) * plotW;
      ctx.fillStyle = "#6c8b9e";
      ctx.fillRect(pad.left, y + 4, ew, 12);
      ctx.fillStyle = "#c96f32";
      ctx.fillRect(pad.left, y + 18, aw, 12);

      ctx.fillStyle = "#364b45";
      ctx.font = `500 9.5px ${FONT}`;
      ctx.textAlign = "left";
      ctx.fillText(`予測 ${r.estimatedG}g / 実測 ${r.actualG}g`, pad.left + Math.max(ew, aw) + 6, y + 17);
    });
    ctx.restore();
  }

  return {
    drawSankey,
    drawBreakdown,
    drawWaterfall,
    drawPlate2D,
    drawBatchCurves,
    drawChangeoverHeatmap,
    drawSpools,
    drawRecyclingCharts,
    drawTimeline,
    drawPareto,
    drawCalibrationComparison,
  };
})();

if (typeof module === "object" && module.exports) module.exports = polymerCharts;
else globalThis.polymerCharts = polymerCharts;
