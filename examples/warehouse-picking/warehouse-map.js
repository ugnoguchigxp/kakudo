(() => {
  "use strict";
  const { surface } = globalThis.KakudoChart;
  const { LAYOUT } = globalThis.Kakudo.warehouse.replay;
  // 行列と待機場所が端で切れないための余白（m）と、作業台の名前を出す下の帯（px）。
  const MARGIN = { left: 5.2, right: 5.2, top: 4, bottom: 3.2 };
  const STATION_BAND = 40;
  const FONT = "system-ui, sans-serif";
  const SMALLEST_TEXT = 7;

  // 2D の地図。場所はすべて場面（sceneAt）から受け取り、ここでは決めない。
  function create(canvas, { onSelect }) {
    const hasContext = !!canvas.getContext("2d");
    const listeners = new AbortController();
    let scenario = null;
    let replay = null;
    let bounds = null;
    let hits = [];
    let viewport = null;
    let drawn = null;

    function load(nextScenario, nextReplay) {
      scenario = nextScenario;
      replay = nextReplay;
      const places = Object.values(replay.places);
      const xs = places.map(({ x }) => x);
      const zs = places.map(({ z }) => z);
      bounds = {
        left: Math.min(...xs) - MARGIN.left, right: Math.max(...xs) + MARGIN.right,
        top: Math.min(...zs) - MARGIN.top, bottom: Math.max(...zs) + MARGIN.bottom,
      };
      drawn = null;
    }

    function draw({ scene, congested, snapshot, trips, time, selectedShelf }) {
      if (!hasContext || !replay) return;
      viewport = surface(canvas);
      if (!viewport) return;
      const { width, height, ctx: context } = viewport;
      const scaleX = width / (bounds.right - bounds.left);
      const scaleZ = (height - STATION_BAND) / (bounds.bottom - bounds.top);
      const point = ({ x, z }) => ({ x: (x - bounds.left) * scaleX, y: (z - bounds.top) * scaleZ });
      const at = node => point(replay.places[node]);

      // 列に並ぶ記号は、となりの記号と重ならない大きさまで縮める。
      const full = { width: Math.min(49, Math.max(26, width / 20)), height: Math.min(26, Math.max(17, height / 14)), robot: 12 };
      const queueShare = Math.min(1, LAYOUT.queueColumn * scaleX / full.width, (LAYOUT.queuePitch * scaleZ - 1) / (full.height + full.robot));
      const bayShare = Math.min(1, (LAYOUT.bays[1] - LAYOUT.bays[0]) * scaleZ / full.robot);
      const sized = share => ({ width: full.width * share, height: full.height * share, robot: full.robot * share, share });
      const sizes = { run: sized(1), parked: sized(1), "aisle-wait": sized(queueShare), queue: sized(queueShare), work: sized(queueShare) };

      function box(x, y, w, h, fill, stroke, line = 1) {
        context.beginPath();
        context.roundRect(x - w / 2, y - h / 2, w, h, Math.min(4, h / 4));
        context.fillStyle = fill;
        context.fill();
        context.strokeStyle = stroke;
        context.lineWidth = line;
        context.stroke();
      }

      function label(content, x, y, color, size, weight = 600) {
        if (size < SMALLEST_TEXT) return;
        context.fillStyle = color;
        context.font = weight + " " + size + "px " + FONT;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(content, x, y);
      }

      function strokePath(points, color, line, dash = []) {
        context.beginPath();
        for (const [index, { x, y }] of points.entries()) {
          if (index) context.lineTo(x, y);
          else context.moveTo(x, y);
        }
        context.strokeStyle = color;
        context.lineWidth = line;
        context.setLineDash(dash);
        context.stroke();
        context.setLineDash([]);
      }

      context.fillStyle = "#142f33";
      context.fillRect(0, 0, width, height);
      context.lineCap = "round";
      context.lineJoin = "round";
      const aisles = replay.aisles.map(({ from, to }) => [at(from), at(to)]);
      for (const aisle of aisles) strokePath(aisle, "#224247", Math.min(14, Math.max(7, width / 78)));
      for (const aisle of aisles) strokePath(aisle, "#426266", 1, [3, 7]);

      const selected = snapshot.shelves.find(shelf => shelf.id === selectedShelf);
      const selectedMove = trips.get(selected?.tripId)?.moves.find(move => move.loaded && time < move.end);
      if (selectedMove) strokePath(selectedMove.path.map(({ node }) => at(node)), "#77c4a1", 2, [5, 5]);

      for (const [index, { home }] of replay.shelves.entries()) {
        const place = point(home);
        strokePath([at(scenario.shelves[index].node), place], "#2b4c50", 2);
        box(place.x, place.y, full.width + 5, full.height + 5, "#1e393b", "#3e5d60");
      }

      const stationStyle = {
        pick: { title: "ピック台", background: "#204e46", accent: "#73e0bc" },
        replenish: { title: "補充台", background: "#5a412d", accent: "#ffcb89" },
      };
      for (const [name, { title, background, accent }] of Object.entries(stationStyle)) {
        const { work, node } = replay.stations[name];
        const waiting = scene.robots.filter(robot => robot.state === "queue" && robot.node === node).length;
        const working = scene.robots.some(robot => robot.state === "work" && robot.node === node);
        const status = working ? "作業中" : name === "replenish" && time < scenario.replenishmentReadyAt ? "利用開始前" : "空き";
        const boxWidth = width < 460 ? 76 : 96;
        const x = Math.min(width - boxWidth / 2 - 2, Math.max(boxWidth / 2 + 2, point(work).x));
        const y = height - 19;
        box(x, y, boxWidth, 32, background, accent);
        label(title, x, y - 7, accent, 11, 740);
        label(status + (waiting ? " · 待ち" + waiting : ""), x, y + 8, "#cddfde", 9);
      }

      drawn = { robots: {}, shelves: {}, marks: [], toMeters: ({ x, y }) => ({ x: x / scaleX + bounds.left, z: y / scaleZ + bounds.top }) };
      hits = [];
      const shelfPlaces = new Map(scene.shelves.map(shelf => [shelf.id, shelf]));

      function mark(id, x, y, markWidth, markHeight) {
        drawn.marks.push({ id, left: x - markWidth / 2, right: x + markWidth / 2, top: y - markHeight / 2, bottom: y + markHeight / 2 });
      }

      // 場所は計算どおりに記録し、記号だけを棚の下へずらすことがある。
      function drawRobot(robot, x, y, size) {
        drawn.robots[robot.id] = point(robot);
        mark(robot.id, x, y, 23 * size.share, size.robot);
        box(x, y, 23 * size.share, size.robot, congested.has(robot.id) ? "#f5dd84" : "#d7e8e7", "#adc9c6");
        label(robot.id, x, y, "#234448", 8 * size.share, 760);
      }

      // 棚の下の車は、棚の記号のすぐ下に出す。1つの棚に出すのは1台だけで、残りの車はその場所に描く。
      const robotUnder = new Map(scene.shelves.flatMap(({ id, robotId }) => robotId ? [[id, scene.robots.find(robot => robot.id === robotId)]] : []));
      const underShelf = new Set(Array.from(robotUnder.values(), ({ id }) => id));
      for (const shelf of scene.shelves) {
        if (robotUnder.has(shelf.id)) continue;
        const robot = scene.robots.find(({ id, x, z }) => !underShelf.has(id) && Math.hypot(shelf.x - x, shelf.z - z) < .6);
        if (!robot) continue;
        robotUnder.set(shelf.id, robot);
        underShelf.add(robot.id);
      }
      // 混雑した車と選んだ棚は、ほかの記号に隠れないように後から描く。
      const layers = [[], [], [], []];
      for (const robot of scene.robots) {
        if (underShelf.has(robot.id)) continue;
        const { x, y } = point(robot);
        const share = robot.state === "run" ? 1 : robot.state === "parked" || robot.state === "aisle-wait" ? bayShare : queueShare;
        layers[congested.has(robot.id) ? 2 : 0].push(() => drawRobot(robot, x, y, sized(share)));
      }
      for (const shelf of snapshot.shelves) {
        const layer = shelf.id === selectedShelf ? 3 : congested.has(shelfPlaces.get(shelf.id).robotId) ? 2 : 1;
        layers[layer].push(() => drawShelf(shelf));
      }
      for (const drawSymbol of layers.flat()) drawSymbol();

      function drawShelf(shelf) {
        const place = shelfPlaces.get(shelf.id);
        const robot = robotUnder.get(shelf.id);
        const size = place.robotId ? sizes[robot.state] : full;
        const { x, y } = point(place);
        const isSelected = shelf.id === selectedShelf;
        const waiting = congested.has(place.robotId);
        const color = waiting || (shelf.phase === "working" && shelf.station === "replenish")
          ? "#755131" : shelf.tripId ? "#286856" : "#335958";
        if (robot) drawRobot(robot, x, y + size.height / 2 + size.robot / 2 + 1, place.robotId ? size : sizes.run);
        box(x, y, size.width, size.height, color, isSelected ? "#d1f69f" : waiting ? "#f5dd84" : "#78a99c", isSelected ? 2 : 1);
        label(shelf.id, x, y, isSelected ? "#f0ffd9" : "#eff9f4", (width < 460 ? 9 : 11) * (size.share ?? 1), 720);
        drawn.shelves[shelf.id] = { x, y };
        mark(shelf.id, x, y, size.width, size.height);
        hits.push({ x, y, podId: shelf.id, width: size.width + 8, height: size.height + 8 });
      }
    }

    // 画面に描いた点をメートルへ戻す。場面と同じかを確かめるために使う。marks は描いた記号の範囲（px）。
    function positions() {
      if (!drawn) return null;
      const meters = group => Object.fromEntries(Object.entries(group).map(([id, place]) => [id, drawn.toMeters(place)]));
      return { robots: meters(drawn.robots), shelves: meters(drawn.shelves), marks: drawn.marks };
    }

    function shelfAtPointer(event) {
      if (!viewport) return undefined;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return undefined;
      const x = (event.clientX - rect.left) * viewport.width / rect.width;
      const y = (event.clientY - rect.top) * viewport.height / rect.height;
      return hits.findLast(box => Math.abs(box.x - x) <= box.width / 2 && Math.abs(box.y - y) <= box.height / 2);
    }

    canvas.addEventListener("pointermove", event => {
      canvas.style.cursor = shelfAtPointer(event) ? "pointer" : "";
    }, { signal: listeners.signal });
    canvas.addEventListener("click", event => {
      const hit = shelfAtPointer(event);
      if (hit) onSelect(hit.podId);
    }, { signal: listeners.signal });

    return { load, draw, positions, dispose: () => listeners.abort() };
  }

  globalThis.WarehousePickingMap = { create };
})();
