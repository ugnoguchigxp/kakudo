(() => {
  "use strict";
  const { surface } = globalThis.KakudoChart;

  function createMap(canvas, selectShelf) {
    const hasContext = !!canvas.getContext("2d");
    let graph = null;
    let nodes = null;
    let stations = null;
    let replenishmentReadyAt = 0;
    let homes = [];
    let bounds = null;
    let hits = [];
    let viewport = null;

    function setScenario(scenario) {
      graph = scenario.graph;
      nodes = new Map(graph.nodes.map(node => [node.id, node]));
      stations = scenario.stations;
      replenishmentReadyAt = scenario.replenishmentReadyAt;
      homes = scenario.shelves.map(shelf => shelf.node);
      const x = graph.nodes.map(node => node.x);
      const y = graph.nodes.map(node => node.y);
      bounds = { left: Math.min(...x), right: Math.max(...x), top: Math.min(...y), bottom: Math.max(...y) };
    }

    function alongEdge(fromId, toId, fraction) {
      const from = nodes.get(fromId);
      const to = nodes.get(toId);
      return { x: from.x + fraction * (to.x - from.x), y: from.y + fraction * (to.y - from.y) };
    }

    function movingPoint(move, time) {
      if (move.legs) {
        const waiting = move.waits.find(wait => wait.start <= time && time < wait.end);
        if (waiting) return { ...nodes.get(waiting.node), waitingNode: waiting.node };
        const leg = move.legs.find(part => part.start <= time && time < part.end);
        if (!leg) return nodes.get(move.to);
        return alongEdge(leg.from, leg.to, (time - leg.start) / (leg.end - leg.start));
      }
      const current = (time - move.start) / (move.end - move.start) * move.distance;
      const next = move.path.findIndex(point => point.offset > current);
      if (next < 1) return nodes.get(move.to);
      const before = move.path[next - 1];
      const after = move.path[next];
      return alongEdge(before.node, after.node, (current - before.offset) / (after.offset - before.offset));
    }

    function robotPosition(robot, trip, time) {
      if (!trip) return nodes.get(robot.node);
      const moving = trip.moves.find(move => move.start <= time && time < move.end);
      if (moving) return movingPoint(moving, time);
      const lastArrival = trip.moves.findLast(move => move.end <= time);
      return nodes.get(lastArrival?.to ?? robot.node);
    }

    function draw(snapshot, trips, time, selectedShelf) {
      if (!hasContext || !graph) return;
      viewport = surface(canvas);
      if (!viewport) return;
      const { width, height, ctx: context } = viewport;
      const padX = Math.min(68, width * .14);
      const padY = Math.min(49, height * .20);
      const point = ({ x, y }) => ({
        x: padX + (x - bounds.left) / Math.max(1, bounds.right - bounds.left) * (width - 2 * padX),
        y: padY + (y - bounds.top) / Math.max(1, bounds.bottom - bounds.top) * (height - 2 * padY),
      });
      const at = id => point(nodes.get(id));
      const tileWidth = Math.min(49, Math.max(26, width / 20));
      const tileHeight = Math.min(26, Math.max(17, height / 14));
      const font = "system-ui, sans-serif";

      function box(x, y, w, h, fill, stroke, line = 1) {
        context.beginPath();
        context.roundRect(x - w / 2, y - h / 2, w, h, 4);
        context.fillStyle = fill;
        context.fill();
        context.strokeStyle = stroke;
        context.lineWidth = line;
        context.stroke();
      }

      function label(content, x, y, color, size, weight = 600) {
        context.fillStyle = color;
        context.font = weight + " " + size + "px " + font;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(content, x, y);
      }

      context.fillStyle = "#142f33";
      context.fillRect(0, 0, width, height);
      context.lineCap = "round";
      context.lineJoin = "round";
      context.beginPath();
      for (const edge of graph.edges) {
        const from = at(edge.from);
        const to = at(edge.to);
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
      }
      context.lineWidth = Math.min(14, Math.max(7, width / 78));
      context.strokeStyle = "#224247";
      context.stroke();
      context.lineWidth = 1;
      context.strokeStyle = "#426266";
      context.setLineDash([3, 7]);
      context.stroke();
      context.setLineDash([]);

      const selected = snapshot.shelves.find(shelf => shelf.id === selectedShelf);
      const activeTrip = trips.get(selected?.tripId);
      const selectedMove = activeTrip?.moves.find(move => move.loaded && time < move.end);
      if (selectedMove) {
        context.beginPath();
        for (const [index, part] of selectedMove.path.entries()) {
          const p = at(part.node);
          if (index) context.lineTo(p.x, p.y);
          else context.moveTo(p.x, p.y);
        }
        context.strokeStyle = "#77c4a1";
        context.lineWidth = 2;
        context.setLineDash([5, 5]);
        context.stroke();
        context.setLineDash([]);
      }

      for (const home of homes) {
        const { x, y } = at(home);
        box(x, y, tileWidth + 5, tileHeight + 5, "#1e393b", "#3e5d60");
      }

      const stationsOnMap = {
        pick: { ...at(stations.pick), title: "ピック台", background: "#204e46", accent: "#73e0bc", direction: 1 },
        replenish: { ...at(stations.replenish), title: "補充台", background: "#5a412d", accent: "#ffcb89", direction: -1 },
      };
      const occupied = { pick: [], replenish: [] };
      for (const shelf of snapshot.shelves) {
        if (shelf.station) occupied[shelf.station].push(shelf);
      }
      for (const [name, station] of Object.entries(stationsOnMap)) {
        const waiting = occupied[name].filter(shelf => shelf.phase === "waiting").length;
        const working = occupied[name].some(shelf => shelf.phase === "working");
        const status = working ? "作業中" : name === "replenish" && time < replenishmentReadyAt ? "利用開始前" : "空き";
        box(station.x, station.y, width < 460 ? 66 : 92, 25, station.background, station.accent);
        label(station.title, station.x, station.y, station.accent, 11, 740);
        label(status + (waiting ? " · 待ち" + waiting : ""), station.x, station.y + 22, "#cddfde", 9);
      }

      const bayCounts = new Map();
      const parkedCounts = new Map();
      const positions = new Map();
      for (const robot of snapshot.robots) {
        const location = robotPosition(robot, trips.get(robot.tripId), time);
        const position = point(location);
        if (location.waitingNode !== undefined) {
          const slot = bayCounts.get(location.waitingNode) ?? 0;
          bayCounts.set(location.waitingNode, slot + 1);
          const atStation = location.waitingNode === stations.pick || location.waitingNode === stations.replenish;
          const step = tileWidth + 6;
          const direction = position.x < width / 2 ? 1 : -1;
          const offset = atStation ? 0 : tileWidth / 2 + 8;
          const columns = Math.max(1, Math.floor((width / 2 - offset) / step));
          position.x += direction * (offset + (slot % columns) * step);
          const rowOffset = (atStation ? 20 : 10) + Math.floor(slot / columns) * (tileHeight + 6);
          position.y += (position.y < height / 2 ? 1 : -1) * (tileHeight + rowOffset);
          position.waiting = true;
        }
        if (!robot.tripId) parkedCounts.set(robot.node, (parkedCounts.get(robot.node) ?? 0) + 1);
        positions.set(robot.id, position);
      }
      const loaded = new Set(snapshot.shelves.filter(shelf => shelf.phase !== "stored").map(shelf => shelf.tripId));
      for (const robot of snapshot.robots) {
        if (loaded.has(robot.tripId)) continue;
        const parked = !robot.tripId ? parkedCounts.get(robot.node) : 1;
        if (!parked) continue;
        if (!robot.tripId) parkedCounts.delete(robot.node);
        const { x, y, waiting } = positions.get(robot.id);
        box(x, y + tileHeight / 2 + 8, parked > 1 ? 29 : 23, 12, waiting ? "#f5dd84" : "#d7e8e7", "#adc9c6");
        label(parked > 1 ? "R×" + parked : robot.id, x, y + tileHeight / 2 + 8, "#234448", 8, 760);
      }

      hits = [];
      const visibleShelves = [...snapshot.shelves].sort((a, b) => Number(a.id === selectedShelf) - Number(b.id === selectedShelf));
      for (const shelf of visibleShelves) {
        const isSelected = shelf.id === selectedShelf;
        const trip = trips.get(shelf.tripId);
        let position = at(shelf.node);
        if (shelf.phase === "moving" && trip) position = positions.get(trip.robotId);
        if (shelf.station) {
          const station = stationsOnMap[shelf.station];
          const queue = occupied[shelf.station].filter(item => item.phase === "waiting");
          const index = shelf.phase === "working" ? 0 : 1 + queue.indexOf(shelf);
          const columns = Math.max(1, Math.floor(width * .40 / (tileWidth + 7)));
          position = {
            x: station.x + station.direction * (index % columns) * (tileWidth + 7),
            y: station.y - tileHeight - 18 - Math.floor(index / columns) * (tileHeight + 5),
          };
        }
        const { x, y, waiting } = position;
        const color = waiting || (shelf.phase === "working" && shelf.station === "replenish")
          ? "#755131" : trip ? "#286856" : "#335958";
        if (shelf.phase !== "stored" && trip) {
          const robotY = y + tileHeight / 2 + 7;
          box(x, robotY, 23, 12, waiting ? "#f5dd84" : "#c6dfdd", "#adc9c6");
          label(trip.robotId, x, robotY, "#234448", 8, 760);
        }
        box(x, y, tileWidth, tileHeight, color, isSelected ? "#d1f69f" : waiting ? "#f5dd84" : "#78a99c", isSelected ? 2 : 1);
        label(shelf.id, x, y, isSelected ? "#f0ffd9" : "#eff9f4", width < 460 ? 9 : 11, 720);
        hits.push({ x, y, podId: shelf.id, width: tileWidth + 8, height: tileHeight + 8 });
      }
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
    });
    canvas.addEventListener("click", event => {
      const hit = shelfAtPointer(event);
      if (hit) selectShelf(hit.podId);
    });

    return { setScenario, draw };
  }

  globalThis.WarehousePickingMap = { createMap };
})();
