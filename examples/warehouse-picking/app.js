(() => {
  "use strict";

  const { DEFAULT_SEED, MAX_DEMO_ROBOTS, PRESETS, createScenario } = globalThis.WarehousePickingScenario;
  const { compareId } = globalThis.Kakudo.warehouse.scenario;
  const { POLICIES } = globalThis.Kakudo.warehouse.policies;
  const { simulate, snapshotAt } = globalThis.Kakudo.warehouse.engine;
  const { overlapSeconds, prepareReplay, sceneAt } = globalThis.Kakudo.warehouse.replay;
  const { byId: el, fieldNumber, numberFormat, showError: displayError } = globalThis.KakudoFormat;
  const { el: node, setOptions, createPlayback } = globalThis.KakudoDom;
  const { replaceRows } = globalThis.KakudoTable;
  const { observeResize } = globalThis.KakudoChart;
  const scenarioInput = el("scenario");
  const seedInput = el("seed");
  const robotsInput = el("robots");
  const readyInput = el("replenishment-ready");
  const trafficInput = el("avoid-congestion");
  const shelfInput = el("shelf");
  const timeline = el("replay-time");
  const flat = globalThis.WarehousePickingMap.create(el("floor"), { onSelect: selectShelf });
  const playback = createPlayback({ animationFrame: true, onTick: tick });
  const digits = numberFormat();
  const percent = numberFormat({ style: "percent", maximumFractionDigits: 1 });
  const routes = { P: "ピック", R: "補充", RP: "補充 → ピック", PR: "ピック → 補充", URP: "急ぎをピック → 補充 → 残りをピック" };
  const stationNames = { pick: "ピック台", replenish: "補充台" };
  const fields = [
    { input: seedInput, key: "seed", label: "乱数シード", unit: "" },
    { input: robotsInput, key: "robotCount", label: "ロボット台数", unit: "台" },
    { input: readyInput, key: "replenishmentReadyAt", label: "補充台が空く時刻", unit: "秒" },
  ];
  const comparisonBody = el("comparison-rows");
  const columnLabels = Array.from(comparisonBody.parentElement.tHead.rows[0].cells, cell => cell.textContent);
  let applied = null;
  let policyId = "adaptive";
  let selectedShelf = null;
  let time = 0;
  let lastFrame = null;
  let lastSnapshot = null;
  let lastShelfHistory = null;
  let lastShelfEvent = null;
  let invalidInput = null;
  let solid = null;
  let show3d = false;
  let solidFailed = false;
  let overlapJob = null;

  function formattedClock(seconds) {
    const value = Math.floor(seconds);
    return String(Math.floor(value / 60)).padStart(2, "0") + ":" + String(value % 60).padStart(2, "0");
  }

  function eventTime(seconds) {
    if (seconds === null) return "この便では残作業あり";
    return applied.scenario.horizon <= 180 ? seconds + "秒" : formattedClock(seconds);
  }

  function duration(seconds) {
    const value = Math.round(seconds);
    if (value < 60) return digits.format(value) + "秒";
    const minutes = Math.floor(value / 60);
    const remainder = value % 60;
    return digits.format(minutes) + "分" + (remainder ? String(remainder).padStart(2, "0") + "秒" : "");
  }

  function currentResult() {
    return applied.results.get(policyId);
  }

  function setPresetDefaults() {
    const preset = PRESETS[scenarioInput.value];
    robotsInput.value = preset.robotCount;
    readyInput.max = preset.horizon;
    readyInput.value = preset.replenishmentReadyAt;
  }

  function showSettingsError(message, field = null) {
    invalidInput = field;
    const suffix = applied && message ? " 現在の表示は適用済みの条件による結果です。" : "";
    displayError("settings-error", message + suffix);
    for (const { input } of fields) {
      if (input === field) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", "settings-error");
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    }
    field?.focus();
  }

  function markDraft() {
    if (invalidInput?.validity.valid) showSettingsError("");
    if (!applied) return;
    const { scenario } = applied;
    const same = scenarioInput.value === scenario.key && seedInput.valueAsNumber === scenario.seed
      && robotsInput.valueAsNumber === scenario.robots.length && readyInput.valueAsNumber === scenario.replenishmentReadyAt
      && trafficInput.checked === scenario.avoidCongestion;
    el("settings-status").textContent = same ? "" : "条件に未適用の変更があります。";
  }

  function showAppliedSettings() {
    const { scenario } = applied;
    el("applied-settings").textContent = "適用済み　" + scenario.label + " ／ シード " + scenario.seed
      + " ／ ロボット " + scenario.robots.length + "台 ／ 補充台利用開始 " + scenario.replenishmentReadyAt + "秒"
      + " ／ " + (scenario.avoidCongestion ? "通路予約" : "最短経路");
    el("comparison-period").textContent = "観測期間 00:00–" + formattedClock(scenario.horizon);
    el("duration").textContent = "全長 " + formattedClock(scenario.horizon);
  }

  function renderComparison() {
    const rows = POLICIES.map(policy => {
      const { metrics } = applied.results.get(policy.id);
      const button = node("button", { text: policy.label, attrs: { type: "button" } });
      button.addEventListener("click", () => selectPolicy(policy.id));
      function metric(value, detail) {
        const content = document.createDocumentFragment();
        content.append(value, node("span", { text: detail }));
        return content;
      }

      return [
        button,
        metric(metrics.onTimeRate === null ? "対象なし" : percent.format(metrics.onTimeRate),
          metrics.onTimeOrders + " / " + metrics.dueOrders + "件"),
        metrics.completedOrders + " / " + metrics.remainingOrders + "件",
        metric(metrics.averageReplenishmentSeconds === null ? "対象なし" : duration(metrics.averageReplenishmentSeconds),
          "補充済み " + metrics.replenishedUnits + "個 ／ 待ち " + metrics.unreplenishedUnits + "個"),
        digits.format(metrics.shelfCalls) + "回",
        applied.scenario.avoidCongestion ? metric(duration(metrics.aisleWaitSeconds), "迂回 " + metrics.detours + "回") : "集計対象外",
        duration(metrics.robotBusySeconds),
      ];
    });
    replaceRows(comparisonBody, rows, { rowHeaderColumn: 0, columnLabels });
    for (const [index, policy] of POLICIES.entries()) comparisonBody.rows[index].dataset.policy = policy.id;
    markPolicy();
  }

  function markPolicy() {
    for (const button of el("policy-picker").children) {
      button.setAttribute("aria-pressed", String(button.dataset.policy === policyId));
    }
    for (const row of comparisonBody.rows) {
      const selected = row.dataset.policy === policyId;
      row.dataset.selected = selected;
      row.querySelector("button").setAttribute("aria-pressed", String(selected));
    }
  }

  function renderStock(shelf) {
    const quantities = [shelf.stock, shelf.reserved, shelf.projected];
    const skus = new Set(quantities.flatMap(stock => Object.keys(stock)));
    const body = el("shelf-stock");
    if (skus.size) {
      const rows = [...skus].sort(compareId).map(sku => [
        sku, ...quantities.map(stock => Object.hasOwn(stock, sku) ? stock[sku] : 0),
      ]);
      replaceRows(body, rows, { rowHeaderColumn: 0 });
    } else {
      body.replaceChildren(node("tr", {
        children: node("td", { text: "在庫と引当は0個です。", attrs: { colspan: 4 } }),
      }));
    }
  }

  function explain(trip) {
    const comparison = trip.reason.otherSequence ?? trip.reason.runnerUp;
    const chosen = routes[trip.route] + "。";
    if (!comparison) return chosen + "引当と作業台の枠を確保できた作業順です。";
    const other = comparison.podId === trip.podId ? routes[comparison.route] : comparison.podId + "の便";
    const { criterion, deadlineOrder } = comparison;
    if (criterion === "on-time" && deadlineOrder) {
      return chosen + deadlineOrder.id + "の締切は" + eventTime(deadlineOrder.due) + "。この便の完了見込みは"
        + eventTime(deadlineOrder.chosenAt) + "、" + other + "では" + eventTime(deadlineOrder.otherAt) + "です。";
    }
    if (criterion === "replenishment") {
      return chosen + "期限内に補充できる数量は" + comparison.chosenReplenishment + "個。" + other
        + "の" + comparison.otherReplenishment + "個より多くなります。";
    }
    if (criterion === "progress") return chosen + "より早い締切の注文から多くの商品を取れる便です。";
    if (criterion === "busy-time") {
      const waiting = comparison.chosenAisleWait === comparison.otherAisleWait ? ""
        : "通路待ちはこの便で" + duration(comparison.chosenAisleWait) + "、" + other + "で"
          + duration(comparison.otherAisleWait) + "です。";
      return chosen + "ロボットの拘束は" + duration(comparison.chosenBusy) + "で、" + other + "の"
        + duration(comparison.otherBusy) + "より短い見込みです。" + waiting;
    }
    return chosen + "同点の候補は棚・ロボット・作業順・対象IDの順で選びます。";
  }

  function historyStep(list, clock, start, end, label) {
    const status = clock >= end ? "実績" : clock >= start ? "作業中" : "予定";
    list.append(node("li", {
      attrs: { "data-stage": clock >= end ? "complete" : "planned" },
      children: [
        node("span", { text: status + " " + eventTime(end), className: "event-time" }),
        node("span", { text: label }),
      ],
    }));
  }

  function renderTrip(trip, now) {
    const title = node("h3", { text: trip.id + " · " + trip.robotId + " · " + routes[trip.route] });
    const steps = node("ol", { className: "trip-steps" });
    const stages = [{ start: trip.departure, end: trip.departure, label: "保管位置から棚を運び出す" }];
    for (const move of trip.moves) {
      for (const wait of move.waits) {
        stages.push({ ...wait, label: "通路が空くまで" + duration(wait.end - wait.start) + "待機" });
      }
      if (move.detour) {
        stages.push({ start: move.departure, end: move.end, label: "迂回して移動（" + digits.format(move.distance) + "m）" });
      }
    }
    for (const visit of trip.visits) {
      const name = stationNames[visit.station];
      if (visit.start > visit.arrive) {
        stages.push({ start: visit.arrive, end: visit.start, label: name + "で" + duration(visit.start - visit.arrive) + "待機" });
      }
      for (const work of visit.actions) {
        const description = work.kind === "pick" ? work.orderId + "をピック" : work.receiptId + "を補充";
        stages.push({
          start: work.start, end: work.end,
          label: work.id + "　" + description + "　" + work.sku + " ×" + work.quantity,
        });
      }
    }
    stages.push({ start: trip.end, end: trip.end, label: "格納・ロボット解放" });
    stages.sort((a, b) => a.end - b.end || a.start - b.start);
    for (const stage of stages) historyStep(steps, now, stage.start, stage.end, stage.label);
    return node("li", { className: "trip card", children: [title, steps] });
  }

  function renderShelf(snapshot, history) {
    const shelf = snapshot.shelves.find(entry => entry.id === selectedShelf);
    shelfInput.value = selectedShelf;
    const state = {
      stored: shelf.tripId ? "確保済み・空車が接近中" : "保管中",
      moving: "搬送中",
      waiting: stationNames[shelf.station] + "待ち",
      working: stationNames[shelf.station] + "で作業中",
    }[shelf.phase];
    const route = currentResult().byId.get(shelf.tripId);
    const aisleWaiting = route?.moves.some(move => move.waits.some(wait => wait.start <= snapshot.time && snapshot.time < wait.end));
    el("shelf-state").textContent = aisleWaiting ? "通路待ち" : state;
    renderStock(shelf);
    const trips = history.trips.filter(trip => trip.start <= snapshot.time);
    const latest = trips.at(-1);
    el("dispatch-reason").hidden = !latest;
    el("history-empty").hidden = !!latest;
    el("reason").textContent = latest ? explain(latest) : "";
    el("shelf-history").replaceChildren(...trips.reverse().map(trip => renderTrip(trip, snapshot.time)));
  }

  function render() {
    if (!applied) return;
    const result = currentResult();
    const snapshot = snapshotAt(result, time);
    timeline.value = Math.floor(time);
    timeline.setAttribute("aria-valuetext", formattedClock(time) + " ／ " + formattedClock(result.horizon));
    el("clock").textContent = formattedClock(time);
    el("clock").dateTime = "PT" + Math.floor(time) + "S";
    el("playback-state").textContent = time >= result.horizon ? "試算終了" : playback.playing ? "再生中" : "一時停止";
    el("next-event").disabled = time >= result.horizon;
    const scene = sceneAt(result.replay, time);
    const congested = congestedRobots(scene);
    (show3d ? solid : flat).draw({ scene, congested, snapshot, trips: result.byId, time, selectedShelf });
    renderWaiting(result.replay, scene);
    if (lastSnapshot !== snapshot) {
      const { completedOrders, remainingOrders, unreplenishedUnits, aisleWaitingRobots } = snapshot.metrics;
      el("live-counts").textContent = "注文完了 " + completedOrders + "件 ／ 未完了 " + remainingOrders
        + "件 ／ 補充待ち " + unreplenishedUnits + "個"
        + (applied.scenario.avoidCongestion ? " ／ 通路待ち " + aisleWaitingRobots + "台" : "");
      lastSnapshot = snapshot;
    }
    const history = result.byShelf.get(selectedShelf);
    const lastEvent = history.eventTimes.findLast(at => at <= snapshot.time);
    if (lastShelfHistory !== history || lastShelfEvent !== lastEvent) {
      renderShelf(snapshot, history);
      lastShelfHistory = history;
      lastShelfEvent = lastEvent;
    }
  }

  // 目立たせる混雑。通路待ちの車と、2台以上が待つ作業台の列。
  function congestedRobots({ robots }) {
    return new Set(robots.filter(({ id, state, node }) => state === "aisle-wait"
      || (state === "queue" && robots.some(other => other.id !== id && other.state === "queue" && other.node === node)))
      .map(({ id }) => id));
  }

  function renderWaiting(replay, scene) {
    const names = robots => robots.map(({ id, shelfId }) => id + (shelfId ? "（" + shelfId + "）" : "")).join("、");
    const parts = Object.entries(stationNames).flatMap(([station, name]) => [["work", "で作業中"], ["queue", "待ち"]].map(([state, label]) => [
      name + label, scene.robots.filter(robot => robot.state === state && robot.node === replay.stations[station].node),
    ]));
    parts.push(["通路待ち", scene.robots.filter(({ state }) => state === "aisle-wait")]);
    const text = parts.filter(([, robots]) => robots.length).map(([name, robots]) => name + " " + names(robots)).join(" ／ ");
    const list = el("waiting-list");
    const content = text || "作業中と待ちの車はありません。";
    if (list.textContent !== content) list.textContent = content;
  }

  // 3Dの部品は、初めて選んだときに作る。
  function showView(next3d) {
    const { replay } = currentResult();
    if (next3d && replay.scale !== null && !solid && !solidFailed) {
      const host = el("floor-3d");
      host.hidden = false;
      solid = globalThis.WarehousePickingScene.create(host, {
        onSelect: selectShelf,
        onLost() { solid = null; solidFailed = true; showView(false); render(); },
      });
      solidFailed = !solid;
      solid?.load(applied.scenario, replay);
    }
    const available = replay.scale !== null && !solidFailed;
    show3d = next3d && available;
    el("floor").hidden = show3d;
    el("floor-3d").hidden = !show3d;
    el("camera-picker").hidden = !show3d;
    el("show-3d").disabled = !available;
    el("show-2d").setAttribute("aria-pressed", String(!show3d));
    el("show-3d").setAttribute("aria-pressed", String(show3d));
    el("view-note").textContent = replay.scale === null ? "この条件は縮尺なしの図です。区間ごとに縮尺が違うため、2Dだけで表示します。"
      : solidFailed ? "このブラウザーではWebGL 2を使えないため、2Dで表示します。" : "";
  }

  function chooseCamera(view) {
    solid?.setView(view);
    for (const button of el("camera-picker").children) button.setAttribute("aria-pressed", String(button.dataset.view === view));
  }

  // 画面を止めないように、60秒分ずつ数える。
  function countOverlap(result) {
    clearTimeout(overlapJob);
    const { replay } = result;
    const note = el("overlap-note");
    if (replay.scale === null) {
      note.textContent = "この条件は縮尺なしの図なので、車どうしの重なりは数えていません。";
      return;
    }
    function show() {
      note.textContent = "それでも、車の中心どうしが1 m 未満に近づいて重なって見える時間が、この方式の全"
        + duration(replay.horizon) + "のうち" + digits.format(result.overlap.whole) + "秒（1秒刻み）、"
        + result.overlap.fine.toFixed(1) + "秒（0.1秒刻み）残ります。";
    }
    if (result.overlap) {
      show();
      return;
    }
    note.textContent = "車どうしが重なって見える時間を数えています。";
    let start = 0;
    let whole = 0;
    let fine = 0;
    function next() {
      const end = Math.min(replay.horizon, start + 60);
      whole += overlapSeconds(replay, 1, start, end);
      fine += overlapSeconds(replay, 10, start, end);
      start = end;
      if (start < replay.horizon) overlapJob = setTimeout(next);
      else {
        result.overlap = { whole, fine };
        show();
      }
    }
    overlapJob = setTimeout(next);
  }

  // 方式か条件が変わったとき、両方の描画に同じ場所の計算を渡す。
  function loadViews() {
    const result = currentResult();
    flat.load(applied.scenario, result.replay);
    solid?.load(applied.scenario, result.replay);
    showView(show3d);
    countOverlap(result);
  }

  function pause() {
    playback.pause();
    lastFrame = null;
    el("play").textContent = "再生";
  }

  function tick(timestamp) {
    const horizon = currentResult().horizon;
    const elapsed = lastFrame === null ? 0 : Math.min(.25, (timestamp - lastFrame) / 1000);
    lastFrame = timestamp;
    const speed = Number(el("speed").value) || Math.max(3, horizon / 40);
    time = Math.min(horizon, time + elapsed * speed);
    if (time >= horizon) pause();
    render();
  }

  function selectPolicy(id) {
    if (!applied) return;
    pause();
    policyId = id;
    markPolicy();
    loadViews();
    render();
  }

  function selectShelf(id) {
    if (!applied || !currentResult().byShelf.has(id)) return;
    selectedShelf = id;
    render();
  }

  function decorate(result, scenario) {
    const byId = new Map();
    const byShelf = new Map(scenario.shelves.map(shelf => [shelf.id, { trips: [], eventTimes: [] }]));
    for (const trip of result.trips) {
      byId.set(trip.id, trip);
      byShelf.get(trip.podId).trips.push(trip);
    }
    for (const event of result.events) {
      if (!event.podId) continue;
      const { eventTimes } = byShelf.get(event.podId);
      if (eventTimes.at(-1) !== event.time) eventTimes.push(event.time);
    }
    return { ...result, byId, byShelf, replay: prepareReplay(scenario, result), overlap: null };
  }

  function recalculate(event) {
    event?.preventDefault();
    pause();
    render();
    const invalid = fields.find(({ input }) => !input.validity.valid);
    if (invalid) {
      const { input, label, unit } = invalid;
      showSettingsError(label + "は" + input.min + "〜" + input.max + unit + "の整数を入力してください。", input);
      return;
    }
    let scenario;
    let results;
    try {
      const options = Object.fromEntries(fields.map(({ input, key, label }) => [
        key, fieldNumber(input, label, { integer: true }),
      ]));
      scenario = createScenario(scenarioInput.value, { ...options, avoidCongestion: trafficInput.checked });
      results = new Map(POLICIES.map(policy => [policy.id, decorate(simulate(scenario, policy), scenario)]));
    } catch (error) {
      showSettingsError(error.message);
      return;
    }
    applied = { scenario, results };
    time = 0;
    loadViews();
    if (!currentResult().byShelf.has(selectedShelf)) {
      selectedShelf = currentResult().trips[0]?.podId ?? scenario.shelves[0].id;
    }
    setOptions(shelfInput, scenario.shelves.map(shelf => [shelf.id, shelf.id]), { preferred: selectedShelf });
    timeline.max = scenario.horizon;
    showAppliedSettings();
    showSettingsError("");
    el("settings-status").textContent = event ? "4方式を再計算しました。" : "";
    renderComparison();
    render();
  }

  setOptions(scenarioInput, Object.entries(PRESETS).map(([key, preset]) => [key, preset.label]));
  seedInput.value = DEFAULT_SEED;
  robotsInput.max = MAX_DEMO_ROBOTS;
  setPresetDefaults();
  for (const policy of POLICIES) {
    const button = node("button", { text: policy.shortLabel, attrs: { type: "button", "data-policy": policy.id } });
    button.addEventListener("click", () => selectPolicy(policy.id));
    el("policy-picker").append(button);
  }

  scenarioInput.addEventListener("change", () => { setPresetDefaults(); markDraft(); });
  for (const { input } of fields) input.addEventListener("input", markDraft);
  trafficInput.addEventListener("change", markDraft);
  el("settings").addEventListener("submit", recalculate);
  shelfInput.addEventListener("change", () => selectShelf(shelfInput.value));
  el("next-event").addEventListener("click", () => {
    if (!applied) return;
    pause();
    time = currentResult().snapshots.find(snapshot => snapshot.time > time)?.time ?? currentResult().horizon;
    render();
  });
  el("show-2d").addEventListener("click", () => { showView(false); render(); });
  el("show-3d").addEventListener("click", () => { showView(true); chooseCamera("diagonal"); render(); });
  for (const button of el("camera-picker").children) button.addEventListener("click", () => chooseCamera(button.dataset.view));
  timeline.addEventListener("input", () => { pause(); time = timeline.valueAsNumber; render(); });
  el("play").addEventListener("click", () => {
    if (!applied) return;
    if (playback.playing) pause();
    else {
      if (time >= currentResult().horizon) time = 0;
      el("play").textContent = "一時停止";
      playback.play();
    }
    render();
  });

  observeResize(render).observe(el("floor"));
  recalculate();

  // 描いた場所を2Dと3Dで比べる試験のための入り口。
  globalThis.WarehousePickingView = {
    positions: () => (show3d ? solid : flat).positions(),
    scene: () => sceneAt(currentResult().replay, time),
    seek(next) {
      pause();
      time = next;
      render();
    },
    recreate3d() {
      solid?.dispose();
      solid = null;
      showView(true);
      render();
    },
  };
})();
