(() => {
  "use strict";

  const { mountain, limits, presets } = mountainScenarios;
  const { checkpoint, comparisonTime, areas } = mountain;
  const $ = globalThis.KakudoFormat.byId;
  const canvas = $("map");
  const draw = mountainMap.create(canvas, mountain);
  const methods = { route: "経路捜索", sweep: "ローラー捜索", recon: "広域巡回" };
  const strategies = { fixed: "初動を固定", adaptive: "報告に応じて再配置", reserve: "一部待機から再配置",
    human: "全組を人の捜索に", valley: "初動を谷に集中" };
  const directions = ["北", "北東", "東", "南東", "南", "南西", "西", "北西"];
  const pct = globalThis.KakudoFormat.numberFormat({ style: "percent", maximumFractionDigits: 1 }, "ja").format;
  const number = globalThis.KakudoFormat.numberFormat({ maximumFractionDigits: 1 }, "ja").format;
  const minutes = (value) => number(value) + "分";
  const points = (value) => number(value * 100) + "ポイント";
  const mime = "application/x-kakudo-target";
  const defaultSeed = 401;
  const state = { preset: presets[0], time: 0, settings: null, result: null, target: null, cursor: null, run: null, seed: defaultSeed };
  const controls = new Map();
  const buttons = new Map();
  let currentMap;
  let recomputeTimer;
  let scanToken = 0;
  let estimateToken = 0;
  let dogComparison;
  let dragging = false;

  function setText(id, value) {
    const element = $(id);
    if (element.textContent !== value) element.textContent = value;
  }

  function areaTotals(values) {
    const mass = areas.map(() => 0);
    state.result.grid.cells.forEach(({ area }, i) => { mass[area] += values[i]; });
    return mass;
  }

  function activePlan(id) {
    return state.result.plans.find((plan) => plan.id === id);
  }

  function setTrial() {
    state.time = 0;
    state.run = globalThis.Kakudo.search.simulation.trial(mountain, state.settings, state.result, state.plan, state.target, state.seed);
  }

  async function estimateTarget() {
    const token = ++estimateToken;
    state.estimate = null;
    state.estimating = Boolean(state.target && state.plan.first.length);
    state.estimated = 0;
    if (!state.estimating) return;
    const settings = { ...state.settings, visibility: state.settings.visibility.slice() };
    const estimate = await globalThis.Kakudo.search.simulation.estimate(mountain, settings, state.result, state.plan, state.target, {
      cancelled: () => token !== estimateToken,
      progress: (count) => {
        if (token !== estimateToken) return;
        state.estimated = count;
        renderEstimate();
      },
    });
    if (token !== estimateToken) return;
    state.estimate = estimate;
    state.estimating = false;
    renderEstimate();
  }

  function clearDogComparison() {
    dogComparison = undefined;
    $("dog-comparison-result").hidden = true;
    setText("dog-comparison-status", "");
  }

  async function estimateDogs() {
    const request = { result: state.result, target: state.target };
    dogComparison = request;
    const settings = { ...state.settings, visibility: state.settings.visibility.slice() };
    const note = `総人数${settings.people}人と正解地点をそろえ、どちらも30分ごとに再配置します。` +
      (settings.dogs ? "" : "犬ありの案では1頭を想定します。");
    setText("dog-comparison-note", note);
    setText("dog-comparison-status", "同じ条件で試算中…");
    const outcome = await globalThis.Kakudo.search.simulation.compareDogs(mountain, settings, request.result, state.preset, request.target, {
      cancelled: () => dogComparison !== request,
      progress: (count, total) => {
        if (dogComparison === request) setText("dog-comparison-status", `発見まで試算中（${count} / ${total}試行）`);
      },
    });
    if (dogComparison !== request || !outcome) return;
    request.finished = true;
    renderDogComparison(outcome);
  }

  function refreshDogComparison() {
    const panel = $("dog-comparison");
    const eligible = Boolean(state.target) && globalThis.Kakudo.search.planner.staffing(state.settings).pairs >= 2;
    panel.hidden = !eligible;
    $("dog-comparison-unavailable").hidden = !state.target || eligible;
    if (dogComparison?.result !== state.result || dogComparison?.target !== state.target) clearDogComparison();
    if (eligible && panel.open && !dogComparison && !recomputeTimer) estimateDogs();
  }

  function renderPolicies() {
    const { leaders } = state.result;
    for (const [id, button] of buttons) {
      const plan = activePlan(id);
      button.disabled = !plan;
      if (id === "human" || id === "valley") button.hidden = !plan;
      button.setAttribute("aria-pressed", String(state.plan.id === id));
      button.querySelector(".policy-value").textContent = plan ? pct(plan.end) : "—";
      const badge = button.querySelector(".recommendation");
      badge.hidden = !leaders.includes(id);
      badge.textContent = leaders.length > 1 ? "同率" : "推奨";
      button.querySelector(".policy-detail").textContent = plan
        ? `30分で${pct(plan.early)} ／ 人${plan.first.length}組・犬班${plan.scoutCount}組` : "人の組が2組以上で比較";
      button.style.setProperty("--score", (plan ? plan.end * 100 : 0) + "%");
    }
    setText("policy-reason", state.preset.uninformed ? "入口をあらかじめ決め、捜索方法を比較します。" : "30分と60分の発見確率を重み付けして作戦を比べます。");
    const { idlePeople } = globalThis.Kakudo.search.planner.staffing(state.settings);
    const waitingDogs = state.settings.dogs - state.plan.scoutCount;
    const { scoutRadius, sweepRadius, speeds } = mountain;
    const areaRatio = scoutRadius * speeds.recon / (sweepRadius * speeds.sweep);
    const extras = [idlePeople ? "余り1人は待機" : "", waitingDogs ? `犬${waitingDogs}頭は待機` : "",
      state.plan.scoutCount ? `直進時の犬班の探査面積は徒歩ローラーの約${number(areaRatio)}倍` : ""].filter(Boolean);
    setText("staff-summary", `人の捜索${state.plan.first.length}組・犬班${state.plan.scoutCount}組（各2人）${extras.length ? " ／ " + extras.join("、") : ""}`);
    setText("layer-note", state.plan.scoutCount ? "破線は予定経路、点線は犬班" : "班の破線は予定経路");
    $("scout-layer").hidden = !state.plan.scoutCount;
  }

  function changePlan(id) {
    stop();
    state.plan = activePlan(id);
    setTrial();
    estimateTarget();
    renderPolicies();
    render();
  }

  function reportText(report) {
    if (report.direction === null) return report.arrived ? "巡回時間不足で報告なし" : "未到着で報告なし";
    if (report.direction === "quiet") return "反応なし";
    const signal = report.confirmed ? "方向に続けて反応" : "方向に反応";
    return directions[report.direction] + signal + "（" + minutes(Math.round(report.time)) + "ごろ・方角の目安）";
  }

  function byDog(reports, keepBearing) {
    const latest = new Map();
    for (const report of reports) {
      if (!keepBearing || typeof latest.get(report.index)?.direction !== "number" || typeof report.direction === "number") {
        latest.set(report.index, report);
      }
    }
    return [...latest.values()];
  }

  function renderReport(round, index, found) {
    const { start, reports } = round;
    const list = $("observations");
    list.hidden = !reports.length;
    list.innerHTML = byDog(reports, true).map((report) => `<li>犬班${report.index + 1} ／ ${reportText(report)}</li>`).join("");
    setText("report-title", start ? minutes(start) + "の報告" : "次の報告は" + minutes(checkpoint));
    $("report-gain").hidden = !start;
    $("cue-effect").hidden = true;
    if (!start) {
      setText("report-status", found ? "最初の報告より前に発見" : "捜索開始");
      setText("report-detail", state.preset.uninformed ? "手がかりのない状態から、決めておいた入口と担当区画で捜索を始めます。" :
        `最初の${checkpoint}分で発見できる見込みは${pct(state.plan.early)}です。`);
      return;
    }
    setText("report-status", "この時点では未発見");
    const previousRound = state.run.rounds[index - 1];
    const previousMass = areaTotals(previousRound.prior);
    const observed = areaTotals(round.prior);
    if (reports.some(({ direction }) => direction !== null)) {
      const beforeCue = areaTotals(round.beforeCue);
      const cueChange = observed.map((mass, i) => mass - beforeCue[i]);
      const lifted = cueChange.indexOf(Math.max(...cueChange));
      if (cueChange[lifted] > 0.0005) {
        setText("cue-effect", `犬の報告で${areas[lifted].name}の見込みが${pct(beforeCue[lifted])}から${pct(observed[lifted])}に変わりました。`);
        $("cue-effect").hidden = false;
      }
    }
    const changes = observed.map((mass, i) => mass - previousMass[i]);
    const down = changes.indexOf(Math.min(...changes));
    const up = changes.indexOf(Math.max(...changes));
    const movement = changes[up] < 0.0005 ? "区域ごとの見込みは前の報告時とほぼ同じです。"
      : `${areas[down].name}は${pct(previousMass[down])}から${pct(observed[down])}へ。${areas[up].name}は${pct(previousMass[up])}から${pct(observed[up])}に上がりました。`;
    setText("report-detail", movement);
    const redirected = round.human.flatMap((path, i) => {
      const previous = previousRound.human[i];
      if (path.task === previous.task) {
        if (!path.followUp || path.followUp === previous.followUp) return [];
        const { task } = path.followUp;
        return [`徒歩${i + 1}組は担当を終えたら${task.label ?? task.name}へ`];
      }
      const assignment = path.task ? `${path.task.label ?? path.task.name}へ（移動${minutes(path.travel)}）` : "現在地で待機";
      return [`徒歩${i + 1}組は${assignment}`];
    });
    const systematic = round.human.some(({ task }) => task?.name === "全域ローラー");
    const continued = systematic ? "全域を順に回る組も捜索を継続しています。" : "人の組は現在の捜索を続けます。";
    setText("report-gain", redirected.length ? redirected.join("、") + "。" : continued);
  }

  function teamTracks(round, index, found) {
    const now = state.time;
    const initial = state.run.rounds[0];
    const paths = [...round.human, ...round.scouts];
    return paths.map((current, i) => {
      const dog = i >= round.human.length;
      const number = dog ? i - round.human.length + 1 : i + 1;
      const name = (dog ? "犬班" : "徒歩") + number + (dog ? "" : "組");
      const done = state.run.rounds.slice(0, index + 1).flatMap(({ start, end, human, scouts }) => {
        const track = dog ? scouts[number - 1] : human[number - 1];
        return track.segments.flatMap((segment) => globalThis.Kakudo.search.routes.clip(segment, start, Math.min(end, now)) ?? []);
      });
      const planned = dog ? current.segments.filter((segment) => segment.start <= now && now < segment.end) : current.segments;
      return {
        first: dog ? initial.scouts[number - 1] : initial.human[number - 1],
        current, done, next: found ? [] : planned.flatMap((segment) => globalThis.Kakudo.search.routes.clip(segment, now, round.end) ?? []),
        recent: done.flatMap((segment) => globalThis.Kakudo.search.routes.clip(segment, now - 2 * checkpoint, now) ?? []),
        position: now < current.available ? null : globalThis.Kakudo.search.routes.positionAt(current, now),
        color: dog ? "#a4532d" : mountainMap.colors[i],
        name: dog ? "犬" + number : String(number), heading: name,
        radius: (method) => globalThis.Kakudo.search.spatial.radius(mountain, method),
      };
    });
  }

  function describe(path, time) {
    if (!path.task) return path.available === 0 ? "入口で待機" : "現在地で待機";
    if (time < path.available) return "入口へ到着待ち";
    const segment = path.segments.find(({ end }) => end > time);
    if (!segment) return "現在地で次の報告を待機";
    const label = segment.assignment ?? path.task.name;
    const begin = path.followUp && time >= path.followUp.available ? path.followUp.begin : path.begin;
    if (segment.mode === "move") return time < begin ? label + "へ移動中" : label + "の次の線へ移動中";
    if (path.dog) {
      if (segment.following) return `${directions[segment.bearing]}方向の反応を追跡中`;
      if (segment.checking) return "位置を変えて匂いを確認中";
      return `${directions[segment.bearing]}方向の匂いを探査中`;
    }
    return label + (segment.mode === "route" ? "で経路捜索" : "を捜索中");
  }

  function renderTables(tracks, areaMass) {
    setText("placement-note", strategies[state.plan.id]);
    setText("area-note", state.preset.uninformed ? "開始時は地図上で一様。区域の初期確率は面積に比例します。" : "地図全体を最寄りの4区域に集計");
    $("placements").innerHTML = tracks.length ? tracks.map(({ first, current, heading, color, name }) => {
      const entrance = mountain.nodes[first.entry].name;
      const initial = first.task ? entrance + "から" + (first.task.label ?? first.task.name) + "へ" : entrance + "で待機";
      const mode = first.task ? methods[first.task.mode] : "次の報告を待つ";
      return `<tr><th scope="row"><span class="team-mark" style="--team-color:${color}" aria-hidden="true">${name}</span>${heading}</th>
        <td>${initial}<small>${mode}</small></td><td>${describe(current, state.time)}</td></tr>`;
    }).join("") : '<tr><td colspan="3">出動できる組がありません。</td></tr>';
    $("area-stats").innerHTML = areas.map(({ name }, i) => {
      if (state.preset.uninformed && state.time === 0) return `<tr><th scope="row">${name}</th><td>一様</td><td>手がかりなし</td><td>—</td></tr>`;
      const change = areaMass[i] - state.startArea[i];
      const delta = Math.abs(change) < 0.0005 ? "—" : (change < 0 ? "−" : "+") + points(Math.abs(change));
      return `<tr><th scope="row">${name}</th><td>${pct(state.startArea[i])}</td><td><strong>${pct(areaMass[i])}</strong></td><td>${delta}</td></tr>`;
    }).join("");
  }

  function drawChart(chart, series, clock = null) {
    const ctx = chart.getContext("2d");
    const colors = getComputedStyle(chart);
    const { width, height } = chart;
    const left = 43;
    const right = width - 32;
    const top = 14;
    const bottom = height - 23;
    const last = Math.max(comparisonTime, clock ?? 0, ...series.map(({ times }) => times.at(-1)));
    const limit = Math.ceil(last / checkpoint) * checkpoint;
    const x = (time) => left + (right - left) * time / limit;
    const y = (value) => bottom - (bottom - top) * value;
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#cad8ce";
    ctx.fillStyle = "#435c50";
    ctx.font = "15px system-ui";
    ctx.textAlign = "right";
    for (const p of [0, 0.5, 1]) {
      ctx.beginPath();
      ctx.moveTo(left, y(p));
      ctx.lineTo(right, y(p));
      ctx.stroke();
      ctx.fillText(p * 100 + "%", left - 4, y(p) + 5);
    }
    ctx.textAlign = "center";
    for (const time of [0, limit / 2, limit]) ctx.fillText(minutes(time), x(time), height - 4);
    if (clock !== null) {
      ctx.strokeStyle = "#658878";
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x(clock), top);
      ctx.lineTo(x(clock), bottom);
      ctx.stroke();
    }
    ctx.lineWidth = 3;
    for (const { times, color, dash = [] } of series) {
      ctx.strokeStyle = colors.getPropertyValue(color).trim();
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(left, bottom);
      times.forEach((time, i) => {
        ctx.lineTo(x(time), y(i / times.length));
        ctx.lineTo(x(time), y((i + 1) / times.length));
      });
      ctx.lineTo(right, top);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  function renderDogComparison({ dog, foot, signalOnly, dogEffect, bearingEffect, scouts, walkersWithDog, walkers }) {
    setText("dog-comparison-status", "");
    setText("with-dog-staff", `徒歩${walkersWithDog}組・犬班${scouts}組`);
    setText("without-dog-staff", `徒歩${walkers}組`);
    setText("with-dog-time", minutes(dog.median));
    setText("without-dog-time", minutes(foot.median));
    setText("with-dog-early", pct(dog.early));
    setText("without-dog-early", pct(foot.early));
    const total = dog.times.length;
    setText("dog-comparison-pairs", `${total}回の比較で、犬ありが早いのは${dogEffect.earlier}回、犬なしは${dogEffect.later}回、同時は${dogEffect.tied}回でした。各回の見落としに同じ乱数を使っています。`);
    setText("dog-comparison-bearing", `同じ犬班で反応の有無だけを伝えると中央値は${minutes(signalOnly.median)}。方角も伝えると${bearingEffect.earlier}回で早まり、${bearingEffect.later}回で遅くなりました。`);
    $("dog-comparison-result").hidden = false;
    drawChart($("dog-comparison-chart"), [
      { times: foot.times, color: "--foot-chart", dash: [7, 5] },
      { times: dog.times, color: "--dog-chart" },
    ]);
  }

  function isFound() {
    return state.run?.foundAt != null && state.time >= state.run.foundAt;
  }

  function renderEstimate() {
    const { target, estimate, estimating } = state;
    $("estimate-empty").hidden = Boolean(estimate);
    $("estimate-result").hidden = !estimate;
    $("clear-target").hidden = !target;
    setText("target-location", target ? areas[globalThis.Kakudo.search.spatial.areaAt(mountain, target)].name + "側の正解地点" : "");
    if (estimate) {
      setText("estimate-time-label", `発見時刻の中央値（${estimate.times.length}試行）`);
      setText("estimate-time", minutes(estimate.median));
      setText("estimate-chance", pct(estimate.early));
      drawChart($("estimate-chart"), [{ times: estimate.times, color: "--foot-chart" }], state.time);
    } else {
      setText("estimate-empty", estimating ? `発見まで試算中（${state.estimated} / ${mountain.estimateTrials}試行）`
        : "正解ピンを置くと、その地点での発見時刻を試算します。");
    }
    setText("trial-status", isFound() ? `この試行は${minutes(state.run.foundAt)}で発見しました。`
      : !state.plan.first.length ? "捜索を始めるには、目視で確認する2人組が必要です。"
        : state.time ? "捜索中。未発見の間は再生が続きます。" : "ピンを置かない場合は、正解地点を隠した試行を再生します。");
  }

  function redrawMap() {
    if (!currentMap) return;
    const layers = Object.fromEntries(["belief", "travel", "search", "scout"].map((layer) => [layer, $("show-" + layer).checked]));
    draw({ ...currentMap, layers, target: state.target ?? (isFound() ? state.run.point : null), cursor: state.cursor });
  }

  function nextReport() {
    return (Math.floor(state.time / checkpoint) + 1) * checkpoint;
  }

  function render() {
    const { clock, index, round } = state.run.through(state.time);
    state.time = clock;
    const found = isFound();
    const { prior: distributions, seen } = globalThis.Kakudo.search.planner.searchResults(mountain, state.result.grid, round, clock);
    const areaMass = areaTotals(distributions);
    const tracks = teamTracks(round, index, found);
    const slider = $("clock");
    slider.max = Math.max(1, found ? Math.ceil(clock) : nextReport());
    slider.value = Math.ceil(clock);
    slider.disabled = !state.plan.first.length;
    slider.setAttribute("aria-valuetext", minutes(clock));
    slider.style.setProperty("--position", clock / Number(slider.max) * 100 + "%");
    setText("time-readout", minutes(clock));
    setText("visual-coverage", pct(globalThis.Kakudo.search.spatial.sum(seen) / seen.length));
    const blindStart = state.preset.uninformed && clock === 0;
    setText("map-stage", found ? "発見 ／ 発見直前までの推定" : clock ? "経過" + minutes(clock) + "時点の推定" : blindStart ? "開始時は手がかりなし" : "開始時の推定");
    setText("advance", found ? "開始時点に戻る" : minutes(nextReport()) + "の報告へ");
    for (const id of ["play", "advance", "new-trial"]) $(id).disabled = !state.plan.first.length;
    const ticks = $("ticks").querySelectorAll("button");
    const times = [0, round.start || checkpoint, found ? clock : nextReport()];
    ticks.forEach((button, i) => {
      const time = times[i];
      const stage = i === 0 ? "開始" : i === 1 ? "報告" : found ? "発見" : "次の報告";
      const hidden = (i === 1 && (!round.start || time >= clock && found)) || (i === 2 && !state.plan.first.length);
      button.hidden = hidden;
      button.dataset.time = time;
      button.setAttribute("aria-pressed", String(time === clock));
      button.innerHTML = "<strong>" + minutes(time) + "</strong><span>" + stage + "</span>";
    });
    renderEstimate();
    renderReport(round, index, found);
    renderTables(tracks, areaMass);
    const currentReports = round.outgoing.filter(({ time }) => time <= clock);
    currentMap = { distributions, areaMass, tracks, found, blindStart, reports: byDog([...round.reports, ...currentReports], false),
      heatScale: state.heatScale, known: state.preset.uninformed ? null : state.preset.grass ? mountain.grassKnown : mountain.lastKnown };
    redrawMap();
  }

  const playback = globalThis.KakudoDom.createPlayback({
    intervalMs: 225,
    onTick: () => {
      state.time += Number($("play-speed").value);
      render();
      if (isFound()) stop();
    },
  });

  function stop() {
    playback.pause();
    setText("play", "再生");
  }

  function jump(time) {
    stop();
    state.time = time;
    render();
  }

  function play() {
    if (!state.plan.first.length) return;
    if (isFound()) jump(0);
    setText("play", "一時停止");
    playback.play();
  }

  function placement(enabled) {
    state.cursor = enabled ? state.target ?? { x: mountain.width / 2, y: mountain.height / 2 } : null;
    $("place").setAttribute("aria-pressed", String(enabled));
    canvas.classList.toggle("placing", enabled);
    setText("map-instruction", enabled ? "地図をクリックするか、矢印でピンを移動してEnterで置きます。"
      : "ピンを地図へドラッグできます。ボタンを押してから地図を選ぶ方法も使えます。");
    if (enabled) canvas.focus({ preventScroll: true });
    redrawMap();
  }

  function targetAt(point) {
    stop();
    state.target = point;
    state.seed = state.preset.seed ?? defaultSeed;
    setText("place-label", point ? "正解ピンを置き直す" : "正解ピンを置く");
    placement(false);
    setTrial();
    estimateTarget();
    render();
    refreshDogComparison();
  }

  function pointer(event) {
    const box = canvas.getBoundingClientRect();
    return {
      x: Math.min(mountain.width, Math.max(0, (event.clientX - box.left) * mountain.width / box.width)),
      y: Math.min(mountain.height, Math.max(0, (event.clientY - box.top) * mountain.height / box.height)),
    };
  }

  function addControl(container, field, label, bounds, unit, direct = false) {
    const control = document.createElement("div");
    control.className = direct ? "staff-field" : "field";
    const id = "field-" + field;
    control.innerHTML = `<label for="${id}">${label}</label><input id="${id}" type="${direct ? "number" : "range"}"
      min="${bounds[0]}" max="${bounds[2]}" step="1">${direct ? "<span>" + unit + "</span>" : '<output for="' + id + '"></output>'}`;
    container.append(control);
    const input = control.querySelector("input");
    const output = control.querySelector("output");
    const visibility = field.startsWith("visibility-") ? Number(field.split("-")[1]) : null;
    const read = () => visibility === null ? state.settings[field] : state.settings.visibility[visibility];
    controls.set(field, () => {
      input.value = read();
      if (output) output.textContent = read() + unit;
      input.setAttribute("aria-valuetext", read() + unit);
      input.disabled = (field === "arrival" || field === "reliability") && !state.settings.dogs;
    });
    input.addEventListener("input", () => {
      if (input.value === "" || !input.validity.valid) return;
      if (visibility === null) state.settings[field] = Number(input.value);
      else state.settings.visibility[visibility] = Number(input.value);
      controls.forEach((refresh) => refresh());
      estimateToken += 1;
      clearDogComparison();
      stop();
      cancelScan();
      clearTimeout(recomputeTimer);
      recomputeTimer = setTimeout(recalculate, 95);
    });
    input.addEventListener("change", () => controls.get(field)());
  }

  function cancelScan() {
    scanToken += 1;
    $("scan").disabled = !globalThis.Kakudo.search.planner.staffing(state.settings).availableDogs;
    $("sensitivity").replaceChildren();
    $("sensitivity-note").hidden = true;
    setText("sensitivity-status", $("scan").disabled ? "人の確認を担当する組と犬班を編成できる条件で試算できます。" : "");
  }

  function recalculate() {
    recomputeTimer = undefined;
    state.result = globalThis.Kakudo.search.planner.compare(mountain, state.settings, state.preset);
    state.startArea = areaTotals(state.result.grid.prior);
    state.heatScale = Math.max(...state.result.grid.prior);
    cancelScan();
    changePlan("adaptive");
    refreshDogComparison();
  }

  function setPreset(preset) {
    clearTimeout(recomputeTimer);
    state.preset = preset;
    state.seed = preset.seed ?? defaultSeed;
    state.settings = { ...preset.settings, visibility: [...preset.settings.visibility] };
    $("cases").querySelectorAll("button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.preset === preset.id)));
    controls.forEach((refresh) => refresh());
    recalculate();
  }

  function summary(result) {
    return result.leaders.map((id) => {
      const plan = result.plans.find((plan) => plan.id === id);
      return strategies[id] + "・犬班" + plan.scoutCount + "組";
    }).join(" と ");
  }

  async function scan() {
    cancelScan();
    const token = scanToken;
    $("scan").disabled = true;
    setText("sensitivity-status", "条件ごとに作戦を試算しています…");
    const planName = summary(state.result);
    const preset = state.preset;
    const settings = { ...state.settings, visibility: [...state.settings.visibility] };
    for (const [field, name, unit] of [["reliability", "犬の方角の信頼度", "%"], ["arrival", "予定到着", "分"]]) {
      const [min, , max] = limits[field];
      const labels = new Map([[settings[field], planName]]);
      async function run(value) {
        if (!labels.has(value)) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (token === scanToken) {
            const result = globalThis.Kakudo.search.planner.compare(mountain, { ...settings, [field]: value }, { ...preset, baseline: false });
            labels.set(value, summary(result));
          }
        }
      }
      for (let value = min; value <= max; value += 5) {
        await run(value);
        if (token !== scanToken) return;
      }
      const samples = [...labels].sort(([a], [b]) => a - b);
      for (let i = 1; i < samples.length; i += 1) {
        if (samples[i - 1][1] === samples[i][1]) continue;
        for (let value = samples[i - 1][0] + 1; value < samples[i][0]; value += 1) {
          await run(value);
          if (token !== scanToken) return;
        }
      }
      const ordered = [...labels].sort(([a], [b]) => a - b);
      const changes = ordered.slice(1).flatMap(([value, plan], i) => plan === ordered[i][1] ? []
        : [`${ordered[i][0]}${unit}では${ordered[i][1]}。${value}${unit}では${plan}。`]);
      const section = document.createElement("section");
      section.className = "sensitivity-axis";
      section.innerHTML = `<h3>${name}</h3>${changes.length ? "<ul>" + changes.map((change) => "<li>" + change + "</li>").join("") + "</ul>"
        : "<p>試算した範囲では" + ordered[0][1] + "が首位です。</p>"}`;
      $("sensitivity").append(section);
    }
    $("scan").disabled = false;
    setText("sensitivity-status", "");
    $("sensitivity-note").hidden = false;
  }

  for (const preset of presets) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.preset = preset.id;
    button.textContent = preset.name;
    button.addEventListener("click", () => setPreset(preset));
    $("cases").append(button);
  }
  for (const [id, name] of Object.entries(strategies)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "policy " + id;
    button.dataset.policy = id;
    button.innerHTML = `<span class="policy-name">${name} <span class="recommendation" hidden></span></span><strong class="policy-value"></strong>
      <span class="policy-detail"></span><span class="score-track" aria-hidden="true"></span>`;
    button.addEventListener("click", () => changePlan(id));
    buttons.set(id, button);
    $("policies").append(button);
  }
  for (const [field, label, unit] of [["people", "捜索人員", "人"], ["dogs", "犬の数", "頭"]]) {
    addControl($("staff-inputs"), field, label, limits[field], unit, true);
  }
  for (const [field, label, unit] of [["arrival", "犬の予定到着", "分"], ["reliability", "犬の方角の信頼度", "%"], ["travel", "移動時間の倍率", "%"]]) {
    addControl($("settings"), field, label, limits[field], unit);
  }
  areas.forEach(({ name, visibility }, i) => addControl($("visibility"), "visibility-" + i, name, visibility, "%"));
  for (let i = 0; i < 3; i += 1) {
    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", () => jump(Number(button.dataset.time)));
    $("ticks").append(button);
  }

  $("reset").addEventListener("click", () => setPreset(state.preset));
  $("scan").addEventListener("click", scan);
  $("dog-comparison").addEventListener("toggle", (event) => {
    if (event.target.open) refreshDogComparison();
    else if (!dogComparison?.finished) clearDogComparison();
  });
  $("clock").addEventListener("input", (event) => jump(Number(event.target.value)));
  $("advance").addEventListener("click", () => jump(isFound() ? 0 : nextReport()));
  $("play").addEventListener("click", () => playback.playing ? stop() : play());
  $("new-trial").addEventListener("click", () => {
    stop();
    state.seed += 173;
    setTrial();
    render();
    play();
  });
  $("place").addEventListener("click", () => placement(!state.cursor));
  $("clear-target").addEventListener("click", () => { targetAt(null); $("place").focus(); });
  $("place").addEventListener("dragstart", (event) => {
    dragging = true;
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(mime, "target");
    canvas.classList.add("placing");
  });
  $("place").addEventListener("dragend", () => {
    dragging = false;
    canvas.classList.toggle("placing", Boolean(state.cursor));
  });
  canvas.addEventListener("dragover", (event) => {
    if (!dragging && !Array.from(event.dataTransfer.types).includes(mime)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  canvas.addEventListener("drop", (event) => {
    if (!dragging && event.dataTransfer.getData(mime) !== "target") return;
    event.preventDefault();
    targetAt(pointer(event));
  });
  canvas.addEventListener("click", (event) => {
    if (state.cursor) targetAt(pointer(event));
  });
  canvas.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (state.cursor) targetAt(state.cursor);
      else placement(true);
    } else if (event.key === "Escape" && state.cursor) {
      placement(false);
      $("place").focus();
    } else if (state.cursor && event.key.startsWith("Arrow")) {
      const sizes = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const [dx, dy] = sizes[event.key];
      const step = event.shiftKey ? 36 : 12;
      state.cursor = {
        x: Math.min(mountain.width, Math.max(0, state.cursor.x + dx * step)),
        y: Math.min(mountain.height, Math.max(0, state.cursor.y + dy * step)),
      };
      event.preventDefault();
      redrawMap();
    }
  });
  for (const layer of ["belief", "travel", "search", "scout"]) $("show-" + layer).addEventListener("change", redrawMap);
  globalThis.KakudoChart.observeResize(redrawMap).observe(canvas.parentElement);
  setPreset(state.preset);
})();
