(() => {
  "use strict";

  const { STAGES, FURNACE, DAY_END, SHIFT_LENGTH, REST, HANDLING, PREPARATION, TRANSFER, DEFAULTS,
    deadlineBatches, simulate, snapshotAt } = globalThis.ProductionLine;
  const { baselinePolicies, optimize } = globalThis.ProductionLineOptimizer;
  const modes = [
    { id: "push", name: "全力生産", color: "#51617a", dash: [], description: "材料と置き場があれば、空いた工程から順に動かします。" },
    { id: "kanban", name: "かんばん", color: "#087e77", dash: [6, 3], description: "後工程が部品を引き取ると、空いた枠の分だけ前工程に補充を指示します。" },
    { id: "dbr", name: "DBR", color: "#a45d16", dash: [2, 3], description: "制約工程の予定を立て、そこに間に合う時刻から材料の投入を許可します。" },
    { id: "rules", name: "投入ルール探索", color: "#7056ba", dash: [7, 3, 2, 3], description: "勤務をそろえ、納期内の個数を優先して投入ルールを探します。" },
    { id: "combined", name: "休憩込み改善案", color: "#7056ba", description: "炉の交代休憩と他工程の休憩時刻も含めて、納期内の個数を優先します。" },
  ];
  const combinedIndex = modes.length - 1;
  const { byId: $, numberFormat } = globalThis.KakudoFormat;
  const { createPlayback } = globalThis.KakudoDom;
  const { observeResize } = globalThis.KakudoChart;
  const form = $("conditions");
  const field = (name) => form.elements.namedItem(name);
  const settingsMessage = $("settings-message");
  const submit = $("recalculate");
  const restore = $("restore");
  const decimals = numberFormat({ minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const chart = $("history-chart");
  const chartBackground = document.createElement("canvas");
  const chartMargin = { left: 37, right: 19, top: 12, bottom: 27 };
  const ticks = [0, 120, 240, 360, DAY_END];
  const idleLabels = { input: "材料待ち", lot: "ロット待ち", card: "補充枠待ち", rope: "投入指示待ち",
    drum: "稼働枠待ち", target: "受注分完了", operator: "担当待ち", setup: "ロット準備待ち", closing: "終業までに完了不可" };
  const workLabels = { work: "稼働中", load: "炉へ投入中", heat: "加熱中", unload: "取り出し中" };
  const crewLabels = { before: "始業前", after: "終業", rest: "休憩中", available: "待機中", work: "作業中",
    load: "炉へ投入", unload: "取り出し", prepare: "ロット準備", heat: "自動加熱", waiting: "担当待ち", idle: "待機中" };
  const isOnDuty = (state) => !["before", "after", "rest"].includes(state);
  let config;
  let results;
  let editRevision = 0;
  let calculating = false;
  let selected = combinedIndex - 1;
  let time = 0;
  let lastFrame = null;
  let previousSnapshot = null;
  let crewReadouts = [];

  function clock(minutes) {
    const moment = 8 * 60 + Math.floor(minutes);
    return `${String(Math.floor(moment / 60)).padStart(2, "0")}:${String(moment % 60).padStart(2, "0")}`;
  }

  const restPeriod = (start) => `${clock(start)}–${clock(start + REST)}`;
  const percentOfDay = (minute) => 100 * minute / DAY_END;
  const swatch = (mode, className) => `<i class="${className}" data-mode="${mode.id}" style="--method:${mode.color}" aria-hidden="true"></i>`;
  const stationCards = STAGES.map((stage) => {
    const node = $("station-template").content.firstElementChild.cloneNode(true);
    node.dataset.machine = stage.id;
    node.querySelector("h3").textContent = stage.name;
    $("stations").append(node);
    return {
      node, badge: node.querySelector(".constraint"), status: node.querySelector(".station-status span"),
      meter: node.querySelector(".operation-meter span"), stock: node.querySelector(".station-stock strong"),
      crew: node.querySelector(".station-crew"), transfer: node.querySelector(".transfer"), moving: [],
    };
  });

  const buttons = modes.map((mode, index) => {
    const button = document.createElement("button");
    button.type = "button";
    if (index === combinedIndex) button.textContent = "休憩込み改善案をラインに表示";
    else button.innerHTML = `${swatch(mode, "method-swatch")}${mode.name}`;
    button.addEventListener("click", () => {
      selectMode(index);
      if (index === combinedIndex) $("line-title").focus();
    });
    $(index === combinedIndex ? "proposal-actions" : "mode-picker").append(button);
    return button;
  });

  $("process-inputs").innerHTML = STAGES.map(({ name }, index) => (
    `<label class="field">${name} <span class="value-input"><input name="process-${index}" type="number"
      min="1" max="${index === FURNACE ? 120 : 45}" required><span>${index === FURNACE ? "分／炉" : "分／個"}</span></span></label>`
  )).join("") + `<label class="field">熱処理ロット <span class="value-input"><input name="lot" type="number" min="2" max="8" required><span>個</span></span></label>
    <p class="form-note">ロットの準備は${PREPARATION}分、炉への投入・取り出しは各${HANDLING}分、工程間の搬送は${TRANSFER}分です。</p>`;

  $("time").max = DAY_END;
  $("timeline-ticks").innerHTML = ticks.map((minute) => `<span style="--position:${percentOfDay(minute)}%">${clock(minute)}</span>`).join("");

  function fillForm(settings) {
    const { minutes, variation, scrapRate, ...other } = settings;
    for (const [name, value] of Object.entries(other)) field(name).value = value;
    minutes.forEach((value, index) => { field(`process-${index}`).value = value; });
    field("variation").value = variation * 100;
    field("scrapRate").value = scrapRate * 100;
    updateDeadlinePreview();
  }

  function readForm() {
    const value = (name) => field(name).valueAsNumber;
    return { minutes: STAGES.map((_, index) => value(`process-${index}`)), lot: value("lot"),
      variation: value("variation") / 100, scrapRate: value("scrapRate") / 100,
      demand: value("demand"), seed: value("seed"), cards: value("cards"), buffer: value("buffer"),
      breaks: field("breaks").value, furnaceBreaks: field("furnaceBreaks").value };
  }

  function updateDeadlinePreview() {
    const demand = field("demand");
    $("deadlines").textContent = demand.validity.valid ? deadlineBatches(demand.valueAsNumber).map(({ time, cumulative }, index, cutoffs) => (
      `${clock(time)} ${cumulative - (cutoffs[index - 1]?.cumulative ?? 0)} 個`
    )).join(" ／ ") : "";
  }

  function setKpi(id, value, unit) {
    $(id).textContent = value;
    if (!unit) return;
    const small = document.createElement("small");
    small.textContent = unit;
    $(id).append(small);
  }

  function furnaceState(snapshot) {
    const { phase, reason } = snapshot.stations[FURNACE];
    if (phase === "heat") return "heat";
    if (phase === "load" || phase === "unload") return "work";
    return phase === "ready" || (phase === "idle" && reason === "operator") ? "waiting" : "idle";
  }

  function timelineSegments(snapshots, stateOf) {
    const segments = [];
    let { time: start } = snapshots[0];
    let state = stateOf(snapshots[0]);
    for (const snapshot of snapshots.slice(1)) {
      const next = stateOf(snapshot);
      if (next === state && snapshot.time !== DAY_END) continue;
      segments.push(`<i data-state="${state}" style="--start:${percentOfDay(start)}%;--width:${percentOfDay(snapshot.time - start)}%"
        title="${clock(start)}–${clock(snapshot.time)} ${crewLabels[state]}"></i>`);
      start = snapshot.time;
      state = next;
    }
    return segments.join("");
  }

  function renderCrewTimeline(result) {
    const rows = [{ id: "furnace", label: "熱処理炉", stateOf: furnaceState }, ...result.crew.map((worker, index) => ({
      ...worker, stateOf: (snapshot) => snapshot.crew[index],
    }))];
    const reference = $("crew-rows");
    reference.innerHTML = rows.map(({ id, label, start, end, rest, stateOf }) => `<div class="crew-row" data-worker="${id}">
      <span class="crew-name" ${rest === undefined ? "" : `title="勤務 ${clock(start)}–${clock(end)} ／ 休憩 ${restPeriod(rest)}"`}>${label}</span>
      <div class="crew-track">${timelineSegments(result.snapshots, stateOf)}<i class="crew-cursor" aria-hidden="true"></i></div>
      <span class="crew-status"></span></div>`).join("");
    crewReadouts = [...reference.querySelectorAll(".crew-status")];
    const minutes = SHIFT_LENGTH - REST;
    $("crew-summary").textContent = `配置 ${result.crew.length} 名・実働 各${Math.floor(minutes / 60)}時間${minutes % 60}分`;
  }

  function selectMode(index) {
    selected = index;
    previousSnapshot = null;
    const mode = modes[index];
    const result = results[index];
    const { metrics, constraint, policy } = result;
    buttons.forEach((button, position) => button.setAttribute("aria-pressed", position === index));
    [...$("comparison-rows").rows].forEach((row, position) => { row.dataset.active = position === index; });
    $("mode-description").textContent = index >= combinedIndex - 1
      ? `${mode.description} 採用した条件は${inputRule(policy)}です。` : mode.description;
    const explain = $("dbr-explainer");
    explain.hidden = policy.mode !== "dbr";
    if (!explain.hidden) explain.textContent = `DBR（ドラム・バッファ・ロープ）では、${STAGES[constraint].name}の稼働予定をドラム、余裕時間をバッファ、予定から逆算した材料投入の合図をロープと呼びます。`;
    $("result-mode").textContent = mode.name;
    stationCards.forEach(({ node, badge }, position) => {
      node.dataset.constraint = position === constraint;
      badge.hidden = position !== constraint;
    });
    setKpi("kpi-good", metrics.good, "個");
    setKpi("kpi-on-time", `${metrics.onTime} / ${config.demand}`, "個");
    setKpi("kpi-wip", decimals.format(metrics.avgWip), "個");
    setKpi("kpi-lead", metrics.avgLead === null ? "—" : decimals.format(metrics.avgLead), metrics.avgLead === null ? "" : "分");
    $("kpi-scrap").textContent = `不合格 ${metrics.scrap} 個・余剰 ${metrics.extra} 個`;
    const gap = config.demand - metrics.onTime;
    $("kpi-on-time").closest("div").dataset.met = gap === 0;
    $("kpi-unfilled").textContent = gap === 0 ? "全納期達成" : `納期内 ${gap} 個不足・終業時未完了 ${metrics.unfilled} 個`;
    $("kpi-end-wip").textContent = `終業時 ${metrics.endWip} 個・最大 ${metrics.peakWip} 個`;
    $("delivery-checks").innerHTML = result.deadlines.map(({ time, cumulative, onTime }, position, deadlines) => {
      const required = cumulative - (deadlines[position - 1]?.cumulative ?? 0);
      return `<li data-met="${onTime >= required}"><span>${clock(time)} 納期</span><strong>${onTime} / ${required} 個</strong></li>`;
    }).join("");
    renderCrewTimeline(result);
    renderTime();
  }

  function modeName(id) {
    return modes.find((mode) => mode.id === id).name;
  }

  function inputRule({ mode, cards, buffer, reserveLots = 0 }) {
    if (mode === "kanban") return `かんばん各${cards}枚`;
    if (mode === "dbr") return `DBR・投入余裕${buffer}分・予備${reserveLots}ロット`;
    return modeName(mode);
  }

  function showRestPlan(id, crew) {
    $(id).innerHTML = crew.map(({ label, rest }) => `<div><dt>${label}</dt><dd>${restPeriod(rest)}</dd></div>`).join("");
  }

  function stationStatus(station, staff) {
    const resting = staff.some((state) => state === "rest") && !staff.some(isOnDuty);
    if (station.phase === "heat" && resting) return ["炉稼働・担当休憩", "running"];
    if (station.phase === "ready" && resting) return ["休憩・取出待ち", "rest"];
    if (workLabels[station.phase]) return [workLabels[station.phase], "running"];
    if (resting) return ["休憩中", "rest"];
    if (station.phase === "ready") return ["取り出し待ち", "waiting"];
    if (station.phase === "output") return ["置き場待ち", "waiting"];
    if (station.reason === "closing") return [idleLabels.closing, "waiting"];
    if (staff.every((state) => state === "before")) return ["始業前", "waiting"];
    if (staff.every((state) => state === "after")) return ["終業", "waiting"];
    return [idleLabels[station.reason], "waiting"];
  }

  function drumStatus({ nextDrum, good }) {
    if (time === DAY_END) return "ドラム運用終了";
    if (good >= config.demand) return "受注分完了";
    if (nextDrum === undefined) return "ドラム予定終了";
    if (nextDrum <= time) return `ドラム開始待ち（予定 ${clock(nextDrum)}）`;
    return `次のドラム予定 ${clock(nextDrum)}`;
  }

  function renderTime() {
    const result = results[selected];
    const snapshot = snapshotAt(result.snapshots, time);
    const stamp = clock(time);
    if ($("clock").textContent !== stamp) {
      $("clock").textContent = stamp;
      $("time").value = Math.floor(time);
      $("time").setAttribute("aria-valuetext", stamp);
    }
    if (snapshot !== previousSnapshot) {
      $("released").textContent = snapshot.released;
      $("finished").textContent = snapshot.good;
      $("moving-count").textContent = snapshot.moves.reduce((total, movement) => total + movement.count, 0);
      [furnaceState(snapshot), ...snapshot.crew].forEach((state, index) => {
        crewReadouts[index].textContent = crewLabels[state];
      });
      const drum = $("drum-readout");
      drum.hidden = result.policy.mode !== "dbr";
      if (!drum.hidden) drum.textContent = drumStatus(snapshot);
      for (const [index, card] of stationCards.entries()) {
        const station = snapshot.stations[index];
        const staff = snapshot.crew.filter((_, person) => result.crew[person].stage === index);
        const [message, tone] = stationStatus(station, staff);
        card.status.textContent = index === FURNACE && message === workLabels[station.phase] ? `${message} ${station.load}個` : message;
        card.node.dataset.phase = station.phase;
        card.node.dataset.tone = tone;
        card.stock.textContent = station.queue;
        card.crew.textContent = `配置 ${staff.length} 名・勤務 ${staff.filter(isOnDuty).length} 名`;
        if (index === FURNACE && snapshot.prepared) card.crew.title = `炉前で ${snapshot.prepared} 個のロットが準備済みです。`;
        else card.crew.removeAttribute("title");
        card.moving = snapshot.moves.filter(({ from }) => from === index).map((move) => {
          const marker = document.createElement("span");
          marker.dataset.lot = move.count > 1;
          return { marker, move };
        });
        card.transfer.hidden = card.moving.length === 0;
        card.transfer.replaceChildren(...card.moving.map(({ marker }) => marker));
      }
      previousSnapshot = snapshot;
    }

    for (const [index, { meter, moving }] of stationCards.entries()) {
      const station = snapshot.stations[index];
      const progress = Number.isFinite(station.until) ? (time - station.since) / (station.until - station.since) : 0;
      meter.style.transform = `scaleX(${progress})`;
      for (const { marker, move } of moving) {
        const position = reducedMotion.matches ? 0.5 : (time - move.start) / (move.end - move.start);
        marker.style.setProperty("--position", `${position * 100}%`);
      }
    }
    $("crew-chart").style.setProperty("--cursor", `${percentOfDay(time)}%`);
    $("step").disabled = time >= DAY_END;
    drawCursor();
  }

  function drawHistory() {
    if (!results) return;
    const metric = $("chart-metric").value;
    const width = chart.clientWidth;
    const height = chart.clientHeight;
    const ratio = devicePixelRatio || 1;
    chart.width = chartBackground.width = Math.round(width * ratio);
    chart.height = chartBackground.height = Math.round(height * ratio);
    const ctx = chartBackground.getContext("2d");
    ctx.scale(ratio, ratio);
    const { top, right, bottom, left } = chartMargin;
    const comparison = results.slice(0, combinedIndex);
    const jump = Math.max(1, Math.ceil(Math.max(...comparison.map(({ metrics }) => metric === "wip" ? metrics.peakWip : metrics.good)) / 4));
    const y = (value) => height - bottom - (height - top - bottom) * value / (jump * 4);
    const x = (minute) => left + (width - left - right) * minute / DAY_END;
    ctx.font = "11px system-ui";
    ctx.fillStyle = "#52677e";
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (let value = 0; value <= jump * 4; value += jump) {
      ctx.beginPath();
      ctx.strokeStyle = "#dbe4ed";
      ctx.moveTo(left, y(value));
      ctx.lineTo(width - right, y(value));
      ctx.stroke();
      ctx.fillText(value, left - 6, y(value));
    }
    ctx.textAlign = "center";
    for (const minute of ticks) ctx.fillText(clock(minute), x(minute), height - 11);
    comparison.forEach(({ snapshots }, index) => {
      ctx.beginPath();
      ctx.strokeStyle = modes[index].color;
      ctx.setLineDash(modes[index].dash);
      ctx.lineWidth = 1.8;
      ctx.moveTo(x(0), y(snapshots[0][metric]));
      for (let i = 1; i < snapshots.length; i++) {
        ctx.lineTo(x(snapshots[i].time), y(snapshots[i - 1][metric]));
        ctx.lineTo(x(snapshots[i].time), y(snapshots[i][metric]));
      }
      ctx.stroke();
    });
    chart.setAttribute("aria-label", `4方式の${metric === "wip" ? "仕掛品" : "良品完成数"}の推移と再生位置`);
    drawCursor();
  }

  function drawCursor() {
    if (!chartBackground.width || !chartBackground.height) return;
    const ctx = chart.getContext("2d");
    ctx.clearRect(0, 0, chart.width, chart.height);
    ctx.drawImage(chartBackground, 0, 0);
    const ratio = devicePixelRatio || 1;
    const { left, top, right, bottom } = chartMargin;
    const position = left * ratio + (chart.width - (left + right) * ratio) * time / DAY_END;
    ctx.setLineDash([3 * ratio, 3 * ratio]);
    ctx.lineWidth = ratio;
    ctx.strokeStyle = "#3c536e";
    ctx.beginPath();
    ctx.moveTo(position, top * ratio);
    ctx.lineTo(position, chart.height - bottom * ratio);
    ctx.stroke();
  }

  function updatePlayer(playing) {
    $("line-panel").classList.toggle("is-playing", playing);
    $("play-label").textContent = playing ? "一時停止" : time === DAY_END ? "もう一度" : "再生";
    $("play-icon").textContent = playing ? "Ⅱ" : "▶";
    $("playback-state").textContent = playing ? "再生中" : time === DAY_END ? "終業" : time > 0 ? "一時停止" : "再生待ち";
  }

  const playback = createPlayback({ animationFrame: true, onTick: tick });

  function pause() {
    playback.pause();
    lastFrame = null;
    updatePlayer(false);
  }

  function seek(next) {
    time = next;
    pause();
    renderTime();
  }

  function tick(now) {
    if (lastFrame !== null) time = Math.min(DAY_END, time + (now - lastFrame) / 1000 * 4 * Number($("speed").value));
    lastFrame = now;
    renderTime();
    if (time === DAY_END) pause();
  }

  function recalculate(settings) {
    const baselines = baselinePolicies(settings);
    const search = optimize(settings, baselines, { allowBreakChanges: false });
    const improvement = optimize(settings, baselines);
    const comparison = [...baselines, search.policy].map((policy) => simulate(settings, policy, { record: true }));
    const improved = simulate(settings, improvement.policy, { record: true });
    results = [...comparison, improved];
    config = settings;
    const sameBreak = simulate(settings, { ...improvement.policy, furnaceRests: undefined });
    const { metrics } = improved;
    const review = improvement.review.at(-1);
    $("proposal-choice").textContent = `${inputRule(improvement.policy)}。休憩も含めて${improvement.candidates}案を探索しました。`;
    $("proposal-score").textContent = `納期内 ${metrics.onTime} 個、平均仕掛 ${decimals.format(metrics.avgWip)} 個。評価用${improvement.trials}試行中${review.daysMet}試行で全納期を達成しました。`;
    $("proposal-rotation").textContent = `同じ投入ルールで炉の休憩を一斉から交代にすると、納期内 ${sameBreak.metrics.onTime} → ${metrics.onTime} 個、炉の担当待ち ${sameBreak.metrics.furnaceOperatorWait} → ${metrics.furnaceOperatorWait} 分。`;
    showRestPlan("rest-plan", improved.crew);
    showRestPlan("common-rest-plan", comparison[0].crew);
    const breaks = settings.breaks === "together" ? "炉以外は12:00に休憩開始" : "炉以外は工程ごとに時差休憩";
    const furnaceBreaks = settings.furnaceBreaks === "rotation" ? "交代休憩" : "同時休憩";
    $("comparison-schedule").textContent = `${breaks}、炉担当は${furnaceBreaks}です。`;
    $("comparison-rows").innerHTML = comparison.map(({ metrics, policy }, index) => `<tr><th scope="row">${swatch(modes[index], "series-key")}${modes[index].name}</th>
      <td>${inputRule(policy)}</td>
      <td>${metrics.good}</td><td>${metrics.onTime}</td><td>${decimals.format(metrics.avgWip)}</td>
      <td>${metrics.avgLead === null ? "—" : decimals.format(metrics.avgLead)}</td>
      <td>${metrics.furnaceOperatorWait}</td></tr>`).join("");
    $("review-rows").innerHTML = search.review.map((entry, index) => `<tr><th scope="row">${modes[index].name}</th>
      <td>${entry.daysMet} / ${search.trials}日</td><td>${decimals.format(entry.onTime)}</td>
      <td>${decimals.format(entry.avgWip)}</td><td>${decimals.format(entry.furnaceWait)}</td></tr>`).join("");
    time = 0;
    pause();
    selectMode(selected);
    drawHistory();
  }

  function applySettings(settings) {
    if (calculating) return;
    const submittedRevision = editRevision;
    setCalculating(true);
    settingsMessage.textContent = "4方式を計算中…";
    pause();
    setTimeout(() => {
      try {
        recalculate(settings);
        if (editRevision !== submittedRevision) {
          settingsMessage.textContent = "計算開始後に条件が変更されました。再計算で反映します。";
        } else if (settings.cards < settings.lot) {
          settingsMessage.textContent = `計算完了。かんばんの上限${settings.cards}枚では炉に入れる${settings.lot}個がそろいません。`;
        } else {
          settingsMessage.textContent = "4方式を再計算しました。";
        }
      } catch (error) {
        settingsMessage.textContent = "再計算できませんでした。条件を確認してもう一度お試しください。";
        console.error(error);
      } finally {
        setCalculating(false);
      }
    }, 20);
  }

  function setCalculating(pending) {
    calculating = pending;
    for (const button of [submit, restore]) button.setAttribute("aria-disabled", String(pending));
  }

  form.addEventListener("input", (event) => {
    editRevision++;
    if (event.target.name === "demand") updateDeadlinePreview();
    if (!calculating) settingsMessage.textContent = "再計算すると変更が反映されます。";
  });
  form.addEventListener("invalid", (event) => {
    const section = event.target.closest("details");
    if (section) section.open = true;
  }, true);
  form.addEventListener("submit", (event) => { event.preventDefault(); applySettings(readForm()); });
  restore.addEventListener("click", () => {
    if (calculating) return;
    fillForm(DEFAULTS);
    applySettings(DEFAULTS);
  });
  $("rewind").addEventListener("click", () => seek(0));
  $("jump-lunch").addEventListener("click", () => seek(255));
  $("step").addEventListener("click", () => seek(results[selected].snapshots.find((entry) => entry.time > time)?.time ?? DAY_END));
  $("time").addEventListener("input", (event) => seek(event.target.valueAsNumber));
  $("play").addEventListener("click", () => {
    if (playback.playing) { pause(); return; }
    if (time === DAY_END) seek(0);
    updatePlayer(true);
    playback.play();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && playback.playing) pause(); });
  $("chart-metric").addEventListener("change", drawHistory);
  observeResize(drawHistory).observe(chart);
  fillForm(DEFAULTS);
  recalculate(DEFAULTS);
})();
