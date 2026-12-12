(() => {
  "use strict";

  const { el } = KakudoDom;
  const element = name => document.getElementById(name);
  const endpoint = "/api/inquiry-classification";
  const methods = {
    lexical: "文字列のみ",
    ruri: "Ruriのみ",
    hybrid: "Ruri＋教師あり学習",
  };
  const stageNames = {
    lexical: "文字列で分類",
    ruri_import: "Ruriのライブラリを初期化",
    ruri_load: "Ruriモデルを読み込み",
    reference_embedding: "教師例をベクトル化",
    inquiry_embedding: "50件の問い合わせをベクトル化",
    ruri_rank: "ベクトル類似度で分類",
    hybrid_fit: "教師例で分類器を学習",
    hybrid_predict: "学習した分類器で分類",
  };
  const scoreFormat = new Intl.NumberFormat("ja-JP", {
    style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1,
  });
  const accuracyFormat = new Intl.NumberFormat("ja-JP", { style: "percent", maximumFractionDigits: 1 });
  const form = element("classification-form");
  const start = element("start-classification");
  const methodsField = element("methods");
  const resultSection = element("classification");
  const workbench = element("result-workbench");
  const inspector = element("inspection");
  const runs = new Map();
  const pairScores = new Map();
  let inquiries;
  let classes;
  let referenceCount;
  let selection;
  let pairRequest;

  function time(milliseconds) {
    if (milliseconds < 10) return milliseconds.toFixed(2) + " ms";
    return (milliseconds / 1000).toFixed(3) + " 秒";
  }

  function showError(target, message) {
    const output = element(target);
    output.textContent = message;
    output.hidden = !message;
  }

  async function loadInquiries() {
    try {
      const data = await KakudoApi.requestJson(endpoint + "/dataset", { timeoutMs: 8_000 });
      inquiries = new Map(data.inquiries.map(inquiry => [inquiry.id, inquiry]));
      classes = new Map(data.classes.map(category => [category.id, category.label]));
      referenceCount = data.reference_count;
      element("source-count").textContent = `全${inquiries.size}件`;
      element("inquiry-rows").replaceChildren(...data.inquiries.map(inquiry => el("tr", {
        children: [el("td", { text: inquiry.id }), el("td", { text: inquiry.text })],
      })));
      methodsField.disabled = false;
      start.disabled = false;
    } catch (failure) {
      element("source-count").textContent = "問い合わせ原文";
      showError("dataset-error", failure.message);
    }
  }

  async function loadMethods() {
    const status = await KakudoApi.requestJson("/api/status?environment=1", { timeoutMs: 6_000 }).catch(() => null);
    const environment = status?.environment;
    const ready = method => environment?.[method]?.state === "ready";
    for (const method of ["ruri", "hybrid"]) {
      form.querySelector(`input[value="${method}"]`).disabled = !ready(method);
    }
    const details = !environment ? ["Ruriの準備状況を確認できませんでした。"] :
      ["ranking", "ruri_model", ...(ready("ruri") ? ["hybrid"] : [])]
        .filter(key => environment[key]?.state !== "ready")
        .map(key => environment[key]?.detail).filter(Boolean);
    element("method-setup-detail").textContent = details.join(" ");
    element("method-setup").hidden = !details.length;
  }

  function timingRows(stages) {
    element("timing-rows").replaceChildren(...Object.entries(stages).map(([id, milliseconds]) =>
      el("div", { children: [el("dt", { text: stageNames[id] }), el("dd", { text: time(milliseconds) })] }),
    ));
  }

  async function classify(method) {
    const response = await fetch(endpoint + "/classify?" + new URLSearchParams({ method }), {
      method: "POST",
      signal: AbortSignal.timeout(190_000),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || "分類を開始できませんでした。");
    }
    const stages = {};
    let pending = "";
    let result;
    const chunks = response.body.pipeThrough(new TextDecoderStream());
    for await (const chunk of chunks) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === "phase") {
          element("run-status").textContent = stageNames[event.id] + "中…";
        } else if (event.type === "timing") {
          stages[event.id] = event.milliseconds;
          element("timing-details").hidden = false;
          timingRows(stages);
        } else if (event.type === "error") {
          throw new Error(event.message);
        } else if (event.type === "result") {
          result = event;
        }
      }
    }
    if (!result) throw new Error("分類結果を受信できませんでした。もう一度実行してください。");
    return result;
  }

  function metric(label, value, note) {
    return el("div", { children: [
      el("dt", { text: label }),
      el("dd", { text: value }),
      note ? el("dd", { text: note, className: "metric-note" }) : null,
    ].filter(Boolean) });
  }

  function accuracy(result) {
    return accuracyFormat.format(result.correct / result.count);
  }

  function renderComparison() {
    element("comparison").hidden = runs.size < 2;
    element("comparison-rows").replaceChildren(...Object.keys(methods)
      .filter(method => runs.has(method))
      .map(method => {
        const result = runs.get(method);
        return el("tr", { children: [
          el("th", { text: methods[method], attrs: { scope: "row" } }),
          el("td", { text: `${accuracy(result)}（${result.correct} / ${result.count}）` }),
          el("td", { text: time(result.timings.total_ms) }),
          el("td", { text: time(result.timings.classify_ms) }),
        ] });
      }));
  }

  function renderResult(result) {
    const stats = [
      metric("正答率", accuracy(result), `${result.correct} / ${result.count}件が正解`),
      metric("処理時間（準備込み）", time(result.timings.total_ms)),
    ];
    if (result.model) {
      stats.push(metric("50件のベクトル化", time(result.timings.stages.inquiry_embedding)));
    }
    const summary = element("result-summary");
    summary.replaceChildren(...stats);
    summary.hidden = false;
    const details = element("timing-details");
    details.hidden = false;
    details.open = false;
    timingRows(result.timings.stages);
    element("model-info").textContent = result.model
      ? `${result.model.name} · ${result.model.dimensions}次元 · CPU（${result.model.device}、${result.model.threads}スレッド） · 教師例${referenceCount}件`
      : `${referenceCount}件の教師例との編集距離を計算`;
    const grouped = new Map();
    for (const prediction of result.predictions) {
      if (!grouped.has(prediction.label)) grouped.set(prediction.label, []);
      grouped.get(prediction.label).push(prediction);
    }
    const sorted = [...grouped.entries()].sort(([a, left], [b, right]) =>
      Number(a === "review") - Number(b === "review") || right.length - left.length,
    );
    element("group-list").replaceChildren(...sorted.map(([id, predictions]) => {
      const items = predictions.map(prediction => {
        const inquiry = inquiries.get(prediction.id);
        const button = el("button", {
          className: "case-button",
          attrs: { type: "button", "aria-controls": "inspection", "aria-pressed": "false" },
          children: [el("span", { text: inquiry.id, className: "case-id" }), el("span", { text: inquiry.text })],
        });
        button.addEventListener("click", () => openInspection(result.id, prediction, button));
        return el("li", { children: button });
      });
      return el("details", { className: "group", attrs: { "data-category": id }, children: [
        el("summary", { children: el("span", { className: "group-title", children: [
          el("span", { text: classes.get(id) }),
          el("span", { text: predictions.length + "件", className: "group-count" }),
        ] }) }),
        el("ul", { className: "group-cases", children: items }),
      ] });
    }));
    workbench.hidden = false;
    runs.set(result.id, result);
    renderComparison();
  }

  // Trace a shortest edit path so the underlines use the same edit distance as the score.
  function editHighlights(rawText, referenceText) {
    const a = Array.from(rawText);
    const b = Array.from(referenceText);
    const distance = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = 0; i <= a.length; i++) distance[i][0] = i;
    for (let j = 0; j <= b.length; j++) distance[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        const substitute = distance[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]);
        distance[i][j] = Math.min(substitute, distance[i - 1][j] + 1, distance[i][j - 1] + 1);
      }
    }

    const aMatches = new Set();
    const bMatches = new Set();
    let i = a.length;
    let j = b.length;
    while (i || j) {
      const same = i > 0 && j > 0 && a[i - 1] === b[j - 1];
      if (i && j && distance[i][j] === distance[i - 1][j - 1] + Number(!same)) {
        if (same) {
          aMatches.add(i - 1);
          bMatches.add(j - 1);
        }
        i--;
        j--;
      } else if (i && distance[i][j] === distance[i - 1][j] + 1) {
        i--;
      } else {
        j--;
      }
    }

    function highlighted(chars, matches) {
      const content = document.createDocumentFragment();
      for (let start = 0; start < chars.length;) {
        const same = matches.has(start);
        let end = start + 1;
        while (end < chars.length && matches.has(end) === same) end++;
        const text = chars.slice(start, end).join("");
        content.append(same ? document.createTextNode(text) : el("mark", { text }));
        start = end;
      }
      return content;
    }
    return [highlighted(a, aMatches), highlighted(b, bMatches)];
  }

  function pairText(title, text) {
    return el("div", { className: "pair-text", children: [
      el("h4", { text: title }), el("p", { children: text }),
    ] });
  }

  function similarityRow(label, value, pending = false) {
    return el("div", { className: "similarity-score", children: [
      el("span", { text: label, className: "similarity-label" }),
      el("span", { text: pending ? "計測中…" : scoreFormat.format(value), className: "similarity-value" }),
      ...(pending ? [] : [el("progress", { attrs: {
        "aria-label": label, max: "1", value: String(Math.max(0, value)),
      } })]),
    ] });
  }

  function stopPairRequest() {
    pairRequest?.abort();
    pairRequest = null;
  }

  function hideInspection({ focus = false } = {}) {
    stopPairRequest();
    if (selection) {
      selection.button.setAttribute("aria-pressed", "false");
      if (focus) selection.button.focus();
    }
    selection = null;
    inspector.hidden = true;
    element("pair-status").textContent = "";
    element("retry-pair").hidden = true;
  }

  function writeVectorScore(score) {
    element("vector-score").replaceChildren(similarityRow("意味ベクトル類似度", score));
  }

  async function measurePair(prediction) {
    const key = prediction.id + "/" + prediction.reference.id;
    element("retry-pair").hidden = true;
    if (pairScores.has(key)) {
      const measured = pairScores.get(key);
      writeVectorScore(measured.cosine_similarity);
      element("pair-status").textContent = `詳細でのベクトル計測 ${time(measured.milliseconds)}`;
      return;
    }
    const controller = new AbortController();
    pairRequest = controller;
    element("vector-score").replaceChildren(similarityRow("意味ベクトル類似度", null, true));
    element("pair-status").textContent = "この2文をRuriでベクトル化中…";
    try {
      const measured = await KakudoApi.postJson(endpoint + "/pair", {
        inquiry: prediction.id, reference: prediction.reference.id,
      }, { signal: controller.signal, timeoutMs: 65_000 });
      if (pairRequest !== controller) return;
      pairScores.set(key, measured);
      writeVectorScore(measured.cosine_similarity);
      element("pair-status").textContent = `詳細でのベクトル計測 ${time(measured.milliseconds)}`;
    } catch (failure) {
      if (pairRequest !== controller) return;
      element("vector-score").replaceChildren(el("div", { className: "similarity-score", children: [
        el("span", { text: "意味ベクトル類似度", className: "similarity-label" }),
        el("span", { text: "計測エラー", className: "similarity-value" }),
      ] }));
      element("pair-status").textContent = failure.message;
      element("retry-pair").hidden = false;
    } finally {
      if (pairRequest === controller) pairRequest = null;
    }
  }

  function openInspection(method, prediction, button) {
    hideInspection();
    selection = { prediction, button };
    button.setAttribute("aria-pressed", "true");
    const inquiry = inquiries.get(prediction.id);
    const accurate = prediction.label === prediction.expected;
    const [original, reference] = editHighlights(inquiry.text, prediction.reference.text);
    element("inspection-title").textContent = inquiry.id + "　判定の根拠";
    const rationale = method === "hybrid"
      ? `推定確率 ${scoreFormat.format(prediction.score)}`
      : `採用した類似度 ${scoreFormat.format(prediction.score)}`;
    const parts = [
      el("p", { children: [
        document.createTextNode(`分類　${classes.get(prediction.label)}`),
        el("span", { text: accurate ? "正解" : "不一致", className: "kakudo-badge",
          attrs: { "data-tone": accurate ? "ok" : "warn" } }),
      ] }),
      el("p", { text: `正解ラベル　${classes.get(prediction.expected)}`, className: "inspection-note" }),
      el("div", { className: "pair-texts", children: [
        pairText("問い合わせ原文", original),
        pairText(`比較した教師例 ${prediction.reference.id}`, reference),
      ] }),
      el("p", { text: "下線は文字列を比較したときの差分", className: "inspection-note" }),
      el("div", { className: "similarity-list", children: [
        similarityRow("文字列一致率", prediction.character_similarity),
        el("div", { attrs: { id: "vector-score" } }),
      ] }),
      el("p", { text: `${rationale} ／ 次点 ${classes.get(prediction.runner_up.label)} ${scoreFormat.format(prediction.runner_up.score)}`,
        className: "inspection-note" }),
    ];
    if (prediction.margin) {
      const { text, vector, intercept } = prediction.margin;
      const signed = value => (value >= 0 ? "+" : "") + value.toFixed(2);
      parts.push(el("p", {
        text: `次点との差への寄与　文字 ${signed(text)} ／ ベクトル ${signed(vector)} ／ 切片 ${signed(intercept)}`,
        className: "inspection-note",
      }));
    }
    element("inspection-content").replaceChildren(...parts);
    inspector.hidden = false;
    if (prediction.cosine_similarity === null) void measurePair(prediction);
    else writeVectorScore(prediction.cosine_similarity);
    inspector.scrollIntoView({ block: "nearest" });
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (start.disabled) return;
    const method = new FormData(form).get("method");
    start.disabled = true;
    methodsField.disabled = true;
    resultSection.hidden = false;
    element("result-method").textContent = methods[method];
    element("run-status").textContent = "分類を開始しています…";
    showError("run-error", "");
    element("result-summary").hidden = true;
    element("timing-details").hidden = true;
    element("timing-details").open = true;
    element("model-info").textContent = "";
    workbench.hidden = true;
    hideInspection();
    pairScores.clear();
    const resultTitle = element("result-title");
    resultTitle.focus({ preventScroll: true });
    resultSection.scrollIntoView({ block: "start" });

    try {
      renderResult(await classify(method));
      element("run-status").textContent = "";
      const titleTop = resultTitle.getBoundingClientRect().top;
      if (document.activeElement === resultTitle && titleTop >= 0 && titleTop < innerHeight) {
        resultSection.scrollIntoView({ block: "start" });
      }
    } catch (failure) {
      element("run-status").textContent = "";
      showError("run-error", failure.message);
    } finally {
      start.disabled = false;
      methodsField.disabled = false;
    }
  });
  element("close-inspection").addEventListener("click", () => hideInspection({ focus: true }));
  element("retry-pair").addEventListener("click", () => {
    if (selection) void measurePair(selection.prediction);
  });

  if (location.protocol === "file:") {
    element("source-count").textContent = "問い合わせ原文";
    showError("dataset-error", "Kakudoのローカルデモから実行してください。");
  } else {
    void loadInquiries();
    void loadMethods();
  }
})();
