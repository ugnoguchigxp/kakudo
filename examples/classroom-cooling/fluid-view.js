(() => {
  "use strict";

  const byId = KakudoFormat.byId;
  const data = globalThis.classroomCoolingFluid;
  const labels = ["授業開始から", "30分前から"];
  const charts = globalThis.classroomCoolingCharts;
  const dayIntervals = { day: 60, "day-5": 300, "day-10": 600 };

  function clock(seconds, withSeconds = false) {
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
    if (withSeconds) parts.push(seconds % 60);
    return parts.map((value) => String(value).padStart(2, "0")).join(":");
  }

  function temperature(value) {
    let digits = 1;
    let label = value.toFixed(digits);
    while (digits < 6 && value !== data.threshold_c && Number(label) === data.threshold_c) {
      digits += 1;
      label = value.toFixed(digits);
    }
    return label;
  }

  function cell(row, tag, value = "") {
    const element = document.createElement(tag);
    element.textContent = value;
    row.append(element);
    return element;
  }

  function showError() {
    const error = byId("fluid-error");
    error.textContent = "選んだ時刻の風と温度を読み込めませんでした。教室冷房デモのファイル一式を確認してください。";
    error.hidden = false;
  }

  function mount() {
    const reader = ClassroomFluidData.open(data);
    const inputs = data.modes;
    const sample = ClassroomFlow.sampler(data.velocity_grid_m, data.velocity_units_per_mps);
    const panels = [...document.querySelectorAll("[data-fluid-room]")];
    const stages = panels.map((panel) => panel.querySelector("[data-fluid-stage]"));
    const powerOutputs = panels.map((panel) => panel.querySelector("[data-fluid-power]"));
    const powerChart = byId("fluid-power-chart");
    const slider = byId("fluid-time");
    const selection = byId("fluid-period");
    const play = byId("fluid-play");
    const seatMenu = byId("fluid-seat");
    const layers = [...document.querySelectorAll("[data-fluid-layer]")];
    const slices = [...document.querySelectorAll("[data-fluid-slice]")];
    const loadStatus = byId("fluid-load-status");
    const threshold = data.threshold_c;
    let time;
    let windowIndex;
    let daySelection = "day";
    let frames;
    let request = 0;
    let pending = false;
    let timer;
    let seatIndex = 0;
    let slice = "horizontal";
    let layer = "overlay";

    byId("fluid-condition").textContent = `合成教室・外気最高 ${data.scenario.outdoor_max_c} ℃・授業 ${clock(data.class_start_s)}〜${clock(data.class_end_s)}`;
    const transitions = ["予冷開始", "授業開始", "授業終了"];
    for (const [index, detail] of data.detail_windows.entries()) {
      selection.add(new Option(`${clock(detail.event_s)} ${transitions[index]}（1秒刻み）`, index));
    }
    const seatName = ({ row, column }) => `${row}列目・窓側から${column}番`;
    data.seats.forEach((seat, index) => seatMenu.add(new Option(seatName(seat), index)));

    function summaryRow(id, title) {
      const row = byId("fluid-summary-rows").insertRow();
      row.dataset.fluidMetric = id;
      cell(row, "th", title).scope = "row";
      return inputs.map(() => cell(row, "td", "—"));
    }
    const temperatures = summaryRow("temperature", "選んだ席の温度");
    const winds = summaryRow("wind", "選んだ席の風速");
    const hotNow = summaryRow("hot-now", `選択時刻の${threshold} ℃超過席`);
    const hotSeatMinutes = summaryRow("seat-minutes", `選んだ席の${threshold} ℃超 (授業中)`);
    const atStart = summaryRow("hot-seats", `授業開始時の${threshold} ℃超過席`);
    const warmestAtStart = summaryRow("warmest", "授業開始時の最高座席温度");
    const allSeatMinutes = summaryRow("total-seat-minutes", `授業中の${threshold} ℃超 (全席の合計)`);
    const peaks = summaryRow("peak", `最大電力 ${clock(data.afternoon_start_s)}〜${clock(data.afternoon_end_s)}`);
    const energy = summaryRow("energy", "一日の電力量");
    for (const [index, mode] of inputs.entries()) {
      atStart[index].textContent = `${mode.hot_seats_at_start} / ${data.seats.length} 席`;
      warmestAtStart[index].textContent = `${temperature(mode.worst_at_start_c)} ℃`;
      allSeatMinutes[index].textContent = `${mode.hot_minutes_by_seat.reduce((sum, minutes) => sum + minutes, 0).toLocaleString("ja-JP")} 席・分`;
      peaks[index].textContent = `${mode.afternoon_peak_kw.toFixed(2)} kW`;
      energy[index].textContent = `${mode.energy_kwh.toFixed(2)} kWh`;
    }

    const columns = byId("fluid-seat-columns").insertRow();
    cell(columns, "th", "席").scope = "col";
    for (let column = 1; column <= 6; column += 1) cell(columns, "th", column).scope = "col";
    const matrix = byId("fluid-seat-rows");
    const seatButtons = data.seats.map((seat, index) => {
      if (seat.column === 1) cell(matrix.insertRow(), "th", `${seat.row}列目`).scope = "row";
      const button = document.createElement("button");
      button.type = "button";
      button.append(document.createElement("span"), document.createElement("span"));
      button.addEventListener("click", () => selectSeat(index));
      matrix.rows[seat.row - 1].insertCell().append(button);
      return button;
    });

    byId("fluid-scale-gradient").style.background = `linear-gradient(to right,${ClassroomFluidScene.palette.join(",")})`;
    const [low, high] = data.color_range_c;
    for (const value of [low, threshold, 32, high].filter((number) => number >= low && number <= high)) {
      const mark = document.createElement("span");
      mark.style.left = `${100 * (value - low) / (high - low)}%`;
      mark.textContent = value;
      byId("fluid-scale-labels").append(mark);
    }

    function describeRenderer() {
      byId("fluid-render-mode").textContent = stages.some((stage) => stage.dataset.renderer === "flat")
        ? "2Dでは矢印が風向を表示"
        : "選択時刻の風の軌跡・ドラッグで両方を回転";
    }
    const views = stages.map((stage, index) => ClassroomFluidScene.create(stage, data, sample, {
      pickSeat: selectSeat,
      camera: (pose) => views[1 - index].setCamera(pose),
      fallback: describeRenderer,
    }));
    describeRenderer();

    const graph = {
      normal: inputs[0], optimized: inputs[1], scenario: data.scenario,
      model: {
        step_minutes: data.power_interval_s / 60,
        afternoon_start: data.afternoon_start_s / data.power_interval_s,
        afternoon_end: data.afternoon_end_s / data.power_interval_s,
        rated_kw: 4,
      },
    };
    const drawPower = () => {
      if (time !== undefined) charts.draw(powerChart, graph, time / data.power_interval_s, "power");
    };
    new ResizeObserver(drawPower).observe(powerChart);

    const visible = new Set();
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let animation = 0;
    let lastDraw = 0;
    function animate(now) {
      if (now - lastDraw >= 30 && !motion.matches && layer !== "temperature") {
        for (const index of visible) views[index].animate(now);
        lastDraw = now;
      }
      animation = visible.size ? requestAnimationFrame(animate) : 0;
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const index = stages.indexOf(entry.target);
        if (entry.isIntersecting) visible.add(index);
        else visible.delete(index);
      }
      if (!animation && visible.size) animation = requestAnimationFrame(animate);
    });
    stages.forEach((stage) => observer.observe(stage));

    function selectSeat(index) {
      seatIndex = index;
      render();
    }

    function powerAt(mode, second) {
      return mode.power_kw[Math.floor(second / data.power_interval_s)] ?? 0;
    }

    function render() {
      if (!frames) return;
      const scale = windowIndex === undefined ? 60 : 1;
      const displayTime = clock(time, scale === 1 || time % 60 !== 0);
      byId("fluid-clock").textContent = displayTime;
      slider.setAttribute("aria-valuetext", displayTime);
      slider.value = Math.floor(time / scale);
      seatMenu.value = seatIndex;
      byId("fluid-orientation").textContent = layer === "flow" ? "教室全体の風"
        : slice === "horizontal" ? `床上 ${data.slices.horizontal.origin_m[1].toFixed(2)} mの断面`
          : "吹出口の中心を通る鉛直断面";
      byId("fluid-temperature-legend").hidden = layer === "flow";
      for (const button of layers) button.setAttribute("aria-pressed", String(button.dataset.fluidLayer === layer));
      for (const button of slices) button.setAttribute("aria-pressed", String(button.dataset.fluidSlice === slice));
      for (const [index, mode] of inputs.entries()) {
        const frame = frames[index];
        const power = powerAt(mode, time);
        powerOutputs[index].textContent = `${power.toFixed(2)} kW${power === 0 ? "・冷房停止" : ""}`;
        temperatures[index].textContent = `${temperature(frame.seats_c[seatIndex])} ℃`;
        temperatures[index].dataset.hot = String(frame.seats_c[seatIndex] > threshold);
        winds[index].textContent = `${frame.seats_mps[seatIndex].toFixed(2)} m/s`;
        hotNow[index].textContent = `${frame.seats_c.filter((value) => value > threshold).length} / ${data.seats.length} 席`;
        hotSeatMinutes[index].textContent = `${mode.hot_minutes_by_seat[seatIndex]} 分`;
        stages[index].dataset.time = displayTime;
        stages[index].dataset.timeSeconds = time;
        stages[index].dataset.slice = slice;
        stages[index].dataset.layer = layer;
        stages[index].dataset.powerKw = power;
        views[index].update(frame, slice, layer, seatIndex, power);
      }
      for (const [index, button] of seatButtons.entries()) {
        const values = frames.map((frame) => frame.seats_c[index]);
        const text = values.map(temperature);
        button.setAttribute("aria-pressed", String(index === seatIndex));
        button.setAttribute("aria-label", `${seatName(data.seats[index])}、${labels[0]} ${text[0]} ℃、${labels[1]} ${text[1]} ℃`);
        for (let i = 0; i < values.length; i += 1) {
          button.children[i].textContent = text[i];
          button.children[i].dataset.hot = String(values[i] > threshold);
        }
      }
      drawPower();
    }

    function pause() {
      clearInterval(timer);
      timer = undefined;
      play.textContent = "再生";
    }

    async function seek(second) {
      const version = ++request;
      pending = true;
      const delayed = setTimeout(() => {
        if (version === request) loadStatus.textContent = `${clock(second, windowIndex !== undefined)}の風と温度を読み込み中`;
      }, 160);
      try {
        const loaded = await reader.at(second);
        if (request !== version) return;
        time = second;
        frames = loaded;
        render();
        byId("fluid-error").hidden = true;
      } catch {
        if (request !== version) return;
        pause();
        if (frames) render();
        showError();
        loadStatus.textContent = `${clock(second, windowIndex !== undefined)}のデータを読み込めませんでした`;
      } finally {
        clearTimeout(delayed);
        if (request === version) {
          pending = false;
          if (byId("fluid-error").hidden) loadStatus.textContent = "";
        }
      }
    }

    function setRange(index) {
      windowIndex = index;
      const detail = data.detail_windows[index];
      selection.value = detail ? index : daySelection;
      slider.min = detail?.start_s ?? 0;
      slider.max = detail?.end_s ?? data.replay_end_s / 60;
    }
    function jump(second) {
      pause();
      setRange();
      seek(second);
    }

    selection.addEventListener("change", () => {
      const choice = selection.value;
      if (Object.hasOwn(dayIntervals, choice)) {
        daySelection = choice;
        if (windowIndex !== undefined) jump(Math.floor((time ?? data.class_start_s) / 60) * 60);
        return;
      }
      pause();
      const index = Number(choice);
      setRange(index);
      seek(data.detail_windows[index].event_s - 1);
    });
    for (const button of document.querySelectorAll("[data-fluid-jump]")) {
      button.addEventListener("click", () => jump(Number(button.dataset.fluidJump)));
    }
    powerChart.addEventListener("click", (event) => {
      const minute = Math.round(charts.fractionAt(powerChart, event.clientX) * data.replay_end_s / 60);
      jump(minute * 60);
    });
    slider.addEventListener("input", () => {
      pause();
      seek(Number(slider.value) * (windowIndex === undefined ? 60 : 1));
    });
    play.addEventListener("click", () => {
      if (timer) { pause(); return; }
      const detail = data.detail_windows[windowIndex];
      const start = detail?.start_s ?? 0;
      const end = detail?.end_s ?? data.replay_end_s;
      if (time === undefined || time === end) seek(start);
      play.textContent = "一時停止";
      timer = setInterval(() => {
        if (pending) return;
        if (time >= end) { pause(); return; }
        const step = detail ? 1 : dayIntervals[daySelection];
        const next = Math.min(end, time + step);
        if (!detail) reader.prefetch(Math.min(end, next + step));
        seek(next);
      }, detail ? 1000 : 130);
    });
    seatMenu.addEventListener("change", () => selectSeat(Number(seatMenu.value)));
    for (const button of layers) button.addEventListener("click", () => { layer = button.dataset.fluidLayer; render(); });
    for (const button of slices) button.addEventListener("click", () => { slice = button.dataset.fluidSlice; render(); });

    setRange();
    byId("fluid-content").hidden = false;
    seek(inputs[1].allowed_at_s + 60);
  }

  try { mount(); } catch { showError(); }
})();
