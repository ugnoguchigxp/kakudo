(() => {
  "use strict";

  const { AREA, DEFAULTS, DEPOT, LIMITS, DISTRICTS, SPOTS, TRIALS, UNLOAD_TIME_MS, plan } = wasteRouting;
  const { COLORS, draw } = wasteMap;
  const PRESETS = {
    standard: {},
    hill: { hillHeight: 60 },
    pond: { pondRadius: 152 },
    demand: { dailyKg: increased("dailyKg", 0.3), fluctuation: increased("fluctuation", 15) },
  };
  const STATUS = {
    ok: "全スポットを計画済み",
    partial: "一部のスポットに到達不可",
    risk_exceeded: "許容リスクを超過",
    capacity_unavailable: "設定した往復で運び切れない",
    unreachable: "集積スポットに到達不可",
    depot_closed: "集積場に出入りできない",
    empty: "収集対象なし",
  };
  const EXCLUSION = { pond: "池", reserve: "保全区域" };
  const ACCESS_REASON = {
    pond: "池に重なっています", reserve: "保全区域に重なっています",
    access: "ごみ集積場から通れる経路がありません", depot: "集積場に出入りできません",
  };

  const byId = (id) => document.getElementById(id);
  const canvas = byId("map-canvas");
  const surface = byId("map-surface");
  const locationSelect = byId("map-location");
  const fields = Object.keys(LIMITS).map(byId);
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const presets = [...document.querySelectorAll("[data-preset]")];
  const placeButtons = [...document.querySelectorAll("[data-place]")];
  const priorities = [...document.querySelectorAll('input[name="priority"]')];
  const integer = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 0 });
  const decimal = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
  const settingValue = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 5 });
  const tonnes = (kg) => (kg / 1000).toFixed(2);
  const kilograms = (kg) => `${decimal.format(kg)} kg`;
  const spotName = (spot) => `${DISTRICTS[spot.district].name} ${spot.code}`;
  function percent(count) {
    const share = 100 * count / TRIALS;
    const rounded = share.toFixed(2);
    return share > settings.riskLimit && Number(rounded) <= settings.riskLimit ? share.toFixed(3) : rounded;
  }
  const setText = (id, value) => { byId(id).textContent = value; };

  let settings = { ...DEFAULTS };
  let result;
  let timer;
  let placeMode = null;
  let mapSelection = null;
  let focusedTrip = null;
  let assignments = new Map();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function increased(key, amount) {
    const [min, max, step] = LIMITS[key];
    const ticks = Math.round((Math.min(max, DEFAULTS[key] + amount) - min) / step);
    return Number((min + ticks * step).toFixed(5));
  }

  function syncField(field) {
    const value = settings[field.id];
    field.value = value;
    if (field.type !== "range") return;
    const unit = field.dataset.unit;
    const gap = unit === "%" || unit === "日" || unit === "回" ? "" : " ";
    const summary = `${field.dataset.prefix ?? ""}${settingValue.format(value)}${gap}${unit}`;
    field.setAttribute("aria-valuetext", summary);
    field.parentElement.querySelector("output").value = summary;
    field.style.setProperty("--range-fill", `${100 * (value - Number(field.min)) / (Number(field.max) - Number(field.min))}%`);
  }

  function syncPresets() {
    for (const button of presets) {
      const preset = { ...DEFAULTS, ...PRESETS[button.dataset.preset] };
      const match = !button.disabled && Object.keys(preset).every((key) => preset[key] === settings[key]);
      button.setAttribute("aria-pressed", String(match));
    }
  }

  function changeSetting(key, value) {
    settings[key] = value;
    syncPresets();
    schedule();
  }

  function showTab(tab) {
    for (const candidate of tabs) {
      const selected = candidate === tab;
      candidate.setAttribute("aria-selected", String(selected));
      candidate.tabIndex = selected ? 0 : -1;
      byId(candidate.getAttribute("aria-controls")).hidden = !selected;
    }
    if (tab.id !== "tab-terrain") setPlaceMode(null);
  }

  function applyPreset(name) {
    settings = { ...DEFAULTS, ...PRESETS[name] };
    for (const field of fields) syncField(field);
    for (const input of priorities) input.checked = input.value === settings.priority;
    showTab(byId(name === "demand" ? "tab-demand" : "tab-terrain"));
    setPlaceMode(null);
    mapSelection = null;
    syncPresets();
    schedule();
  }

  function setPlaceMode(mode) {
    placeMode = mode;
    for (const button of placeButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.place === mode));
    }
    surface.classList.toggle("placing", mode !== null);
    byId("map-placement-tip").hidden = !mode;
    if (mode) setText("map-placement-tip", `地図上を選んで${mode === "hill" ? "丘" : "池"}を移動`);
  }

  function position(node, x, y) {
    node.style.left = `${100 * x / AREA.width}%`;
    node.style.top = `${100 * y / AREA.height}%`;
  }

  function makeMarker(point, type) {
    const depot = type === "depot";
    const button = element("button", `map-marker ${depot ? "depot-marker" : "spot-marker"}`);
    button.type = "button";
    button.tabIndex = -1;
    button.append(element("span", "marker-symbol", depot ? "" : point.code));
    if (depot) {
      const label = element("span", "marker-label", DEPOT.name);
      label.append(element("small", "", "出発・荷下ろし"));
      button.append(label);
    }
    position(button, point.x, point.y);
    button.addEventListener("click", () => selectOnMap(type, depot ? DEPOT.id : point.index));
    byId("map-markers").append(button);
    return button;
  }

  const depotMarker = makeMarker(DEPOT, "depot");
  const spotMarkers = SPOTS.map((spot) => makeMarker(spot, "spot"));
  const spotOptions = SPOTS.map((spot) => {
    const option = new Option(spotName(spot), String(spot.index));
    locationSelect.add(option);
    return option;
  });

  function drawMap() {
    draw(canvas, result, focusedTrip);
  }

  function selectOnMap(type, id) {
    const same = mapSelection?.type === type && mapSelection.id === id;
    mapSelection = same || type === null ? null : { type, id };
    updateMarkers();
    showMapNote();
  }

  function plannedVisits() {
    const visits = new Map();
    for (const [index, trip] of (result.trips ?? []).entries()) {
      for (const stop of trip.stops) {
        if (!visits.has(stop.index)) visits.set(stop.index, []);
        visits.get(stop.index).push({ trip: index, households: stop.households });
      }
    }
    return visits;
  }

  function updateMarkers() {
    if (mapSelection?.type === "spot" && !result.spots[mapSelection.id].households) mapSelection = null;
    locationSelect.value = mapSelection?.type === "depot" ? "depot" : String(mapSelection?.id ?? "");
    for (const spot of result.spots) {
      const marker = spotMarkers[spot.index];
      marker.hidden = spot.households === 0;
      const visits = assignments.get(spot.index) ?? [];
      const highlighted = visits.find((visit) => visit.trip === focusedTrip);
      const trip = (highlighted ?? visits[0])?.trip;
      marker.style.setProperty("--marker-color", trip === undefined ? "#52665a" : COLORS[trip]);
      marker.classList.toggle("unreachable", Boolean(spot.unavailable));
      marker.classList.toggle("faded", focusedTrip !== null && !highlighted && !spot.unavailable);
      const status = spot.unavailable ? "、収集に行けません" : "";
      const label = `集積スポット ${spotName(spot)}、${spot.households} 世帯${status}`;
      const option = spotOptions[spot.index];
      option.hidden = option.disabled = marker.hidden;
      option.textContent = label;
      marker.setAttribute("aria-label", label);
      marker.title = label;
      marker.setAttribute("aria-pressed", String(mapSelection?.type === "spot" && mapSelection.id === spot.index));
    }
    depotMarker.firstElementChild.textContent = result.depotClosed ? "×" : "";
    depotMarker.classList.toggle("excluded", Boolean(result.depotClosed));
    depotMarker.setAttribute("aria-label", result.depotClosed ? `${DEPOT.name}、出入りできません` : `${DEPOT.name}、出発・荷下ろし`);
    depotMarker.setAttribute("aria-pressed", String(mapSelection?.type === "depot"));
  }

  function capacityMessage() {
    if (result.minimumTrips > result.settings.maxTrips) {
      return `1便の積載上限が${kilograms(result.settings.capacityKg)}なら、収集可能なごみの標準量を運ぶのに最低${result.minimumTrips}往復必要です。計画上限は${result.settings.maxTrips}往復です。`;
    }
    return "設定した積載上限と往復回数に収まる巡回候補がありません。";
  }

  function spotMessage(spot) {
    const visits = assignments.get(spot.index) ?? [];
    const kg = spot.households * result.settings.dailyKg * result.settings.intervalDays;
    const detail = `${spotName(spot)} · ${integer.format(spot.households)} 世帯 · 標準 ${kilograms(kg)}`;
    if (!spot.households) return `${spotName(spot)} · 対象世帯なし`;
    if (spot.unavailable) return `${detail} · ${ACCESS_REASON[spot.unavailable]}`;
    if (visits.length === 1) return `${detail} · ${visits[0].trip + 1}便目で収集`;
    if (!visits.length) return `${detail} · 便の割り当てなし`;
    const division = visits.map(({ trip, households }) => `${trip + 1}便目 ${households}世帯分`).join("、");
    return `${detail} · ${division}`;
  }

  function showMapNote() {
    const { coverage } = result;
    const capacity = result.status === "capacity_unavailable" ? capacityMessage() : "";
    let message = "地図か一覧で地点を選ぶと、世帯数と収集する便が分かります。";
    if (mapSelection?.type === "depot" || result.depotClosed && !mapSelection) {
      if (result.depotClosed) message = `${DEPOT.name}が${EXCLUSION[result.depotClosed]}に重なっているため出発できません。`;
      else {
        const count = result.trips?.length ?? 0;
        message = `${DEPOT.name} · 各便の出発・荷下ろし先${count ? ` · ${count}回荷下ろし（1回${UNLOAD_TIME_MS / 60000}分）` : ""}`;
      }
    } else if (mapSelection?.type === "spot") {
      message = spotMessage(result.spots[mapSelection.id]);
    } else if (capacity) {
      message = capacity;
    } else if (coverage.servedSpots < coverage.targetSpots) {
      message = `到達できない集積スポットは ${coverage.targetSpots - coverage.servedSpots} か所・${coverage.targetHouseholds - coverage.servedHouseholds} 世帯分です。`;
    } else if (result.status === "risk_exceeded") {
      message = "追加往復リスクの許容値を満たす候補が見つからなかったため、リスクが最も低い参考案を表示しています。";
    }
    setText("map-note", capacity && mapSelection ? `${message}。${capacity}` : message);
  }

  function renderMap() {
    const hill = byId("hill-label");
    hill.hidden = !settings.hillHeight && !settings.reserveRadius;
    hill.textContent = settings.hillHeight ? `みどり丘 · ${settings.hillHeight} m` : "保全区域";
    position(hill, Math.min(995, Math.max(85, settings.hillX)), Math.min(537, Math.max(22, settings.hillY)));
    const pond = byId("pond-label");
    pond.hidden = settings.pondRadius < 24;
    position(pond, Math.min(1035, Math.max(45, settings.pondX)), Math.min(537, Math.max(22, settings.pondY)));
    const state = byId("route-state");
    state.dataset.state = result.status;
    state.textContent = STATUS[result.status];
    drawMap();
    updateMarkers();
    showMapNote();
  }

  function renderMetrics() {
    const routed = Boolean(result.trips);
    const { targetSpots, servedSpots, targetHouseholds, servedHouseholds, excludedHouseholds } = result.coverage;
    const exclusion = excludedHouseholds ? ` · 地形と重なる ${integer.format(excludedHouseholds)} 世帯を対象外` : "";
    setText("map-meta", `集積スポット ${targetSpots} か所 · ${integer.format(targetHouseholds)} 世帯${exclusion}`);
    setText("covered-spots", servedSpots);
    setText("target-spots", ` / ${targetSpots} か所`);
    setText("household-coverage", `${integer.format(servedHouseholds)} / ${integer.format(targetHouseholds)} 世帯`);
    byId("coverage-metric").classList.toggle("incomplete", servedSpots < targetSpots);
    setText("duration", routed ? integer.format(Math.round(result.durationMs / 60000)) : "—");
    setText("travel-note", routed ? `走行 ${(result.meters / 1000).toFixed(2)} km・収集と荷下ろしを含む` : "走行計画なし");
    setText("demand-total", tonnes(result.totalLoad.medianKg));
    setText("risk", routed ? percent(result.failures) : "—");
    setText("risk-limit", `許容値 ${settings.riskLimit}%`);
    byId("risk-metric").dataset.state = routed && !result.riskSatisfied ? "risk_exceeded" : result.status;
    setText("trip-count", routed ? result.trips.length : "—");
    setText("capacity-note", `上限 ${kilograms(settings.capacityKg)} / 便`);
    setText("fermi", `${integer.format(targetHouseholds)} 世帯 × ${settingValue.format(settings.dailyKg)} kg × ${settings.intervalDays} 日 ＝ ${tonnes(result.nominalKg)} t（標準）`);
    setText("demand-range", `試算の10〜90%点　${tonnes(result.totalLoad.p10Kg)}〜${tonnes(result.totalLoad.p90Kg)} t`);
  }

  function focusTrip(index) {
    focusedTrip = focusedTrip === index ? null : index;
    const view = String(focusedTrip ?? "all");
    for (const button of document.querySelectorAll("[data-trip-view]")) {
      button.setAttribute("aria-pressed", String(button.dataset.tripView === view));
    }
    drawMap();
    updateMarkers();
  }

  function tripButton(index, label) {
    const button = element("button", "trip-button", label);
    button.type = "button";
    button.dataset.tripView = index === null ? "all" : index;
    button.style.setProperty("--trip-color", index === null ? "#355d4b" : COLORS[index]);
    button.setAttribute("aria-pressed", String(index === focusedTrip));
    button.setAttribute("aria-label", index === null ? "すべての便を地図に表示" : `${index + 1}便目のルートを地図で強調`);
    button.addEventListener("click", () => focusTrip(index));
    return button;
  }

  function renderTripControls() {
    const controls = byId("map-trips");
    controls.replaceChildren();
    const selectable = (result.trips?.length ?? 0) > 1;
    controls.hidden = !selectable;
    if (selectable) {
      controls.append(tripButton(null, "全便"));
      for (const [index] of result.trips.entries()) controls.append(tripButton(index, `${index + 1}便目`));
    }
  }

  function tripLoad(trip, index) {
    const box = element("div", "trip-load");
    const label = element("p", "trip-load-label");
    const numeric = element("strong", "", `${kilograms(trip.nominalKg)} / ${kilograms(settings.capacityKg)}`);
    label.append("標準積載 ", numeric);
    const meter = element("div", "trip-load-meter");
    meter.setAttribute("aria-hidden", "true");
    const fill = element("div");
    fill.style.width = `${100 * trip.nominalKg / settings.capacityKg}%`;
    fill.style.background = COLORS[index];
    meter.append(fill);
    const remaining = settings.capacityKg - trip.nominalKg;
    const detail = element("p", "trip-load-detail", `空き ${kilograms(remaining)} · 90%点 ${kilograms(trip.load.p90Kg)}`);
    box.append(label, meter, detail);
    return box;
  }

  function renderItinerary() {
    const list = byId("trip-list");
    list.replaceChildren();
    if (!result.trips) {
      setText("plan-description", "");
      let text = "集積場から収集できるスポットがありません。";
      if (result.status === "empty") text = "収集対象の集積スポットがありません。";
      if (result.status === "capacity_unavailable") text = capacityMessage();
      list.append(element("p", "empty-state", text));
      return;
    }
    if (!result.riskSatisfied) setText("plan-description", "追加往復リスクが最も低かった参考案を表示。");
    else {
      const objective = settings.priority === "time" ? "所要時間" : "走行距離";
      const scope = result.status === "partial" ? "到達できるスポットの計画。" : "";
      setText("plan-description", `${scope}比較した案のうち、許容リスク内で${objective}が最小。`);
    }
    for (const [index, trip] of result.trips.entries()) {
      const entry = element("div", "trip-entry");
      const head = element("div", "trip-head");
      head.append(tripButton(index, `${index + 1}便目`),
        element("p", "trip-stats", `${trip.stops.length} スポット · ${trip.households} 世帯分 · ${(trip.meters / 1000).toFixed(2)} km`));
      const order = element("ol", "trip-stops");
      order.append(element("li", "", DEPOT.name));
      for (const stop of trip.stops) {
        const item = element("li", "", stop.code);
        item.title = spotName(stop);
        item.setAttribute("aria-label", spotName(stop));
        order.append(item);
      }
      order.append(element("li", "", "集積場で荷下ろし"));
      entry.append(head, tripLoad(trip, index), order);
      list.append(entry);
    }
  }

  function renderRisk() {
    const chart = byId("risk-chart");
    const comparison = byId("risk-comparison");
    chart.replaceChildren();
    comparison.hidden = true;
    if (!result.trips) {
      chart.append(element("p", "empty-state", "ルートが決まると積載量の分布を表示します。"));
      return;
    }

    const load = result.peakLoad;
    const low = Math.max(0, 500 * Math.floor((Math.min(load.minimumKg, settings.capacityKg) - 100) / 500));
    const high = 500 * Math.ceil((Math.max(load.maximumKg, settings.capacityKg) + 100) / 500);
    const count = 24;
    const bins = Array.from({ length: count }, () => [0, 0]);
    for (const grams of result.peakLoads) {
      const kg = grams / 1000;
      const index = Math.min(count - 1, Math.floor(count * (kg - low) / (high - low)));
      bins[index][Number(kg > settings.capacityKg)] += 1;
    }
    const maximum = Math.max(...bins.map(([within, exceeds]) => within + exceeds));
    const histogram = element("div", "histogram");
    histogram.setAttribute("aria-hidden", "true");
    const plot = element("div", "histogram-plot");
    const bars = element("div", "histogram-bars");
    for (const [within, exceeds] of bins) {
      const bar = element("div", "histogram-bar");
      bar.style.height = `${100 * (within + exceeds) / maximum}%`;
      const over = element("span", "bar-over");
      over.style.flexGrow = exceeds;
      const under = element("span", "bar-under");
      under.style.flexGrow = within;
      bar.append(over, under);
      bars.append(bar);
    }
    const capacity = element("div", "histogram-limit");
    capacity.style.left = `${100 * (settings.capacityKg - low) / (high - low)}%`;
    plot.append(bars, capacity);
    const axis = element("div", "histogram-axis");
    axis.append(element("span", "", `${(low / 1000).toFixed(1)} t`), element("span", "", `${(high / 1000).toFixed(1)} t`));
    histogram.append(plot, axis);
    const limit = element("p", "histogram-key", `積載上限 ${decimal.format(settings.capacityKg / 1000)} t`);
    limit.prepend(element("span", "key-line"));
    const summary = element("div", "risk-quantiles");
    summary.append(
      element("span", "", `中央値 ${tonnes(load.medianKg)} t`),
      element("span", "", `90%点 ${tonnes(load.p90Kg)} t`),
      element("span", "", `追加往復が必要 ${integer.format(result.failures)} / ${integer.format(TRIALS)} 日`),
    );
    chart.append(limit, histogram, summary);
    if (result.trips.length > 1) {
      comparison.textContent = `同じ収集範囲を1往復で運ぶと仮定した場合、積載上限を超える確率は ${percent(result.oneTripFailures)}%。`;
      comparison.hidden = false;
    }
  }

  function render() {
    result = plan(settings);
    assignments = plannedVisits();
    focusedTrip = null;
    renderMetrics();
    renderTripControls();
    renderMap();
    renderItinerary();
    renderRisk();
  }

  function schedule() {
    clearTimeout(timer);
    byId("route-state").dataset.state = "pending";
    setText("route-state", "再計算中");
    timer = setTimeout(render, 55);
  }

  for (const field of fields) {
    const [min, max, step] = LIMITS[field.id];
    Object.assign(field, { min, max, step });
    syncField(field);
    field.addEventListener(field.type === "range" ? "input" : "change", () => {
      const input = field.valueAsNumber;
      if (Number.isFinite(input)) {
        const aligned = min + Math.round((input - min) / step) * step;
        const value = Math.min(max, Math.max(min, Number(aligned.toFixed(5))));
        changeSetting(field.id, value);
      }
      syncField(field);
    });
  }
  for (const input of priorities) {
    input.addEventListener("change", () => changeSetting("priority", input.value));
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => showTab(tab));
    tab.addEventListener("keydown", (event) => {
      const next = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tabs[next].focus();
      showTab(tabs[next]);
    });
  }
  for (const button of presets) button.addEventListener("click", () => applyPreset(button.dataset.preset));
  const demandPreset = presets.find((button) => button.dataset.preset === "demand");
  demandPreset.disabled = Object.entries(PRESETS.demand).every(([key, value]) => DEFAULTS[key] === value);
  locationSelect.addEventListener("change", () => {
    const value = locationSelect.value;
    if (value === "depot") selectOnMap("depot", DEPOT.id);
    else if (value === "") selectOnMap(null);
    else selectOnMap("spot", Number(value));
  });
  byId("reset").addEventListener("click", () => applyPreset("standard"));
  for (const button of placeButtons) {
    button.addEventListener("click", () => setPlaceMode(placeMode === button.dataset.place ? null : button.dataset.place));
  }
  surface.addEventListener("click", (event) => {
    if (event.detail === 0 || !placeMode && event.target.closest("button")) return;
    if (!placeMode) {
      selectOnMap(null);
      return;
    }
    event.stopPropagation();
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * AREA.width / rect.width;
    const y = (event.clientY - rect.top) * AREA.height / rect.height;
    for (const [axis, value] of [["X", x], ["Y", y]]) {
      const key = placeMode + axis;
      const [min, max] = LIMITS[key];
      settings[key] = Math.min(max, Math.max(min, Math.round(value)));
      syncField(byId(key));
    }
    setPlaceMode(null);
    syncPresets();
    schedule();
  }, { capture: true });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && placeMode) setPlaceMode(null);
  });
  new ResizeObserver(() => { if (result) drawMap(); }).observe(surface);
  render();
})();
