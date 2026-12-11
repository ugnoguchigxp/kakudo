(() => {
  "use strict";

  const { byId: $ } = KakudoFormat;
  const { el, bindTabs, setOptions, download } = KakudoDom;
  const { render, labelOutcome } = DevelopmentPlanningView;
  const endpoint = "/api/development-planning/evaluate";
  const maxSelectedBytes = 11 * 1024 * 1024;
  const ongoing = "@ongoing";
  const tabs = bindTabs(document.querySelectorAll(".planning-tabs [role=tab]"));
  const importDialog = $("import-dialog");
  const recordDialog = $("record-dialog");
  let request = {};
  let current;
  let busy = false;
  let importMode;
  let recordMode;

  function feedback(id, message) {
    $(id).textContent = message;
    $(id).hidden = !message;
  }

  async function evaluate(build, { button, errorId = "page-error", done, message = "" } = {}) {
    if (busy) return;
    busy = true;
    const dialog = button?.closest("dialog");
    const form = dialog ? button.form : null;
    const controls = form ? Array.from(form.elements).filter((control) => !control.disabled) : button ? [button] : [];
    for (const control of controls) control.disabled = true;
    const loading = form ?? $("workspace");
    loading.setAttribute("aria-busy", "true");
    feedback(errorId, "");
    $("status").textContent = "見積と受入判定を計算しています。";
    try {
      const next = await build();
      const result = await KakudoApi.postJson(endpoint, next, { timeoutMs: 35_000 });
      if (!result.case || !result.forecast) throw new Error("Kakudoの共通ローカルアプリで画面を開いてください。");
      result.observations = JSON.parse(result.observation_log).events;
      render(result);
      request = { ...next, history: result.observation_log, as_of: result.as_of, advance: false };
      delete request.logs;
      delete request.entries;
      delete request.previous_project_root;
      current = result;
      $("connection").hidden = true;
      $("open-case").disabled = false;
      $("retry").hidden = true;
      $("status").textContent = message;
      done?.();
    } catch (error) {
      $("status").textContent = current ? "前回の計算結果を表示しています。" : "";
      feedback(errorId, error.name === "TimeoutError" ? "計算が時間内に終わりませんでした。" : error.message);
      if (!current) $("retry").hidden = false;
    } finally {
      loading.removeAttribute("aria-busy");
      for (const control of controls) control.disabled = false;
      if (dialog?.open) button.focus();
      busy = false;
    }
  }

  function focusTab(id = tabs.active?.id) {
    if (id) tabs.activate(id, { focus: true });
  }

  function showImport(mode) {
    if (busy) return;
    importMode = mode;
    const isCase = mode === "case";
    $("import-form").reset();
    $("attachment-paths").replaceChildren();
    feedback("import-error", "");
    $("import-title").textContent = { case: "案件を読み込む", log: "観測ログを取り込む", evidence: "試験結果を取り込む" }[mode];
    $("document-label").textContent = isCase ? "案件ファイル（JSON・YAML）" : "観測ログ（JSON・YAML）";
    $("import-description").textContent = isCase
      ? "案件を切り替えると画面の観測記録も切り替わります。必要な記録は観測ログとして保存できます。"
      : "案件IDと版が一致するログを追加します。試験結果はシナリオと対応づけた観測ログで指定します。";
    $("project-root-field").hidden = isCase;
    $("project-root").value = isCase ? "" : (request.project_root ?? "");
    const presets = isCase ? [["初期状態の合成例", "initial"]]
      : mode === "evidence" && current.synthetic ? [["保留の合成例", "pending"], ["受入の合成例", "accepted"]] : [];
    $("presets").hidden = !presets.length;
    $("presets").replaceChildren(...(presets.length ? [el("p", { className: "muted", text: "合成例に切り替えると、表示中の観測記録が入れ替わります。" }),
      ...presets.map(([label, sample]) => el("button", { text: label, className: "demo-button", attrs: { type: "button", "data-sample": sample } }))] : []));
    importDialog.showModal();
    $("document").focus();
  }

  function base64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(reader.result.slice(reader.result.indexOf(",") + 1)), { once: true });
      reader.addEventListener("error", () => reject(new Error(`「${file.name}」を読み取れませんでした。`)), { once: true });
      reader.readAsDataURL(file);
    });
  }

  async function importFiles() {
    const isCase = importMode === "case";
    const file = $("document").files[0];
    const files = Array.from($("attachments").files);
    const paths = Array.from($("attachment-paths").querySelectorAll("input"), (input) => input.value.trim());
    const projectRoot = $("project-root").value.trim() || null;
    const size = files.reduce((total, selected) => total + selected.size, file.size);
    if (size > maxSelectedBytes) throw new Error("一度に選べるファイルの合計は11 MiBまでです。大きいファイルにはCLIを使えます。");
    const payload = { name: file.name, data: await base64(file) };
    const attachments = await Promise.all(files.map(async (selected, index) => ({ path: paths[index], data: await base64(selected) })));
    if (isCase) return { case_file: payload, case_files: attachments };
    // Keep previously loaded evidence addressable for later verification and historical replay.
    const evidence = [...(request.evidence_files ?? [])];
    for (const attachment of attachments) {
      if (!evidence.some((item) => item.path === attachment.path && item.data === attachment.data)) evidence.push(attachment);
    }
    return { ...request, logs: [payload], evidence_files: evidence, project_root: projectRoot,
      previous_project_root: request.project_root ?? "/", advance: true };
  }

  function setRecordTarget() {
    const target = $("record-target").value;
    const latest = recordMode === "booking" ? current.latest_booking : current.latest_work;
    const observed = current.observations.find((event) => event.id === latest[target]);
    if (recordMode === "booking") {
      const slot = current.case.reservations.find((item) => item.id === target);
      setOptions($("record-result"), [["", "予約結果を選ぶ"], ["confirmed", "確保できた"], ["unavailable", "確保できなかった"]], { preserveValue: false });
      $("record-cost").value = observed?.cost_yen ?? (Number(slot.fee_yen) === 0 ? "0" : "");
      return;
    }
    const task = current.case.tasks.find((item) => item.id === target);
    const results = task.kind === "study" ? task.results : ["passed"];
    setOptions($("record-result"), [["", "結果を選ぶ"], ...[...results, "failed"].map((id) => [id, labelOutcome(id)]), [ongoing, "進行中"]],
      { preserveValue: false });
    const inProgress = observed && !observed.result;
    const retry = observed?.result === "failed" && observed.attempt <= task.retries;
    $("record-start").value = inProgress ? observed.started_at : current.as_of;
    $("record-attempt").max = task.retries + 1;
    $("record-attempt").value = retry ? observed.attempt + 1 : observed?.attempt ?? 1;
    $("record-remaining").value = inProgress ? observed.remaining_minutes : "";
    $("record-cost").value = inProgress ? observed.cost_yen : "";
    $("record-usage").replaceChildren(...Object.keys(task.demands).map((resource) => {
      const label = current.forecast.resources[resource].label;
      const id = `usage-${resource}`;
      const input = el("input", { attrs: { type: "number", id, min: "0", step: "1", required: "", "data-resource": resource } });
      if (inProgress) input.value = observed.usage_minutes[resource];
      return el("div", { className: "field", children: [el("label", { text: `${label}の累積占有（分）`, attrs: { for: id } }), input] });
    }));
    toggleRemaining();
  }

  function toggleRemaining() {
    const active = recordMode === "work" && $("record-result").value === ongoing;
    $("remaining-field").hidden = !active;
    $("record-remaining").disabled = !active;
    $("record-remaining").required = active;
  }

  function showRecord(mode, preferred) {
    if (busy) return;
    recordMode = mode;
    const booking = mode === "booking";
    const targets = booking ? current.case.reservations.map((item) => [item.id,
      `${current.forecast.resources[item.resource].label}（${item.id}）`]) : current.case.tasks.map((task) => [task.id, task.label]);
    if (!targets.length) return;
    $("record-form").reset();
    feedback("record-error", "");
    $("record-title").textContent = booking ? "予約結果を記録" : "作業・調査結果を記録";
    $("work-fields").hidden = booking;
    $("record-start").disabled = $("record-attempt").disabled = booking;
    $("record-start").required = $("record-attempt").required = !booking;
    $("record-usage").replaceChildren();
    $("record-at").value = current.as_of;
    setOptions($("record-target"), targets, { preferred, preserveValue: false });
    setRecordTarget();
    recordDialog.showModal();
    $("record-target").focus();
  }

  function appendRecord() {
    const field = (id) => $(`record-${id}`).value.trim();
    const event = { id: `obs-${crypto.randomUUID()}`, at: field("at"), source: field("source"), cost_yen: field("cost") };
    if (field("known")) event.known_at = field("known");
    if (recordMode === "booking") Object.assign(event, { kind: "reservation", reservation: field("target"), status: field("result") });
    else {
      Object.assign(event, { kind: "work", task: field("target"), attempt: $("record-attempt").valueAsNumber, started_at: field("start"),
        usage_minutes: Object.fromEntries(Array.from($("record-usage").querySelectorAll("input"), (input) => [input.dataset.resource, input.valueAsNumber])) });
      if (field("result") === ongoing) event.remaining_minutes = $("record-remaining").valueAsNumber;
      else event.result = field("result");
    }
    return { ...request, entries: [event], advance: true };
  }

  $("open-case").addEventListener("click", () => showImport("case"));
  $("open-log").addEventListener("click", () => showImport("log"));
  $("open-evidence").addEventListener("click", () => showImport("evidence"));
  $("open-booking").addEventListener("click", () => showRecord("booking"));
  $("open-work").addEventListener("click", () => showRecord("work"));
  $("workspace").addEventListener("click", (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const { action, value } = button.dataset;
    if (action === "tab") focusTab(value);
    else showRecord(action, value);
  });
  $("record-target").addEventListener("change", setRecordTarget);
  $("record-result").addEventListener("change", toggleRemaining);
  $("attachments").addEventListener("change", (event) => {
    $("attachment-paths").replaceChildren(...Array.from(event.target.files, (file, index) => {
      const id = `attachment-path-${index}`;
      const input = el("input", { attrs: { id, type: "text", required: "", spellcheck: "false" } });
      input.value = file.name;
      return el("div", { className: "field", children: [el("label", { text: `相対パス · ${file.name}`, attrs: { for: id } }), input] });
    }));
  });
  function finishImport() {
    importDialog.close();
    focusTab(importMode === "case" ? "tab-compare" : importMode === "evidence" ? "tab-acceptance" : "tab-observations");
  }
  $("import-form").addEventListener("submit", (event) => {
    event.preventDefault();
    evaluate(importFiles, { button: $("import-submit"), errorId: "import-error", done: finishImport, message: "入力を読み込みました。" });
  });
  $("presets").addEventListener("click", (event) => {
    const sample = event.target.dataset.sample;
    if (!sample) return;
    evaluate(() => sample === "initial" ? {} : { sample_log: sample, advance: true },
      { button: event.target, errorId: "import-error", done: finishImport, message: "合成例を読み込みました。" });
  });
  $("record-form").addEventListener("submit", (event) => {
    event.preventDefault();
    evaluate(appendRecord, { button: $("record-submit"), errorId: "record-error", message: "観測を記録し、見積と判定に反映しました。",
      done: () => { recordDialog.close(); focusTab(); } });
  });
  $("replay-form").addEventListener("submit", (event) => {
    event.preventDefault();
    evaluate(() => ({ ...request, as_of: $("as-of").value.trim(), advance: false }),
      { button: event.submitter, message: "指定の時点で見積と受入判定を更新しました。" });
  });
  $("save-log").addEventListener("click", () => download(`${current.case.id}-${current.case.revision}-observations.json`, `${current.observation_log}\n`,
    { type: "application/json;charset=utf-8" }));
  for (const dialog of [importDialog, recordDialog]) {
    dialog.querySelector("[data-close]").addEventListener("click", () => { if (!busy) dialog.close(); });
    dialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
  }

  $("retry").addEventListener("click", () => evaluate(() => ({}), { button: $("retry") }));
  if (location.protocol === "http:" || location.protocol === "https:") evaluate(() => ({}));
})();
