(() => {
  "use strict";
  const { surface } = globalThis.KakudoChart;
  const { toWorld } = globalThis.Kakudo.visibility.geometry;
  const { CELL, FLOOR, snapToCell } = globalThis.Kakudo.visibility.sight;
  // 色だけに頼らないよう、明るさも大きく変える。
  const FLOOR_COLORS = { [FLOOR.rack]: "#aab5b1", [FLOOR.visible]: "#f2e9c9", [FLOOR.hidden]: "#566b86" };
  const STATES = {
    visible: { text: "見える", color: "#1c6b57" },
    partly: { text: "一部だけ見える", color: "#9a5b00" },
    hidden: { text: "見えない", color: "#b3261e" },
  };

  // 1升を1画素で描く。横がx、縦がzで、2Dと3Dの両方がこの絵を床に貼る。
  function paintFloor(canvas, { columns, rows, cells }) {
    canvas.width = columns;
    canvas.height = rows;
    const context = canvas.getContext("2d");
    const image = context.createImageData(columns, rows);
    const rgb = Object.fromEntries(Object.entries(FLOOR_COLORS)
      .map(([cell, color]) => [cell, [1, 3, 5].map(start => Number.parseInt(color.slice(start, start + 2), 16))]));
    for (const [index, cell] of cells.entries()) image.data.set([...rgb[cell], 255], index * 4);
    context.putImageData(image, 0, 0);
  }

  // 上から見た平面図。右が+z（車が走り出す向き）、上が+x（車の左）。
  function create(canvas, { onPlace }) {
    const floorImage = document.createElement("canvas");
    let site = null;
    let parts = [];
    let frame = null;

    function load(nextSite, nextParts) {
      site = nextSite;
      parts = nextParts;
    }

    function toScreen({ x, z }) {
      return { x: frame.centerX + z * frame.scale, y: frame.centerY - x * frame.scale };
    }

    function draw({ pose, person, floor, seen }) {
      const viewport = surface(canvas);
      if (!viewport || !site) return;
      const { ctx: context, width, height } = viewport;
      frame = {
        width, height, centerX: width / 2, centerY: height / 2,
        scale: Math.min(width / (site.length + .6), height / (site.width + .6)),
      };
      const { scale } = frame;
      const corner = toScreen({ x: -site.width / 2, z: -site.length / 2 });
      paintFloor(floorImage, floor);
      context.save();
      context.imageSmoothingEnabled = false;
      context.transform(0, -CELL * scale, CELL * scale, 0, corner.x, corner.y);
      context.drawImage(floorImage, 0, 0);
      context.restore();

      context.lineWidth = 1;
      context.strokeStyle = "#5d6d68";
      context.fillStyle = FLOOR_COLORS[FLOOR.rack];
      for (const { bounds: { min, max } } of site.racks) {
        const { x, y } = toScreen({ x: max.x, z: min.z });
        const size = [(max.z - min.z) * scale, (max.x - min.x) * scale];
        context.fillRect(x, y, ...size);
        context.strokeRect(x, y, ...size);
      }

      const colors = { body: "#23776a", mast: "#24343a", forks: "#24343a", load: "#b98f56" };
      for (const { name, box: { min, max } } of parts) {
        if (min.y > 1.9) continue;
        context.beginPath();
        for (const [x, z] of [[min.x, min.z], [max.x, min.z], [max.x, max.z], [min.x, max.z]]) {
          const place = toScreen(toWorld(pose, { x, y: 0, z }));
          context.lineTo(place.x, place.y);
        }
        context.fillStyle = colors[name];
        context.fill();
      }

      // 中央を空けた輪にして、立っている升の床の色も見えるようにする。
      const place = toScreen(person);
      const { text, color } = STATES[seen.state];
      context.beginPath();
      context.arc(place.x, place.y, Math.max(6, .4 * scale), 0, Math.PI * 2);
      context.strokeStyle = "#fff";
      context.lineWidth = 6;
      context.stroke();
      context.strokeStyle = color;
      context.lineWidth = 3;
      context.stroke();
      context.font = "700 12px system-ui, sans-serif";
      context.textAlign = "center";
      const labelWidth = context.measureText(text).width + 12;
      const x = Math.min(width - labelWidth / 2 - 2, Math.max(labelWidth / 2 + 2, place.x));
      const y = place.y - 24 < 10 ? place.y + 24 : place.y - 24;
      context.beginPath();
      context.roundRect(x - labelWidth / 2, y - 10, labelWidth, 20, 5);
      context.fillStyle = color;
      context.fill();
      context.fillStyle = "#fff";
      context.fillText(text, x, y + .5);
    }

    // 描いた床の色を読み戻す。判定と同じ升に貼れているかを確かめるために使う。
    function colorAt(place) {
      const { x, y } = toScreen(place);
      const ratio = canvas.width / frame.width;
      return Array.from(canvas.getContext("2d").getImageData(Math.floor(x * ratio), Math.floor(y * ratio), 1, 1).data.slice(0, 3));
    }

    canvas.addEventListener("click", event => {
      if (!frame) return;
      const rect = canvas.getBoundingClientRect();
      const x = (event.clientX - rect.left) * frame.width / rect.width;
      const y = (event.clientY - rect.top) * frame.height / rect.height;
      const place = snapToCell(site, { x: (frame.centerY - y) / frame.scale, z: (x - frame.centerX) / frame.scale });
      if (place) onPlace(place);
    });

    return { load, draw, colorAt };
  }

  globalThis.ForkliftFloorMap = { create, paintFloor, FLOOR_COLORS, STATES };
})();
