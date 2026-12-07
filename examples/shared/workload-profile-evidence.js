(() => {
  "use strict";

  const VERSION = "kakudo.workload-profile.v1";
  const SLO_MAX_FILE_BYTES = 64 * 1024 * 1024;
  const clean = value => typeof value === "string" ? value.trim() : "";
  const directoryReasons = {
    outside_scope: "ソース解析の選択範囲外", excluded: "走査の除外ルール",
    build_output: "ビルド成果物", verification_output: "検証成果物", artifact_output: "実行・生成成果物",
    cross_device: "別のファイルシステム", directory_unreadable: "読み取り不能",
  };

  function directoryReasonLabel(reason) {
    return Object.hasOwn(directoryReasons, reason) ? directoryReasons[reason] : "対象外";
  }

  function excludedFileLabel({ path, reason, distribution, source, evidence }) {
    const labels = { third_party_minified: "外部配布の圧縮済みJavaScript", browser_runtime: "ブラウザ実行用" };
    const label = Object.hasOwn(labels, reason) ? labels[reason] : "対象外";
    return [path, label, clean(distribution), clean(source), clean(evidence)].filter(Boolean).join(" · ");
  }

  function itemRange(range) {
    if (!Number.isSafeInteger(range?.min) || !Number.isSafeInteger(range?.max) || range.min < 0 || range.max < range.min) return "";
    return (range.min === range.max ? String(range.min) : `${range.min}〜${range.max}`) + "件";
  }

  function hasPartialDbDemand(profile) {
    // Older Workload Profile v1 files record this limitation as text alongside a numeric QPS.
    return profile.db?.qpsCoverage === "partial" || (profile.source === "workload-analysis" &&
      !profile.simulation?.distributions?.unknown_sql?.high &&
      Array.isArray(profile.unknowns) && profile.unknowns.includes("DB件数は、検出または指定できた発行分の概算です。"));
  }

  function read(profile) {
    const service = clean(profile.deployment_service);
    const serverEntry = clean(profile.project?.server_entry);
    const entries = profile.project?.source_directories;
    const directories = Array.isArray(entries) ? [...new Set(entries.map(clean).filter(Boolean))] : [];
    if (!directories.length && clean(profile.project?.source)) directories.push(clean(profile.project.source));

    const coverage = profile.scan_coverage ?? {};
    const outside = Array.isArray(coverage.outside_directories) ? coverage.outside_directories
      .filter(item => clean(item?.path)).map(({ path, reason }) => ({ path, reason: directoryReasonLabel(reason) })) : [];
    const excludedFiles = Array.isArray(coverage.excluded_files) ? coverage.excluded_files.filter(item => clean(item?.path)) : [];
    const basis = profile.simulation?.input_basis;
    const records = basis?.measurements;
    const measurements = records && typeof records === "object" && !Array.isArray(records) ? Object.entries(records)
      .map(([field, record]) => ({ label: clean(record?.label) || field, source: clean(record?.source), conditions: clean(record?.conditions) })) : [];
    const latency = profile.simulation?.api_latency;
    if (Array.isArray(latency)) {
      for (const api of latency) {
        for (const histogram of Array.isArray(api?.distributions) ? api.distributions : []) {
          const input = Number.isSafeInteger(histogram?.input_items) ? `入力${histogram.input_items}件` : "入力件数未指定";
          const label = `${clean(api.label) || "API"}の処理時間の分布（${input}）`;
          const sources = histogram?.measurements;
          for (const record of Array.isArray(sources) && sources.length ? sources : [null]) {
            measurements.push({ label, source: clean(record?.source), conditions: clean(record?.conditions) });
          }
        }
      }
    }
    const arrivals = profile.simulation?.arrival_intervals;
    if (arrivals != null) {
      const sources = arrivals.measurements;
      for (const record of Array.isArray(sources) && sources.length ? sources : [null]) {
        measurements.push({ label: "到着間隔", source: clean(record?.source), conditions: clean(record?.conditions) });
      }
    }
    const sizeRecords = profile.simulation?.input_size_calibrations;
    const inputSizes = Array.isArray(sizeRecords) ? sizeRecords.map(record => ({ label: clean(record?.label),
      measured: itemRange(record?.measured_input_items), evaluated: itemRange(record?.evaluated_input_items),
      extrapolated: record?.extrapolated === true,
    })).filter(({ label, measured }) => label && measured) : [];
    const note = clean(basis?.note);

    const pending = [];
    const conditions = [];
    if (profile.estimate_status === "analysis_only") pending.push("需要の推定結果がありません。");
    if (profile.estimate_status === "partial" || coverage.inventory_incomplete === true || (coverage.status && coverage.status !== "complete")) {
      pending.push("解析が完了していない箇所があり、選択範囲全体の需要を確認できません。");
    }
    if (coverage.limited_processes > 0) pending.push("処理内の解析上限により需要を確認できない処理があります。");
    if (coverage.unresolved_http_registrations > 0) pending.push("登録先の処理を解決できないAPIがあり、HTTP需要を確認できません。");
    if (coverage.omitted_processes > 0) conditions.push("検出できた入口に絞った詳細解析です。一般処理の個別の需要は含めていません。");
    if (!service) conditions.push("配置対象のサービスが未指定です。");
    if (!directories.length) conditions.push("ソース解析範囲が記録されていません。");
    if (!measurements.length && !note) conditions.push("計測条件が記録されていません。");
    if (measurements.some(({ source, conditions }) => !source || !conditions)) {
      conditions.push("計測元または計測条件が欠けた実測項目があります。");
    }
    if (inputSizes.some(({ extrapolated }) => extrapolated)) conditions.push("計測範囲外の入力件数でCPU時間またはI/O待ちを外挿しています。");
    return { service, serverEntry, directories, outside, excludedFiles, measurements, inputSizes, note, pending, conditions };
  }

  function render(host, evidence, destination) {
    host.replaceChildren();
    host.hidden = !evidence;
    if (!evidence) return;

    const fields = document.createElement("dl");
    function field(label, value) {
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.append(value);
      fields.append(term, description);
    }
    function items(lines) {
      const list = document.createElement("ul");
      for (const line of lines) {
        const item = document.createElement("li");
        item.textContent = line;
        list.append(item);
      }
      return list;
    }
    field("配置対象のサービス", evidence.service || "未指定");
    if (destination !== undefined) field("バッチ計画での適用先", destination || "未設定");
    field("ソース解析範囲", evidence.directories.map(path => path === "." ? "プロジェクト直下（全体）" : path).join("、") || "未記録");
    if (evidence.serverEntry) field("サーバー起動点", evidence.serverEntry);
    if (evidence.inputSizes?.length) field("入力件数別の実測", items(evidence.inputSizes.map(({ label, measured, evaluated, extrapolated }) =>
      `${label} · 計測範囲 ${measured}` + (evaluated ? ` · 試行した入力件数 ${evaluated} · ${extrapolated ? "外挿あり" : "計測範囲内"}` : " · 試算対象外"))));
    field("計測元・計測条件", evidence.measurements.length ? items(evidence.measurements.map(({ label, source, conditions }) =>
      `${label} · ${source || "計測元未記録"} · ${conditions || "条件未記録"}`)) : "実測項目ごとの記録なし");
    if (evidence.note) field("計測条件・仮定のメモ", evidence.note);
    host.append(fields);
    function appendExclusions(label, lines) {
      if (!lines.length) return;
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = `${label}（${lines.length}件）`;
      details.append(summary, items(lines));
      host.append(details);
    }
    appendExclusions("対象外のディレクトリ", evidence.outside.map(({ path, reason }) => `${path} · ${reason}`));
    appendExclusions("対象外のファイル", (evidence.excludedFiles ?? []).map(excludedFileLabel));
  }

  const api = { VERSION, SLO_MAX_FILE_BYTES, read, render, directoryReasonLabel, excludedFileLabel, hasPartialDbDemand };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.WorkloadProfileEvidence = api;
})();
