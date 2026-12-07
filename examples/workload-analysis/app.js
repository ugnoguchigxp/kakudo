(() => {
  "use strict";

  const { ranges, bounds, maxima, calibrationFields, basisLabels, presetKeys, defaults, metrics, apiRoutes } = WorkloadAnalysis;
  const { MAX_CSV_BYTES, parseMeasurements } = WorkloadMeasurements;
  const { SLO_MAX_FILE_BYTES, directoryReasonLabel, excludedFileLabel } = WorkloadProfileEvidence;
  const $ = (id) => document.getElementById(id);
  const reasons = {
    complete: "解析対象の走査が完了しました", incomplete: "一部のファイルまたは処理の詳細を解析できませんでした",
    timeout: "時間切れのため部分結果を表示しています", inventory_limit: "列挙の上限に達したため部分結果を表示しています",
    directory_unreadable: "読み取れないディレクトリがあります", analysis_budget: "解析レコード数の上限に達したため部分結果を表示しています",
    unsupported_language: "言語未対応", unreadable: "読み取り不能", parse_or_analysis_limit: "構文・エンコーディング・解析上限",
    file_size_limit: "ファイルサイズ上限", byte_budget: "総読み取り上限", parser_unavailable: "TypeScriptパーサーを利用できません",
    interrupted: "解析が中断されたため部分結果を表示しています",
  };
  const kindLabels = { api: "API", batch: "バッチ候補", worker: "常駐候補", cli: "CLI", function: "関数", module: "モジュール" };
  const trend = { grows: "件数とともに増加", bounded: "確認範囲で一定", unknown: "未確認" };
  const percent = new Intl.NumberFormat("ja", { style: "percent", maximumFractionDigits: 1 });
  const number = new Intl.NumberFormat("ja", { maximumSignificantDigits: 6 });
  let project, scan, profile, review, pending, reviewRequest, worker, ordered, shown;
  // The project records panel and the saved scan the current estimate derives from.
  let records, savedScan = null;
  const rangeInputs = new Map();
  const weightInputs = new Map();
  const settingInputs = new Map();
  const csvMeasurements = new Map();
  const latencyMeasurements = new Map();
  let arrivalMeasurement = null;
  const calibrationPlaceholder = "共通の仮定・検出値";
  let csvRequest = 0;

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

  const busyNow = () => Boolean(pending || worker || project?.finishing);

  function busy(mode) {
    const working = Boolean(mode || worker || project?.finishing);
    const scopeDisabled = working || !project || project.finished;
    for (const id of ["browse", "browse-zip", "open-profile", "github-url", "github-kind", "github-ref", "import-github",
      "simulate", "open-measurements", "measurement-csv"]) {
      $(id).disabled = working;
    }
    $("export-conditions").disabled = working || !scan;
    $("zip-root").disabled = scopeDisabled || !project?.roots;
    $("scope").disabled = scopeDisabled;
    for (const input of $("extra-sources").querySelectorAll("input")) {
      input.disabled = scopeDisabled || $("scope").value === "." || input.value === $("scope").value;
    }
    $("scan").disabled = scopeDisabled;
    records?.sync();
    $("cancel").hidden = !pending;
    $("scan-progress").hidden = mode !== "scan";
  }

  function invalidateEstimate() {
    const changed = profile || worker;
    if (worker) {
      worker.terminate();
      worker = undefined;
      busy();
    }
    if (changed) $("model-status").textContent = "条件が変わりました。再試算してください。";
    profile = undefined;
    $("estimate").hidden = true;
    $("estimate-details").hidden = true;
    $("estimate-empty").hidden = false;
    alert("export-status");
    records?.sync();
  }

  function setPanelExpanded(button, expanded) {
    $(button.getAttribute("aria-controls")).hidden = !expanded;
    button.setAttribute("aria-expanded", String(expanded));
  }

  function clearScan() {
    invalidateEstimate();
    reviewRequest?.abort();
    reviewRequest = undefined;
    scan = review = undefined;
    $("scan-summary").hidden = true;
    setPanelExpanded($("toggle-project"), true);
    setPanelExpanded($("toggle-scan"), false);
    $("simulation-workspace").hidden = true;
    $("model-status").textContent = "";
    $("csv-status").textContent = "";
    alert("csv-error");
    alert("model-error");
  }

  function chooseScope() {
    const selected = project.roots?.find(({ root }) => root === $("zip-root").value) ?? project;
    clearScan();
    $("deployment-service").value = "";
    $("operation-rows").replaceChildren();
    resetProjectMeasurements();
    renderImportedMeasurements();
    $("scope").replaceChildren(...selected.sources.map(source => new Option(source === "." ? "プロジェクト直下" : source, source)));
    $("scope").value = selected.default_source;
    $("server-entry").hidden = !selected.server_entry;
    $("server-entry").textContent = selected.server_entry ? `サーバー起動点 ${selected.server_entry}。初期の解析範囲は ${selected.default_source} です。` : "";
    $("extra-scope").hidden = selected.sources.length < 3;
    $("extra-sources").replaceChildren(...selected.sources.filter(source => source !== ".").map(source => {
      const label = element("label");
      label.className = "check-field";
      const input = element("input");
      Object.assign(input, { type: "checkbox", value: source });
      label.append(input, document.createTextNode(source));
      return label;
    }));
    $("scan-status").textContent = "";
  }

  function showProject(name, revision) {
    $("project-name").textContent = name;
    $("project-revision").hidden = !revision;
    $("project-revision").textContent = revision ? `コミット ${revision}` : "";
  }

  async function selectProject(action, status, canceled, input) {
    pending = new AbortController();
    busy("browse");
    alert("scan-error");
    $("scan-status").textContent = status;
    try {
      const response = await request(action, pending.signal, input);
      if (response.status === 204) {
        $("scan-status").textContent = canceled;
        return;
      }
      project = await response.json();
      records?.clearOpened();
      records?.setResolved(project.project_record, { fromSource: true });
      showProject(project.name, project.snapshot?.commit_sha);
      alert("profile-status");
      alert("profile-error");
      const roots = project.roots ?? [];
      $("zip-root-field").hidden = roots.length < 2;
      $("zip-root").replaceChildren(...roots.map(({ root }) => new Option(root === "." ? "ZIP直下" : root, root)));
      $("zip-root").value = project.default_root ?? "";
      chooseScope();
    } catch (error) {
      $("scan-status").textContent = pending.signal.aborted ? canceled : "";
      if (!pending.signal.aborted) alert("scan-error", error.message);
    } finally {
      pending = undefined;
      busy();
    }
  }

  $("browse").addEventListener("click", () => selectProject("browse", "フォルダ選択ダイアログを開いています。", "フォルダ選択をキャンセルしました。"));
  $("browse-zip").addEventListener("click", () => selectProject("browse-zip", "ZIP選択ダイアログを開いています。", "ZIP選択をキャンセルしました。"));
  $("github-kind").addEventListener("change", () => {
    const tag = $("github-kind").value === "tag";
    $("github-ref").required = tag;
    $("github-ref").placeholder = tag ? "タグ名を入力" : "空欄で既定ブランチ";
  });
  $("github-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if ($("import-github").disabled) return;
    selectProject("import-github", "GitHubからコミットのZIPを取得しています。", "GitHubからの取り込みをキャンセルしました。",
      { url: $("github-url").value, kind: $("github-kind").value, ref: $("github-ref").value });
  });
  $("zip-root").addEventListener("change", () => {
    alert("scan-error");
    chooseScope();
    busy();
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

  function showScan(result) {
    scan = { ...result, scan: { ...result.scan, id: result.scan.id || crypto.randomUUID() } };
    savedScan = null;
    renderScan();
    records?.sync();
  }

  $("scan").addEventListener("click", async () => {
    pending = new AbortController();
    const extra_sources = [...$("extra-sources").querySelectorAll("input:checked:enabled")].map(input => input.value);
    busy("scan");
    alert("scan-error");
    scanProgress({ phase: "inventory", found: 0 });
    try {
      const root = project.roots ? $("zip-root").value : undefined;
      const result = await scanStream(await request("scan", pending.signal, { token: project.token, root, source: $("scope").value, extra_sources }));
      clearScan();
      showScan(result);
      $("scan-status").textContent = reasons[scan.coverage.status] + "。";
      $("model-title").focus();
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
    const partial = coverage.status !== "complete";
    $("scanned-project").textContent = project.name;
    $("scanned-scope").textContent = sourceDirectories(project);
    $("scan-summary-status").textContent = partial ? "スキャンの部分結果" : "スキャン完了";
    $("scan-summary-status").dataset.partial = String(partial);
    $("scan-summary").hidden = false;
    $("simulation-workspace").hidden = false;
    setPanelExpanded($("toggle-project"), false);
    const ratio = coverage.analysed_fraction === null ? "対象ファイルなし" : `対象として列挙したファイルの ${percent.format(coverage.analysed_fraction)} を走査`;
    $("coverage").dataset.partial = String(partial);
    $("coverage").textContent = `${reasons[coverage.status]}。${ratio}。ソース ${coverage.analysed_source_files ?? 0} / ${coverage.source_files ?? 0} 本。` +
      `解析範囲 ${sourceDirectories(project)}。${project.server_entry ? `サーバー起動点 ${project.server_entry}。` : ""}` +
      `${coverage.inventory_incomplete ? "未列挙のファイルがあります。" : ""}` + coverageDetail(coverage);
    renderOutsideDirectories("scan", coverage);
    renderExcludedFiles("scan", coverage.excluded_files);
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
    const selectedApis = new Set(apiRoutes(scan).map(({ csvTarget }) => csvTarget));
    for (const key of latencyMeasurements.keys()) if (!selectedApis.has(key)) latencyMeasurements.delete(key);
    renderImportedMeasurements();
  }

  function coverageDetail(coverage) {
    const notes = [];
    if (coverage.analysis_detail === "entry_points") {
      notes.push(`検出できるAPI・バッチ・常駐・CLIなどの入口を詳細解析し、一般処理 ${number.format(coverage.omitted_processes)} 件の詳細を省略しました。`);
    }
    if (coverage.limited_processes > 0) {
      notes.push(`${number.format(coverage.limited_processes)} 件の処理が個別の解析上限に達しました。`);
    }
    return notes.join("");
  }

  function sourceDirectories(project) {
    return (project.source_directories ?? [project.source]).map(path => path === "." ? "プロジェクト直下（全体）" : path).join("、");
  }

  function renderOutsideDirectories(prefix, coverage) {
    const { outside_directories: directories = [], redacted_directory_count: redacted = 0 } = coverage;
    const detail = directories.slice(0, 100).map(({ path, reason, analysed_sql_files: sql }) =>
      `${path} · ${directoryReasonLabel(reason)}${sql ? ` · SQL ${number.format(sql)}件を参照` : ""}`);
    if (redacted) detail.push(`名前の表示を省いたディレクトリ ${number.format(redacted)}件`);
    if (directories.length > 100) detail.push("表示は先頭100件です。列挙できたディレクトリはWorkload Profileで確認できます。");
    if (coverage.inventory_incomplete) detail.push("列挙できた範囲を表示しています。");
    $(`${prefix}-outside-title`).textContent = `対象外のディレクトリ（${number.format(directories.length + redacted)}件）`;
    list(`${prefix}-outside`, detail.length ? detail : ["対象外のディレクトリは検出されませんでした。"]);
  }

  function renderExcludedFiles(prefix, files = []) {
    $(`${prefix}-excluded-files`).hidden = !files.length;
    $(`${prefix}-excluded-files-title`).textContent = `対象外のファイル（${number.format(files.length)}件）`;
    const detail = files.slice(0, 100).map(excludedFileLabel);
    if (files.length > 100) detail.push("表示は先頭100件です。全件はWorkload Profileで確認できます。");
    list(`${prefix}-excluded-file-rows`, detail);
  }

  function basisSelect(title, inputs, reset) {
    const select = element("select");
    select.setAttribute("aria-label", `${title}の根拠`);
    for (const [key, label] of Object.entries(basisLabels)) {
      if (reset || key !== "default") select.append(new Option(label, key));
    }
    if (!reset) select.disabled = !inputs.some(input => input.value);
    for (const input of inputs) {
      input.addEventListener("input", () => {
        select.value = "assumption";
        if (!reset) select.disabled = !input.value.trim();
        if (clearCsvMeasurement(select)) renderImportedMeasurements();
      });
    }
    select.addEventListener("change", () => {
      if (select.value !== "measured" && clearCsvMeasurement(select)) renderImportedMeasurements();
      if (reset && select.value === "default") {
        reset();
        updateShares();
      }
    });
    return select;
  }

  function rangeControls() {
    const modes = ["小さめ", "標準", "多め"];
    const advancedPanels = { secondary_items: $("cost-ranges"), batch_runs_per_day: $("batch-ranges") };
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
      const basis = basisSelect(title, inputs, () => {
        const values = defaults($("preset").value)[key];
        inputs.forEach((input, index) => { input.value = values[index]; });
      });
      row.append(basis);
      rangeInputs.set(key, { inputs, basis });
      (advancedPanels[key] ?? panel).append(row);
    }
  }

  function applyPreset(keys, { preserveMeasured = true } = {}) {
    const values = defaults($("preset").value);
    for (const key of keys) {
      const { inputs, basis } = rangeInputs.get(key);
      if (preserveMeasured && basis.value === "measured") continue;
      inputs.forEach((input, index) => { input.value = values[key][index]; });
      basis.value = "default";
    }
    invalidateEstimate();
  }

  function resetProjectMeasurements() {
    const measuredRanges = [...rangeInputs].filter(([, { basis }]) => basis.value === "measured").map(([key]) => key);
    applyPreset(measuredRanges, { preserveMeasured: false });
    for (const { input, basis } of settingInputs.values()) {
      if (basis.value !== "measured") continue;
      input.value = input.defaultValue;
      basis.selectedIndex = 0;
      basis.disabled = !input.value;
    }
    csvMeasurements.clear();
    latencyMeasurements.clear();
    arrivalMeasurement = null;
    $("assumption-note").value = "";
    $("database-observed").checked = $("database-observed").defaultChecked;
    $("database-observed").indeterminate = false;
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
      const basis = basisSelect(`${label}の重み`, [input], () => { input.value = 1; });
      row.append(name, input, share, basis);
      $("api-mix").append(row);
      weightInputs.set(id, { input, share, basis });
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
    if (prior && select.selectedOptions[0]?.textContent !== prior) releaseOperationMeasurements(select.closest("fieldset"));
  }

  const operationRows = () => [...$("operation-rows").querySelectorAll("fieldset")];
  const operationField = (row, name) => row.querySelector(`[name="${name}"]`);

  function clearCsvMeasurement(basis) {
    const measurement = csvMeasurements.get(basis);
    if (measurement?.points) {
      const input = operationField(basis.closest("fieldset"), measurement.metric);
      input.placeholder = calibrationPlaceholder;
      basis.disabled = !input.value.trim();
    }
    return csvMeasurements.delete(basis);
  }

  function apiCalibrationRows(rows) {
    return new Map(rows.filter(row => operationField(row, "trigger").value === "api_calibration")
      .map(row => [operationField(row, "process").value, row]));
  }

  function releaseOperationMeasurements(row) {
    if (!row) return;
    for (const basis of row.querySelectorAll('select[name$="-basis"]')) {
      if (clearCsvMeasurement(basis)) basis.value = "assumption";
    }
    renderImportedMeasurements();
  }

  function addOperation(apiProcess) {
    const row = element("fieldset");
    row.className = "operation-row";
    const legend = element("legend", "処理イベント");
    function field(labelText, control, name) {
      const label = element("label", labelText);
      control.name = name;
      label.append(control);
      return label;
    }
    function numericField(title, control, name) {
      const group = element("div");
      group.className = "basis-field";
      const basis = basisSelect(title, [control]);
      basis.name = `${name}-basis`;
      group.append(field(title, control, name), basis);
      return group;
    }
    const process = element("select");
    fillProcessChoices(process);
    const trigger = element("select");
    trigger.append(new Option("CLI・会話・入力イベント（人あたり）", "cli"), new Option("常駐・背景処理（全体）", "background"),
      new Option("HTTPリクエスト（人あたり）", "http"), new Option("検出済みAPIに係数を適用", "api_calibration"));
    if (apiProcess) {
      trigger.value = "api_calibration";
      process.value = apiProcess;
    }
    const frequency = element("input");
    const name = element("input");
    name.maxLength = 120;
    const frequencyLabel = numericField("1日あたりの処理回数", frequency, "frequency");
    frequencyLabel.hidden = trigger.value === "api_calibration";
    trigger.addEventListener("change", () => {
      frequencyLabel.hidden = trigger.value === "api_calibration";
      releaseOperationMeasurements(row);
    });
    process.addEventListener("change", () => releaseOperationMeasurements(row));
    name.addEventListener("change", () => releaseOperationMeasurements(row));
    const remove = element("button", "処理を削除");
    remove.className = "demo-button";
    remove.type = "button";
    remove.addEventListener("click", () => { row.remove(); renderImportedMeasurements(); invalidateEstimate(); $("add-operation").focus(); });
    const controlGroup = element("div");
    controlGroup.className = "operation-fields";
    controlGroup.append(field("処理名", name, "name"), field("解析した処理", process, "process"),
      field("起動の種類", trigger, "trigger"), frequencyLabel);
    for (const [key, [label, unit]] of Object.entries(calibrationFields)) {
      const input = element("input");
      input.placeholder = calibrationPlaceholder;
      controlGroup.append(numericField(`${label}（${unit}）`, input, key));
    }
    row.append(legend, controlGroup, remove);
    $("operation-rows").append(row);
    return row;
  }

  function displayRange(values, unit) {
    const numbers = values[0] === values[2] ? number.format(values[1]) : values.map(value => number.format(value)).join(" / ");
    return `${numbers} ${unit}`;
  }

  function rangeText(values) {
    return values[0] === values[2] ? String(values[1]) : values.join(", ");
  }

  function displayInputItems(min, max) {
    return (min === max ? number.format(min) : `${number.format(min)}〜${number.format(max)}`) + "件";
  }

  function measurementEvidence({ csv_file, csv_line, source, conditions, input_unit } = {}) {
    return [source, conditions, csv_file && `${csv_file} ${csv_line}行目（元の単位 ${input_unit}）`].filter(Boolean).join("\n");
  }

  function latencySummary({ input_items, bins, measurements }) {
    const count = bins.reduce((total, bin) => total + bin.count, 0);
    const input = input_items === null ? "入力件数未指定" : `入力${number.format(input_items)}件`;
    return [input + ` · ${number.format(count)}回計測`, ...measurements.map(measurementEvidence)].join("\n");
  }

  function arrivalNotes({ intervals_ms, processing_ms, measured_rps, measurements }) {
    return [`${number.format(intervals_ms.length)}間隔 · 計測時の到着率 ${number.format(measured_rps)} 件/秒`,
      ...(processing_ms ? ["リクエストごとの処理時間あり"] : []),
      ...measurements.map(measurementEvidence)];
  }

  function appendRemovableMeasurement(text, label, buttonText, clear) {
    const row = element("li", text);
    const remove = element("button", buttonText);
    remove.className = "demo-button";
    remove.type = "button";
    remove.setAttribute("aria-label", `${label}を解除`);
    remove.addEventListener("click", () => {
      clear();
      renderImportedMeasurements();
      invalidateEstimate();
      $("measurement-csv").focus();
    });
    row.append(" ", remove);
    $("csv-values").append(row);
  }

  function renderImportedMeasurements() {
    const activeApiRows = apiCalibrationRows(operationRows());
    const items = [];
    for (const [basis, measurement] of csvMeasurements) {
      if (!basis.isConnected || (basis.value !== "measured" && !measurement.points)) {
        clearCsvMeasurement(basis);
        continue;
      }
      const row = basis.closest("fieldset");
      if (row && operationField(row, "trigger").value === "api_calibration" &&
          activeApiRows.get(operationField(row, "process").value) !== row) continue;
      const { label, values, unit, evidence, points } = measurement;
      if (points) {
        const span = displayInputItems(points[0].input_items, points.at(-1).input_items);
        items.push([`${label} · 計測範囲 ${span}`, ...points.map(({ input_items, values, evidence }) =>
          `${number.format(input_items)}件 ${displayRange(values, unit)}\n${measurementEvidence(evidence)}`)].join("\n"));
      } else items.push(`${label} ${displayRange(values, unit)}\n${measurementEvidence(evidence)}`);
    }
    const total = items.length + latencyMeasurements.size + Number(arrivalMeasurement !== null);
    $("csv-applied").hidden = !total;
    $("csv-title").textContent = `CSVから反映中の項目（${number.format(total)}件）`;
    list("csv-values", items);
    for (const [key, { label, distributions }] of latencyMeasurements) {
      appendRemovableMeasurement([label, ...distributions.map(latencySummary)].join("\n"), label, "分布を解除", () => latencyMeasurements.delete(key));
    }
    if (arrivalMeasurement) {
      const { label } = arrivalMeasurement;
      appendRemovableMeasurement([label, ...arrivalNotes(arrivalMeasurement)].join("\n"), label, "到着間隔を解除",
        () => { arrivalMeasurement = null; });
    }
  }

  function applyMeasurements(measurements, events, apiRows) {
    for (const measurement of measurements) {
      const { metric, process, event, values, points, distributions } = measurement;
      if (measurement.intervals_ms) {
        arrivalMeasurement = measurement;
        continue;
      }
      if (distributions) {
        latencyMeasurements.set(measurement.csvTarget, measurement);
        continue;
      }
      let basis;
      if (process == null && event == null) {
        const range = rangeInputs.get(metric);
        range.inputs.forEach((input, index) => { input.value = values[index]; });
        basis = range.basis;
      } else {
        let row = process == null ? events[event] : apiRows.get(process);
        if (!row) {
          row = addOperation(process);
          apiRows.set(process, row);
        }
        basis = operationField(row, `${metric}-basis`);
        clearCsvMeasurement(basis);
        const input = operationField(row, metric);
        if (points) {
          input.value = "";
          input.placeholder = `件数別の実測（${displayInputItems(points[0].input_items, points.at(-1).input_items)}）`;
        } else input.value = rangeText(values);
        basis.disabled = false;
      }
      basis.value = "measured";
      csvMeasurements.set(basis, measurement);
    }
  }

  $("open-measurements").addEventListener("click", () => $("measurement-csv").click());
  $("measurement-csv").addEventListener("change", async ({ currentTarget }) => {
    const file = currentTarget.files[0];
    if (!file || !scan) return;
    currentTarget.value = "";
    const request = ++csvRequest;
    const sourceScan = scan;
    const isCurrent = () => request === csvRequest && scan === sourceScan && !pending && !project?.finishing;
    $("csv-status").textContent = "";
    alert("csv-error");
    try {
      if (file.size > MAX_CSV_BYTES) throw new Error("実測値CSVは8 MiBまでです。");
      const content = await file.arrayBuffer();
      if (!isCurrent()) return;
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
      } catch {
        throw new Error("UTF-8のCSVを選んでください。");
      }
      const rows = operationRows();
      const events = rows.filter(row => operationField(row, "trigger").value !== "api_calibration");
      const measurements = parseMeasurements(text, file.name, sourceScan.processes, events.map(row => operationField(row, "name").value.trim()));
      applyMeasurements(measurements, events, apiCalibrationRows(rows));
      renderImportedMeasurements();
      invalidateEstimate();
      $("csv-status").textContent = `${number.format(measurements.length)}項目を反映しました。`;
    } catch (error) {
      if (isCurrent()) alert("csv-error", error.message);
    }
  });

  function restoreConditions(saved) {
    const grounds = saved.input_basis;
    const evidence = grounds.measurements ?? {};
    $("preset").value = saved.preset ?? "standard";
    function restoreBasis(basis, kind, path, { label, unit, values, metric } = {}) {
      basis.value = [...basis.options].some(option => option.value === kind) ? kind : "assumption";
      if (values?.points) {
        const points = values.points.map(point => ({ ...point, evidence: evidence[`${path}.${point.input_items}`] }));
        csvMeasurements.set(basis, { label, unit, metric, points });
      } else if (basis.value === "measured" && evidence[path]) {
        csvMeasurements.set(basis, { label: evidence[path].label || label, unit, values, evidence: evidence[path] });
      }
    }
    function restoreOperationRange(row, field, values, kind, path, label, unit) {
      const control = operationField(row, field);
      const basis = operationField(row, `${field}-basis`);
      if (values.points) {
        const { points } = values;
        control.placeholder = `件数別の実測（${displayInputItems(points[0].input_items, points.at(-1).input_items)}）`;
      } else control.value = rangeText(values);
      basis.disabled = false;
      restoreBasis(basis, kind, path, { metric: field, label, unit, values });
    }
    function restoreCalibration(row, calibration, kinds, path, name) {
      for (const [field, values] of Object.entries(calibration)) {
        const [label, unit] = calibrationFields[field];
        restoreOperationRange(row, field, values, kinds?.[field], `${path}.${field}`, `${name}の${label}`, unit);
      }
    }
    for (const [key, { inputs, basis }] of rangeInputs) {
      const values = saved.limits[key];
      inputs.forEach((input, index) => { input.value = values[index]; });
      const [label, unit] = ranges[key];
      restoreBasis(basis, grounds.distributions[key], `distributions.${key}`, { label, unit, values });
    }
    for (const [id, { input, basis }] of weightInputs) {
      input.value = saved.weights[id] ?? 1;
      restoreBasis(basis, grounds.api_weights[id]);
    }
    $("trials").value = saved.trials;
    $("seed").value = saved.seed;
    $("assumption-note").value = saved.note ?? "";
    const database = saved.database;
    $("database-mode").value = database.mode;
    $("engine-select").hidden = database.mode !== "managed";
    if (database.mode === "managed") $("database-engine").value = database.engine;
    $("database-observed").checked = database.complexity === "observed";
    $("database-observed").indeterminate = database.complexity === "estimated";
    for (const [key, value, kind] of [["reference_items", saved.reference_items, grounds.reference_items],
      ["iops", database.iops, grounds.database.iops], ["connections", database.connections, grounds.database.connections]]) {
      const { input, basis } = settingInputs.get(key);
      input.value = value ?? "";
      basis.disabled = !input.value;
      restoreBasis(basis, kind);
    }
    saved.operations.forEach(({ process, name, trigger, frequency, calibration }, index) => {
      const row = addOperation();
      operationField(row, "process").value = process ?? "";
      operationField(row, "name").value = name;
      operationField(row, "trigger").value = trigger;
      const kinds = grounds.operations[index];
      const path = `operations.${index}`;
      restoreOperationRange(row, "frequency", frequency, kinds.frequency, `${path}.frequency`, `${name}の頻度`, "回/日");
      restoreCalibration(row, calibration, kinds.calibration, `${path}.calibration`, name);
    });
    const names = new Map(scan.processes.map(({ id, name }) => [id, name]));
    for (const [process, calibration] of Object.entries(saved.calibrations)) {
      if (!Object.keys(calibration).length) continue;
      restoreCalibration(addOperation(process), calibration, grounds.api_calibrations[process], `api_calibrations.${process}`, names.get(process));
    }
    for (const { id, file, line, label, csvTarget } of apiRoutes(scan)) {
      if (saved.api_latency[id]) latencyMeasurements.set(csvTarget, { label: `${label}（${file}:${line}）の処理時間の分布`,
        distributions: saved.api_latency[id] });
    }
    if (saved.arrival_intervals) arrivalMeasurement = { ...saved.arrival_intervals, label: "到着間隔" };
    updateShares();
    renderImportedMeasurements();
  }

  function restoreSavedProfile({ scan: savedScan, input, service, review: savedReview }) {
    clearScan();
    project = undefined;
    $("model").reset();
    $("operation-rows").replaceChildren();
    resetProjectMeasurements();
    applyPreset(Object.keys(ranges), { preserveMeasured: false });
    for (const { input, basis } of settingInputs.values()) basis.disabled = !input.value;
    $("engine-select").hidden = true;
    $("deployment-service").value = service;

    const savedProject = savedScan.project;
    showProject(savedProject.name, savedProject.source_snapshot?.commit_sha);
    $("zip-root-field").hidden = true;
    $("zip-root").replaceChildren();
    $("server-entry").hidden = true;
    $("extra-scope").hidden = true;
    $("extra-sources").replaceChildren();
    $("scope").replaceChildren(new Option(sourceDirectories(savedProject), savedProject.source));
    $("scan-status").textContent = "";
    alert("scan-error");
    showScan(savedScan);
    if (input) {
      restoreConditions(input);
      $("model-status").textContent = "保存した試算条件を読み込みました。";
    }
    review = savedReview;
    if (review) renderReview();
  }

  $("open-profile").addEventListener("click", () => $("profile-file").click());
  $("profile-file").addEventListener("change", async ({ currentTarget }) => {
    const [file] = currentTarget.files;
    currentTarget.value = "";
    if (!file || $("open-profile").disabled) return;
    busy("profile");
    alert("profile-error");
    alert("profile-status", "保存済みJSONを読み込んでいます…");
    try {
      const saved = WorkloadProfileFile.read(JSON.parse(await file.text()));
      restoreSavedProfile(saved);
      records?.clearOpened();
      records?.setResolved(null);
      alert("profile-status", `${file.name} を読み込みました。`);
    } catch (error) {
      alert("profile-status");
      alert("profile-error", error instanceof SyntaxError ? "選んだファイルをJSONとして読み取れませんでした。" : error.message);
    } finally {
      busy();
    }
  });

  function recordMeasurement(measurements, path, basis) {
    const record = csvMeasurements.get(basis);
    if (!record || basis.value !== "measured") return;
    if (record.points) {
      for (const { input_items, evidence } of record.points) measurements[`${path}.${input_items}`] = evidence;
    } else measurements[path] = record.evidence;
  }

  function readOperations() {
    const operations = [];
    const calibrations = {};
    const operationBasis = [];
    const calibrationBasis = {};
    const measurements = {};
    const rows = operationRows();
    const activeApiRows = apiCalibrationRows(rows);
    for (const row of rows) {
      const read = name => operationField(row, name).value.trim();
      const range = (name) => {
        const text = read(name);
        if (!text) return undefined;
        const values = text.split(/[,、]/).map(part => part.trim() ? Number(part) : NaN);
        return values.length === 1 ? Array(3).fill(values[0]) : values;
      };
      const process = read("process");
      const calibration = Object.fromEntries(Object.keys(calibrationFields).map(key => {
        const basis = operationField(row, `${key}-basis`);
        const points = csvMeasurements.get(basis)?.points;
        if (points) return [key, { points: points.map(({ input_items, values }) => ({ input_items, values })) }];
        return [key, range(key)];
      }));
      const numericBasis = Object.fromEntries(Object.keys(calibrationFields).filter(key => calibration[key] != null)
        .map(key => [key, read(`${key}-basis`)]));
      const recordCalibration = path => {
        for (const key of Object.keys(numericBasis)) recordMeasurement(measurements, `${path}.${key}`, operationField(row, `${key}-basis`));
      };
      if (read("trigger") === "api_calibration") {
        if (!scan.processes.some(item => item.id === process && item.routes.length)) {
          throw new RangeError("係数を適用する検出済みAPIを選択してください。");
        }
        calibrations[process] = calibration;
        calibrationBasis[process] = numericBasis;
        if (activeApiRows.get(process) === row) recordCalibration(`api_calibrations.${process}`);
      } else {
        const path = `operations.${operations.length}`;
        recordMeasurement(measurements, `${path}.frequency`, operationField(row, "frequency-basis"));
        recordCalibration(`${path}.calibration`);
        operations.push({ process, name: read("name"), trigger: read("trigger"), frequency: range("frequency"), calibration });
        operationBasis.push({ frequency: read("frequency-basis"), calibration: numericBasis });
      }
    }
    const numeric = (id) => $(id).value ? $(id).valueAsNumber : null;
    return { operations, calibrations, note: $("assumption-note").value,
      input_basis: { operations: operationBasis, api_calibrations: calibrationBasis, measurements,
        database: { iops: settingInputs.get("iops").basis.value, connections: settingInputs.get("connections").basis.value } },
      database: { mode: $("database-mode").value, engine: $("database-mode").value === "managed" ? $("database-engine").value : null,
        iops: numeric("database-iops"), connections: numeric("database-connections"),
        complexity: $("database-observed").checked ? "observed" : $("database-observed").indeterminate ? "estimated" : null } };
  }

  function readInput() {
    const input = readOperations();
    input.limits = Object.fromEntries([...rangeInputs].map(([key, { inputs }]) => [key, inputs.map(input => input.valueAsNumber)]));
    input.weights = Object.fromEntries([...weightInputs].map(([id, { input }]) => [id, input.valueAsNumber]));
    input.trials = $("trials").valueAsNumber;
    input.seed = $("seed").valueAsNumber;
    input.reference_items = $("reference").valueAsNumber;
    input.deployment_service = $("deployment-service").value;
    input.preset = $("preset").value;
    input.api_latency = Object.fromEntries(apiRoutes(scan).flatMap(({ id, csvTarget }) => {
      const measurement = latencyMeasurements.get(csvTarget);
      return measurement ? [[id, measurement.distributions]] : [];
    }));
    if (arrivalMeasurement) input.arrival_intervals = arrivalMeasurement;
    for (const [key, { basis }] of rangeInputs) recordMeasurement(input.input_basis.measurements, `distributions.${key}`, basis);
    Object.assign(input.input_basis, {
      distributions: Object.fromEntries([...rangeInputs].map(([key, { basis }]) => [key, basis.value])),
      api_weights: Object.fromEntries([...weightInputs].map(([key, { basis }]) => [key, basis.value])),
      reference_items: settingInputs.get("reference_items").basis.value,
    });
    return input;
  }

  async function finishZip(selection) {
    selection.finishing = true;
    busy();
    $("model-status").textContent = "ZIPを片付けています。";
    try {
      const response = await request("finish-zip", undefined, { token: selection.token });
      const { status } = await response.json();
      selection.finished = true;
      $("scan-status").textContent = "解析範囲を変える場合は、プロジェクトを取り込み直してください。";
      return { trashed: "試算が完了し、ZIPをゴミ箱に移しました。", deleted: "試算が完了し、取得したZIPを削除しました。",
        missing: "試算が完了しました。選択したZIPは元の場所にありません。" }[status];
    } catch (error) {
      alert("model-error", error.message);
      return "試算が完了しました。";
    } finally {
      selection.finishing = false;
      busy();
    }
  }

  $("model").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!scan || $("simulate").disabled) return;
    alert("model-error");
    invalidateEstimate();
    $("simulate").disabled = true;
    $("model-status").textContent = "試算中…";
    const completed = async ({ error, profile: output }) => {
      worker?.terminate();
      worker = undefined;
      if (error) {
        $("model-status").textContent = "";
        alert("model-error", error);
        busy();
        return;
      }
      profile = output;
      records?.sync();
      let message = "試算が完了しました。";
      if (project?.roots && !project.finished && output.estimate_status !== "analysis_only") message = await finishZip(project);
      else busy();
      if (profile !== output) return;
      $("model-status").textContent = message;
      renderEstimate();
    };
    try {
      const input = readInput();
      const active = new Worker("simulation-worker.js");
      worker = active;
      busy();
      active.onmessage = ({ data }) => { if (worker === active) completed(data); };
      active.onerror = () => { if (worker === active) completed({ error: "負荷の試算を開始できませんでした。" }); };
      active.postMessage({ scan, input });
    } catch (error) {
      completed({ error: error instanceof RangeError ? error.message : "負荷の試算を開始できませんでした。" });
    }
  });

  function histogram() {
    const key = $("histogram-metric").value;
    const { histogram: bins, min, max, p90, unit } = profile.estimates[key];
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
    const x = max > min ? (p90 - min) / (max - min) * canvas.width : canvas.width / 2;
    context.save();
    context.strokeStyle = "#192e2a";
    context.lineWidth = 2;
    context.setLineDash([5, 4]);
    const marker = Math.max(1, Math.min(canvas.width - 1, x));
    context.beginPath();
    context.moveTo(marker, 0);
    context.lineTo(marker, canvas.height);
    context.stroke();
    context.restore();
    const low = `${number.format(min)} ${unit}`;
    const high = `${number.format(max)} ${unit}`;
    const percentile = `P90 ${number.format(p90)} ${unit}`;
    $("histogram-axis").replaceChildren(element("span", low), element("span", high));
    $("histogram-p90").textContent = percentile;
    canvas.setAttribute("aria-label", `${metrics[key][0]}のヒストグラム。${low}から${high}まで、${percentile}。各区間の試行数は${bins.map(({ count }) => count).join("、")}。`);
  }

  function renderBasis({ simulation, processes }) {
    const { input_basis: basis } = simulation;
    const measurements = basis.measurements ?? {};
    const range = ({ low, base, high, unit }) => displayRange([low, base, high], unit);
    const rows = Object.entries(simulation.distributions).map(([key, value]) =>
      [ranges[key][0], range(value), basis.distributions[key], `distributions.${key}`]);
    rows.push(["基準データ数", `${number.format(simulation.reference_items)} 件`, basis.reference_items]);
    function addCalibration(label, values, kinds, path) {
      for (const [key, value] of Object.entries(values)) {
        const title = `${label}の${calibrationFields[key][0]}`;
        if (value.points) {
          for (const point of value.points) rows.push([`${title}（入力${number.format(point.input_items)}件）`,
            range(point), kinds[key], `${path}.${key}.${point.input_items}`]);
        } else rows.push([title, range(value), kinds[key], `${path}.${key}`]);
      }
    }
    const processNames = new Map(processes.map(({ id, name, file, line }) => [id, `${name}（${file}:${line}）`]));
    const calibrations = new Map();
    for (const { id, process, label, weight, share, calibration } of simulation.api_mix) {
      rows.push([`${label}の重み`, `${number.format(weight)}（負荷割合 ${percent.format(share)}）`, basis.api_weights[id]]);
      if (basis.api_calibrations[process]) calibrations.set(process, calibration);
    }
    for (const [process, calibration] of calibrations) {
      addCalibration(processNames.get(process), calibration, basis.api_calibrations[process], `api_calibrations.${process}`);
    }
    simulation.operations.forEach(({ label, frequency, calibration }, index) => {
      const kinds = basis.operations[index];
      const path = `operations.${index}`;
      rows.push([`${label}の頻度`, range(frequency), kinds.frequency, `${path}.frequency`]);
      addCalibration(label, calibration, kinds.calibration, `${path}.calibration`);
    });
    for (const [key, label, unit] of [["iops", "DBの必要IOPS", "IOPS"], ["connections", "DBの必要接続数", "接続"]]) {
      if (basis.database[key]) rows.push([label, `${number.format(simulation.database[key])} ${unit}`, basis.database[key]]);
    }

    const counts = { measured: 0, assumption: 0, default: 0 };
    for (const [, , kind] of rows) counts[kind]++;
    $("basis-title").textContent = `数値の根拠（${Object.entries(basisLabels).map(([kind, label]) => `${label} ${number.format(counts[kind])}件`).join("・")}）`;
    $("basis-note").hidden = !basis.note;
    $("basis-note").textContent = basis.note ? `計測条件・仮定のメモ　${basis.note}` : "";
    const order = { measured: 0, assumption: 1, default: 2 };
    rows.sort((a, b) => order[a[2]] - order[b[2]]);
    const showCsv = Object.keys(measurements).length > 0;
    $("basis-csv").hidden = !showCsv;
    const body = document.createDocumentFragment();
    for (const [label, value, kind, path] of rows) {
      const row = element("tr");
      const header = element("th", label);
      header.scope = "row";
      row.append(header, element("td", value), element("td", basisLabels[kind]));
      if (showCsv) {
        const cell = row.insertCell();
        if (measurements[path]) {
          cell.className = "measurement-evidence";
          cell.textContent = measurementEvidence(measurements[path]);
        }
      }
      body.append(row);
    }
    $("basis-rows").replaceChildren(body);
  }

  function renderEstimate() {
    $("estimate").hidden = false;
    $("estimate-details").hidden = false;
    $("estimate-empty").hidden = true;
    const analysisOnly = profile.estimate_status === "analysis_only";
    $("trial-note").textContent = analysisOnly ? "需要は未確認です。保存するJSONにはスキャン結果が含まれます。" :
      `${number.format(profile.simulation.trials)}回の試行 · シード ${profile.simulation.seed}${profile.estimate_status === "partial" ? " · 確認できた処理のみ" : ""}`;
    const { scan_coverage: coverage } = profile;
    $("estimate-scope").dataset.partial = String(coverage.status !== "complete");
    $("estimate-scope").textContent = `ソース解析範囲 ${sourceDirectories(profile.project)}。` +
      (profile.project.server_entry ? `サーバー起動点 ${profile.project.server_entry}。` : "") +
      `解析したソース ${number.format(coverage.analysed_source_files ?? 0)} / ${number.format(coverage.source_files ?? 0)} 本。` +
      `検出API ${number.format(profile.api_count)}件。${coverage.inventory_incomplete ? "未列挙のファイルがあります。" : ""}` + coverageDetail(coverage);
    renderOutsideDirectories("estimate", coverage);
    $("estimate-outside-title").parentElement.open = (coverage.outside_directories?.length ?? 0) <= 8;
    renderExcludedFiles("estimate", coverage.excluded_files);
    const sizeCalibrations = profile.simulation.input_size_calibrations ?? [];
    $("estimate-input-sizes").hidden = !sizeCalibrations.length;
    list("estimate-input-size-rows", sizeCalibrations.map(({ label, measured_input_items, evaluated_input_items, extrapolated }) => {
      const measuredRange = displayInputItems(measured_input_items.min, measured_input_items.max);
      const evaluated = evaluated_input_items ?
        `試行した入力件数 ${displayInputItems(evaluated_input_items.min, evaluated_input_items.max)} · ${extrapolated ? "外挿あり" : "計測範囲内"}` : "試算対象外";
      return `${label} · 計測範囲 ${measuredRange} · ${evaluated}`;
    }));
    const latency = profile.simulation.api_latency ?? [];
    $("estimate-api-latency").hidden = !latency.length;
    list("estimate-api-latency-rows", latency.flatMap(({ label, distributions }) =>
      distributions.map(histogram => `${label} · ${latencySummary(histogram)}`)));
    const arrivals = profile.simulation.arrival_intervals;
    $("estimate-arrival-intervals").hidden = !arrivals;
    list("estimate-arrival-interval-rows", arrivals ? arrivalNotes(arrivals) : []);
    const demandMetric = profile.monthlyRequests ? "peak_rps" : "operations_per_day";
    const display = (key, column) => profile.estimates[key] ? number.format(profile.estimates[key][column]) : "未確認";
    $("estimate-metrics").replaceChildren();
    for (const key of [demandMetric, "peak_cpu_cores", "peak_memory_mib"]) {
      const [label, unit] = metrics[key];
      const row = $("estimate-metrics").insertRow();
      const header = element("th", label);
      header.scope = "row";
      row.append(header);
      row.insertCell().textContent = display(key, "p90") + (profile.estimates[key] ? ` ${unit}` : "");
    }
    $("estimate-rows").replaceChildren();
    for (const [key, [label, unit]] of Object.entries(metrics)) {
      const row = $("estimate-rows").insertRow();
      const header = element("th", label);
      header.scope = "row";
      row.append(header);
      row.insertCell().textContent = unit;
      for (const column of ["mean", "p50", "p80", "p90"]) row.insertCell().textContent = display(key, column);
    }
    renderBasis(profile);
    const { notes, input_basis } = profile.simulation;
    list("assumptions", input_basis.note ? notes.slice(0, -1) : notes);
    list("uncertainties", [...profile.uncertainties, ...profile.unverified]);
    $("histogram").closest(".distribution").hidden = analysisOnly;
    if (!analysisOnly) {
      const selector = $("histogram-metric");
      const selected = selector.value;
      selector.replaceChildren(...Object.entries(metrics).filter(([key]) => profile.estimates[key]).map(([key, [label]]) => new Option(label, key)));
      selector.value = profile.estimates[selected] ? selected : demandMetric;
      histogram();
    }
  }

  function renderReview() {
    const { model, findings } = review;
    const processes = new Map(scan.processes.map(process => [process.id, process]));
    $("review-status").textContent = `${model}の補足 ${findings.length} 件`;
    list("review-results", findings.map(({ process_id, reason, measure }) => {
      const process = processes.get(process_id);
      return [process && `${process.file}:${process.line}`, reason, measure].filter(Boolean).join(" ");
    }));
    $("review-results").hidden = !findings.length;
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
      renderReview();
    } catch (error) {
      if (!current.signal.aborted) $("review-status").textContent = error.message;
    } finally {
      if (reviewRequest === current) $("review").disabled = false;
    }
  });

  const withReview = data => ({ ...data, ai_review: review ?? null });

  function download(data, filename) {
    const blob = new Blob([JSON.stringify(withReview(data), null, 2) + "\n"], { type: "application/json" });
    const link = element("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return blob.size;
  }

  $("export-scan").addEventListener("click", () => {
    if (scan) download(WorkloadProfileFile.fromScan(scan, $("deployment-service").value), "workload-scan.json");
  });
  $("export-conditions").addEventListener("click", ({ currentTarget }) => {
    if (!scan || currentTarget.disabled) return;
    alert("profile-status");
    alert("profile-error");
    try {
      const filename = "workload-conditions.json";
      download(WorkloadProfileFile.fromConditions(scan, readInput()), filename);
      alert("profile-status", `${filename} を保存しました。`);
    } catch (error) {
      alert("profile-error", error instanceof RangeError ? error.message : "条件JSONを保存できませんでした。");
    }
  });
  $("export").addEventListener("click", () => {
    if (!profile) return;
    const size = download(profile, "workload-profile.json");
    const status = size > SLO_MAX_FILE_BYTES ? "SLO評価の入力上限（64 MiB）を超えています。" : "SLO評価の入力上限（64 MiB）以内です。";
    alert("export-status", `JSONのサイズは ${number.format(size / 1024 ** 2)} MiB です。${status}`);
  });

  $("more").addEventListener("click", renderProcesses);
  for (const id of ["toggle-project", "toggle-scan"]) {
    $(id).addEventListener("click", ({ currentTarget }) => setPanelExpanded(currentTarget, currentTarget.getAttribute("aria-expanded") === "false"));
  }
  $("preset").addEventListener("change", () => applyPreset(presetKeys));
  $("add-operation").addEventListener("click", () => {
    const row = addOperation();
    invalidateEstimate();
    operationField(row, "name").focus();
  });
  $("database-mode").addEventListener("change", () => { $("engine-select").hidden = $("database-mode").value !== "managed"; });
  $("model").addEventListener("input", () => { invalidateEstimate(); updateShares(); });
  $("histogram-metric").addEventListener("change", histogram);
  rangeControls();
  for (const [key, id, title] of [["reference_items", "reference", "基準データ数"], ["iops", "database-iops", "必要IOPS"],
    ["connections", "database-connections", "必要接続数"]]) {
    const input = $(id);
    const reset = key === "reference_items" ? () => { input.value = input.defaultValue; } : undefined;
    const basis = basisSelect(title, [input], reset);
    input.closest(".basis-field").append(basis);
    settingInputs.set(key, { input, basis });
  }
  applyPreset(Object.keys(ranges));
  records = ProjectRecords.mount($("project-records"), {
    producer: "workload-analysis",
    merge: true,
    open: {
      kinds: ["workload_scan", "workload_profile"],
      // Profiles saved by the data-architecture demo carry no scan, so this page cannot restore them.
      accept: meta => meta.producer === "workload-analysis",
      label: "記録から開く",
      async onOpen(artifact) {
        if (busyNow()) throw new Error("処理が完了してから開いてください。");
        restoreSavedProfile(WorkloadProfileFile.read(artifact.payload));
        records.setResolved(null);
        // A profile keeps its scan as input, so a re-estimate saved later links to the same scan.
        const scanId = artifact.kind === "workload_scan" ? artifact.id : artifact.inputs[0];
        savedScan = scanId ? { id: scanId, project_id: artifact.project_id } : null;
        alert("profile-error");
        alert("profile-status", "プロジェクトの記録から読み込みました。");
      },
    },
    save: [
      {
        kind: "workload_scan", label: "スキャンを記録", ready: () => Boolean(scan) && !busyNow(),
        build: () => ({ payload: withReview(WorkloadProfileFile.fromScan(scan, $("deployment-service").value)) }),
        onSaved: meta => { savedScan = { id: meta.id, project_id: meta.project_id }; },
      },
      {
        kind: "workload_profile", label: "Profileを記録", ready: () => Boolean(profile) && !busyNow(),
        build: ({ projectId }) => ({ payload: withReview(profile),
          inputs: savedScan?.project_id === projectId ? [savedScan.id] : [] }),
      },
    ],
  });
  demoConnection.readStatus("/api/workload/status").then((status) => {
    if (status?.supported) {
      $("connection").hidden = true;
      busy();
    }
  });
})();
