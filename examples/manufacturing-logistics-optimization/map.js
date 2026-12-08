(() => {
  "use strict";

  const minute = 60_000;
  const overviewBounds = [128.4, 30, 142.3, 41.75];
  const activityLabels = { inspection: "点検", load: "荷積み", drive: "運転", wait: "荷待ち", receive: "荷卸し・検査",
    pickup: "空箱積み", return: "空箱受入" };
  const outboundColor = "#197663";
  const inboundColor = "#a76127";
  const waitingColor = "#724d89";
  const clock = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const number = new Intl.NumberFormat("ja-JP");

  function measurePath(points) {
    const sums = [0];
    for (let index = 1; index < points.length; index++) {
      const [longitude, latitude] = points[index];
      const [previousLongitude, previousLatitude] = points[index - 1];
      const parallel = Math.cos((latitude + previousLatitude) * Math.PI / 360);
      sums.push(sums.at(-1) + Math.hypot((longitude - previousLongitude) * parallel, latitude - previousLatitude));
    }
    return { points, sums };
  }

  function positionAt(path, progress) {
    const { points, sums } = path;
    if (progress <= 0) return points[0];
    if (progress >= 1) return points.at(-1);
    const distance = progress * sums.at(-1);
    const index = sums.findIndex((value) => value > distance);
    if (index < 1) return points[0];
    const fraction = (distance - sums[index - 1]) / (sums[index] - sums[index - 1]);
    return points[index - 1].map((coordinate, axis) => coordinate + (points[index][axis] - coordinate) * fraction);
  }

  function createJourney(trip, stocks, route) {
    if (!trip?.events.length || !route?.points.length) return null;
    const events = trip.events.map((event) => ({ ...event, startAt: Date.parse(event.start), endAt: Date.parse(event.end) }));
    const start = events[0].startAt;
    const lineSupply = Date.parse(trip.line_supply);
    const end = Math.max(events.at(-1).endAt, lineSupply);
    const boxesBack = Date.parse(trip.empty_received);
    const stock = new Map();
    for (const row of stocks) {
      if (row.site !== trip.origin && row.site !== trip.destination) continue;
      if (!stock.has(row.site)) stock.set(row.site, []);
      stock.get(row.site).push({ initial: row.initial, history: row.history.map((entry) => ({ ...entry, at: Date.parse(entry.at) })) });
    }
    return { trip, events, start, end, lineSupply, boxesBack, stock, path: measurePath(route.points),
      waits: events.filter(({ kind }) => kind === "wait"),
      load: events.find(({ kind }) => kind === "load").startAt,
      received: Date.parse(trip.received), pickup: Date.parse(trip.pickup_at),
      parts: trip.delivered.reduce((total, lot) => total + lot.quantity, 0),
      boxes: trip.empties.reduce((total, record) => total + record.boxes, 0),
      stops: [...new Set([...events.map(({ startAt }) => startAt), lineSupply, boxesBack, end])]
        .filter((at) => Number.isFinite(at) && start <= at && at <= end).sort((a, b) => a - b) };
  }

  function stateAt(journey, at) {
    const { trip, events, path, stock } = journey;
    const event = events.find(({ startAt, endAt }) => startAt <= at && at < endAt);
    const forward = event?.site === trip.origin;
    const driving = event?.kind === "drive";
    const progress = driving ? (at - event.startAt) / (event.endAt - event.startAt) : 0;
    const point = driving ? positionAt(path, forward ? progress : 1 - progress)
      : (!event || forward ? path.points[0] : path.points.at(-1));
    const load = journey.load <= at && at < journey.received ? { kind: "parts", quantity: journey.parts }
      : journey.pickup <= at && at < journey.boxesBack ? { kind: "boxes", quantity: journey.boxes } : null;
    const inventory = [trip.origin, trip.destination].map((site) => {
      const rows = stock.get(site);
      return rows?.reduce((total, row) => total + (row.history.findLast((entry) => entry.at <= at)?.balance ?? row.initial), 0);
    });
    return { event, before: at < journey.start, forward, driving, waiting: event?.kind === "wait", point, load, inventory,
      supplied: at >= journey.lineSupply, returned: at >= journey.boxesBack };
  }

  function projection([west, south, east, north], width, height, padding) {
    const middle = (north + south) / 2;
    const parallel = Math.cos(middle * Math.PI / 180);
    const scale = Math.min((width - 2 * padding) / ((east - west) * parallel), (height - 2 * padding) / (north - south));
    return ([longitude, latitude]) => [width / 2 + (longitude - (west + east) / 2) * parallel * scale,
      height / 2 + (middle - latitude) * scale];
  }

  function trace(ctx, points, project) {
    ctx.moveTo(...project(points[0]));
    for (let index = 1; index < points.length; index++) ctx.lineTo(...project(points[index]));
  }

  function drawLand(ctx, japan, project) {
    ctx.beginPath();
    for (const polygon of japan) {
      for (const ring of polygon) {
        trace(ctx, ring, project);
        ctx.closePath();
      }
    }
    ctx.fillStyle = "#e0eae0";
    ctx.strokeStyle = "#a5baad";
    ctx.lineWidth = 0.8;
    ctx.fill("evenodd");
    ctx.stroke();
  }

  function drawInset(ctx, japan, route, width, height) {
    const insetWidth = 120;
    const insetHeight = 118;
    ctx.save();
    ctx.translate(width - insetWidth - 12, height - insetHeight - 12);
    ctx.fillStyle = "#f5faf9";
    ctx.strokeStyle = "#bacdc5";
    ctx.fillRect(0, 0, insetWidth, insetHeight);
    ctx.strokeRect(0.5, 0.5, insetWidth - 1, insetHeight - 1);
    const project = projection(overviewBounds, insetWidth, insetHeight, 9);
    drawLand(ctx, japan, project);
    const [x, y] = project(route.points[0]);
    ctx.strokeStyle = "#175e4b";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x - 6, y - 5, 13, 10);
    ctx.restore();
  }

  function mapLabel(ctx, text, x, y) {
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = "#f5faf9";
    ctx.strokeText(text, x, y);
    ctx.fillStyle = "#203d37";
    ctx.fillText(text, x, y);
  }

  function drawSites(ctx, roads, project, active, width, height) {
    const sites = new Map();
    for (const road of roads) {
      sites.set(road.origin.id, road.origin);
      sites.set(road.destination.id, road.destination);
    }
    const priority = new Set([active?.origin.id, active?.destination.id]);
    const markers = [...sites.values()].sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)))
      .map((site) => ({ ...site, point: project(site.point) }))
      .filter(({ point: [x, y] }) => 4 <= x && x <= width - 4 && 4 <= y && y <= height - 4);
    const occupied = markers.map(({ point: [x, y] }) => [x - 5, y - 5, x + 5, y + 5]);
    for (const { point: [x, y], id } of markers) {
      ctx.beginPath();
      ctx.arc(x, y, priority.has(id) ? 4.5 : 3.4, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
      ctx.strokeStyle = "#235548";
      ctx.lineWidth = 1.35;
      ctx.stroke();
    }
    ctx.font = `650 ${roads.length > 1 && width < 430 ? 10 : 12}px system-ui, sans-serif`;
    for (const { point: [x, y], name } of markers) {
      const length = ctx.measureText(name).width;
      const options = [[x + 8, y - 1], [x - length - 8, y - 1], [x - length / 2, y - 13], [x - length / 2, y + 13]];
      for (const [left, center] of options) {
        const box = [left - 2, center - 7, left + length + 2, center + 7];
        if (box[0] < 4 || box[1] < 4 || box[2] > width - 4 || box[3] > height - 4) continue;
        if (occupied.some(([x1, y1, x2, y2]) => box[0] < x2 && box[2] > x1 && box[1] < y2 && box[3] > y1)) continue;
        mapLabel(ctx, name, left, center);
        occupied.push(box);
        break;
      }
    }
  }

  function boundsFor(points) {
    const axes = [points.map(([longitude]) => longitude), points.map(([, latitude]) => latitude)];
    const spans = axes.map((axis) => [Math.min(...axis), Math.max(...axis)]);
    const margins = spans.map(([start, end]) => Math.max(0.08, (end - start) * 0.23));
    return [spans[0][0] - margins[0], spans[1][0] - margins[1], spans[0][1] + margins[0], spans[1][1] + margins[1]];
  }

  function draw(canvas, geography, network, view, active, frames) {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (width < 1 || height < 1) return;
    const pixelRatio = Math.min(globalThis.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * pixelRatio);
    const pixelHeight = Math.round(height * pixelRatio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.fillStyle = "#e2eff1";
    ctx.fillRect(0, 0, width, height);
    const local = view === "local" && active;
    const roads = local ? [active] : network;
    const visible = local ? frames.filter(({ journey }) => journey.trip.route === active.id) : frames;
    const project = projection(local ? active.bounds : overviewBounds, width, height, 17);
    drawLand(ctx, geography, project);

    const moving = new Map(visible.filter(({ state }) => state.driving).map(({ journey, state }) => [journey.trip.route, state]));
    for (const road of roads) {
      ctx.beginPath();
      trace(ctx, road.points, project);
      ctx.lineWidth = road === active ? 6.5 : 4.5;
      ctx.strokeStyle = "#f7faf7";
      ctx.stroke();
      const state = moving.get(road.id);
      ctx.lineWidth = road === active ? 3.6 : 2.3;
      ctx.strokeStyle = state ? (state.forward ? outboundColor : inboundColor) : road === active ? "#235548" : "#7c9790";
      ctx.stroke();
    }
    drawSites(ctx, roads, project, active, width, height);
    if (local && width >= 450) drawInset(ctx, geography, active, width, height);

    const markers = visible.toSorted((a, b) => Number(a.selected) - Number(b.selected) || Number(a.state.waiting) - Number(b.state.waiting));
    for (const { state, selected } of markers) {
      if (!selected && (state.before || !state.event)) continue;
      const [x, y] = project(state.point);
      const radius = selected ? 7.5 : 5;
      ctx.beginPath();
      if (state.waiting) {
        ctx.rect(x - radius, y - radius, radius * 2, radius * 2);
        ctx.fillStyle = waitingColor;
      } else {
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = state.load?.kind === "boxes" || (state.driving && !state.forward) ? inboundColor : outboundColor;
      }
      ctx.fill();
      ctx.lineWidth = selected ? 2.4 : 1.5;
      ctx.strokeStyle = "#fff";
      ctx.stroke();
    }
  }

  function networkFor(input, shapes) {
    const sites = new Map(input.sites.map((site) => [site.id, site.name]));
    return input.routes.flatMap(({ id, origin, destination }) => {
      const shape = shapes[id];
      if (!shape) return [];
      return [{ ...shape, id, bounds: shape.bounds ?? boundsFor(shape.points),
        origin: { id: origin, name: sites.get(origin), point: shape.points[0] },
        destination: { id: destination, name: sites.get(destination), point: shape.points.at(-1) } }];
    });
  }

  function create(panel, data) {
    const find = (id) => panel.querySelector(`#${id}`);
    const map = find("route-canvas");
    const range = find("route-time");
    const clockDisplay = find("route-clock");
    const play = find("route-play");
    const next = find("route-next");
    const picker = find("route-trip");
    const planSwitch = find("route-plans");
    const planButtons = [...planSwitch.querySelectorAll("button[data-map-plan]")];
    const zoom = [...panel.querySelectorAll("button[data-map-view]")];
    const { japan, routes } = data;
    let network = [];
    let journeysByPlan = new Map();
    let journeys = [];
    let shownPlan = null;
    let onPlanChange;
    let focusRoad = null;
    let view = "overview";
    let allStops = [];
    let start = 0;
    let end = 0;
    let at = 0;
    let previousTick = 0;
    const playback = KakudoDom.createPlayback({ intervalMs: 50, onTick() {
      const now = performance.now();
      at = Math.min(end, at + (now - previousTick) * (network.length > 1 ? 1800 : 900));
      previousTick = now;
      if (at === end) playback.pause();
      render();
    } });

    function selectedJourney() {
      return journeys.find((journey) => journey.trip.id === picker.value);
    }

    function nextStop() {
      const stops = view === "local" ? (selectedJourney()?.stops ?? allStops) : allStops;
      return stops.find((stop) => stop > at);
    }

    function showPlan(key, previousTrip) {
      shownPlan = key;
      journeys = journeysByPlan.get(key) ?? [];
      const playable = journeys.length > 0;
      const preferred = journeys.find(({ trip }) => trip.id === previousTrip?.id && trip.route === previousTrip?.route)
        ?? journeys.find(({ trip }) => trip.service === previousTrip?.service && trip.route === previousTrip?.route)
        ?? journeys.find(({ trip }) => trip.route === previousTrip?.route)
        ?? journeys.find(({ trip }) => trip.route === focusRoad?.id) ?? journeys[0];
      picker.replaceChildren(...journeys.map(({ trip }) => new Option(`${trip.origin_name} → ${trip.destination_name} · ${trip.vehicle}`, trip.id)));
      picker.value = preferred?.trip.id ?? "";
      allStops = [...new Set(journeys.flatMap((journey) => journey.stops))].sort((a, b) => a - b);
      play.disabled = range.disabled = !playable;
      find("network-progress").hidden = !playable || network.length < 2;
      find("route-picker").hidden = journeys.length < 2;
      find("route-controls").hidden = !playable;
      find("route-summary").hidden = !playable;
      find("route-unavailable").hidden = playable;
      for (const button of planButtons) button.setAttribute("aria-pressed", String(button.dataset.mapPlan === key));
      onPlanChange(key);
      render();
    }

    function render() {
      const selected = selectedJourney();
      const active = selected ? network.find(({ id }) => id === selected.trip.route) : focusRoad;
      const frames = journeys.map((journey) => ({ journey, state: stateAt(journey, at), selected: journey === selected }));
      panel.dataset.view = view;
      for (const choice of zoom) choice.setAttribute("aria-pressed", String(choice.dataset.mapView === view));
      const mapArea = view === "local" && active ? `${active.origin.name}と${active.destination.name}を結ぶ輸送区間`
        : `本州・四国・九州の輸送地図（${network.length}輸送区間）`;
      const planLabel = planSwitch.hidden ? "" : `・${shownPlan === "baseline" ? "現行案" : "提案"}`;
      map.setAttribute("aria-label", mapArea + planLabel);
      draw(map, japan, network, view, active, frames);
      next.disabled = nextStop() == null;
      if (!selected) return;
      range.value = Math.floor((at - start) / minute);
      const text = clock.format(at);
      clockDisplay.textContent = text;
      range.setAttribute("aria-valuetext", `${text} 日本時間`);
      play.textContent = playback.playing ? "一時停止" : at === end ? "もう一度再生" : "再生";
      const { trip } = selected;
      const { state } = frames.find((frame) => frame.selected);
      const { event } = state;
      const home = state.forward ? trip.origin_name : trip.destination_name;
      const stateName = !event ? `${trip.origin_name}で${state.before ? "出発準備前" : "運行完了"}`
        : state.driving ? `${state.forward ? "往路" : "復路"}を走行中` : `${home}で${activityLabels[event.kind]}`;
      find("route-stage").textContent = `${trip.vehicle}　${stateName}`;
      find("route-wait-detail").hidden = planSwitch.hidden && !selected.waits.length;
      const waitIntervals = selected.waits.map(({ startAt, endAt }) => `${clock.format(startAt)}–${clock.format(endAt)}`);
      find("route-wait").textContent = `${trip.wait_minutes}分${waitIntervals.length ? `（${waitIntervals.join("、")}）` : ""}`;
      find("route-load").textContent = state.load
        ? `${state.load.kind === "parts" ? "部品" : "空箱"} ${number.format(state.load.quantity)}個` : "積荷なし";
      find("route-stock").textContent = state.inventory.map((amount, index) =>
        `${index === 0 ? trip.origin_name : trip.destination_name} ${amount == null ? "—" : `${number.format(amount)}個`}`).join(" ／ ");
      const boxes = !selected.boxes ? "空箱回収なし" : state.returned ? "空箱受入済み" : "空箱受入前";
      find("route-delivery").textContent = `${state.supplied ? "部品供給済み" : "部品供給前"} ／ ${boxes}`;
      if (network.length > 1) {
        const totals = frames.reduce((total, { journey, state }) => {
          total.driving += Number(state.driving);
          total.waiting += Number(state.waiting);
          if (state.supplied) total.supplied += journey.trip.delivered.length;
          if (state.returned) total.boxes += journey.boxes;
          return total;
        }, { driving: 0, waiting: 0, supplied: 0, boxes: 0 });
        find("network-driving").textContent = `${totals.driving} / ${frames.length}便`;
        find("network-waiting").textContent = `${totals.waiting}便`;
        find("network-delivered").textContent = `${totals.supplied}ロット`;
        find("network-boxes").textContent = `${totals.boxes}個`;
      }
    }

    for (const button of zoom) button.addEventListener("click", () => {
      view = button.dataset.mapView;
      render();
    });
    for (const button of planButtons) button.addEventListener("click", () => {
      const key = button.dataset.mapPlan;
      if (key === shownPlan || !journeysByPlan.get(key)?.length) return;
      playback.pause();
      showPlan(key, selectedJourney()?.trip);
    });
    picker.addEventListener("change", render);
    play.addEventListener("click", () => {
      if (!journeys.length) return;
      if (at === end) at = start;
      previousTick = performance.now();
      playback.toggle();
      render();
    });
    next.addEventListener("click", () => {
      const stop = nextStop();
      if (stop == null) return;
      playback.pause();
      at = stop;
      render();
    });
    range.addEventListener("input", () => {
      playback.pause();
      at = Math.min(end, start + range.valueAsNumber * minute);
      render();
    });
    new ResizeObserver(render).observe(map);

    return { setPlans({ input, plans, selected, priorityRoute, compare, onChange }) {
      playback.pause();
      const previouslySelected = selectedJourney()?.trip;
      const previousRoad = focusRoad?.id;
      network = networkFor(input, routes);
      focusRoad = network.find(({ id }) => id === priorityRoute) ?? network[0];
      const hasNetwork = network.length > 1;
      if (focusRoad?.id !== previousRoad) view = hasNetwork ? "overview" : "local";
      journeysByPlan = new Map(Object.entries(plans).filter(([key, plan]) => plan && (compare || key === selected))
        .map(([key, plan]) => [key, plan.trips.map((trip) => createJourney(trip, plan.stocks, routes[trip.route])).filter(Boolean)]));
      const windowJourneys = [...journeysByPlan.values()].flat();
      start = windowJourneys.length ? Math.min(...windowJourneys.map((journey) => journey.start)) : 0;
      end = windowJourneys.length ? Math.max(...windowJourneys.map((journey) => journey.end)) : 0;
      at = start;
      range.max = Math.ceil((end - start) / minute);
      const comparable = compare && [...journeysByPlan.values()].every((plan) => plan.length > 0);
      planSwitch.hidden = !comparable;
      panel.dataset.comparison = String(comparable);
      panel.dataset.network = String(hasNetwork);
      const siteCount = new Set(network.flatMap((road) => [road.origin.id, road.destination.id])).size;
      find("route-network").textContent = `${siteCount}拠点・${network.length}輸送区間`;
      find("route-network").hidden = !hasNetwork;
      find("network-waiting-metric").hidden = !comparable;
      find("route-unavailable").textContent = selected ? "表示用の経路が登録されていません。" : "成立する便があると再生できます。";
      onPlanChange = onChange;
      showPlan(selected, previouslySelected);
    } };
  }

  const api = { measurePath, positionAt, createJourney, stateAt, activityLabels, create };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoLogisticsMap = api;
})();
