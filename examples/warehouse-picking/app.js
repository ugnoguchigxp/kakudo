(() => {
  "use strict";

  const { DEFAULT_SEED, MAX_DEMO_ROBOTS, PRESETS, compareId, createScenario } = globalThis.WarehousePickingScenario;
  const { POLICIES } = globalThis.WarehousePickingPolicies;
  const { simulate, snapshotAt } = globalThis.WarehousePickingEngine;
  const { createMap } = globalThis.WarehousePickingMap;
  const el = id => document.getElementById(id);
  const scenarioInput = el("scenario");
  const seedInput = el("seed");
  const robotsInput = el("robots");
  const readyInput = el("replenishment-ready");
  const shelfInput = el("shelf");
  const timeline = el("replay-time");
  const floor = createMap(el("floor"), selectShelf);
  const digits = new Intl.NumberFormat("ja-JP");
  const percent = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
  const routes = { P: "ピック", R: "補充", RP: "補充 → ピック", PR: "ピック → 補充", URP: "急ぎをピック → 補充 → 残りをピック" };
  const stationNames = { pick: "ピック台", replenish: "補充台" };
  const inputs = [seedInput, robotsInput, readyInput];
  let applied = null;
  let policyId = "adaptive";
  let selectedShelf = null;
  let time = 0;
  let frame = null;
  let lastFrame = null;
  let lastSnapshot = null;
  let lastShelf = null;

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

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

  function inputMessage(input) {
    const value = input.valueAsNumber;
    if (input.validity.valid && Number.isSafeInteger(value)) return "";
    if (input === seedInput) return "乱数シードは0〜4294967295の整数を入力してください。";
    if (input === robotsInput) return "ロボット台数は1〜" + MAX_DEMO_ROBOTS + "台の整数を入力してください。";
    return "補充台が空く時刻は0〜" + readyInput.max + "秒の整数を入力してください。";
  }

  function showError(message, input) {
    const error = el("settings-error");
    error.textContent = message ? message + " 現在の表示は適用済みの条件による結果です。" : "";
    error.hidden = !message;
    for (const field of inputs) {
      if (field === input) {
        field.setAttribute("aria-invalid", "true");
        field.setAttribute("aria-describedby", "settings-error");
      } else {
        field.removeAttribute("aria-invalid");
        field.removeAttribute("aria-describedby");
      }
    }
    if (input) input.focus();
  }

  function markDraft() {
    if (!applied) return;
    const { scenario } = applied;
    const same = scenarioInput.value === scenario.key && seedInput.valueAsNumber === scenario.seed
      && robotsInput.valueAsNumber === scenario.robots.length && readyInput.valueAsNumber === scenario.replenishmentReadyAt;
    el("settings-status").textContent = same ? "" : "条件に未適用の変更があります。";
  }

  function showAppliedSettings() {
    const { scenario } = applied;
    el("applied-settings").textContent = "適用済み　" + scenario.label + " ／ シード " + scenario.seed
      + " ／ ロボット " + scenario.robots.length + "台 ／ 補充台利用開始 " + scenario.replenishmentReadyAt + "秒";
    el("comparison-period").textContent = "観測期間 00:00–" + formattedClock(scenario.horizon);
    el("duration").textContent = "全長 " + formattedClock(scenario.horizon);
  }

  function renderComparison() {
    const rows = POLICIES.map(policy => {
      const { metrics } = applied.results.get(policy.id);
      const row = element("tr");
      row.dataset.policy = policy.id;
      const heading = element("th");
      heading.scope = "row";
      const button = element("button", policy.label);
      button.type = "button";
      button.addEventListener("click", () => selectPolicy(policy.id));
      heading.append(button);
      row.append(heading);

      function cell(label, value, detail) {
        const item = element("td", value);
        item.dataset.label = label;
        if (detail) item.append(element("span", detail));
        row.append(item);
      }

      cell("締切内完了率", metrics.onTimeRate === null ? "対象なし" : percent.format(metrics.onTimeRate),
        metrics.onTimeOrders + " / " + metrics.dueOrders + "件");
      cell("完了 / 未完了", metrics.completedOrders + " / " + metrics.remainingOrders + "件");
      cell("平均補充時間", metrics.averageReplenishmentSeconds === null ? "対象なし" : duration(metrics.averageReplenishmentSeconds),
        "補充済み " + metrics.replenishedUnits + "個 ／ 待ち " + metrics.unreplenishedUnits + "個");
      cell("棚の呼び出し", digits.format(metrics.shelfCalls) + "回");
      cell("ロボット拘束", duration(metrics.robotBusySeconds));
      return row;
    });
    el("comparison-rows").replaceChildren(...rows);
    markPolicy();
  }

  function markPolicy() {
    for (const button of el("policy-picker").children) {
      button.setAttribute("aria-pressed", String(button.dataset.policy === policyId));
    }
    for (const row of el("comparison-rows").children) {
      const selected = row.dataset.policy === policyId;
      row.dataset.selected = selected;
      row.querySelector("button").setAttribute("aria-pressed", String(selected));
    }
  }

  function renderStock(shelf) {
    const skus = new Set([...Object.keys(shelf.stock), ...Object.keys(shelf.reserved), ...Object.keys(shelf.projected)]);
    const rows = [...skus].sort(compareId).map(sku => {
      const row = element("tr");
      const heading = element("th", sku);
      heading.scope = "row";
      row.append(heading);
      for (const quantities of [shelf.stock, shelf.reserved, shelf.projected]) {
        row.append(element("td", quantities[sku] ?? 0));
      }
      return row;
    });
    if (!rows.length) {
      const cell = element("td", "在庫と引当は0個です。");
      cell.colSpan = 4;
      const row = element("tr");
      row.append(cell);
      rows.push(row);
    }
    el("shelf-stock").replaceChildren(...rows);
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
      return chosen + "ロボットの拘束は" + duration(comparison.chosenBusy) + "で、" + other + "の"
        + duration(comparison.otherBusy) + "より短い見込みです。";
    }
    return chosen + "同点の候補は棚・ロボット・作業順・対象IDの順で選びます。";
  }

  function historyStep(list, clock, start, end, label) {
    const status = clock >= end ? "実績" : clock >= start ? "作業中" : "予定";
    const step = element("li");
    step.dataset.stage = clock >= end ? "complete" : "planned";
    step.append(element("span", status + " " + eventTime(end), "event-time"), element("span", label));
    list.append(step);
  }

  function renderTrip(trip, now) {
    const item = element("li", undefined, "trip");
    const title = element("h3", trip.id + " · " + trip.robotId + " · " + routes[trip.route]);
    const steps = element("ol", undefined, "trip-steps");
    historyStep(steps, now, trip.departure, trip.departure, "保管位置から棚を運び出す");
    for (const visit of trip.visits) {
      const name = stationNames[visit.station];
      if (visit.start > visit.arrive) {
        historyStep(steps, now, visit.arrive, visit.start, name + "で" + duration(visit.start - visit.arrive) + "待機");
      }
      for (const work of visit.actions) {
        const description = work.kind === "pick" ? work.orderId + "をピック" : work.receiptId + "を補充";
        historyStep(steps, now, work.start, work.end, work.id + "　" + description + "　" + work.sku + " ×" + work.quantity);
      }
    }
    historyStep(steps, now, trip.end, trip.end, "格納・ロボット解放");
    item.append(title, steps);
    return item;
  }

  function renderShelf(snapshot) {
    const shelf = snapshot.shelves.find(entry => entry.id === selectedShelf);
    shelfInput.value = selectedShelf;
    const state = {
      stored: shelf.tripId ? "確保済み・空車が接近中" : "保管中",
      moving: "搬送中",
      waiting: stationNames[shelf.station] + "待ち",
      working: stationNames[shelf.station] + "で作業中",
    }[shelf.phase];
    el("shelf-state").textContent = state;
    renderStock(shelf);
    const trips = currentResult().byShelf.get(selectedShelf).filter(trip => trip.start <= snapshot.time);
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
    el("playback-state").textContent = time >= result.horizon ? "試算終了" : frame === null ? "一時停止" : "再生中";
    el("next-event").disabled = time >= result.horizon;
    floor.draw(snapshot, result.byId, time, selectedShelf);
    if (lastSnapshot !== snapshot || lastShelf !== selectedShelf) {
      const { completedOrders, remainingOrders, unreplenishedUnits } = snapshot.metrics;
      el("live-counts").textContent = "注文完了 " + completedOrders + "件 ／ 未完了 " + remainingOrders
        + "件 ／ 補充待ち " + unreplenishedUnits + "個";
      renderShelf(snapshot);
      lastSnapshot = snapshot;
      lastShelf = selectedShelf;
    }
  }

  function pause() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    lastFrame = null;
    el("play").textContent = "再生";
  }

  function tick(timestamp) {
    const horizon = currentResult().horizon;
    const elapsed = lastFrame === null ? 0 : Math.min(.25, (timestamp - lastFrame) / 1000);
    lastFrame = timestamp;
    time = Math.min(horizon, time + elapsed * Math.max(3, horizon / 40));
    if (time < horizon) frame = requestAnimationFrame(tick);
    else pause();
    render();
  }

  function selectPolicy(id) {
    if (!applied) return;
    pause();
    policyId = id;
    markPolicy();
    render();
  }

  function selectShelf(id) {
    if (!applied || !currentResult().byShelf.has(id)) return;
    selectedShelf = id;
    render();
  }

  function decorate(result, scenario) {
    const byId = new Map();
    const byShelf = new Map(scenario.shelves.map(shelf => [shelf.id, []]));
    for (const trip of result.trips) {
      byId.set(trip.id, trip);
      byShelf.get(trip.podId).push(trip);
    }
    return { ...result, byId, byShelf };
  }

  function recalculate(event) {
    event?.preventDefault();
    pause();
    render();
    for (const input of inputs) {
      const message = inputMessage(input);
      if (message) {
        showError(message, input);
        return;
      }
    }
    try {
      const scenario = createScenario(scenarioInput.value, {
        seed: seedInput.valueAsNumber, robotCount: robotsInput.valueAsNumber,
        replenishmentReadyAt: readyInput.valueAsNumber,
      });
      const results = new Map(POLICIES.map(policy => [policy.id, decorate(simulate(scenario, policy), scenario)]));
      applied = { scenario, results };
      time = 0;
      floor.setScenario(scenario);
      if (!currentResult().byShelf.has(selectedShelf)) {
        selectedShelf = currentResult().trips[0]?.podId ?? scenario.shelves[0].id;
      }
      shelfInput.replaceChildren(...scenario.shelves.map(shelf => new Option(shelf.id, shelf.id)));
      timeline.max = scenario.horizon;
      showAppliedSettings();
      showError("");
      el("settings-status").textContent = event ? "4方式を再計算しました。" : "";
      renderComparison();
      render();
    } catch (error) {
      showError(error.message);
    }
  }

  const options = Object.entries(PRESETS).map(([key, preset]) => new Option(preset.label, key));
  scenarioInput.replaceChildren(...options);
  seedInput.value = DEFAULT_SEED;
  robotsInput.max = MAX_DEMO_ROBOTS;
  setPresetDefaults();
  for (const policy of POLICIES) {
    const button = element("button", policy.shortLabel);
    button.type = "button";
    button.dataset.policy = policy.id;
    button.addEventListener("click", () => selectPolicy(policy.id));
    el("policy-picker").append(button);
  }

  scenarioInput.addEventListener("change", () => { setPresetDefaults(); markDraft(); });
  for (const input of inputs) input.addEventListener("input", markDraft);
  el("settings").addEventListener("submit", recalculate);
  shelfInput.addEventListener("change", () => selectShelf(shelfInput.value));
  el("next-event").addEventListener("click", () => {
    pause();
    time = currentResult().snapshots.find(snapshot => snapshot.time > time)?.time ?? currentResult().horizon;
    render();
  });
  timeline.addEventListener("input", () => { pause(); time = timeline.valueAsNumber; render(); });
  el("play").addEventListener("click", () => {
    if (frame !== null) pause();
    else {
      if (time >= currentResult().horizon) time = 0;
      el("play").textContent = "一時停止";
      frame = requestAnimationFrame(tick);
    }
    render();
  });

  new ResizeObserver(render).observe(el("floor"));
  recalculate();
})();
