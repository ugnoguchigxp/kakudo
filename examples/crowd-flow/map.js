const crowdMap = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const fundamental = local ? require("../../src/kakudo/js/crowd/fundamental.js") : crowdFundamental;

  const fontFamily = 'system-ui, -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic", sans-serif';

  function drawPolygon(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
  }

  function buildBaseLayer(graph, layers) {
    const canvas = document.createElement("canvas");
    canvas.width = graph.width;
    canvas.height = graph.height;
    const ctx = canvas.getContext("2d");

    // Warm cartographic paper land
    ctx.fillStyle = "#f2f5ef";
    ctx.fillRect(0, 0, graph.width, graph.height);

    // Subtle urban city blocks on north & south sides
    ctx.fillStyle = "#e6ede4";
    const blocks = [
      [50, 32, 108, 96], [220, 32, 100, 96], [344, 32, 98, 96], [506, 32, 112, 96], [640, 32, 86, 96],
      [786, 32, 118, 96], [50, 148, 108, 90], [220, 148, 100, 90], [344, 148, 98, 90],
      [506, 178, 36, 62], [688, 178, 42, 62],
      [48, 502, 112, 40], [218, 502, 118, 40], [362, 502, 152, 40], [608, 502, 110, 40],
    ];
    for (const [x, y, w, h] of blocks) {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 6);
      ctx.fill();
    }

    // Hotarugawa River band
    const riverGrad = ctx.createLinearGradient(0, 296, 0, 368);
    riverGrad.addColorStop(0, "#b8d4ec");
    riverGrad.addColorStop(0.5, "#cbe0f2");
    riverGrad.addColorStop(1, "#b4d0ea");
    ctx.fillStyle = riverGrad;
    ctx.beginPath();
    ctx.moveTo(0, 298);
    ctx.bezierCurveTo(280, 290, 620, 306, graph.width, 296);
    ctx.lineTo(graph.width, 366);
    ctx.bezierCurveTo(640, 372, 260, 360, 0, 368);
    ctx.closePath();
    ctx.fill();

    // River banks
    ctx.strokeStyle = "#91b7d6";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, 298);
    ctx.bezierCurveTo(280, 290, 620, 306, graph.width, 296);
    ctx.moveTo(0, 368);
    ctx.bezierCurveTo(260, 360, 640, 372, graph.width, 366);
    ctx.stroke();

    // Fireworks barges & bursts on the river
    for (const [bx, by] of [[280, 330], [610, 332]]) {
      ctx.fillStyle = "#5a6b78";
      ctx.fillRect(bx - 16, by + 6, 32, 8);
      ctx.strokeStyle = "#627f9c66";
      ctx.lineWidth = 1.2;
      for (let a = 0; a < 10; a += 1) {
        const ang = (a / 10) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(bx + Math.cos(ang) * 4, by - 10 + Math.sin(ang) * 4);
        ctx.lineTo(bx + Math.cos(ang) * 14, by - 10 + Math.sin(ang) * 14);
        ctx.stroke();
      }
    }
    ctx.fillStyle = "#345b7d";
    ctx.font = `600 13px ${fontFamily}`;
    ctx.textAlign = "center";
    ctx.fillText("蛍 川（花火打上水域）", 480, 336);

    // Railway line connecting S1 - S2 - S3
    ctx.save();
    ctx.strokeStyle = "#7a8c88";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(20, 92);
    ctx.lineTo(185, 92);
    ctx.lineTo(472, 78);
    ctx.lineTo(842, 78);
    ctx.lineTo(945, 78);
    ctx.stroke();
    ctx.setLineDash([8, 8]);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();

    // Viewing Zones
    for (const zone of graph.zones) {
      ctx.save();
      drawPolygon(ctx, zone.polygon);
      ctx.fillStyle = zone.color;
      ctx.fill();
      ctx.strokeStyle = "#779d7c";
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();
    }

    // Exclusion Zones (hatched red)
    if (layers.showExclusions !== false) {
      for (const ex of graph.exclusions) {
        ctx.save();
        drawPolygon(ctx, ex.polygon);
        ctx.fillStyle = "#f4e0e3";
        ctx.fill();
        ctx.clip();
        ctx.strokeStyle = "#b86b7766";
        ctx.lineWidth = 1.5;
        for (let d = -200; d < 260; d += 10) {
          ctx.beginPath();
          ctx.moveTo(ex.polygon[0][0] + d, ex.polygon[0][1] - 20);
          ctx.lineTo(ex.polygon[0][0] + d - 70, ex.polygon[2][1] + 20);
          ctx.stroke();
        }
        ctx.restore();

        ctx.save();
        drawPolygon(ctx, ex.polygon);
        ctx.strokeStyle = "#b55d6b";
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.fillStyle = "#7e313e";
        ctx.font = `650 11px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.fillText(ex.name, ex.labelX, ex.labelY);
        ctx.fillText("進入禁止", ex.labelX, ex.labelY + 13);
        ctx.restore();
      }
    }

    return canvas;
  }

  function linkPolyline(link) {
    // Give lateral offsets or slight bends where links overlap visually
    const dx = link.x2 - link.x1;
    const dy = link.y2 - link.y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const offset = link.id === "L_Z1_I2" ? -12 : link.id === "L_Z3_I2" ? 12 : link.id === "L_I2_I4" ? -10 : 0;
    if (offset === 0) {
      return [{ x: link.x1, y: link.y1 }, { x: link.x2, y: link.y2 }];
    }
    const mx = (link.x1 + link.x2) / 2 + nx * offset;
    const my = (link.y1 + link.y2) / 2 + ny * offset;
    return [{ x: link.x1, y: link.y1 }, { x: mx, y: my }, { x: link.x2, y: link.y2 }];
  }

  function samplePolyline(pts, t) {
    if (pts.length === 2) {
      return {
        x: pts[0].x + (pts[1].x - pts[0].x) * t,
        y: pts[0].y + (pts[1].y - pts[0].y) * t,
        angle: Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x),
      };
    }
    const l1 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const l2 = Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y);
    const total = l1 + l2 || 1;
    const target = t * total;
    if (target <= l1) {
      const u = l1 > 0 ? target / l1 : 0;
      return {
        x: pts[0].x + (pts[1].x - pts[0].x) * u,
        y: pts[0].y + (pts[1].y - pts[0].y) * u,
        angle: Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x),
      };
    }
    const u = l2 > 0 ? (target - l1) / l2 : 0;
    return {
      x: pts[1].x + (pts[2].x - pts[1].x) * u,
      y: pts[1].y + (pts[2].y - pts[1].y) * u,
      angle: Math.atan2(pts[2].y - pts[1].y, pts[2].x - pts[1].x),
    };
  }

  function pointToSegmentDist(px, py, ax, ay, bx, by) {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby || 1;
    const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
    const cx = ax + abx * t;
    const cy = ay + aby * t;
    return Math.hypot(px - cx, py - cy);
  }

  function hitTestLink(graph, x, y) {
    let bestId = null;
    let bestDist = 18;
    for (const link of graph.links) {
      const pts = linkPolyline(link);
      for (let i = 0; i < pts.length - 1; i += 1) {
        const d = pointToSegmentDist(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
        if (d < bestDist) {
          bestDist = d;
          bestId = link.id;
        }
      }
    }
    return bestId;
  }

  function renderMap(canvas, graph, frame, state) {
    const { baseLayer, layers, selectedLinkId, animPhase, staggerMin } = state;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = graph.width * dpr;
    const targetH = graph.height * dpr;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.drawImage(baseLayer, 0, 0);

    const rhoMax = graph.fundamentalParams.rhoMax;

    // 1. Draw Road & Bridge CTM cells
    for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
      const link = graph.links[lIdx];
      const pts = linkPolyline(link);
      const pxWidth = Math.max(4.5, Math.min(18, link.widthM * 1.15));
      const isSelected = link.id === selectedLinkId;

      if (isSelected) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.strokeStyle = "#174c3e";
        ctx.lineWidth = pxWidth + 7;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        ctx.restore();
      }

      if (link.isBridge) {
        // Bridge deck border
        ctx.save();
        ctx.lineCap = "butt";
        ctx.strokeStyle = "#5c6b66";
        ctx.lineWidth = pxWidth + 5;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        ctx.restore();
      }

      if (link.closed) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.strokeStyle = "#e8cfd4";
        ctx.lineWidth = pxWidth;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();

        ctx.setLineDash([6, 5]);
        ctx.strokeStyle = "#a53344";
        ctx.lineWidth = 2.4;
        ctx.stroke();
        ctx.restore();

        const mid = samplePolyline(pts, 0.5);
        ctx.save();
        ctx.fillStyle = "#8f2233";
        ctx.fillRect(mid.x - 21, mid.y - 9, 42, 18);
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 10px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("通行止", mid.x, mid.y);
        ctx.restore();
        continue;
      }

      // Draw each CTM cell along the link
      const densities = frame?.cellDensity?.[lIdx];
      const flows = frame?.cellFlow?.[lIdx];
      const nCells = link.numCells;

      // Casing
      ctx.save();
      ctx.lineCap = "round";
      ctx.strokeStyle = "#cfd9d2";
      ctx.lineWidth = pxWidth + 2;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
      ctx.restore();

      for (let c = 0; c < nCells; c += 1) {
        const p0 = samplePolyline(pts, c / nCells);
        const p1 = samplePolyline(pts, (c + 1) / nCells);
        const rho = densities ? densities[c] : 0;
        ctx.save();
        ctx.lineCap = c === 0 || c === nCells - 1 ? "round" : "butt";
        ctx.strokeStyle = layers.showHeatmap ? fundamental.densityColor(rho, rhoMax) : "#7f9d90";
        ctx.lineWidth = pxWidth;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        ctx.restore();
      }

      // Flow directional arrows
      if (layers.showFlows && flows) {
        let avgFlow = 0;
        for (let c = 0; c < nCells; c += 1) avgFlow += flows[c];
        avgFlow /= Math.max(1, nCells);
        if (avgFlow > 0.04) {
          const arrowCount = link.lengthM > 320 ? 3 : 2;
          const speedBoost = 0.35 + Math.min(1.2, avgFlow * 0.9);
          for (let a = 0; a < arrowCount; a += 1) {
            const t = ((a / arrowCount) + animPhase * speedBoost) % 1;
            const pos = samplePolyline(pts, t);
            ctx.save();
            ctx.translate(pos.x, pos.y);
            ctx.rotate(pos.angle);
            ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(-4, -3.5);
            ctx.lineTo(2, 0);
            ctx.lineTo(-4, 3.5);
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      // Bridge label pills
      if (link.isBridge) {
        const mid = samplePolyline(pts, 0.5);
        ctx.save();
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.strokeStyle = "#62756e";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(mid.x - 38, mid.y - 11, 76, 22, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#1d342e";
        ctx.font = `700 10.5px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(`${link.name} ${link.widthM}m`, mid.x, mid.y);
        ctx.restore();
      }
    }

    // 2. Intersections
    for (const inter of graph.intersections) {
      ctx.save();
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#48695e";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(inter.x, inter.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 3. Viewing Zone Labels & Remaining People
    for (const zone of graph.zones) {
      const rem = frame?.zoneRemaining?.[zone.id] ?? zone.population;
      const delay = staggerMin?.[zone.id] ?? 0;
      ctx.save();
      ctx.fillStyle = "#1d342e";
      ctx.font = `750 13px ${fontFamily}`;
      ctx.textAlign = "center";
      ctx.fillText(zone.name, zone.x, zone.y - 8);

      ctx.font = `650 12px ${fontFamily}`;
      ctx.fillStyle = "#2b4d42";
      ctx.fillText(`残 ${Math.round(rem).toLocaleString("ja")}人`, zone.x, zone.y + 11);

      if (delay > 0) {
        ctx.fillStyle = "#205e50";
        ctx.beginPath();
        ctx.roundRect(zone.x - 42, zone.y + 20, 84, 18, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 10.5px ${fontFamily}`;
        ctx.fillText(`時差 +${delay}分`, zone.x, zone.y + 32.5);
      }
      ctx.restore();
    }

    // 4. Transit Hubs (Stations & Bus Terminal)
    if (layers.showHubs !== false) {
      for (let hIdx = 0; hIdx < graph.hubs.length; hIdx += 1) {
        const hub = graph.hubs[hIdx];
        const occ = frame?.hubOccupancy?.[hIdx] ?? 0;
        const ratio = Math.min(1, occ / Math.max(1, hub.holdCapacity));
        const cardW = 128;
        const cardH = 44;
        const cx = Math.min(graph.width - cardW - 8, Math.max(8, hub.x - cardW / 2));
        const cy = hub.id === "B1" ? hub.y - 26 : Math.max(8, hub.y - 46);

        ctx.save();
        ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
        ctx.strokeStyle = ratio > 0.88 ? "#b83b44" : "#3a6456";
        ctx.lineWidth = ratio > 0.88 ? 2 : 1.3;
        ctx.beginPath();
        ctx.roundRect(cx, cy, cardW, cardH, 7);
        ctx.fill();
        ctx.stroke();

        // Mode badge
        ctx.fillStyle = hub.mode === "rail" ? "#205e50" : "#8a5628";
        ctx.beginPath();
        ctx.roundRect(cx + 6, cy + 6, 20, 16, 3);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.font = `700 9.5px ${fontFamily}`;
        ctx.textAlign = "center";
        ctx.fillText(hub.mode === "rail" ? "駅" : "バス", cx + 16, cy + 17.5);

        // Hub name & queue text
        ctx.textAlign = "left";
        ctx.fillStyle = "#1d342e";
        ctx.font = `730 11.5px ${fontFamily}`;
        ctx.fillText(hub.shortName, cx + 31, cy + 17.5);

        // Capacity bar
        const barX = cx + 6;
        const barY = cy + 27;
        const barW = cardW - 12;
        ctx.fillStyle = "#e1ebe5";
        ctx.beginPath();
        ctx.roundRect(barX, barY, barW, 7, 3);
        ctx.fill();

        ctx.fillStyle = ratio > 0.88 ? "#b83b44" : ratio > 0.6 ? "#c77d2b" : "#205e50";
        if (ratio > 0.01) {
          ctx.beginPath();
          ctx.roundRect(barX, barY, Math.max(4, barW * ratio), 7, 3);
          ctx.fill();
        }

        ctx.fillStyle = "#51665e";
        ctx.font = `650 9.5px ${fontFamily}`;
        ctx.textAlign = "right";
        ctx.fillText(`${Math.round(occ).toLocaleString("ja")}/${hub.holdCapacity.toLocaleString("ja")}人`, cx + cardW - 6, cy + 41);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  return {
    buildBaseLayer,
    renderMap,
    hitTestLink,
  };
})();

if (typeof module === "object" && module.exports) module.exports = crowdMap;
