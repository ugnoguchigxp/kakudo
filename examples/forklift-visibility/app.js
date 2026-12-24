(() => {
  "use strict";
  const { createPlayback } = globalThis.KakudoDom;
  const { observeResize } = globalThis.KakudoChart;
  const { DEFAULT_SITE, createSite, roadPose } = globalThis.Kakudo.visibility.site;
  const { CELL, HEIGHTS, createObserver, floorView, personView, snapToCell } = globalThis.Kakudo.visibility.sight;
  const { DEFAULT_VEHICLE, eyePoints, requiredAisle, vehicleParts } = globalThis.Kakudo.visibility.vehicle;
  const { STATES } = globalThis.ForkliftFloorMap;
  const el = id => document.getElementById(id);
  const SPEED = 1.5;
  const JUDGE_INTERVAL = 200;
  const START = { distance: 7.5, person: { x: 0, z: 0 } };
  const HEIGHT_NAMES = ["床", "900 mm", "1,500 mm"];
  const timeline = el("distance");

  let site = createSite(DEFAULT_SITE);
  let vehicle = DEFAULT_VEHICLE;
  let distance = START.distance;
  let person = snapToCell(site, START.person);
  let heightIndex = 0;
  let judged = null;
  let judgedAt = 0;
  let frameTime = null;
  let solid = null;
  let sceneView = "driver";

  const plan = globalThis.ForkliftFloorMap.create(el("plan"), { onPlace: placePerson });

  // 床の色と歩行者の判定は、必ず同じ位置の車で一緒に計算する。
  function judge() {
    const observer = createObserver(site, roadPose(site, distance), vehicle);
    judged = { floor: floorView(site, observer, HEIGHTS[heightIndex]), seen: personView(observer, person) };
    judgedAt = performance.now();
    renderResult();
  }

  function draw() {
    const view = { pose: roadPose(site, distance), person, ...judged, eye: eyePoints(vehicle)[2] };
    plan.draw(view);
    solid?.draw(view);
    timeline.value = String(distance);
    el("distance-value").textContent = distance.toFixed(1) + " / " + site.roadLength.toFixed(1) + " m";
    el("play").textContent = playback.playing ? "一時停止" : distance >= site.roadLength ? "最初から再生" : "再生";
  }

  function setText(id, text) {
    if (el(id).textContent !== text) el(id).textContent = text;
  }

  function renderResult() {
    const { seen, floor } = judged;
    const state = el("person-state");
    setText("person-state", STATES[seen.state].text);
    state.dataset.state = seen.state;
    for (const [index, visible] of seen.visible.entries()) {
      const item = el("person-points").children[index];
      const text = HEIGHT_NAMES[index] + "：" + (visible ? "見える" : "見えない");
      if (item.textContent !== text) item.textContent = text;
      item.dataset.visible = String(visible);
    }
    setText("hidden-share", "高さ「" + HEIGHT_NAMES[heightIndex] + "」では、棚の下を除いた床の"
      + Math.round(floor.hiddenShare * 100) + "%が死角です（この配置での値）。");
  }

  function update() {
    judge();
    draw();
  }

  function placePerson(place) {
    person = place;
    update();
  }

  function movePerson(x, z) {
    const place = snapToCell(site, { x: person.x + x * CELL, z: person.z + z * CELL });
    if (place) placePerson(place);
  }

  // 条件が変わったら、部品を作り直す。人が棚の下や床の外になるときは最初の場所へ戻す。
  function applySettings() {
    const loadHeight = el("has-load").checked ? Number(el("load-height").value) : null;
    vehicle = { seatHeight: Number(el("seat-height").value), eyeSpacing: Number(el("eye-spacing").value), loadHeight };
    const aisleWidth = Number(el("aisle-width").value);
    site = createSite({ aisleWidth, rackLoads: el("rack-loads").value });
    distance = Math.min(distance, site.roadLength);
    person = snapToCell(site, person) ?? snapToCell(site, START.person);
    timeline.max = String(site.roadLength);
    el("load-height").disabled = loadHeight === null;
    for (const [id, text] of [
      ["aisle-width", aisleWidth.toFixed(2) + " m"], ["seat-height", vehicle.seatHeight.toFixed(2) + " m"],
      ["eye-spacing", vehicle.eyeSpacing.toFixed(2) + " m"], ["load-height", loadHeight === null ? "なし" : loadHeight.toFixed(2) + " m"],
    ]) el(id + "-value").textContent = text;
    setText("eye-height", "目の高さ " + eyePoints(vehicle)[2].y.toFixed(2) + " m");
    const required = requiredAisle();
    const fits = aisleWidth >= required;
    setText("aisle-result", "直角に積み付けるのに必要な通路幅は " + required.toFixed(3) + " m（パレット 1.1×1.1 m、余裕 0.2 m）。"
      + (fits ? "今の通路では積み付けできます。" : "この通路では積み付けできません。"));
    el("aisle-result").dataset.fits = String(fits);
    const parts = vehicleParts(vehicle);
    plan.load(site, parts);
    solid?.load(site, parts);
    update();
  }

  function pause() {
    playback.pause();
    frameTime = null;
  }

  function play() {
    if (distance >= site.roadLength) distance = 0;
    playback.play();
    draw();
  }

  function advance(timestamp) {
    const elapsed = frameTime === null ? 0 : Math.min(.25, (timestamp - frameTime) / 1000);
    frameTime = timestamp;
    distance = Math.min(site.roadLength, distance + elapsed * SPEED);
    const ended = distance >= site.roadLength;
    if (ended) pause();
    if (ended || performance.now() - judgedAt >= JUDGE_INTERVAL) judge();
    draw();
  }

  const playback = createPlayback({ onTick: advance, animationFrame: true });

  function press(group, button) {
    for (const item of group.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
  }

  function chooseView(view) {
    sceneView = view;
    press(el("view-picker"), el("view-picker").querySelector('[data-view="' + view + '"]'));
    solid?.setView(view);
    showSceneState();
  }

  function startScene() {
    solid = globalThis.ForkliftScene.create(el("scene"), {
      onPlace: placePerson,
      onLost() { solid = null; showSceneState(); },
    });
    solid?.load(site, vehicleParts(vehicle));
    chooseView(sceneView);
  }

  function showSceneState() {
    el("scene").hidden = !solid;
    el("view-controls").hidden = !solid;
    el("scene-missing").hidden = !!solid;
    el("face-person").hidden = sceneView !== "driver";
    el("driver-note").hidden = !solid || sceneView !== "driver";
  }

  el("play").addEventListener("click", () => {
    if (playback.playing) { pause(); update(); }
    else play();
  });
  timeline.addEventListener("input", () => { pause(); distance = Number(timeline.value); update(); });
  for (const button of el("view-picker").children) button.addEventListener("click", () => chooseView(button.dataset.view));
  el("face-person").addEventListener("click", () => solid?.facePerson());
  for (const [index, button] of Array.from(el("height-picker").children).entries()) {
    button.addEventListener("click", () => { heightIndex = index; press(el("height-picker"), button); update(); });
  }
  const moves = { ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1] };
  for (const button of el("person-moves").children) button.addEventListener("click", () => movePerson(...moves[button.dataset.key]));
  el("plan").addEventListener("keydown", event => {
    if (!moves[event.key] || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    movePerson(...moves[event.key]);
  });
  el("settings").addEventListener("input", applySettings);
  el("settings").addEventListener("submit", event => event.preventDefault());

  applySettings();
  startScene();
  draw();
  observeResize(draw).observe(el("plan"));

  // 描いた床の色を判定と比べる試験のための入り口。
  globalThis.ForkliftVisibilityView = {
    get scene() { return solid; },
    plan,
    placePerson,
    state: () => ({ site, distance, person, ...judged }),
  };
})();
