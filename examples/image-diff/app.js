(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const USE_CASES = {
    retouch: { thresh: 8, min_area: 90, tol: 1, blur: 1.5, thick: 3, dilate: 6 },
    drawing: { thresh: 22, min_area: 30, tol: 2, blur: 1, thick: 1, dilate: 4 },
    spot: { thresh: 14, min_area: 55, tol: 2, blur: 1.5, thick: 3, dilate: 6 },
  };
  const SENS_SUM = 54;
  const MAX_UPLOAD_SIDE = 2000;
  const METHODS = { features: "特徴点", "fourier-mellin": "周波数（位相相関）", none: "なし" };
  const state = { a: null, b: null, base: null, aligned: null, mask: null, tint: null, edge: null, boxes: [], align: null,
    blink: false, selected: -1, swipe: 0.5, draggingSwipe: false };
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  let diffTimer = 0;
  let version = 0;

  const load = (src) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("画像を読み取れませんでした。"));
    image.src = src;
  });

  function showError(message) {
    $("error").textContent = message || "";
    $("error").hidden = !message;
  }

  function downscale(image) {
    const scale = Math.min(1, MAX_UPLOAD_SIDE / Math.max(image.width, image.height));
    const c = document.createElement("canvas");
    c.width = Math.round(image.width * scale);
    c.height = Math.round(image.height * scale);
    c.getContext("2d").drawImage(image, 0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  }

  async function setImage(side, src) {
    try {
      const image = await load(src);
      const url = downscale(image);
      state[side] = url;
      $(`meta-${side}`).textContent = `${image.width} × ${image.height}px`;
      const thumb = $(`thumb-${side}`);
      thumb.src = url;
      thumb.hidden = false;
      showError("");
      if (state.a && state.b) await align();
    } catch (error) {
      showError(error.message);
    }
  }

  function readFile(side, file) {
    if (!file) return;
    if (!file.type.startsWith("image/")) return showError("画像ファイルを選んでください。");
    const reader = new FileReader();
    reader.onload = () => setImage(side, reader.result);
    reader.readAsDataURL(file);
  }

  for (const side of ["a", "b"]) {
    const drop = $(`drop-${side}`);
    $(`file-${side}`).addEventListener("change", (event) => readFile(side, event.target.files[0]));
    drop.addEventListener("dragover", (event) => { event.preventDefault(); drop.classList.add("hot"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("hot"));
    drop.addEventListener("drop", (event) => {
      event.preventDefault();
      drop.classList.remove("hot");
      readFile(side, event.dataTransfer.files[0]);
    });
  }

  async function sample(name) {
    $("usecase").value = name;
    applyUseCase();
    state.a = state.b = null;
    await setImage("a", `sample-${name}-a.png`);
    await setImage("b", `sample-${name}-b.png`);
  }

  for (const button of document.querySelectorAll("[data-sample]")) {
    button.addEventListener("click", () => sample(button.dataset.sample));
  }

  function params() {
    return USE_CASES[$("usecase").value];
  }

  function threshFromSlider() {
    return SENS_SUM - Number($("sensitivity").value);
  }

  function applyUseCase() {
    const preset = params();
    $("sensitivity").value = SENS_SUM - preset.thresh;
    $("area").value = preset.min_area;
    $("tol").value = preset.tol;
    labels();
  }

  function labels() {
    $("o-opacity").textContent = `${$("opacity").value}%`;
    $("o-alpha").textContent = `${$("alpha").value}%`;
    $("o-thresh").textContent = `ΔE > ${threshFromSlider()}`;
    $("o-area").textContent = `${$("area").value}px²`;
    $("o-tol").textContent = `${$("tol").value}px`;
    $("o-swipe").textContent = `${$("swipe").value}%`;
  }

  async function align() {
    const current = ++version;
    showError("");
    $("status").textContent = "位置合わせしています…";
    try {
      const result = await KakudoApi.postJson("/api/image-diff/align", { a: state.a, b: state.b, model: $("model").value });
      if (current !== version) return;
      [state.aligned, state.base] = await Promise.all([load(result.aligned), load(result.base)]);
      state.align = result;
      canvas.width = result.width;
      canvas.height = result.height;
      $("kpi-method").textContent = METHODS[result.method] ?? result.method;
      $("kpi-scale").textContent = `${result.scale.toFixed(3)}倍`;
      $("kpi-rotation").textContent = `${result.rotation.toFixed(2)}°`;
      $("kpi-count").textContent = "解析中…";
      $("warning").hidden = !result.low_confidence;
      $("results").hidden = false;
      $("status").textContent = `位置合わせが終わりました（確からしさ ${Math.round(result.confidence * 100)}%）。`;
      await diff(result.aligned, current);
    } catch (error) {
      if (current === version) {
        $("status").textContent = "";
        showError(error.message);
      }
    }
  }

  async function diff(alignedUrl = state.align.aligned, current = version) {
    const preset = params();
    try {
      const result = await KakudoApi.postJson("/api/image-diff/diff", {
        aligned: alignedUrl, base: state.align.base, thresh: threshFromSlider(), blur: preset.blur,
        min_area: Number($("area").value), tol: Number($("tol").value), thick: preset.thick, dilate: preset.dilate,
      });
      if (current !== version) return;
      state.mask = await load(result.mask);
      state.boxes = result.boxes;
      buildTint();
      renderList();
      draw();
    } catch (error) {
      showError(error.message);
    }
  }

  function scheduleDiff() {
    clearTimeout(diffTimer);
    if (state.align) diffTimer = setTimeout(() => diff(), 250);
  }

  function hexToRgb(hex) {
    return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  }

  function color() {
    return document.querySelector('input[name="color"]:checked')?.value ?? $("color-custom").value;
  }

  function buildTint() {
    if (!state.mask) return;
    const [r, g, b] = hexToRgb(color());
    const { width, height } = state.mask;
    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    const sctx = source.getContext("2d");
    sctx.drawImage(state.mask, 0, 0);
    const data = sctx.getImageData(0, 0, width, height);
    for (let i = 0; i < data.data.length; i += 4) {
      data.data[i + 3] = data.data[i];
      data.data[i] = r;
      data.data[i + 1] = g;
      data.data[i + 2] = b;
    }
    sctx.putImageData(data, 0, 0);
    state.tint = source;
    const edge = document.createElement("canvas");
    edge.width = width;
    edge.height = height;
    const ectx = edge.getContext("2d");
    for (const [dx, dy] of [[-2, 0], [2, 0], [0, -2], [0, 2]]) ectx.drawImage(source, dx, dy);
    ectx.globalCompositeOperation = "destination-out";
    ectx.drawImage(source, 0, 0);
    state.edge = edge;
  }

  function draw() {
    if (!state.base) return;
    const { width, height } = canvas;
    const mode = document.querySelector('input[name="mode"]:checked').value;
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    if (mode === "diff") {
      ctx.globalAlpha = 0.35;
      ctx.drawImage(state.base, 0, 0);
    } else if (mode === "overlay") {
      ctx.drawImage(state.base, 0, 0);
      ctx.globalAlpha = Number($("opacity").value) / 100;
      ctx.drawImage(state.aligned, 0, 0);
    } else if (mode === "a") {
      ctx.drawImage(state.base, 0, 0);
      ctx.drawImage(state.aligned, 0, 0);
    } else if (mode === "swipe") {
      ctx.drawImage(state.base, 0, 0);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, width * state.swipe, height);
      ctx.clip();
      ctx.drawImage(state.aligned, 0, 0);
      ctx.restore();
      ctx.fillStyle = "#fff";
      ctx.fillRect(width * state.swipe - 2, 0, 4, height);
    } else {
      ctx.drawImage(state.base, 0, 0);
      if (mode === "blink" && state.blink) ctx.drawImage(state.aligned, 0, 0);
    }
    ctx.globalAlpha = 1;
    if (mode !== "a" && mode !== "b" && mode !== "swipe" && state.tint) drawMarks(width);
  }

  function drawMarks(width) {
    ctx.globalAlpha = Number($("alpha").value) / 100;
    ctx.drawImage(state.tint, 0, 0);
    ctx.globalAlpha = 1;
    if ($("outline").checked) ctx.drawImage(state.edge, 0, 0);
    state.boxes.forEach(([x, y, w, h], index) => {
      if ($("badges").checked) {
        const radius = Math.max(11, width / 70);
        ctx.fillStyle = color();
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${radius * 1.15}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(index + 1), x, y);
      }
      if (index === state.selected) {
        ctx.strokeStyle = color();
        ctx.lineWidth = 3;
        ctx.setLineDash([8, 5]);
        ctx.strokeRect(x - 8, y - 8, w + 16, h + 16);
        ctx.setLineDash([]);
      }
    });
  }

  function renderList() {
    $("kpi-count").textContent = `${state.boxes.length}か所`;
    $("diff-empty").hidden = state.boxes.length > 0;
    const items = state.boxes.map(([x, y, w, h], index) => {
      const thumb = document.createElement("canvas");
      thumb.width = 144;
      thumb.height = 108;
      const pad = 16;
      const sx = Math.max(0, x - pad);
      const sy = Math.max(0, y - pad);
      const sw = w + pad * 2;
      const sh = h + pad * 2;
      const scale = Math.min(144 / sw, 108 / sh);
      const tctx = thumb.getContext("2d");
      tctx.fillStyle = "#fff";
      tctx.fillRect(0, 0, 144, 108);
      tctx.drawImage(state.base, sx, sy, sw, sh, 0, 0, sw * scale, sh * scale);
      const no = document.createElement("span");
      no.className = "no";
      no.textContent = String(index + 1);
      const text = document.createElement("span");
      text.append(`位置 (${x}, ${y})`, document.createElement("br"));
      const size = document.createElement("small");
      size.textContent = `${w} × ${h}px`;
      text.append(size);
      const button = document.createElement("button");
      button.type = "button";
      button.append(no, thumb, text);
      button.addEventListener("click", () => {
        state.selected = index;
        draw();
        setTimeout(() => { state.selected = -1; draw(); }, 1600);
      });
      const item = document.createElement("li");
      item.append(button);
      return item;
    });
    $("diff-list").replaceChildren(...items);
  }

  function download(href, name) {
    const link = document.createElement("a");
    link.href = href;
    link.download = name;
    link.click();
  }

  $("save-png").addEventListener("click", () => download(canvas.toDataURL("image/png"), "image-diff.png"));
  $("save-json").addEventListener("click", () => {
    const { scale, rotation, confidence, method, width, height } = state.align;
    const body = JSON.stringify({ alignment: { method, confidence, scale, rotation, width, height },
      differences: state.boxes.map(([x, y, w, h], i) => ({ no: i + 1, x, y, width: w, height: h })) }, null, 2);
    download(`data:application/json;charset=utf-8,${encodeURIComponent(body)}`, "image-diff.json");
  });

  $("tuning-form").addEventListener("submit", (event) => event.preventDefault());
  for (const input of document.querySelectorAll('input[name="mode"]')) {
    input.addEventListener("change", () => {
      const swiping = input.value === "swipe";
      $("swipe-row").hidden = !swiping;
      canvas.classList.toggle("swiping", swiping);
      draw();
    });
  }
  function updateSwipeFromPointer(event) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    state.swipe = ratio;
    const pct = Math.round(ratio * 100);
    $("swipe").value = String(pct);
    $("o-swipe").textContent = `${pct}%`;
    draw();
  }
  canvas.addEventListener("pointerdown", (event) => {
    if (document.querySelector('input[name="mode"]:checked').value !== "swipe") return;
    state.draggingSwipe = true;
    canvas.setPointerCapture(event.pointerId);
    updateSwipeFromPointer(event);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (state.draggingSwipe) updateSwipeFromPointer(event);
  });
  canvas.addEventListener("pointerup", () => { state.draggingSwipe = false; });
  canvas.addEventListener("pointercancel", () => { state.draggingSwipe = false; });
  $("swipe").addEventListener("input", (event) => {
    state.swipe = Number(event.target.value) / 100;
    labels();
    draw();
  });
  for (const id of ["opacity", "alpha", "outline", "badges"]) $(id).addEventListener("input", () => { labels(); draw(); });
  for (const id of ["sensitivity", "area", "tol"]) $(id).addEventListener("input", () => { labels(); scheduleDiff(); });
  for (const input of document.querySelectorAll('input[name="color"]')) {
    input.addEventListener("change", () => { buildTint(); draw(); });
  }
  $("color-custom").addEventListener("input", (event) => {
    for (const radio of document.querySelectorAll('input[name="color"]')) radio.checked = false;
    event.target.dataset.active = "1";
    buildTint();
    draw();
  });
  $("usecase").addEventListener("change", () => { applyUseCase(); scheduleDiff(); });
  $("model").addEventListener("change", () => { if (state.a && state.b) align(); });
  setInterval(() => {
    if (document.querySelector('input[name="mode"]:checked').value === "blink" && state.base) {
      state.blink = !state.blink;
      draw();
    }
  }, 600);

  applyUseCase();
})();
