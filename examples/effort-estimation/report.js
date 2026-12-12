(function () {
  "use strict";

  const { locale: formatLocale } = typeof module === "object" && module.exports
    ? require("../shared/format.js")
    : globalThis.KakudoFormat;
  const number = (value, digits = 1) => formatLocale(value, {
    missingOnNonFinite: true,
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
  const percent = value => Number.isFinite(value) ? number(value * 100) + "%" : "—";
  const days = value => number(value) + " 人日";
  const yen = value => number(value, 0) + " 円";
  const md = value => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
  const row = values => "| " + values.map(md).join(" | ") + " |";
  function table(headers, values) {
    return [row(headers), row(headers.map(() => "---")), ...values.map(row), ""].join("\n");
  }

  function compact(result, suite = {}) {
    const { config, scope, assumptions, summary, settings, version, confidence } = result;
    return { schemaVersion: 1, modelVersion: version, savedAt: new Date().toISOString(),
      config: { ...config, settings }, scope, assumptions,
      result: { summary, estimate: result.headline, wbs: result.wbs, completed: result.completed,
        size: result.size, schedule: result.representative, team: result.team, people: result.people,
        planning: result.planning, confidence, similar: result.similar, reference: result.reference,
        inverse: result.inverse, sensitivity: result.sensitivity, decisions: result.decisions, calibration: result.calibration,
        comparison: suite.comparison ?? null, investment: suite.investment ?? null },
      history: suite.history ?? [], samples: result.samples,
    };
  }

  function yaml(value, indent = 0) {
    const gap = " ".repeat(indent);
    const scalar = item => item === null || typeof item !== "object" || Object.keys(item).length === 0;
    if (scalar(value)) return gap + JSON.stringify(value);
    if (Array.isArray(value)) {
      return value.map(item => scalar(item) ? gap + "- " + JSON.stringify(item) : gap + "-\n" + yaml(item, indent + 2)).join("\n");
    }
    return Object.entries(value).map(([key, item]) => {
      const name = gap + JSON.stringify(key) + ":";
      return scalar(item) ? name + " " + JSON.stringify(item) : name + "\n" + yaml(item, indent + 2);
    }).join("\n");
  }

  function csv(result) {
    function cell(value) {
      const text = String(value ?? "");
      const safe = typeof value === "string" && (/^[\t\r\n]/.test(text) || /^\s*[=+@-]/.test(text)) ? "'" + text : text;
      return '"' + safe.replaceAll('"', '""') + '"';
    }
    const columns = ["作業ID", "工程", "成果物", "完了条件", "要求ID", "規模", "単位", "スキル",
      "依存作業", "担当者", "AI対象割合", "AI適合性", "少なめ人日", "標準人日", "多め人日", "平均人日", "P80人日", "残作業割合",
      "待ち標準暦日", "根拠分類", "仮定ID"];
    const rows = [...result.wbs, ...result.completed].map(task => [task.id, task.name, task.deliverable, task.acceptance,
      task.requirements.join(" "), task.size.value, task.size.unit, task.skill, task.dependencies.join(" "), task.person,
      task.aiShare, task.suitability, task.effort.low, task.effort.base, task.effort.high, task.simulated?.mean, task.simulated?.p80,
      task.remaining, task.wait?.base ?? 0, task.basis.kind, task.assumptions.join(" ")]);
    return "\ufeff" + [columns, ...rows].map(values => values.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  function interviewNotes(interview) {
    if (typeof interview?.model !== "string" || typeof interview.version !== "string") return [];
    const proposals = Array.isArray(interview.proposals) ? interview.proposals : [];
    const exchange = Array.isArray(interview.exchange) ? interview.exchange : [];
    const literal = value => String(value ?? "").replace(/[\[\]`]/g, "\\$&");
    return ["", "### AIの分解案と確認回答", "", `モデル ${md(literal(interview.model))} / ${md(literal(interview.version))}`, "",
      ...(proposals.length ? [table(["AIの分解案", "課題文の引用"], proposals.map(item => [item?.label, item?.quote].map(literal)))] : []),
      ...(exchange.length ? [table(["確認質問", "回答", "見積への影響"], exchange.map(item => [item?.question, item?.answer, item?.reason].map(literal)))] : []),
    ];
  }

  function markdown(result, suite) {
    const { scope, summary, settings, confidence, inverse, reference } = result;
    const cost = summary.costs;
    const forecast = result.representative;
    const benchmark = suite.comparison;
    const waits = result.wbs.filter(task => task.wait).map(task => [task.id, task.name,
      [task.wait.low, task.wait.base, task.wait.high].join(" / "), task.waitIncludesRisk ? "確認回答" : "台帳 E-020・試算条件",
      result.wbs.filter(other => other.dependencies.includes(task.id)).map(other => other.id).join("、")]);
    const output = [
      `# 見積根拠書 · ${md(scope.title)}`, "",
      md(scope.description), "",
      `モデル ${result.version} / シード ${settings.seed} / ${settings.trials.toLocaleString("ja-JP")} 試行`,
      `起算日 ${settings.start}、納期 ${settings.deadline}、工数予算 ${days(settings.effortBudget)}、人員 ${result.people.length} 名、根拠の強さ ${confidence.level}`,
      "",
      "## 対象範囲", "",
      ...scope.requirements.map(req => `- ${md(req.id)} ${md(req.label)}（${md(req.source.document)} / ${md(req.source.location)}）`),
      "", `対象外 · ${md(scope.outside.join("、"))}`, `技術的制約 · ${md(scope.constraints.join("、"))}`,
      `外部依存 · ${md(scope.external.map(item => item.label).join("、") || "なし")}`, `品質基準 · ${md(scope.acceptance)}`,
      ...interviewNotes(scope.intake?.interview),
      ...(scope.intake ? ["", "### 回答待ちの情報と仮置きした条件", "",
        ...scope.intake.assumptions.map(note => `- ${md(note)}`)] : []),
      ...(waits.length ? ["", "### 外部待ちと着手を止める工程", "",
        table(["ID", "回答待ち", "少なめ / 標準 / 多め（暦日）", "出典", "直接待つ工程ID"], waits)] : []),
      "", "## 工数・期間の予測", "",
      table(["指標", "平均", "最小", "最大", "標準偏差", "P10", "P50", "P80", "P90", "P95"],
        [["基準工数 人日", summary.original], ["従来条件・リスク込み 人日", summary.baseline], ["今回の消化工数 人日", summary.effort],
          ["試行終了までの暦日", summary.days], ["原価 円", summary.cost]].map(([label, distribution]) =>
          [label, ...["mean", "min", "max", "sd", "p10", "p50", "p80", "p90", "p95"].map(key => number(distribution[key]))])),
      `- 工数予算内で受入 ${percent(summary.acceptedInBudget)}、納期内で受入 ${percent(summary.onTime)}、両方達成 ${percent(summary.joint)}。`,
      `- 消化工数の予算超過率は ${percent(summary.inBudget == null ? null : 1 - summary.inBudget)}。受入までの工数P50 / P80 / P90は ${number(summary.acceptedEffort.p50)} / ${number(summary.acceptedEffort.p80)} / ${number(summary.acceptedEffort.p90)} 人日。`,
      `- 受入到達率 ${percent(summary.accepted)}。受入までのP50 / P80 / P90は ${number(summary.completion.p50)} / ${number(summary.completion.p80)} / ${number(summary.completion.p90)} 暦日。`,
      `- ${result.settings.budgetMode === "remaining" ? "残予算" : "総予算"}指定、残枠 ${days(result.headline.remainingBudget)}。既消化 ${days(result.headline.actualEffort)}、実績と予測残工数の合計 ${days(result.headline.expectedTotalEffort)}。`,
      `- 基準100人日・AI対象60%の検証で、平均倍率 ${number(inverse.multiplier, 3)}、逆数の期待値 ${number(inverse.inverse, 3)}、平均倍率を適用した工数 ${days(inverse.direct)}、期待工数 ${days(inverse.expected)}。`,
      `- 類推P50 ${days(reference.analogy?.p50)}、規模比例P50 ${days(reference.parametric?.p50)}。参照件数や適用範囲の差を含みます。`,
      "", "## 開発原価と価格", "",
      table(["費目", "平均 円"], [
        ["社内人件費", cost.labor], ["外注", cost.subcontract], ["外部固定費", cost.vendorFixed],
        ["モデル従量", cost.modelCost], ["サブスクリプション", cost.subscriptions], ["ローカル設備", cost.localEquipment],
        ["計算", cost.execution], ["電力", cost.electricity], ["サンドボックス", cost.sandbox], ["テスト環境", cost.testCost],
        ["うちレビュー・品質保証（重複集計なし）", cost.qualityCost], ["AI利用費", summary.aiCost.mean],
        ["社内開発原価", cost.internal], ["判断用リスク予備費", cost.reserve], ["顧客提出用見積（入力値）", cost.quote],
        ["販売価格（入力値）", cost.sale], ["販売価格と開発原価の差", cost.profit],
      ].map(([name, value]) => [name, number(value, 0)])),
      "## WBSと人員・エージェント構成", "",
      `代表試行 ${forecast.trial}、受入日 ${forecast.finishDate ?? "未受入"}、人員 ${result.people.length} 名。`,
      `エージェント枠 ${settings.ai ? settings.agents : 0}、モデル同時実行枠 ${settings.resources.model}、レビュー枠 ${settings.resources.review}。`,
      `代表試行の完了経路 ${forecast.criticalPath.join(" → ")}。`,
      table(["ID", "作業・成果物", "完了条件", "依存", "担当", "少なめ人日", "標準人日", "多め人日", "平均人日", "暦上の待ち", "根拠"],
        result.wbs.map(task => {
          const complexity = task.basis.complexity;
          const basis = [`${task.basis.kind} ${task.basis.estimateId}`, task.size.estimate?.basis,
            complexity && `${complexity.detail}（複雑さ ${complexity.low}・${complexity.base}・${complexity.high} 倍）`,
            task.assumptions.join(" ")].filter(Boolean).join(" / ");
          return [task.id, task.name + "／" + task.deliverable, task.acceptance, task.dependencies.join(", "),
            task.person, number(task.effort.low), number(task.effort.base), number(task.effort.high),
            number(task.simulated?.mean), number(task.wait?.base ?? 0), basis];
        })),
      table(["ID", "代表試行の開始（稼働日座標）", "終了", "レビュー待ち", "エージェント時間"],
        forecast.schedule.map(task => [task.id, number(task.start), number(task.end),
          number(task.phases.filter(phase => phase.name === "review").reduce((total, phase) => total + phase.queue, 0)),
          number(task.phases.filter(phase => phase.name === "agent").reduce((total, phase) => total + phase.duration, 0))])),
      "## 追加調査・リスク", "",
      `判断 · ${result.decisions.studies[0].decision}。完全情報の価値 ${yen(result.decisions.evpi)}。`,
      table(["仮定ID", "調査内容", "調査人日", "費用", "EVSI", "費用控除後"],
        result.decisions.studies.map(study => [study.id, study.label, study.effort, yen(study.cost), yen(study.evsi), yen(study.net)])),
      table(["項目", "根拠", "影響するWBS"],
        result.assumptions.entries.map(entry => [entry.id, entry.statement, result.assumptions.affected[entry.id]?.tasks.join(" ") ?? "見積条件"])),
      "## 類似案件", "",
      table(["ID", "案件・作業", "利用可能日", "記録人日", "出所"],
        (result.similar.rows.find(query => query.level === "project")?.results ?? []).map(item =>
          [item.id, item.text, item.availableAt, number(item.effort), item.synthetic ? "合成" : "登録実績"])),
    ];
    if (benchmark) {
      output.push("## 体制比較", "",
        `選択した目的での推奨案 · ${benchmark.rows.find(item => item.id === benchmark.best)?.label ?? "実行可能な候補なし"}。`,
        table(["体制", "平均消化人日", "開発原価 円", "受入P80暦日", "納期内受入"],
          benchmark.rows.map(item => [item.label, number(item.effort), number(item.cost, 0), number(item.days), percent(item.onTime)])));
    }
    if (suite.investment) {
      const item = suite.investment;
      output.push("## 共通基盤投資", "", item.basis,
        `初期費 ${yen(item.initial)}、年保守 ${yen(item.maintenance)}。年${item.annualProjects}件、${item.years}年、割引率 ${percent(item.discount)}。`,
        `割引後の回収案件数 ${item.breakEven ?? "評価期間内に未回収"}、NPV ${yen(item.npv)}。`,
        table(["仮定した節減額の比率", "正味現在価値"], (item.sensitivity ?? []).map(row => [percent(row.ratio), yen(row.npv)])), "");
    }
    output.push("## 見積変更履歴", "",
      table(["版", "日時", "変更理由", "平均消化人日", "消化P80人日"],
        (suite.history ?? []).map(entry => [entry.id, entry.savedAt, entry.reason, number(entry.effort), number(entry.p80)])));
    return output.join("\n") + "\n";
  }

  function encode(format, result, suite = {}) {
    if (format === "md") return markdown(result, suite);
    if (format === "csv") return csv(result);
    // Normalize undefined optional fields and preserve the same data in both formats.
    const report = JSON.stringify(compact(result, suite), null, format === "json" ? 2 : undefined);
    if (format === "json") return report + "\n";
    if (format === "yaml") return yaml(JSON.parse(report)) + "\n";
    throw new Error("出力形式は md / json / yaml / csv から指定してください。");
  }

  function versionEntry(result, variants, reason, now = new Date()) {
    if (!reason?.trim()) throw new Error("変更理由を入力してください。");
    const previous = variants.at(-1);
    const id = `v${variants.length + 1}`;
    return { id, parent: previous?.id ?? null, modelVersion: result.version, savedAt: now.toISOString(), reason: reason.trim(),
      project: result.scope.id, effort: result.summary.effort.mean, p80: result.summary.effort.p80,
      onTime: result.summary.onTime, cost: result.summary.cost.mean, config: { ...result.config, settings: result.settings },
      dependencies: result.assumptions.affected, wbs: result.wbs.map(task => ({ id: task.id, effort: task.effort, basis: task.basis })),
    };
  }

  const api = { encode, versionEntry, number, percent, yen, yaml };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortReport = api;
})();
