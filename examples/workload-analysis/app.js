(() => {
  "use strict";

  const { ranges, bounds, maxima, calibrationFields, presetKeys, defaults, metrics, apiRoutes } = WorkloadAnalysis;
  const $ = (id) => document.getElementById(id);
  const reasons = {
    complete: "解析対象の走査が完了しました", incomplete: "解析できなかったファイルがあります",
    timeout: "時間切れのため部分結果を表示しています", inventory_limit: "列挙の上限に達したため部分結果を表示しています",
    directory_unreadable: "読み取れないディレクトリがあります", analysis_budget: "データ量の上限に達したため部分結果を表示しています",
    unsupported_language: "言語未対応", unreadable: "読み取り不能", parse_or_analysis_limit: "構文・エンコーディング・解析上限",
    file_size_limit: "ファイルサイズ上限", byte_budget: "総読み取り上限", parser_unavailable: "TypeScriptパーサーを利用できません",
    interrupted: "解析が中断されたため部分結果を表示しています",
  };
  const kindLabels = { api: "API", batch: "バッチ候補", worker: "常駐候補", cli: "CLI", function: "関数", module: "モジュール" };
  const trend = { grows: "件数とともに増加", bounded: "確認範囲で一定", unknown: "未確認" };
  const percent = new Intl.NumberFormat("ja", { style: "percent", maximumFractionDigits: 1 });
  const number = new Intl.NumberFormat("ja", { maximumSignificantDigits: 6 });
  let project, scan, profile, review, pending, reviewRequest, worker, ordered, shown;
  const rangeInputs = new Map();
  const weightInputs = new Map();

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function summary(id, items) {
    $(id).replaceChildren(...items.map(([label, value]) => {
      const item = element("div");
      item.append(element("dt", label), element("dd", value));
      return item;
    }));
  }

  function list(id, items) {
    const node = $(id);
    node.replaceChildren();
    for (const text of items) node.append(element("li", text));
  }

  function alert(id, message = "") {
    const node = $(id);
    node.hidden = !message;
    node.textContent = message;
  }

  async function request(action, signal, body = {}) {
    const response = await fetch(`/api/workload/${action}`, { method: "POST", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.json().then(({ error }) => error).catch(() => "ローカルアプリとの通信に失敗しました。"));
    return response;
  }

  function busy(mode) {
    $("browse").disabled = !!mode;
    $("scope").disabled = !!mode || !project;
    for (const input of $("extra-sources").querySelectorAll("input")) {
      input.disabled = !!mode || $("scope").value === "." || input.value === $("scope").value;
    }
    $("scan").disabled = !!mode || !project;
    $("cancel").hidden = !mode;
    $("scan-progress").hidden = mode !== "scan";
  }

  function invalidateEstimate() {
    const changed = profile || worker;
    if (worker) {
      worker.terminate();
      worker = undefined;
      $("simulate").disabled = false;
    }
    if (changed) $("model-status").textContent = "条件が変わりました。再試算してください。";
    profile = undefined;
    $("estimate").hidden = true;
  }

  function clearScan() {
    invalidateEstimate();
    reviewRequest?.abort();
    reviewRequest = undefined;
    scan = review = undefined;
    $("scan-result").hidden = true;
    $("model-panel").hidden = true;
    $("model-status").textContent = "";
    alert("model-error");
  }

  $("browse").addEventListener("click", async () => {
    pending = new AbortController();
    busy("browse");
    alert("scan-error");
    $("scan-status").textContent = "フォルダ選択ダイアログを開いています。";
    try {
      const response = await request("browse", pending.signal);
      if (response.status === 204) {
        $("scan-status").textContent = "フォルダ選択をキャンセルしました。";
        return;
      }
      project = await response.json();
      clearScan();
      $("operation-rows").replaceChildren();
      $("project-name").textContent = project.name;
      $("scope").replaceChildren(...project.sources.map((source) => new Option(source === "." ? "プロジェクト直下" : source, source)));
      $("scope").value = project.default_source;
      $("extra-scope").hidden = project.sources.length < 3;
      $("extra-sources").replaceChildren(...project.sources.filter(source => source !== ".").map(source => {
        const label = element("label");
        label.className = "check-field";
        const input = element("input");
        Object.assign(input, { type: "checkbox", value: source });
        label.append(input, document.createTextNode(source));
        return label;
      }));
      $("scan-status").textContent = "";
    } catch (error) {
      $("scan-status").textContent = pending.signal.aborted ? "フォルダ選択をキャンセルしました。" : "";
      if (!pending.signal.aborted) alert("scan-error", error.message);
    } finally {
      pending = undefined;
      busy();
    }
  });

  function scanProgress({ phase, done, found }) {
    if (phase === "analysis" && found) {
      $("scan-progress").max = found;
      $("scan-progress").value = done;
      $("scan-status").textContent = `解析中 ${number.format(done)} / ${number.format(found)} ファイル`;
    } else {
      $("scan-progress").removeAttribute("value");
      $("scan-status").textContent = `対象ファイルを確認中（候補 ${number.format(found)} 件）`;
    }
  }

  async function scanStream(response) {
    let pendingLine = "";
    let result;
    const reader = response.body.pipeThrough(new TextDecoderStream());
    for await (const chunk of reader) {
      const lines = (pendingLine + chunk).split("\n");
      pendingLine = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.progress) scanProgress(event.progress);
        if (event.error) throw new Error(event.error);
        if (event.result) result = event.result;
      }
    }
    if (!result) throw new Error("スキャン結果を受信できませんでした。");
    return result;
  }

  $("scan").addEventListener("click", async () => {
    pending = new AbortController();
    const extra_sources = [...$("extra-sources").querySelectorAll("input:checked:enabled")].map(input => input.value);
    busy("scan");
    alert("scan-error");
    scanProgress({ phase: "inventory", found: 0 });
    try {
      const result = await scanStream(await request("scan", pending.signal, { token: project.token, source: $("scope").value, extra_sources }));
      clearScan();
      scan = result;
      renderScan();
      $("scan-status").textContent = reasons[scan.coverage.status] + "。";
    } catch (error) {
      $("scan-status").textContent = pending.signal.aborted ? "スキャンをキャンセルしました。" : "";
      if (!pending.signal.aborted) alert("scan-error", error.message);
    } finally {
      pending = undefined;
      busy();
    }
  });

  $("scope").addEventListener("change", () => {
    busy();
    if (scan) $("scan-status").textContent = "前回の結果を表示中です。Scanで対象範囲を更新できます。";
  });
  $("cancel").addEventListener("click", () => pending?.abort());

  function flags(process) {
    const tags = new Set(process.events.flatMap((event) => event.tags));
    const values = {
      sql: process.events.some(({ kind }) => ["read", "write", "other"].includes(kind)),
      sql_loop: process.events.some(({ kind, factors, multiplier }) => ["read", "write", "other"].includes(kind) && (factors?.length || multiplier > 1)),
      n_plus_one: tags.has("N+1候補"), sql_plan: ["JOIN", "集約", "GROUP BY", "ORDER BY"].some((tag) => tags.has(tag)),
      bulk: tags.has("一括候補"), external: tags.has("HTTP"), memory: process.memory_trend === "grows",
      parallel: tags.has("並列処理候補"), unknown: process.time.category === "UNKNOWN" || process.space.category === "UNKNOWN",
    };
    return Object.keys(values).filter((key) => values[key]);
  }

  function priority(process) {
    let score = process.kind === "api" || process.kind === "batch" ? 4 : 0;
    for (const flag of flags(process)) score += flag === "n_plus_one" ? 8 : flag === "unknown" ? 1 : 3;
    return score;
  }

  function renderProcesses() {
    const body = $("processes");
    if (!ordered.length) {
      const row = body.insertRow();
      const cell = row.insertCell();
      cell.colSpan = 4;
      cell.textContent = "表示できる処理はありません。";
    }
    for (const process of ordered.slice(shown, shown + 50)) {
      const row = body.insertRow();
      const location = row.insertCell();
      location.append(element("strong", process.name), element("small", `${kindLabels[process.kind]} · ${process.file}:${process.line}`));
      const costs = row.insertCell();
      costs.append(element("div", `時間 ${process.time.expression} / 空間 ${process.space.expression}`));
      if (process.time.category === "UNKNOWN" || process.space.category === "UNKNOWN") {
        costs.append(element("small", `確認範囲 ${process.time.visible} / ${process.space.visible}`));
      }
      const sizes = Object.entries(process.inputs).map(([size, source]) => `${size} は ${source} の件数`);
      if (sizes.length) costs.append(element("small", sizes.join("、")));
      const calls = row.insertCell();
      calls.append(element("div", `SQL  ${process.sql_formula}`), element("div", `外部API  ${process.external_formula}`));
      const evidence = row.insertCell();
      evidence.append(element("div", `CPU ${trend[process.cpu_trend]} / メモリ ${trend[process.memory_trend]}`));
      for (const { line, tags } of process.events.slice(0, 8)) evidence.append(element("small", `${line}行 ${tags.join("、")}`));
      if (process.events.length > 8) evidence.append(element("small", `ほか ${process.events.length - 8} 箇所`));
      if (process.notes.length) evidence.append(element("small", process.notes.join("。")));
    }
    shown += 50;
    $("more").hidden = shown >= ordered.length;
  }

  function renderScan() {
    const { coverage, project, processes } = scan;
    $("scan-result").hidden = false;
    $("model-panel").hidden = false;
    const ratio = coverage.analysed_fraction === null ? "対象なし" : `判明した対象の ${percent.format(coverage.analysed_fraction)} を解析`;
    $("coverage").dataset.partial = String(coverage.status !== "complete");
    $("coverage").textContent = `${reasons[coverage.status]}。${ratio}。ソース ${coverage.analysed_source_files ?? 0} / ${coverage.source_files ?? 0} 本。` +
      `解析範囲 ${(project.source_directories ?? [project.source]).join("、")}。${coverage.inventory_incomplete ? "未列挙のファイルがあります。" : ""}`;
    const skippedDirectories = Object.values(coverage.excluded_directories).reduce((total, count) => total + count, 0);
    summary("scan-metrics", [["解析ファイル", coverage.analysed_files], ["スキップしたファイル", coverage.skipped_files],
      ["走査を省いたディレクトリ", skippedDirectories],
      ["未解析ファイル", scan.unanalysed.length], ["検出API", scan.api_count], ["SQL・ORM発行箇所", scan.sql_sites],
      ["スキャン時間", `${number.format(scan.scan.elapsed_ms / 1000)} 秒`]]);
    const complexities = new Map();
    processes.forEach(({ time: { category } }) => complexities.set(category, (complexities.get(category) ?? 0) + 1));
    $("complexity").textContent = [project.primary_language ?? "主要言語 未確認",
      ...[...complexities].map(([category, count]) => `${category} ${count}件`)].join(" · ");
    const ranked = processes.map((process) => ({ process, score: priority(process) }));
    ordered = ranked.sort((a, b) => b.score - a.score).map(({ process }) => process);
    shown = 0;
    $("processes").replaceChildren();
    renderProcesses();
    list("manifest", [...project.runtime.map(({ file, line, name, version }) => `${file}:${line} ${name} ${version ?? "バージョン未確認"}`),
      ...scan.manifest_evidence.slice(0, 200).map(({ file, line, tag }) => `${file}:${line} ${tag}`)]);
    $("evidence-title").textContent = `SQLファイルと設定の根拠（${scan.manifest_evidence.length + project.runtime.length}件）`;
    $("missing-title").textContent = `未解析ファイル（${scan.unanalysed.length}件）`;
    list("missing", scan.unanalysed.slice(0, 250).map(({ file, reason }) => `${file}  ${reasons[reason]}`));
    if (scan.unanalysed.length > 250) $("missing").append(element("li", "全件はWorkload Profileで確認できます。"));
    $("missing-detail").open = coverage.status !== "complete";
    $("review").disabled = !ordered.some((process) => priority(process) > 0);
    $("review-status").textContent = "";
    $("review-results").hidden = true;
    renderWeights();
    for (const select of $("operation-rows").querySelectorAll('[name="process"]')) fillProcessChoices(select);
  }

  function rangeControls() {
    const modes = ["小さめ", "標準", "多め"];
    let panel = $("traffic-ranges");
    for (const [key, [title, unit]] of Object.entries(ranges)) {
      if (key === "cpu_fixed_ms") panel = $("cost-ranges");
      const row = element("div");
      row.className = "range-row";
      row.append(element("span", `${title}（${unit}）`));
      const inputs = modes.map((mode, index) => {
        const label = element("label");
        const input = element("input");
        input.type = "number";
        input.id = `${key}-${index}`;
        input.min = bounds[key] ?? 0;
        input.max = maxima[key] ?? 1e9;
        input.step = "any";
        input.required = true;
        input.setAttribute("aria-label", `${title} ${mode}`);
        label.append(element("span", mode), input);
        row.append(label);
        return input;
      });
      rangeInputs.set(key, inputs);
      panel.append(row);
    }
  }

  function applyPreset(keys) {
    const values = defaults($("preset").value);
    for (const key of keys) {
      rangeInputs.get(key).forEach((input, index) => { input.value = values[key][index]; });
    }
    invalidateEstimate();
  }

  function updateShares() {
    const total = [...weightInputs.values()].reduce((sum, { input }) => sum + (input.valueAsNumber || 0), 0);
    for (const { input, share } of weightInputs.values()) share.textContent = total > 0 ? percent.format((input.valueAsNumber || 0) / total) : "—";
  }

  function renderWeights() {
    weightInputs.clear();
    $("api-mix").replaceChildren();
    for (const { label, id } of apiRoutes(scan)) {
      const row = element("div");
      row.className = "mix-row";
      const name = element("label", label);
      name.htmlFor = `weight-${id}`;
      const input = element("input");
      Object.assign(input, { id: name.htmlFor, type: "number", value: 1, min: 0, max: 1e9, step: "any", required: true });
      const share = element("span");
      row.append(name, input, share);
      $("api-mix").append(row);
      weightInputs.set(id, { input, share });
    }
    updateShares();
  }

  function fillProcessChoices(select) {
    const prior = select.selectedOptions[0]?.textContent;
    select.replaceChildren(new Option("手入力で設定", ""));
    for (const process of ordered) {
      select.append(new Option(`${process.name} · ${process.file}:${process.line}`, process.id));
    }
    select.value = [...select.options].find(option => option.textContent === prior)?.value ?? "";
  }

  function addOperation() {
    const row = element("fieldset");
    row.className = "operation-row";
    const legend = element("legend", "処理イベント");
    function field(labelText, control, name) {
      const label = element("label", labelText);
      control.name = name;
      label.append(control);
      return label;
    }
    const process = element("select");
    fillProcessChoices(process);
    const trigger = element("select");
    trigger.append(new Option("CLI・会話・入力イベント（人あたり）", "cli"), new Option("常駐・背景処理（全体）", "background"),
      new Option("HTTPリクエスト（人あたり）", "http"), new Option("検出済みAPIに係数を適用", "api_calibration"));
    const frequency = element("input");
    const name = element("input");
    name.maxLength = 120;
    const frequencyLabel = field("1日あたりの処理回数", frequency, "frequency");
    trigger.addEventListener("change", () => { frequencyLabel.hidden = trigger.value === "api_calibration"; });
    const remove = element("button", "処理を削除");
    remove.className = "demo-button";
    remove.type = "button";
    remove.addEventListener("click", () => { row.remove(); invalidateEstimate(); $("add-operation").focus(); });
    const controlGroup = element("div");
    controlGroup.className = "operation-fields";
    controlGroup.append(field("処理名", name, "name"), field("解析した処理", process, "process"),
      field("起動の種類", trigger, "trigger"), frequencyLabel);
    for (const [key, [label, unit]] of Object.entries(calibrationFields)) {
      const input = element("input");
      input.placeholder = "共通の仮定・検出値";
      controlGroup.append(field(`${label}（${unit}）`, input, key));
    }
    row.append(legend, controlGroup, remove);
    $("operation-rows").append(row);
    invalidateEstimate();
    name.focus();
  }

  function readOperations() {
    const operations = [];
    const calibrations = {};
    for (const row of $("operation-rows").querySelectorAll("fieldset")) {
      const read = (name) => row.querySelector(`[name="${name}"]`).value.trim();
      const range = (name) => {
        const text = read(name);
        if (!text) return undefined;
        const values = text.split(/[,、]/).map(part => part.trim() ? Number(part) : NaN);
        return values.length === 1 ? Array(3).fill(values[0]) : values;
      };
      const process = read("process");
      const calibration = Object.fromEntries(Object.keys(calibrationFields).map(key => [key, range(key)]));
      if (read("trigger") === "api_calibration") {
        if (!scan.processes.some(item => item.id === process && item.routes.length)) {
          throw new RangeError("係数を適用する検出済みAPIを選択してください。");
        }
        calibrations[process] = calibration;
      } else operations.push({ process, name: read("name"), trigger: read("trigger"), frequency: range("frequency"), calibration });
    }
    const numeric = (id) => $(id).value ? $(id).valueAsNumber : null;
    return { operations, calibrations, note: $("assumption-note").value,
      database: { mode: $("database-mode").value, engine: $("database-mode").value === "managed" ? $("database-engine").value : null,
        iops: numeric("database-iops"), connections: numeric("database-connections"),
        complexity: $("database-observed").checked ? "observed" : null } };
  }

  $("model").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!scan || worker) return;
    alert("model-error");
    invalidateEstimate();
    $("simulate").disabled = true;
    $("model-status").textContent = "試算中…";
    const limits = Object.fromEntries([...rangeInputs].map(([key, values]) => [key, values.map((input) => input.valueAsNumber)]));
    const weights = Object.fromEntries([...weightInputs].map(([id, { input }]) => [id, input.valueAsNumber]));
    const input = { limits, weights, trials: $("trials").valueAsNumber, seed: $("seed").valueAsNumber,
      reference_items: $("reference").valueAsNumber };
    const completed = ({ error, profile: output }) => {
      worker?.terminate();
      worker = undefined;
      $("simulate").disabled = false;
      $("model-status").textContent = error ? "" : "試算が完了しました。";
      if (error) alert("model-error", error);
      if (output) {
        profile = output;
        renderEstimate();
      }
    };
    try {
      Object.assign(input, readOperations());
      const active = new Worker("simulation-worker.js");
      worker = active;
      active.onmessage = ({ data }) => { if (worker === active) completed(data); };
      active.onerror = () => { if (worker === active) completed({ error: "負荷の試算を開始できませんでした。" }); };
      active.postMessage({ scan, input });
    } catch (error) {
      completed({ error: error instanceof RangeError ? error.message : "負荷の試算を開始できませんでした。" });
    }
  });

  function histogram() {
    const key = $("histogram-metric").value;
    const { histogram: bins, unit } = profile.estimates[key];
    const canvas = $("histogram");
    const context = canvas.getContext("2d");
    const largest = Math.max(...bins.map(({ count }) => count));
    const width = canvas.width / bins.length;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#175e4b";
    bins.forEach(({ count }, index) => {
      const height = (canvas.height - 8) * count / largest;
      context.fillRect(index * width + 2, canvas.height - height, width - 4, height);
    });
    const low = `${number.format(bins[0].low)} ${unit}`;
    const high = `${number.format(bins.at(-1).high)} ${unit}`;
    $("histogram-axis").replaceChildren(element("span", low), element("span", high));
    canvas.setAttribute("aria-label", `${metrics[key][0]}のヒストグラム。${low}から${high}まで、各区間の試行数は${bins.map(({ count }) => count).join("、")}。`);
  }

  function renderEstimate() {
    $("estimate").hidden = false;
    const analysisOnly = profile.estimate_status === "analysis_only";
    $("trial-note").textContent = analysisOnly ? "需要は未確認です。保存するJSONにはスキャン結果が含まれます。" :
      `${number.format(profile.simulation.trials)} 回 · シード ${profile.simulation.seed} · ${profile.estimate_status === "partial" ? "確認できた処理のみ" : "入力した条件に基づく試算"}`;
    const top = [profile.monthlyRequests ? "peak_rps" : "operations_per_day", "peak_cpu_cores", "peak_memory_mib", "peak_db_qps"];
    const display = (key, column) => profile.estimates[key] ? number.format(profile.estimates[key][column]) : "未確認";
    summary("estimate-metrics", top.map((key) => [`${metrics[key][0]} P90`, display(key, "p90") + (profile.estimates[key] ? ` ${metrics[key][1]}` : "")]));
    $("estimate-rows").replaceChildren();
    for (const [key, [label, unit]] of Object.entries(metrics)) {
      const row = $("estimate-rows").insertRow();
      const header = element("th", label);
      header.scope = "row";
      row.append(header);
      row.insertCell().textContent = unit;
      for (const column of ["mean", "p50", "p80", "p90"]) row.insertCell().textContent = display(key, column);
    }
    const { simulation } = profile;
    const range = ({ low, base, high, unit }) => `${[low, base, high].map(value => number.format(value)).join(" / ")} ${unit}`;
    const separate = [...simulation.operations.map(operation => [operation.label, operation.calibration]),
      ...simulation.api_mix.map(route => [route.label, route.calibration])];
    const calibrated = separate.flatMap(([label, values]) => Object.entries(values).map(([key, value]) =>
      `${label}の${calibrationFields[key][0]} ${range(value)}`));
    const frequencies = simulation.operations.map(operation => `${operation.label}の頻度 ${range(operation.frequency)}`);
    list("assumptions", [...simulation.notes, ...frequencies, ...calibrated, ...Object.entries(simulation.distributions)
      .map(([key, value]) => `${ranges[key][0]} ${range(value)}`)]);
    list("uncertainties", [...profile.uncertainties, ...profile.unverified]);
    $("histogram").closest(".distribution").hidden = analysisOnly;
    if (!analysisOnly) {
      const selector = $("histogram-metric");
      const selected = selector.value;
      selector.replaceChildren(...Object.entries(metrics).filter(([key]) => profile.estimates[key]).map(([key, [label]]) => new Option(label, key)));
      selector.value = profile.estimates[selected] ? selected : "peak_cpu_cores";
      histogram();
    }
  }

  $("review").addEventListener("click", async () => {
    const current = new AbortController();
    reviewRequest = current;
    $("review").disabled = true;
    $("review-status").textContent = "補足を取得中…";
    $("review-results").hidden = true;
    const shortlist = ordered.filter((process) => priority(process) > 0).slice(0, 8);
    const signals = shortlist.map((process) => ({ kind: process.kind, flags: flags(process), counts: {
      database: process.events.filter(({ kind }) => ["read", "write", "other"].includes(kind)).length,
      repeated_sql: process.events.filter(({ tags }) => tags.includes("ループ内SQL")).length,
      external: process.events.filter(({ kind }) => kind === "external").length,
      branch: process.events.filter(({ conditional }) => conditional).length,
      unresolved: process.events.filter(({ kind }) => kind === "unknown").length,
    } }));
    try {
      const response = await request("review", current.signal, { signals });
      const { model, findings } = await response.json();
      if (current.signal.aborted) return;
      review = { model, findings: findings.map(({ id, ...finding }) => ({ process_id: shortlist[id].id, ...finding })) };
      $("review-status").textContent = `${model}の補足 ${findings.length} 件`;
      list("review-results", findings.map(({ id, reason, measure }) => `${shortlist[id].file}:${shortlist[id].line} ${reason} ${measure}`));
      $("review-results").hidden = !findings.length;
    } catch (error) {
      if (!current.signal.aborted) $("review-status").textContent = error.message;
    } finally {
      if (reviewRequest === current) $("review").disabled = false;
    }
  });

  $("export").addEventListener("click", () => {
    if (!profile) return;
    const blob = new Blob([JSON.stringify({ ...profile, ai_review: review ?? null }, null, 2) + "\n"], { type: "application/json" });
    const link = element("a");
    link.href = URL.createObjectURL(blob);
    link.download = "workload-profile.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });

  $("more").addEventListener("click", renderProcesses);
  $("preset").addEventListener("change", () => applyPreset(presetKeys));
  $("add-operation").addEventListener("click", addOperation);
  $("database-mode").addEventListener("change", () => { $("engine-select").hidden = $("database-mode").value !== "managed"; });
  $("model").addEventListener("input", () => { invalidateEstimate(); updateShares(); });
  $("histogram-metric").addEventListener("change", histogram);
  $("histogram-metric").replaceChildren(...Object.entries(metrics).map(([key, [label]]) => new Option(label, key)));
  $("histogram-metric").value = "peak_cpu_cores";
  rangeControls();
  applyPreset(Object.keys(ranges));
  demoConnection.readStatus("/api/workload/status").then((status) => {
    if (status?.supported) {
      $("connection").hidden = true;
      busy();
    }
  });
})();
