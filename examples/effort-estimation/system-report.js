(function (legacy, input) {
  "use strict";

  const { STAGES, GROUPS, BASIS } = input;
  const fmt = (value, digits = 0) => Number.isFinite(value)
    ? value.toLocaleString("ja-JP", { maximumFractionDigits: digits }) : "—";
  const yen = value => Number.isFinite(value) ? fmt(value) + "円" : "—";
  const txt = value => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\\|[\]*#_]/g, "\\$&").replace(/[\r\n]+/g, " ");
  const tr = values => "| " + values.map(txt).join(" | ") + " |";
  const table = (head, rows) => rows.length ? [tr(head), tr(head.map(() => "---")), ...rows.map(tr), ""].join("\n") : "";

  function snapshot(bundle, result, { parent = null, reason = "初回見積もり", now = new Date() } = {}) {
    input.line(reason, "見積版の変更理由", 400);
    const savedAt = now.toISOString();
    const previous = parent?.config?.bundle?.project?.id === bundle.project.id ? parent : null;
    const ancestors = previous ? [...(previous.ancestors ?? []), versionSummary(previous)] : [];
    const id = bundle.project.id + "/" + (ancestors.length + 1) + "/" + savedAt;
    return { schemaVersion: 2, modelVersion: result.version, id, parent: previous?.id ?? null,
      savedAt, reason, ancestors, config: { bundle: structuredClone(bundle) }, result };
  }

  function versionSummary(report) {
    const { id, savedAt, reason, result } = report;
    const current = result.scenarios[0];
    return { id, savedAt, reason, cost: current.point.cost, hours: current.point.hours,
      accepted: current.point.accepted, modelVersion: report.modelVersion };
  }

  function unpack(data) {
    if (data?.schemaVersion !== 2) throw new Error("第2版の見積入力または保存版のJSONを指定してください。");
    return data.config?.bundle ?? data;
  }

  function budgetLines(scenario, settings) {
    const { summary, uncertain } = scenario;
    const when = uncertain.length ? "（上下限だけの仮定は代表値に固定）" : "";
    const interval = yen(summary.cost.p10) + "〜" + yen(summary.cost.p90);
    return [
      "消化費用 P50 " + yen(summary.cost.p50) + " ／ 中央80% " + interval + when,
      "受入到達率 " + fmt(summary.acceptanceRate * 100, 1) + "%" + when,
      "受入費用 P80 " + (summary.acceptanceP80 === null ? "算出不能（受入に達する試行が80%未満）" : yen(summary.acceptanceP80))
        + (summary.reserve === null ? "" : " ／ 予備費 " + yen(summary.reserve)) + when,
      ...(settings.budget == null ? [] : ["予算 " + yen(settings.budget) + " 内の受入率 " + fmt(summary.budgetProbability * 100, 1) + "%" + when]),
      ...scenario.ends.map(row => (row.kind === "low" ? "下限" : "上限") + "の仮定を適用した代表試算 " + yen(row.cost)),
    ];
  }

  function mixtureLines(mixture) {
    if (!mixture) return [];
    if (!mixture.available) return ["回答を統合した確率は算出できません。該当する組み合わせの観測頻度を確認してください。"];
    const basis = mixture.assumptionsAtBase ? "（上下限だけの仮定は代表値に固定）" : "";
    return [
      "回答の観測頻度を反映した受入到達率 " + fmt(mixture.acceptanceRate * 100, 1) + "%" + basis,
      "回答を統合した受入費用 P80 " + (mixture.acceptanceP80 == null ? "算出不能" : yen(mixture.acceptanceP80))
        + (mixture.reserve == null ? "" : " ／ 予備費 " + yen(mixture.reserve)),
      ...(mixture.budgetProbability == null ? [] : ["回答を統合した予算内の受入率 " + fmt(mixture.budgetProbability * 100, 1) + "%"]),
      "回答の頻度の出典 " + mixture.source,
    ];
  }

  function resourceFormula(entry) {
    const count = entry.countRef || entry.count !== 1 ? fmt(entry.count, 2) + "件 × " : "";
    const coefficient = entry.coefficient === 1 ? "" : " × " + fmt(entry.coefficient, 4);
    const before = count + fmt(entry.quantityPerUnit, 2) + " " + entry.unit + coefficient;
    return count || coefficient ? before + " = " + fmt(entry.quantity, 2) + " " + entry.unit : before;
  }

  function markdown(report) {
    const { result, modelVersion, config: { bundle } } = report;
    const { project, settings, pricing } = bundle;
    const { point, projected, stages, tests } = result.scenarios[0];
    const versions = [...report.ancestors, versionSummary(report)];
    const text = [
      "# 開発見積もり　" + txt(project.title), "",
      (project.synthetic ? "合成データでの検算" : "条件付き概算") + "　" + txt(report.reason), "",
      txt(project.scope), "",
      ...(project.outside ? ["対象外　" + txt(project.outside), ""] : []),
      "見積基準日時 " + project.asOf + " ／ 計算版 " + modelVersion + " ／ シード " + settings.seed + " ／ " + fmt(settings.trials) + "試行",
      "着手日 " + settings.start + " ／ 単価 " + txt(pricing.source) + "（" + pricing.date + "）",
      "",
      "## 開発全体", "",
      "代表の開発総額 **" + yen(point.cost) + "**　人の工数 " + fmt(point.hours, 2) + "人時",
      "AIの入力 " + fmt(point.inputTokens) + "トークン（キャッシュ " + fmt(point.cachedTokens)
        + "） ／ 出力 " + fmt(point.outputTokens) + "トークン ／ AI利用費 " + yen(point.aiCost),
      "人件費 " + yen(point.laborCost) + " ／ 設備利用費 " + yen(point.equipmentCost) + " ／ 外部費 " + yen(point.externalCost),
      point.accepted ? "受入 " + point.finish + "（" + fmt(point.days, 2) + "暦日・" + fmt(point.workDays, 2) + "稼働日）"
        : "受入を止める条件 " + txt([...new Set(point.blocked.map(row => row.reason))].join("、")),
      ...(projected ? ["制約の解消を仮定した全体概算 " + yen(projected.cost) + " ／ "
        + fmt(projected.days, 2) + "暦日 ／ 条件解消の費用は入力された作業・待ちの範囲で反映"] : []),
      ...budgetLines(result.scenarios[0], settings), ...mixtureLines(result.mixture).map(txt), "",
      "## 条件別の開発総額", "",
      "比較した代表試算の範囲 " + result.comparedCosts.map(yen).join("〜")
        + (result.exhaustive ? "" : "（比較した組み合わせのみ）"), "",
      ...(result.questions.some(question => question.unpriced)
        ? ["金額・日程への影響が未算定の条件は「確認事項」に記載。", ""] : []),
      table(["回答の組み合わせ", "人時", "AI入力", "AI出力", "開発総額", "受入費用 P80", "暦日"],
        result.scenarios.map(row => [row.label, fmt(row.point.hours, 2), fmt(row.point.inputTokens), fmt(row.point.outputTokens),
          yen(row.point.cost), yen(row.summary.acceptanceP80), row.point.accepted ? fmt(row.point.days, 2) : "未受入"])),
      "## 確認事項", "",
      table(["問い", "回答者", "影響", "基準／確定", "回答による全体差額"], result.questions.map(question => [
        question.label, question.owner, question.impact,
        question.options.find(option => option.id === (question.selected ?? question.defaultOption))?.label ?? "",
        question.unpriced ? "影響未算定" : question.changes.map(change => (question.options.find(option => option.id === change.option)?.label ?? "")
          + " " + yen(change.cost) + (change.also.length ? "（他の回答も変更）" : "")).join(" ／ "),
      ])),
      "## 工程別の内訳", "",
      table(["工程", "人時", "入力", "出力", "占有時間", "原価"], stages.map(row =>
        [row.label, fmt(row.hours, 2), fmt(row.inputTokens), fmt(row.outputTokens), fmt(row.equipmentHours, 2), yen(row.cost)])),
      "## 条件と係数", "",
      table(["条件", "作業", "対象量", "基準量 → 補正後", "係数／版", "差額", "根拠"],
        point.corrections.map(row => [row.conditions.map(id => bundle.conditions.find(item => item.id === id)?.label ?? id).join("・"),
          row.taskLabel + "／" + row.label, row.unit, fmt(row.base, 2) + " → " + fmt(row.quantity, 2),
          fmt(row.coefficient, 4) + "倍／" + row.version, yen(row.costDelta), row.reason])),
      "## テストの網羅性と実施難易度", "",
      table(["試験群", "環境", "固有／のべケース", "準備・実行・復旧（人時）", "1ケースの実働人時", "設備占有", "網羅性"],
        tests.map(test => [test.label, pricing.environments.find(item => item.id === test.environment)?.label ?? test.environment,
          fmt(test.cases) + "／" + fmt(test.executions), [test.setupHours, test.executionHours, test.recoveryHours].map(n => fmt(n, 2)).join("／"),
          fmt(test.perCaseHours, 2), fmt(test.equipmentHours, 2), test.coverage
            ? test.coverage.verification.status + " " + test.coverage.verification.covered + "／" + (test.coverage.verification.required ?? "未確定")
            : "ケース数の仮置き"])),
      ...tests.flatMap(test => ["### " + txt(test.label), "", txt(test.method), "",
        table(["必須ケース", "期待結果"], (test.mandatory ?? []).map(row => [row.label, row.expected]))]),
      "## 作業・日程の根拠", "",
      table(["作業", "工程", "要求", "完了条件", "依存先", "人時／入力／出力", "待ち（暦日）", "原価"],
        point.taskRows.map(row => [row.label, STAGES[row.stage], row.requirements.join("・"), row.acceptance, row.dependencies.join("・"),
          [fmt(row.hours, 2), fmt(row.inputTokens), fmt(row.outputTokens)].join("／"), fmt(row.wait, 2), yen(row.cost)])),
      "### 資源明細の計算式", "",
      table(["作業", "資源明細", "数量の計算式", "根拠の参照", "原価"], point.taskRows.flatMap(task =>
        task.entries.map(entry => [task.label, entry.label, resourceFormula(entry),
          [entry.countRef, entry.quantityRef, entry.source].filter(Boolean).join(" ／ "), yen(entry.cost)]))),
      "## RFPと仮定", "",
      table(["要求", "受入条件", "根拠", "原文"], bundle.requirements.map(req => {
        const quote = result.quotes[req.id];
        return [req.label, req.acceptance, BASIS[req.basis], quote ? quote.name + " " + quote.startLine + "行　" + quote.quote : ""];
      })),
      table(["ID", "仮定", "下限・代表・上限", "単位", "根拠"], (bundle.inputs ?? []).map(row =>
        [row.id, row.label, [row.low, row.base, row.high].map(x => fmt(x, 4)).join("／"), row.unit, BASIS[row.basis] + "　" + row.source])),
      table(["ID", "派生する数量", "演算", "入力ID"], (bundle.derived ?? []).map(row =>
        [row.id, row.label, ({ add: "加算", subtract: "減算", multiply: "乗算", divide: "除算" })[row.op], row.inputs.join("・")])),
      ...(result.references.length ? ["## 類似実績", "",
        table(["実績", "利用可能日時", "比較の根拠", "規模換算後の人時／費用"], result.references.map(row =>
          [row.id, row.availableAt, row.reason + "　" + row.source, fmt(row.hours * row.scale, 2) + "／" + yen(row.cost * row.scale)]))] : []),
      "## 見積版", "",
      table(["保存日時", "理由", "人時", "開発総額"], versions.map(row => [row.savedAt, row.reason, fmt(row.hours, 2), yen(row.cost)])),
    ];
    if (bundle.intake?.usage) text.push("RFPの分解に使用したAIのトークン　入力 " + fmt(bundle.intake.usage.input)
      + " ／ 出力 " + fmt(bundle.intake.usage.output), "");
    return text.join("\n") + "\n";
  }

  function csv(report) {
    const current = report.result.scenarios[0];
    const head = ["作業ID", "工程", "作業", "要求ID", "人時", "入力トークン", "キャッシュ入力", "出力トークン", "設備占有時間",
      "人件費", "AI利用費", "設備費", "外部費", "開発原価", "先行作業", "外部待ち日数", "適用した係数"];
    const rows = current.point.taskRows.map(task => [task.id, STAGES[task.stage], task.label, task.requirements.join(" "), task.hours,
      task.inputTokens, task.cachedTokens, task.outputTokens, task.equipmentHours, task.laborCost, task.aiCost, task.equipmentCost,
      task.externalCost, task.cost, task.dependencies.join(" "), task.wait, current.point.corrections.filter(row => row.task === task.id)
        .map(row => row.groups.map(id => GROUPS[id]).join("・") + " " + row.coefficient + "倍").join(" ／ ")]);
    const cell = value => {
      const safe = typeof value === "string" && /^[\s\u0000-\u001f]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : String(value ?? "");
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    return "\ufeff" + [head, ...rows].map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  function encode(format, report) {
    if (format === "md") return markdown(report);
    if (format === "csv") return csv(report);
    const json = JSON.stringify(report, null, format === "json" ? 2 : undefined);
    if (format === "json") return json + "\n";
    if (format === "yaml") return legacy.yaml(JSON.parse(json)) + "\n";
    throw new Error("出力形式は md / json / yaml / csv から指定してください。");
  }

  const api = { snapshot, versionSummary, unpack, encode, fmt, yen, budgetLines, mixtureLines, resourceFormula };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoSystemReport = api;
})(...(typeof module === "object" && module.exports
  ? [require("./report.js"), require("./system-input.js")]
  : [globalThis.EffortReport, globalThis.KakudoSystemInput]));
