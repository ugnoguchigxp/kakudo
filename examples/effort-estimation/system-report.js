(function (legacy, input, recordsApi) {
  "use strict";

  const { STAGES, GROUPS, BASIS, isObject } = input;
  const fmt = (value, digits = 0) => Number.isFinite(value)
    ? value.toLocaleString("ja-JP", { maximumFractionDigits: digits }) : "—";
  const yen = value => Number.isFinite(value) ? fmt(value) + "円" : "—";
  const txt = value => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\\|[\]*#_]/g, "\\$&").replace(/[\r\n]+/g, " ");
  const tr = values => "| " + values.map(txt).join(" | ") + " |";
  const table = (head, rows) => rows.length ? [tr(head), tr(head.map(() => "---")), ...rows.map(tr), ""].join("\n") : "";

  function pairedImpact(paired) {
    if (!paired) return "—";
    const days = paired.acceptedPairs ? fmt(paired.meanDaysDelta, 2) + "暦日差" : "期間未確定";
    return "共通乱数" + paired.draws + "組の平均差額 " + yen(paired.meanCostDelta)
      + " ／ 両方受入の" + paired.acceptedPairs + "組で" + days;
  }

  function snapshot(bundle, result, { parent = null, reason = "初回見積もり", now = new Date() } = {}) {
    input.line(reason, "見積版の変更理由", 400);
    const savedAt = now.toISOString();
    const previous = parent?.config?.bundle?.project?.id === bundle.project.id ? parent : null;
    const ancestors = previous ? [...(previous.ancestors ?? []), versionSummary(previous)] : [];
    const id = bundle.project.id + "/" + (ancestors.length + 1) + "/" + savedAt;
    const report = { schemaVersion: 2, modelVersion: result.version, id, parent: previous?.id ?? null,
      savedAt, reason, ancestors, config: { bundle: structuredClone(bundle) }, result,
      submission: { scenarioId: result.scenarios[0].id, state: !bundle.project.source.selection && result.questions.every(q => q.selected) ? "answered" : "conditional" } };
    return { ...report, integrity: recordsApi.checksum(report) };
  }

  function versionSummary(report) {
    const { id, savedAt, reason, result } = report;
    const current = result.scenarios[0];
    return { id, savedAt, reason, cost: current.point.cost, hours: current.point.hours,
      accepted: current.point.accepted, modelVersion: report.modelVersion };
  }

  const strings = rows => Array.isArray(rows) && rows.every(value => typeof value === "string");
  const records = (rows, valid) => Array.isArray(rows) && rows.every(row => isObject(row) && valid(row));
  const numbers = (row, fields) => isObject(row) && fields.every(key => Number.isFinite(row[key]));
  const moneyRange = range => Array.isArray(range) && range.length === 2
    && range.every(value => Number.isFinite(value) && value >= 0) && range[0] <= range[1];
  const nullableNumber = value => value === null || Number.isFinite(value);
  const validTotals = row => numbers(row, ["cost", "hours", "inputTokens", "cachedTokens", "outputTokens", "equipmentHours",
    "laborCost", "aiCost", "equipmentCost", "externalCost"]);

  function snapshotCheck(condition) {
    if (!condition) throw new Error("保存版の見積結果が欠けているか、形式が一致しません。見積版のJSONを確認してください。");
  }

  function isSnapshot(data) {
    return isObject(data) && (Object.hasOwn(data, "result") || Object.hasOwn(data, "modelVersion")
      || Object.hasOwn(data.config ?? {}, "bundle"));
  }

  function validSummary(summary, budget) {
    const validStats = value => numbers(value, ["p10", "p50", "p90"]);
    return isObject(summary) && (summary.draws === 0 ? summary.acceptanceRate === null : Number.isFinite(summary.acceptanceRate))
      && ["cost", "hours", "inputTokens", "outputTokens", "equipmentHours"].every(key => validStats(summary[key]))
      && (summary.duration === null || validStats(summary.duration))
      && [summary.acceptanceP50, summary.acceptanceP80, summary.reserve].every(nullableNumber)
      && (budget == null || summary.draws === 0 || summary.incompleteCost ? summary.budgetProbability === null : Number.isFinite(summary.budgetProbability));
  }

  function validQuestion(row, question, selected) {
    return !!question && row.selected === (selected ?? null) && row.defaultOption === question.defaultOption
      && records(row.options, option => typeof option.label === "string")
      && row.options.length === question.options.length && row.options.every((option, index) => option.id === question.options[index].id)
      && records(row.changes, change => strings(change.also) && Number.isFinite(change.cost))
      && records(row.stops, stop => typeof stop.label === "string");
  }

  function validScenario(row, budget) {
    const { point, summary, neutral, projected, ends, uncertain, tests, stages, costBounds } = row;
    const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
    return typeof row.id === "string" && isObject(row.answers) && typeof row.label === "string"
      && validTotals(point) && validTotals(point.spent) && numbers(point, ["days", "workDays"])
      && typeof point.accepted === "boolean" && (point.finish === null && point.scheduleFeasible === false || validDate(point.finish))
      && records(point.blocked, item => typeof item.reason === "string" && (item.reasons === undefined || strings(item.reasons)))
      && records(point.schedule?.trace, item => typeof item.id === "string" && numbers(item, ["start", "end"]))
      && strings(point.schedule.criticalPath)
      && records(point.taskRows, task => validTotals(task) && strings(task.requirements) && strings(task.dependencies)
        && records(task.entries, entry => numbers(entry, ["count", "quantityPerUnit", "coefficient", "quantity", "cost"])))
      && records(point.corrections, item => strings(item.conditions) && strings(item.groups) && numbers(item, ["coefficient", "costDelta"]))
      && validSummary(summary, budget) && validSummary(neutral, budget)
      && isObject(row.ablations) && Object.values(row.ablations).every(value => validSummary(value, budget))
      && strings(uncertain) && records(ends, end => numbers(end, ["cost", "hours", "days"]) && typeof end.accepted === "boolean")
      && (costBounds === undefined || moneyRange(costBounds))
      && (projected === null || numbers(projected, ["cost", "days", "workDays"])
        && (projected.relaxedWindows === undefined || strings(projected.relaxedWindows)))
      && records(stages, validTotals)
      && records(tests, test => numbers(test, ["cases", "executions", "setupHours", "executionHours", "recoveryHours", "equipmentHours"])
        && (test.mandatory == null || records(test.mandatory, item => typeof item.label === "string" && typeof item.expected === "string"))
        && (!test.coverage || isObject(test.coverage.verification)));
  }

  function readSnapshot(report) {
    const { schemaVersion, config, result, modelVersion, id, parent, savedAt, reason, ancestors } = report ?? {};
    snapshotCheck(schemaVersion === 2 && isObject(config?.bundle) && isObject(result)
      && typeof modelVersion === "string" && modelVersion === result.version && typeof id === "string"
      && records(ancestors, row => typeof row.id === "string" && typeof row.reason === "string" && typeof row.savedAt === "string"));
    input.timestamp(savedAt, "見積版の保存日時");
    input.line(reason, "見積版の変更理由", 400);
    const { bundle, questions, inputs } = input.prepare(config.bundle);
    snapshotCheck(id === bundle.project.id + "/" + (ancestors.length + 1) + "/" + savedAt
      && parent === (ancestors.at(-1)?.id ?? null) && moneyRange(result.comparedCosts)
      && isObject(result.quotes) && records(result.references, row => typeof row.id === "string")
      && records(result.questions, row => validQuestion(row, questions.get(row.id), bundle.answers?.[row.id]))
      && result.questions.length === questions.size && new Set(result.questions.map(row => row.id)).size === questions.size
      && records(result.scenarios, row => validScenario(row, row.point && "remainingBudget" in row.point ? row.point.remainingBudget : bundle.settings.budget))
      && result.scenarios.length > 0 && result.scenarios.length <= input.MAX_SCENARIOS);
    for (const scenario of result.scenarios) {
      input.validateAnswers(scenario.answers, questions, "保存版の前提");
      snapshotCheck(Object.keys(scenario.answers).length === questions.size
        && Object.entries(bundle.answers ?? {}).every(([key, answer]) => scenario.answers[key] === answer));
      input.rangesForOptions(inputs, input.optionsForAnswers(questions.values(), scenario.answers), bundle.project.asOf);
    }
    return recordsApi.verify(report);
  }

  function unpack(data) {
    if (data?.schemaVersion !== 2) throw new Error("第2版の見積入力または保存版のJSONを指定してください。");
    return isSnapshot(data) ? readSnapshot(data).config.bundle : data;
  }

  function assumptions(bundle, scenario) {
    const originals = (bundle.inputs ?? []).map(row => [row.id, row]);
    const options = input.optionsForAnswers(bundle.questions ?? [], scenario.answers);
    return [...input.rangesForOptions(originals, options, bundle.project.asOf).values()];
  }

  function comparisonLabel(result) {
    return result.scenarios.some(row => row.costBounds) ? "比較した条件と仮定の上下限から求めた原価の幅" : "比較した試算の幅";
  }

  const blockerReasons = point => [...new Set([...point.blocked.flatMap(row => row.reasons ?? [row.reason]), ...(point.testPlan?.issues ?? [])])];

  function excerptLabel({ startLine, endLine }) {
    return "原文" + startLine + (startLine === endLine ? "" : "〜" + endLine) + "行";
  }

  function statusLines(scenario, bundle) {
    const { point, assessment } = scenario, { settings } = bundle;
    const notes = [];
    if (settings.budget != null) {
      const extra = point.budgetDelta ?? (point.totalCost === undefined ? settings.budget - point.cost : null);
      notes.push((settings.budgetMode === "remaining" ? "残予算 " : "総予算 ") + yen(settings.budget) + "　" +
        (extra == null ? "既消化の金額が未確認" : assessment?.unpriced && extra >= 0 ? "未算定分があるため判定保留" : extra < 0 ? yen(-extra) + "超過" : "余裕 " + yen(extra)));
    } else notes.push("予算未設定");
    if (settings.deadline) {
      const diff = point.deadlineDelta;
      const status = diff == null ? "日程未成立" : diff < 0 ? -diff + "日遅れ" : point.onTime === false ? "期限内の到達未確認" : "余裕 " + diff + "日";
      notes.push("納期 " + settings.deadline + (point.finish ? " ／ 完了見込み " + point.finish : "") + "　" + status);
    } else notes.push("納期未設定");
    const selection = bundle.project.source.selection;
    if (selection) {
      const selected = selection.spans.reduce((n, span) => n + span.end - span.start, 0);
      notes.push("抽出範囲の概算です。原文" + fmt(selection.originalLength) + "文字から" + fmt(selected)
        + "文字を採用。除外した" + fmt(selection.originalLength - selected) + "文字は見積もりに含みません。");
    }
    if (bundle.intake?.usageIssue) notes.push("AI費は作業別の基準量と使用量補正で計算しました。用途別の比較は保留中です。" + bundle.intake.usageIssue);
    if (bundle.progress) notes.push("既消化 " + yen(point.actualCost) + " ／ 残作業 " + yen(point.cost) + " ／ 完了時原価 " + yen(point.totalCost));
    if (point.unbookedEquipmentHours > 1e-6) notes.push("未実施の設備占有 " + fmt(point.unbookedEquipmentHours, 2) + "時間");
    if (point.qualityProbability != null) {
      const record = bundle.qualityEvidence;
      notes.push("同じ受入条件での過去の合格率 " + fmt(point.qualityProbability * 100, 1) + "%（"
        + record.passed + "／" + record.observed + "件）　" + record.source + " ／ " + record.comparability);
    }
    if (point.inspection?.status === "failed") notes.push("検収不合格。再試験の反映を確認してください");
    if (settings.cap != null) notes.push("契約上限 " + yen(settings.cap) + " ／ 提示価格との差 " + yen(assessment?.quote.capDelta));
    const quote = assessment?.quote;
    if (quote?.price != null) notes.push("提示価格 " + yen(quote.price) + " ／ 税 " + yen(quote.tax) + " ／ 税込 " + yen(quote.rounded)
      + (quote.adjustment == null ? "" : "（円単位の四捨五入による調整 " + fmt(quote.adjustment, 6) + "円）"));
    if (quote?.reserve != null) notes.push("見積担当者が指定した予備費 " + yen(quote.reserve));
    for (const row of bundle.reconciliation ?? []) if (row.status === "review") notes.push("要再確認　" + row.field);
    return [...notes, ...(assessment?.issues ?? [])];
  }

  function budgetLines(scenario, settings) {
    const { summary, uncertain, costBounds } = scenario;
    const when = uncertain.length ? "（上下限だけの仮定は代表値に固定）" : "";
    const interval = yen(summary.cost.p10) + "〜" + yen(summary.cost.p90);
    const noDraws = summary.draws === 0;
    const rate = p => fmt(p * 100, 1) + "%";
    return [
      ...(noDraws ? ["代表値1件を評価。確率分布の指定がないため抽選なし。確率・分位点・予備費は算出しません。"] : [
      ...(summary.draws ? ["抽選 " + fmt(summary.draws) + "回。受入到達は試験計画の実行見込みで、検収結果は含みません。"] : []),
      "消化費用 P50 " + yen(summary.cost.p50) + " ／ 中央80% " + interval + when,
      "受入到達率 " + fmt(summary.acceptanceRate * 100, 1) + "%" + when,
      "受入費用 P80 " + (summary.incompleteCost ? "算出不能（原価に未算定分あり）" : summary.acceptanceP80 === null ? "算出不能（受入に達する試行が80%未満）" : yen(summary.acceptanceP80))
        + (summary.reserve === null ? "" : " ／ 予備費 " + yen(summary.reserve)) + when,
      ...(summary.budgetProbability == null ? [] : ["予算 " + yen(settings.budget) + " 内の受入率 " + rate(summary.budgetProbability) + when]),
      ...(summary.onTimeProbability == null ? [] : ["納期内 " + rate(summary.onTimeProbability)
        + (summary.jointProbability == null ? "" : " ／ 予算と納期の同時達成 " + rate(summary.jointProbability)) + when]),
      ]),
      ...(costBounds ? [
        (summary.draws ? "分布を代表値に固定した条件付きの原価幅 " : "原価の上下限 ") + costBounds.map(yen).join("〜") + "（確率分布を持つ仮定は代表値。仮定を共有すると幅が広めに出る場合があります）",
        ...scenario.ends.filter(row => row.accepted !== scenario.point.accepted || Math.abs(row.days - scenario.point.days) >= .005)
          .map(row => "上下限だけの仮定をすべて" + (row.kind === "low" ? "下限" : "上限") + "に置いた場合　"
            + (row.accepted ? fmt(row.days, 2) + "暦日" : "受入に到達せず")),
      ] : scenario.ends.map(row => (row.kind === "low" ? "下限" : "上限") + "の仮定を適用した代表試算 " + yen(row.cost))),
    ];
  }

  function mixtureLines(mixture) {
    if (!mixture) return [];
    if (mixture.reason === "unpriced") return ["観測頻度がある回答に影響未算定の条件が含まれるため、回答を統合した確率は算出できません。"];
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

  function tokenLines(point) {
    const ai = point.ai;
    if (!ai) return [];
    const price = amount => fmt(amount, 3) + "円";
    const lines = [
      "## 開発AIの使用量比較", "",
      "採用方式 " + ai.label + " ／ 入出力計 " + fmt(point.inputTokens + point.outputTokens) + "トークン ／ AI利用費 " + price(point.aiCost),
      "人時・日程・無人時間は固定。現行比は現行の入出力に対する仮定で、補正済み明細は固定。キャッシュは入力の内数。",
      table(["方式", "入力", "うち読出し", "出力", "入出力計", "AI利用費", "開発原価", "予算差"],
        ai.options.map(o => [o.label, fmt(o.inputTokens), fmt(o.cachedTokens), fmt(o.outputTokens), fmt(o.totalTokens),
          price(o.aiCost), price(o.cost), o.budgetDelta == null ? "—" : price(o.budgetDelta)])),
    ];
    if (ai.rows.length) lines.push("### 用途別の積み上げ案", "",
      table(["作業", "用途", "計上", "件数 × 実行 × 呼出", "残り呼出数", "入力／出力（1回）", "AI利用費", "根拠"],
        ai.rows.map(r => [r.taskLabel, input.tokens.purposes[r.purpose] + r.label,
          input.tokens.statuses[r.status] + (r.includedIn ? " " + r.includedIn : ""),
          r.calls == null ? "—" : [r.count, r.runs, r.callsPerRun].join(" × "), fmt(r.calls, 2),
          r.calls == null ? "—" : [r.inputPerCall, r.outputPerCall].join("／"), r.calls == null ? "—" : price(r.aiCost), r.source])));
    if (ai.changes.length) lines.push(table(["採用案の作業", "現行からのAI費増減"], ai.changes.map(t => [t.label, price(t.delta)])));
    return lines;
  }

  function resourceFormula(entry) {
    const count = entry.usageId ? fmt(entry.count, 2) + "回 × " :
      entry.countRef || entry.count !== 1 ? fmt(entry.count, 2) + "件 × " : "";
    const usage = entry.tokenMultiplier == null ? "" : " × " + fmt(entry.tokenMultiplier, 4) + "（使用量）";
    const coefficient = entry.coefficient === 1 ? "" : " × " + fmt(entry.coefficient, 4);
    const remaining = entry.remaining == null || entry.remaining === 1 ? "" : " × 残量" + fmt(entry.remaining, 4);
    const before = count + fmt(entry.quantityPerUnit, 2) + " " + entry.unit + usage + coefficient + remaining;
    return count || usage || coefficient || remaining ? before + " = " + fmt(entry.quantity, 2) + " " + entry.unit : before;
  }

  function tokenPricing(pricing, ranges, ai) {
    return pricing.models.filter(model => model.tokenMultiplier != null).map(model => {
      const range = ranges.find(row => row.id === model.tokenMultiplier);
      const baseline = range ? "使用量は基準の" + fmt(range.base, 4) + "倍"
        + (range.low === range.high ? "" : "（" + fmt(range.low, 4) + "〜" + fmt(range.high, 4) + "倍）") + "。 " : "";
      const usage = ai?.mode === "detail" ? "用途別の明細は呼び出し数から計算。未設定の作業は現行方式。 "
        : ai?.mode === "base" ? "共通補正前の使用量で計算。 "
        : ai?.mode === "scale" ? "現行の" + baseline + "今回の仮定は現行比" + ai.factor + "倍。補正済み明細は固定。 "
        : baseline;
      return model.label + "　" + usage + "100万トークンあたり入力" + fmt(model.inputRate, 2)
        + "円、キャッシュ入力" + fmt(model.cachedRate, 2) + "円、出力" + fmt(model.outputRate, 2) + "円。"
        + (model.threshold ? "書込み " + fmt(model.writeRate, 2) + "円、長期書込み " + fmt(model.writeLongRate, 2)
          + "円。1回の入力が" + fmt(model.threshold) + "を超える場合は順に"
          + ["inputRate", "cachedRate", "outputRate", "writeRate", "writeLongRate"].map(k => fmt(model.longContext[k], 2) + "円").join("、") + "。" : "");
    });
  }

  function evaluationLine(bundle) {
    const row = bundle.evaluation;
    if (!row) return "初回提示額の精度は未評価です。照合済み実績の集計がありません。";
    const scope = "初回提示額の評価　" + row.cohort + " ／ " + row.through + "まで　" + row.count + "件、欠測" + row.missing + "件";
    const ai = row.tokenComparison;
    const decision = { unevaluated: "未評価", retain: "現行を維持", candidate: "採用候補" };
    const usage = ai ? "。全案件群のAI使用量は4方式で比較できた案件が" + ai.pairedCount + "件。用途別の積み上げは" +
      decision[ai.decision] + (ai.median == null ? "" : "。実績の現行比は中央値" + fmt(ai.median, 2) + "倍、10倍以上が" + ai.atLeastTen + "件") : "";
    return scope + (!row.count ? "　原価実績がないため未評価" : " ／ 平均絶対誤差 " + yen(row.mae)
      + " ／ 加重絶対誤差率 " + (row.wape == null ? "算出不能" : fmt(100 * row.wape, 1) + "%")
      + " ／ 過小見積 " + row.underestimates + "件、重大な超過 " + row.majorOverruns + "件") + usage;
  }

  function markdown(report) {
    const { result, modelVersion, config: { bundle } } = report;
    const { project, settings, pricing } = bundle;
    const { point, projected, stages, tests } = result.scenarios[0];
    const ranges = assumptions(bundle, result.scenarios[0]);
    const versions = [...report.ancestors, versionSummary(report)];
    const text = [
      "# 開発見積もり　" + txt(project.title), "",
      (project.synthetic ? "合成データでの検算" : "条件付き概算") + "　" + txt(report.reason), "",
      txt(project.scope), "",
      ...(project.outside ? ["対象外　" + txt(project.outside), ""] : []),
      "見積基準日時 " + project.asOf + " ／ 計算版 " + modelVersion + " ／ シード " + settings.seed + " ／ 設定試行数 " + fmt(settings.trials),
      ...(report.ancestors.length ? ["親版からの代表原価の増減 " + yen(point.cost - report.ancestors.at(-1).cost)] : []),
      "見積版 " + txt(report.id) + " ／ 対象案 " + txt(result.scenarios[0].label) + " ／ " + txt(result.scenarios[0].id),
      ...statusLines(result.scenarios[0], bundle).map(txt), txt(evaluationLine(bundle)),
      ...(modelVersion !== input.VERSION ? ["旧計算版。保存時に未収集の試験計画・進捗・原価差などは照合不可。"] : []),
      "着手日 " + settings.start + " ／ 単価 " + txt(pricing.source) + "（" + pricing.date + "）",
      ...tokenPricing(pricing, ranges, point.ai).map(txt),
      "",
      "## 開発全体", "",
      (bundle.progress ? "残作業の原価 **" : "代表の開発総額 **") + yen(point.cost) + "**　人の工数 " + fmt(point.hours, 2) + "人時",
      "AIの入力 " + fmt(point.inputTokens) + "トークン（キャッシュ " + fmt(point.cachedTokens)
        + "） ／ 出力 " + fmt(point.outputTokens) + "トークン ／ AI利用費 " + yen(point.aiCost),
      "人件費 " + yen(point.laborCost) + " ／ 設備利用費 " + yen(point.equipmentCost) + " ／ 外部費 " + yen(point.externalCost),
      point.accepted ? "受入 " + point.finish + "（" + fmt(point.days, 2) + "暦日・" + fmt(point.workDays, 2) + "稼働日）"
        : "受入を止める条件 " + txt(blockerReasons(point).join("、")),
      ...(projected ? ["制約の解消を仮定した全体概算 " + yen(projected.cost) + " ／ "
        + fmt(projected.days, 2) + "暦日 ／ 条件解消の費用は入力された作業・待ちの範囲で反映"] : []),
      ...(projected?.relaxedWindows?.length ? ["予約枠の確保を仮定　" + txt(projected.relaxedWindows.join(" ／ "))] : []),
      ...budgetLines(result.scenarios[0], settings), ...mixtureLines(result.mixture).map(txt), "",
      ...(result.scenarios[0].assessment?.assumptions ?? []).map(txt),
      "検収実績 " + ({ pending: "未検収", passed: "合格", failed: "不合格", passedAfterRetry: "再試験後合格" }[point.inspection?.status] ?? "未収集"),
      ...tokenLines(point),
      "## 条件別の開発総額", "",
      ...(result.search ? ["評価 " + result.search.evaluated + "案 ／ 画面表示 " + result.search.display.length + "案 ／ 成立 "
        + (result.search.feasible ?? "不明") + "　" + (result.search.reason ?? "")] : []),
      comparisonLabel(result) + " " + result.comparedCosts.map(yen).join("〜")
        + (result.exhaustive ? "" : "（比較した組み合わせのみ）"), "",
      ...(result.questions.some(question => question.unpriced)
        ? ["金額・日程への影響が未算定の条件は「確認事項」に記載。", ""] : []),
      table(["回答の組み合わせ", "人時", "AI入力", "AI出力", "開発総額", "受入費用 P80", "暦日"],
        result.scenarios.map(row => [row.label, fmt(row.point.hours, 2), fmt(row.point.inputTokens), fmt(row.point.outputTokens),
          yen(row.point.cost), yen(row.summary.acceptanceP80), row.point.accepted ? fmt(row.point.days, 2) : "未受入"])),
      "## 確認事項", "",
      table(["問い", "回答者", "影響", "基準／確定", "回答による全体差額"], result.questions.map(question => [
        question.label, question.owner, question.impact,
        question.options.find(option => option.id === result.scenarios[0].answers[question.id])?.label ?? "",
        question.unpriced ? "影響未算定" : question.changes.map(change => (question.options.find(option => option.id === change.option)?.label ?? "")
          + " " + yen(change.cost) + (change.also.length ? "（他の回答も変更）" : "")).join(" ／ "),
      ])),
      "## 工程別の内訳", "",
      table(["工程", "人時", "入力", "出力", "AI利用費", "占有時間", "原価"], stages.map(row =>
        [row.label, fmt(row.hours, 2), fmt(row.inputTokens), fmt(row.outputTokens), yen(row.aiCost), fmt(row.equipmentHours, 2), yen(row.cost)])),
      "## 条件と係数", "",
      table(["条件", "作業", "対象量", "基準量 → 補正後", "係数／版", "差額", "根拠"],
        point.corrections.map(row => [row.conditions.map(id => (bundle.conditions ?? []).find(item => item.id === id)?.label ?? id).join("・"),
          row.taskLabel + "／" + row.label, row.unit, fmt(row.base, 2) + " → " + fmt(row.quantity, 2),
          fmt(row.coefficient, 4) + "倍／" + row.version, yen(row.costDelta), row.reason])),
      "## テストの網羅性と実施難易度", "",
      table(["試験群", "環境", "固有／のべケース", "配賦後の準備・実行・復旧（人時）", "1ケースの実働人時", "設備占有", "網羅性"],
        tests.map(test => [test.label, pricing.environments.find(item => item.id === test.environment)?.label ?? test.environment,
          fmt(test.cases) + "／" + fmt(test.executions), [test.allocatedSetupHours ?? test.setupHours, test.executionHours, test.recoveryHours].map(n => fmt(n, 2)).join("／"),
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
      ...(project.source.selection ? ["採用範囲　" + txt(project.source.name) + "　"
        + project.source.selection.spans.map(excerptLabel).join("、"), ""] : []),
      table(["原文", "行", "条件", "反映先", "以前の値", "反映状況"], (bundle.constraints ?? []).map(row =>
        [row.quote, row.citation?.startLine, row.kind, row.destinations?.join("、"), row.before?.join("、"),
          row.status === "applied" ? JSON.stringify(row.normalized) + " " + row.unit : row.reason])),
      table(["確認範囲", "区分", "理由"], (bundle.scopeReview ?? []).map(r => [r.topic, r.status, r.reason])),
      ...(result.scenarios[0].sensitivityInputs > 80 ? ["感度は対象" + result.scenarios[0].sensitivityInputs + "件のうち先頭80件を評価。"] : []),
      table(["仮定", "他を代表値に固定した上下限の差額", "暦日差", "他の仮定を抽選した場合", "影響する作業"], (result.scenarios[0].sensitivity ?? []).map(r =>
        [r.label, yen(r.costDelta), fmt(r.daysDelta, 2), pairedImpact(r.paired), r.tasks.join("、")])),
      "対応する要求が複数ある作業の原価は各要求に共通です。工程別の合計では一度だけ計上します。",
      table(["要求ID", "作業ID", "試験群ID", "関連原価", "うち共通原価"], (result.scenarios[0].assessment?.traceability ?? []).map(r =>
        [r.requirement, r.tasks.join("・"), r.tests.join("・"), yen(r.linkedCost), yen(r.sharedCost)])),
      table(["要求", "受入条件", "根拠", "原文"], bundle.requirements.map(req => {
        const quote = result.quotes[req.id];
        return [req.label, req.acceptance, BASIS[req.basis], quote ? quote.name + " " + quote.startLine + "行　" + quote.quote : ""];
      })),
      table(["ID", "適用した仮定", "下限・代表・上限", "単位", "根拠"], ranges.map(row =>
        [row.id, row.label, [row.low, row.base, row.high].map(x => fmt(x, 4)).join("／"), row.unit, BASIS[row.basis] + "　" + row.source])),
      table(["ID", "派生する数量", "演算", "入力ID"], (bundle.derived ?? []).map(row =>
        [row.id, row.label, ({ add: "加算", subtract: "減算", multiply: "乗算", divide: "除算" })[row.op], row.inputs.join("・")])),
      ...(result.references.length ? ["## 類似実績", "",
        table(["実績", "利用可能日時", "比較の根拠", "規模換算後の人時／費用"], result.references.map(row =>
          [row.id, row.availableAt, row.reason + "　" + row.source, fmt(row.hours * row.scale, 2) + "／" + yen(row.cost * row.scale)]))] : []),
      "## 見積版", "",
      table(["保存日時", "理由", "人時", "開発総額"], versions.map(row => [row.savedAt, row.reason, fmt(row.hours, 2), yen(row.cost)])),
    ];
    if (bundle.intake?.usage) text.push((project.source.selection ? "抽出と分解" : "RFPの分解") + "に使用したAIのトークン　入力 " + fmt(bundle.intake.usage.input)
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
    head.push("見積版", "対象案ID", "対象案", "開発総額", "AI無人実行時間", "明細");
    rows.forEach((row, i) => row.push(report.id, current.id, current.label, current.point.cost,
      current.point.taskRows[i].agentHours, JSON.stringify(current.point.taskRows[i].entries)));
    if (current.point.ai) {
      const ai = current.point.ai;
      head.push("AI計算方式", "AI用途別の比較明細", "AI単価", "AI未確認");
      rows.forEach((row, i) => {
        const task = current.point.taskRows[i];
        row.push(ai.label, JSON.stringify(ai.rows.filter(r => r.task === task.id)),
          JSON.stringify(report.config.bundle.pricing.models), [...ai.unknown, ...ai.gaps].join(" ／ "));
      });
    }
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

  const api = { excerptLabel, pairedImpact, evaluationLine, rebase: recordsApi.rebase, statusLines, snapshot, versionSummary, isSnapshot, readSnapshot, unpack, encode, fmt, yen, budgetLines, mixtureLines,
    assumptions, blockerReasons, comparisonLabel, resourceFormula, tokenPricing };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoSystemReport = api;
})(...(typeof module === "object" && module.exports
  ? [require("./report.js"), require("../../src/kakudo/js/effort/system-input.js"), require("../../src/kakudo/js/effort/system-record.js")]
  : [globalThis.EffortReport, globalThis.Kakudo.effort.systemInput, globalThis.Kakudo.effort.systemRecord]));
