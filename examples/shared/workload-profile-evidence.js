(() => {
  "use strict";

  const evidence = typeof module === "object" && module.exports
    ? require("../../src/kakudo/js/workload/evidence.js") : globalThis.Kakudo.workload.evidence;
  const clean = value => typeof value === "string" ? value.trim() : "";

  function excludedFileLabel({ path, reason, distribution, source, evidence }) {
    const labels = { third_party_minified: "外部配布の圧縮済みJavaScript", browser_runtime: "ブラウザ実行用" };
    const label = Object.hasOwn(labels, reason) ? labels[reason] : "対象外";
    return [path, label, clean(distribution), clean(source), clean(evidence)].filter(Boolean).join(" · ");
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

  const api = { ...evidence, render, excludedFileLabel };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.WorkloadProfileEvidence = api;
})();
