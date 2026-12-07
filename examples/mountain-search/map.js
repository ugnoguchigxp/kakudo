const mountainMap = (() => {
  "use strict";

  const width = 900;
  const height = 510;
  const footprints = {
    valley: ["M150 217Q182 163 246 178Q310 186 335 238Q349 291 319 320Q256 351 194 336Q147 315 150 217Z", 221, 221],
    fork: ["M354 87Q384 42 436 50Q499 61 515 107Q521 153 477 178Q431 200 378 173Q348 148 354 87Z", 411, 92],
    forest: ["M560 278Q586 223 657 224Q714 232 750 272Q770 309 729 350Q684 390 606 368Q556 352 560 278Z", 655, 351],
    clearing: ["M594 101Q620 55 694 66Q739 65 766 106Q784 143 746 181Q705 208 640 192Q593 169 594 101Z", 697, 165],
  };
  const percent = globalThis.KakudoFormat.numberFormat({ style: "percent", maximumFractionDigits: 1 }, "ja");
  const fontFamily = 'system-ui, "Hiragino Sans", sans-serif';

  function stroke(ctx, points) {
    if (points.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (const { x, y } of points.slice(1)) ctx.lineTo(x, y);
    ctx.stroke();
  }

  function terrainLayer() {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#e8eee0";
    ctx.fillRect(0, 0, width, height);
    const hills = [
      [98, 155, 105, 170, 1.05], [350, 14, 150, 125, 1.3], [533, 230, 107, 142, 0.86],
      [909, 163, 115, 128, 1.42], [211, 540, 165, 145, 1.04], [749, 512, 140, 105, 0.77],
    ];
    for (const [x, y, rx, ry] of hills) {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(rx, ry);
      const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, 1.85);
      wash.addColorStop(0, "#789e7a66");
      wash.addColorStop(1, "#b9ce9f00");
      ctx.fillStyle = wash;
      ctx.fillRect(-2, -2, 4, 4);
      ctx.restore();
    }

    const pitch = 9;
    const columns = Math.ceil(width / pitch) + 1;
    const rows = Math.ceil(height / pitch) + 1;
    const field = Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, col) => {
      const x = col * pitch;
      const y = row * pitch;
      const relief = hills.reduce((z, [cx, cy, rx, ry, peak]) => {
        return z + peak * Math.exp(-(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2));
      }, 0);
      return relief + 0.04 * Math.sin(x / 27 + y / 34) + 0.022 * Math.cos(y / 18 - x / 23);
    }));
    for (let level = 0.16, index = 0; level < 1.65; level += 0.061, index += 1) {
      ctx.beginPath();
      ctx.strokeStyle = index % 4 === 0 ? "#66866957" : "#6c886a36";
      ctx.lineWidth = index % 4 === 0 ? 1.15 : 0.8;
      for (let row = 0; row < rows - 1; row += 1) {
        for (let col = 0; col < columns - 1; col += 1) {
          const corners = [[col, row], [col + 1, row], [col + 1, row + 1], [col, row + 1]];
          let start;
          for (const [i, [x, y]] of corners.entries()) {
            const [nx, ny] = corners[(i + 1) % 4];
            const z = field[y][x];
            const next = field[ny][nx];
            if ((z < level) === (next < level)) continue;
            const fraction = (level - z) / (next - z);
            const point = [(x + (nx - x) * fraction) * pitch, (y + (ny - y) * fraction) * pitch];
            if (start) {
              ctx.moveTo(...start);
              ctx.lineTo(...point);
              start = undefined;
            } else start = point;
          }
        }
      }
      ctx.stroke();
    }

    const stream = new Path2D("M143 -8C139 58 194 88 212 125S192 181 225 210S291 257 294 326S334 391 350 437S375 487 411 524");
    ctx.strokeStyle = "#d8eae5";
    ctx.lineWidth = 8;
    ctx.stroke(stream);
    ctx.strokeStyle = "#78a7ae";
    ctx.lineWidth = 3;
    ctx.stroke(stream);
    return canvas;
  }

  function label(ctx, x, y, text, size, { ink = "#243f38", fill = "#fcfdf7f2", strong = false } = {}) {
    ctx.font = `${strong ? 700 : 500} ${size}px ${fontFamily}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const span = ctx.measureText(text).width;
    if (fill) {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(x - span / 2 - 8, y - size / 2 - 4, span + 16, size + 8, 5);
      ctx.fill();
    }
    ctx.fillStyle = ink;
    ctx.fillText(text, x, y);
  }

  function marker(ctx, x, y, fill, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = "#fcfdf7";
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  function drawHeat(ctx, raster, values, scale) {
    const { width, height } = raster;
    const layer = raster.getContext("2d");
    const data = layer.createImageData(width, height);
    values.forEach((mass, i) => {
      const offset = 4 * i;
      data.data[offset] = 229;
      data.data[offset + 1] = 147;
      data.data[offset + 2] = 47;
      data.data[offset + 3] = Math.round(195 * Math.sqrt(Math.min(1, mass / scale)));
    });
    layer.putImageData(data, 0, 0);
    ctx.drawImage(raster, 0, 0, 900, 510);
  }

  function drawLines(ctx, tracks, layers) {
    if (tracks.length) {
      const measures = [
        { visible: layers.search, method: "route", tint: "#126a5a24", history: "done" },
        { visible: layers.search, method: "sweep", tint: "#126a5a24", history: "done" },
        { visible: layers.scout, method: "recon", tint: "#af69263b", history: "recent" },
      ];
      for (const { visible, method, tint, history } of measures) {
        if (!visible) continue;
        ctx.beginPath();
        for (const track of tracks) {
          for (const { from, to, mode } of track[history]) {
            if (mode !== method) continue;
            ctx.moveTo(from.x, from.y);
            ctx.lineTo(to.x, to.y);
          }
        }
        ctx.strokeStyle = tint;
        ctx.lineWidth = 2 * tracks[0].radius(method);
        ctx.stroke();
      }
    }
    if (!layers.travel) return;
    for (const { color, recent, next } of tracks) {
      for (const { from, to, mode } of next) {
        ctx.setLineDash(mode === "recon" ? [1, 6] : mode === "move" ? [5, 6] : [10, 5]);
        ctx.strokeStyle = color + "96";
        ctx.lineWidth = mode === "move" ? 2.3 : 3.4;
        stroke(ctx, [from, to]);
      }
      ctx.setLineDash([]);
      for (const { from, to, mode } of recent) {
        ctx.setLineDash(mode === "recon" ? [2, 5] : []);
        ctx.strokeStyle = "#f8fcf1e6";
        ctx.lineWidth = mode === "move" ? 4 : 7;
        stroke(ctx, [from, to]);
        ctx.strokeStyle = mode === "move" ? color + "a0" : color;
        ctx.lineWidth = mode === "move" ? 1.8 : 4;
        stroke(ctx, [from, to]);
      }
    }
    ctx.setLineDash([]);
  }

  function drawReports(ctx, reports, directionCount) {
    const step = Math.PI * 2 / directionCount;
    for (const { direction, origin } of reports) {
      if (typeof direction !== "number") continue;
      const bearing = direction * step - Math.PI / 2;
      const { x, y } = origin;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.arc(x, y, Math.hypot(width, height), bearing - 1.5 * step, bearing + 1.5 * step);
      ctx.closePath();
      ctx.fillStyle = "#99663119";
      ctx.fill();
      ctx.strokeStyle = "#84472f";
      ctx.lineWidth = 3;
      ctx.setLineDash([3, 6]);
      stroke(ctx, [{ x, y }, { x: x + 118 * Math.cos(bearing), y: y + 118 * Math.sin(bearing) }]);
      ctx.setLineDash([]);
      marker(ctx, x, y, "#84472f", 4);
    }
  }

  function create(canvas, model) {
    const terrain = terrainLayer();
    const zones = model.areas.map(({ node }) => {
      const [boundary, x, y] = footprints[node];
      return { outline: new Path2D(boundary), x, y };
    });
    const ctx = canvas.getContext("2d");
    const raster = document.createElement("canvas");
    raster.width = model.columns;
    raster.height = model.rows;
    const { nodes } = model;

    return ({ distributions, heatScale, areaMass, tracks, layers, known, target, cursor, found, blindStart, reports }) => {
      const displayWidth = canvas.clientWidth || width;
      const ratio = displayWidth * devicePixelRatio / width;
      const size = Math.max(1, 590 / displayWidth);
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(terrain, 0, 0);
      if (layers.belief && !blindStart) drawHeat(ctx, raster, distributions, heatScale);
      if (layers.belief) drawReports(ctx, reports, model.directionCount);

      ctx.strokeStyle = "#616f545f";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([5, 6]);
      for (const { outline } of zones) ctx.stroke(outline);
      ctx.setLineDash([]);

      for (const { from, to, surface } of model.edges) {
        const road = surface === "road";
        ctx.strokeStyle = road ? "#6d7769" : "#897a62";
        ctx.lineWidth = road ? 5 : 3;
        ctx.setLineDash(road ? [] : [3, 5]);
        stroke(ctx, [nodes[from], nodes[to]]);
        if (road) {
          ctx.strokeStyle = "#f5f1de";
          ctx.lineWidth = 2.6;
          stroke(ctx, [nodes[from], nodes[to]]);
        }
      }
      ctx.setLineDash([]);
      drawLines(ctx, tracks, layers);

      for (const id of model.entrances) {
        const { x, y, name } = nodes[id];
        ctx.fillStyle = "#f9f9ef";
        ctx.strokeStyle = "#395d50";
        ctx.lineWidth = 2;
        ctx.fillRect(x - 5, y - 5, 10, 10);
        ctx.strokeRect(x - 5, y - 5, 10, 10);
        label(ctx, x, y + 21 * size, name, 15 * size, { strong: true });
      }
      if (known) {
        marker(ctx, known.x, known.y, "#a54c35", 5.5 * size);
        const inGrass = known === model.grassKnown;
        label(ctx, known.x - (inGrass ? 82 : 5) * size, known.y + (inGrass ? -29 : 22) * size, "最後の確認地点", 13 * size, { ink: "#824028" });
        const { x: sightingX, y: sightingY } = model.sighting;
        marker(ctx, sightingX, sightingY, "#f6f2df", 5.5 * size);
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = "#905b32";
        ctx.stroke();
        ctx.setLineDash([]);
        label(ctx, sightingX - 23, sightingY - 23 * size, "不確かな目撃", 13 * size, { ink: "#68502a" });
      }
      label(ctx, 578, 325, "林道", 13 * size, { ink: "#4b685b" });

      for (const [i, { x, y }] of zones.entries()) {
        const name = model.areas[i].name;
        const text = layers.belief && !blindStart ? name + " " + percent.format(areaMass[i]) : name;
        label(ctx, x, y, text, 17 * size, { strong: true });
      }

      if (layers.travel) {
        const locations = [];
        for (const { position, color, name } of tracks) {
          if (!position) continue;
          const { x, y } = position;
          const overlap = locations.filter((loc) => Math.hypot(x - loc.x, y - loc.y) < 9).length;
          locations.push(position);
          const offset = overlap * 24 * size;
          marker(ctx, x + offset, y, color, 10.5 * size);
          label(ctx, x + offset, y + 0.5, name, 12 * size, { fill: null, ink: "#fff", strong: true });
        }
      }

      if (target) {
        const { x, y } = target;
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 3;
        ctx.fillStyle = found ? "#14634f" : "#9b3a51";
        ctx.beginPath();
        ctx.moveTo(x, y + 12 * size);
        ctx.lineTo(x - 9 * size, y - 1 * size);
        ctx.lineTo(x, y - 14 * size);
        ctx.lineTo(x + 9 * size, y - 1 * size);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        label(ctx, Math.max(31 * size, Math.min(900 - 31 * size, x)), y < 46 ? y + 24 * size : y - 25 * size,
          found ? "発見" : "正解", 15 * size, { ink: found ? "#14634f" : "#83334a", strong: true });
      }
      if (cursor) {
        const { x, y } = cursor;
        ctx.strokeStyle = "#4f2d47";
        ctx.lineWidth = 3;
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(x - 9 * size, y - 9 * size, 18 * size, 18 * size);
        ctx.setLineDash([]);
      }
      label(ctx, 848, 27, "N", 15 * size, { fill: null, strong: true });
      ctx.fillStyle = "#3c5c51";
      ctx.beginPath();
      ctx.moveTo(848, 39);
      ctx.lineTo(841, 59);
      ctx.lineTo(848, 54);
      ctx.lineTo(855, 59);
      ctx.closePath();
      ctx.fill();
    };
  }

  return { create, colors: ["#255da0", "#197773", "#76549e", "#a4532d"] };
})();
