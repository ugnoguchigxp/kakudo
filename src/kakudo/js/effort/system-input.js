(function (model, fermi, scheduling, tokens) {
  "use strict";

  const { requireValue: check, bounded, integer, range, dependencyOrder } = model;
  const VERSION = "system-estimate-2.3.0";
  const STAGES = Object.freeze({
    business: "業務要件", design: "設計", build: "実装・レビュー", environment: "環境準備",
    test: "テスト", delivery: "導入・受入",
  });
  const GROUPS = Object.freeze({
    business: "業務要件・意思決定", legacy: "既存システム・データ", integration: "外部連携・ミドルウェア",
    environment: "インフラ・開発環境", quality: "品質・非機能・運用", team: "体制・引継ぎ",
    ai: "AIの利用条件", reuse: "再利用・自動化", other: "案件固有の条件",
  });
  const UNITS = Object.freeze({
    human: "人時", input: "トークン", cached: "トークン", write: "トークン", writeLong: "トークン", output: "トークン",
    equipment: "時間", agent: "時間", fee: "円",
  });
  const BASIS = Object.freeze({
    stated: "RFPに明記", confirmed: "回答で確定", actual: "現場実測", analog: "類似実績", provisional: "暫定の仮定",
  });
  const MAX_SOURCE = 100000;
  const MAX_RFP = 16000;
  const MAX_SCENARIOS = 128;
  const point = value => ({ low: value, base: value, high: value });
  const isObject = value => value && typeof value === "object" && !Array.isArray(value);
  const unit = value => value === "倍" ? "1" : value;
  const owns = (values, key) => typeof key === "string" && Object.hasOwn(values, key);

  function line(value, label, max = 240) {
    check(typeof value === "string" && value.trim() && value.length <= max, label + "を確認してください。");
    return value;
  }

  function id(value, label) {
    check(typeof value === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(value), label + "のIDを確認してください。");
    return value;
  }

  function list(value, label, max, min = 0) {
    check(Array.isArray(value) && value.length >= min && value.length <= max, label + "の件数を確認してください。");
    return value;
  }

  function keyed(values, label) {
    const result = new Map(values.map(value => {
      check(isObject(value), label + "の形式を確認してください。");
      return [id(value.id, label), value];
    }));
    check(result.size === values.length, label + "のIDが重複しています。");
    return result;
  }

  function distinct(values, label) {
    check(new Set(values).size === values.length, label + "が重複しています。");
    return values;
  }

  function refs(values, keys, label, min = 0) {
    for (const key of distinct(list(values, label, 1000, min), label)) {
      check(keys.has(key), label + "の参照先 " + key + " が見つかりません。");
    }
  }

  function timestamp(value, label) {
    check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)),
      label + "を日時とタイムゾーンで指定してください。");
    check(new Date(value).toISOString() === value, label + "はUTCのISO日時で指定してください。");
    return value;
  }

  function validateEvidence(value, label, asOf) {
    check(owns(BASIS, value.basis), label + "の根拠区分を確認してください。");
    line(value.source, label + "の根拠", 800);
    if (["actual", "analog"].includes(value.basis)) {
      check(timestamp(value.availableAt, label + "の実績利用可能日時") <= asOf,
        label + "の根拠は見積基準日時より後です。");
    }
  }

  function readRange(value, label, asOf) {
    range(value, label, 0, 1e12);
    const kind = value.kind ?? (value.low === value.high ? "fixed" : "bounds");
    check(["fixed", "bounds", "triangular", "empirical"].includes(kind), label + "の分布を確認してください。");
    check(kind !== "fixed" || value.low === value.high, label + "の固定値を確認してください。");
    validateEvidence(value, label, asOf);
    if (value.integer) for (const n of [value.low, value.base, value.high]) integer(n, 0, 1e12, label);
    if (kind === "empirical") {
      const observed = list(value.observations, label + "の観測", 1000, 2);
      check(["actual", "analog"].includes(value.basis), label + "の観測の根拠を確認してください。");
      for (const n of observed) (value.integer ? integer : bounded)(n, value.low, value.high, label);
    }
    return { ...value, kind };
  }

  function optionsForAnswers(questions, answers) {
    return Array.from(questions, question => [question, question.options.find(option => option.id === answers[question.id])]);
  }

  function rangesForOptions(ranges, options, asOf) {
    const inputs = new Map(ranges);
    const changed = new Set();
    for (const [, option] of options) {
      for (const [key, patch] of Object.entries(option.values ?? {})) {
        check(!changed.has(key), "同じ仮定 " + key + " を複数の回答が変えています。条件をまとめて指定してください。");
        changed.add(key);
        const original = inputs.get(key);
        inputs.set(key, readRange({ ...original, ...patch, integer: original.integer }, original.label, asOf));
      }
    }
    return inputs;
  }

  function validateAnswers(answers, questions, label) {
    check(isObject(answers), label + "の形式を確認してください。");
    for (const [key, option] of Object.entries(answers)) {
      check(questions.get(key)?.options.some(item => item.id === option), label + "の回答 " + key + " を確認してください。");
    }
  }

  function reference(value, expected, inputs, label) {
    if (typeof value === "number") return bounded(value, 0, 1e12, label);
    const item = inputs.get(value);
    check(item && fermi.sameUnit(unit(item.unit), expected), label + "には単位「" + expected + "」の入力が必要です。");
    return value;
  }

  function boundFor(value, inputs) {
    return typeof value === "number" ? point(value) : inputs.get(value);
  }

  function wholeNumber(value, inputs, label) {
    const bounds = boundFor(reference(value, "1", inputs, label), inputs);
    check(bounds.integer || bounds.low === bounds.high && Number.isInteger(bounds.base), label + "は整数の入力を使ってください。");
    return bounds;
  }

  function compiledFormula(item, operands) {
    const label = item.label.slice(0, 80);
    const assumptions = operands.map((input, i) => ({
      id: "value_" + i, label: input.label.slice(0, 80), unit: unit(input.unit), kind: "given",
      note: "案件の入力値", low: input.low, base: input.base, high: input.high,
    }));
    const method = { name: label, description: "案件のフェルミ分解", assumptions, steps: [{
      id: "result", label, unit: unit(item.unit), op: item.op, inputs: assumptions.map(input => input.id),
    }] };
    return fermi.compile({ scope: label, unit: unit(item.unit), methods: [method], checks: [] }).methods[0];
  }

  function formulas(raw, bounds) {
    const parts = [];
    for (const item of keyed(raw, "派生量").values()) {
      check(!bounds.has(item.id), "入力と派生量のIDが重複しています。");
      line(item.label, "派生量 " + item.id + " の名前");
      const operands = list(item.inputs, "式の入力", fermi.limits.inputs, 2).map(key => {
        check(bounds.has(key), "式の入力 " + key + " は先に定義してください。");
        return bounds.get(key);
      });
      const compiled = compiledFormula(item, operands);
      const [low, high] = compiled.index.get(compiled.resultId).range;
      const base = fermi.compute(compiled.method, operands.map(input => input.base)).get(compiled.resultId);
      const whole = ["add", "subtract", "multiply"].includes(item.op) && operands.every(input => input.integer);
      check(low >= 0, "派生量「" + item.label + "」が負になる範囲を確認してください。");
      bounds.set(item.id, { ...item, low, base, high, integer: whole });
      parts.push({ id: item.id, inputs: item.inputs, compiled: compiled.method });
    }
    return parts;
  }

  function readQuestions(bundle, inputs, bounds, tasks) {
    const questions = keyed(list(bundle.questions ?? [], "確認質問", 18), "確認質問");
    for (const question of questions.values()) {
      const options = keyed(list(question.options, "回答候補", 6, 2), "回答候補");
      check(options.has(question.defaultOption), "基準にする回答を確認してください。");
      line(question.label, "確認質問");
      line(question.owner, "回答者");
      line(question.impact, "確認質問の影響", 700);
      bounded(question.checkHours ?? 0, 0, 1e5, "確認の工数");
      if (question.deadline) scheduling.dateNumber(question.deadline);
      for (const option of options.values()) {
        line(option.label, "回答候補");
        refs(option.blocks ?? [], tasks, "着手を止める作業");
        const patches = option.values ?? {};
        check(isObject(patches), "回答による仮定の更新を確認してください。");
        for (const [key, patch] of Object.entries(patches)) {
          const input = inputs.get(key);
          check(input && isObject(patch), "回答が上書きする仮定 " + key + " を確認してください。");
          const changed = readRange({ ...input, ...patch, integer: input.integer }, input.label, bundle.project.asOf);
          const old = bounds.get(key);
          bounds.set(key, { ...old, low: Math.min(old.low, changed.low), high: Math.max(old.high, changed.high) });
        }
      }
    }
    validateAnswers(bundle.answers ?? {}, questions, "確定済みの回答");
    for (const rule of list(bundle.exclusions ?? [], "回答の制約", 100)) {
      validateAnswers(rule, questions, "両立しない回答");
      check(Object.keys(rule).length > 0, "両立しない回答を指定してください。");
    }
    const weights = bundle.scenarioWeights;
    if (weights != null) {
      check(isObject(weights), "シナリオ確率の形式を確認してください。");
      validateEvidence(weights, "シナリオ確率", bundle.project.asOf);
      check(["actual", "analog"].includes(weights.basis), "シナリオ確率には観測した組み合わせの根拠が必要です。");
      const rows = list(weights.rows, "シナリオ確率", MAX_SCENARIOS, 1);
      for (const row of rows) {
        validateAnswers(row.answers, questions, "シナリオ確率");
        check(Object.keys(row.answers).length === questions.size, "確率にはすべての質問への回答を指定してください。");
        bounded(row.probability, 0, 1, "回答の組み合わせの確率");
      }
      distinct(rows.map(row => JSON.stringify(Object.entries(row.answers).sort())), "確率を指定した回答の組み合わせ");
      check(Math.abs(rows.reduce((sum, row) => sum + row.probability, 0) - 1) < 1e-8, "シナリオ確率の合計を1にしてください。");
    }
    return questions;
  }

  function needsExtraction({ text, name, extract }) {
    return extract === true || text.length > MAX_RFP || /\.(?:md|mdx|markdown)$/i.test(name) || /^ {0,3}#{1,6}\s/m.test(text);
  }

  function checkSelection({ text, selection }) {
    if (selection == null) return;
    const { originalLength, originalLines, originalDigest, spans } = selection;
    integer(originalLength, text.length, MAX_SOURCE, "抽出元の文字数");
    integer(originalLines, 1, originalLength + 1, "抽出元の行数");
    check(/^[a-f0-9]{64}$/.test(originalDigest), "抽出元のハッシュを確認してください。");
    let next = 0, original = 0, line = 1;
    for (const span of list(spans, "抜粋の範囲", 128, 1)) {
      check(span?.start === next && (!next || text[next - 1] === "\n"), "抜粋の開始位置を確認してください。");
      integer(span.end, next + 1, text.length, "抜粋の終了位置");
      integer(span.originalStart, original, originalLength - (span.end - next), "抜粋の原文位置");
      integer(span.startLine, line, originalLines, "抜粋の原文行");
      check(span.endLine === span.startLine + text.slice(next, span.end).split("\n").length - 1
        && span.endLine <= originalLines, "抜粋の原文行を確認してください。");
      original = span.originalStart + span.end - next + 1;
      line = span.endLine;
      next = span.end + 1;
    }
    check(next === text.length + 1, "抜粋の長さを確認してください。");
  }

  function evidenceQuote(source, quote, label, offset) {
    if (!quote) return null;
    line(quote, label + "の引用", 600);
    const at = offset ?? source.text.indexOf(quote);
    check(at >= 0 && source.text.startsWith(quote, at), label + "の引用がRFP原文にありません。");
    const span = source.selection?.spans.find(row => row.start <= at && at + quote.length <= row.end);
    check(!source.selection || span, label + "の引用が抜粋の境界をまたいでいます。原文で連続する箇所を引用してください。");
    const first = (span?.startLine ?? 1) + source.text.slice(span?.start ?? 0, at).split("\n").length - 1;
    return { name: source.name, startLine: first, endLine: first + quote.split("\n").length - 1, quote,
      ...(span ? { excerptLine: source.text.slice(0, at).split("\n").length, originalStart: span.originalStart + at - span.start } : {}) };
  }

  function coverageContext(bundle, test) {
    return JSON.stringify([bundle.project.id, bundle.project.asOf, test.id, Object.entries(bundle.answers ?? {}).sort(),
      test.requirements, test.coverageModel, test.mandatory]);
  }

  function checkCoverage(test, caseBounds, requirements) {
    const mandatory = list(test.mandatory ?? [], "必須ケース", 400);
    for (const entry of mandatory) {
      check(isObject(entry), "必須ケースの形式を確認してください。");
      line(entry.label, "必須ケース", 240);
      line(entry.expected, "必須ケースの期待結果", 600);
      refs(entry.requirements ?? [], requirements, "必須ケースの要求");
    }
    distinct(mandatory.map(entry => entry.label), "試験群内の必須ケース名");
    check(caseBounds.low >= mandatory.length, "試験ケース数が必須ケース数に届いていません。");
    if (test.coverageModel) check(isObject(test.coverageModel.parameters) && isObject(test.coverageModel),
      "組み合わせテストの条件表を確認してください。");
    if (test.coverage) {
      const proof = test.coverage;
      check(isObject(proof) && isObject(proof.verification) && isObject(proof.model) && Array.isArray(proof.cases),
        "網羅性の検証結果を確認してください。");
      check(JSON.stringify(proof.model) === JSON.stringify(test.coverageModel), "検証結果と条件表が一致しません。");
      check(JSON.stringify(proof.mandatory) === JSON.stringify(mandatory), "検証結果と必須ケースが一致しません。");
      const counted = integer(proof.uniqueCases, mandatory.length, 2400, "検証後の固有ケース数");
      check(proof.cases.length <= counted && counted <= mandatory.length + proof.cases.length && caseBounds.low >= counted,
        "検証後のケース数が見積もりの下限を超えています。");
      check(["complete", "uncovered", "invalid_rows", "time_limit", "unsatisfiable"].includes(proof.verification.status),
        "網羅性の検証状態を確認してください。");
      integer(proof.verification.covered, 0, 160000, "網羅済みの条件数");
      if (proof.verification.required !== null) integer(proof.verification.required, proof.verification.covered, 160000, "必要な条件数");
      if (proof.verification.status === "complete") {
        check(proof.verification.required === proof.verification.covered && !proof.verification.uncovered_count,
          "網羅性の判定と条件数が一致しません。");
      }
    }
  }

  function prepare(bundle) {
    check(isObject(bundle) && bundle.schemaVersion === 2, "第2版の見積入力を指定してください。");
    const { project, settings, pricing } = bundle;
    check(isObject(project) && isObject(project.source) && isObject(settings) && isObject(pricing), "案件・単価・設定を確認してください。");
    id(project.id, "案件");
    const asOf = timestamp(project.asOf, "見積基準日時");
    line(project.title, "案件名", 150);
    line(project.scope, "開発対象", 2400);
    if (project.outside) line(project.outside, "対象外", 2400);
    line(project.source.name, "RFPの資料名", 240);
    line(project.source.text, "RFP・業務課題", MAX_SOURCE);
    checkSelection(project.source);

    for (const topic of list(bundle.scopeReview ?? [], "確認範囲", 100)) {
      line(topic.topic, "確認範囲");
      line(topic.reason, "確認の根拠", 800);
      check(["required", "excluded", "unknown"].includes(topic.status), "確認範囲の状態を確認してください。");
    }
    if (bundle.evaluation) {
      const evaluation = bundle.evaluation;
      check(timestamp(evaluation.through, "実績評価の期限") <= asOf, "評価期限が見積基準日時より後です。");
      line(evaluation.cohort, "実績評価の案件群");
      check(!project.cohort || project.cohort === evaluation.cohort, "実績評価の案件群が異なります。");
      line(evaluation.source, "実績評価の出典");
      for (const key of ["count", "missing"]) integer(evaluation[key], 0, 1e9, "実績件数");
      const comparison = evaluation.tokenComparison;
      if (comparison != null) {
        check(["unevaluated", "retain", "candidate"].includes(comparison.decision), "AI使用量の採否を確認してください。");
        for (const key of ["pairedCount", "atLeastTen"]) integer(comparison[key], 0, 1e9, "AI使用量の実績件数");
        if (comparison.median != null) bounded(comparison.median, 0, Number.MAX_VALUE, "AI使用量の実績倍率");
      }
      if (evaluation.count) {
        bounded(evaluation.mae, 0, 1e16, "平均絶対誤差");
        if (evaluation.wape != null) bounded(evaluation.wape, 0, Number.MAX_VALUE, "加重絶対誤差率");
        for (const key of ["majorOverruns", "underestimates"]) integer(evaluation[key], 0, evaluation.count, "過小見積件数");
      }
    }
    scheduling.dateNumber(settings.start);
    if (settings.deadline) scheduling.dateNumber(settings.deadline);
    if (settings.deadlineFraction != null) bounded(settings.deadlineFraction, 0, 1, "納期の日内比率");
    check(["total", "remaining"].includes(settings.budgetMode ?? "total"), "予算の対象を確認してください。");
    if (settings.cap != null) bounded(settings.cap, 0, 1e14, "契約上限");
    if (settings.personDayHours != null) bounded(settings.personDayHours, .01, 24, "人日換算");
    if (settings.offer != null) {
      for (const key of ["price", "reserve"]) if (settings.offer[key] != null) bounded(settings.offer[key], 0, 1e14, key);
      if (settings.offer.taxRate != null) bounded(settings.offer.taxRate, 0, 1, "税率");
    }
    if (bundle.qualityEvidence != null) {
      const quality = bundle.qualityEvidence;
      line(quality.source, "同じ受入条件での実績の出典", 800);
      line(quality.comparability, "品質を比較できる根拠", 800);
      integer(quality.observed, 1, 1e8, "受入件数の母数");
      integer(quality.passed, 0, quality.observed, "受入済み件数");
      check(timestamp(quality.availableAt, "受入実績の利用可能日時") <= asOf, "見積後の実績で品質を推定できません。");
    }
    if (bundle.inspection) {
      check(["passed", "failed", "passedAfterRetry", "pending"].includes(bundle.inspection.status), "検収結果を確認してください。");
      if (bundle.inspection.status !== "pending") {
        line(bundle.inspection.evidence, "検収証跡");
        check(timestamp(bundle.inspection.observedAt, "検収日時") <= asOf, "見積基準日時より後の検収です。");
      }
    }
    for (const date of distinct(list(settings.holidays ?? [], "休業日", 400), "休業日")) scheduling.dateNumber(date);
    integer(settings.seed, 0, 0xffffffff, "乱数シード");
    integer(settings.trials, 1, 10000, "試行数");
    if (settings.budget != null) bounded(settings.budget, 0, 1e14, "金額予算");
    check(pricing.currency === "JPY", "単価の通貨はJPYを指定してください。");
    scheduling.dateNumber(pricing.date);
    line(pricing.source, "単価の根拠", 800);

    const requirements = keyed(list(bundle.requirements, "要求", 160, 1), "要求");
    const quotes = new Map();
    for (const requirement of requirements.values()) {
      line(requirement.label, "要求の内容", 400);
      line(requirement.acceptance, "要求の受入条件", 700);
      check(owns(BASIS, requirement.basis), "要求の根拠区分を確認してください。");
      const quote = evidenceQuote(project.source, requirement.quote, requirement.id);
      check(requirement.basis !== "stated" || quote, "原文に明記した要求には引用が必要です。");
      quotes.set(requirement.id, quote);
    }

    const roles = keyed(list(pricing.roles, "担当役割", 30, 1), "担当役割");
    const models = keyed(list(pricing.models, "AIモデル", 20, 1), "AIモデル");
    const environments = keyed(list(pricing.environments ?? [], "試験・開発環境", 30), "試験・開発環境");
    const resources = new Map();
    for (const [kind, values] of [["human", roles], ["agent", models], ["equipment", environments]]) {
      for (const value of values.values()) {
        line(value.label, "資源の名称");
        integer(value.slots, 1, 100, "同時利用枠");
        bounded(value.dailyHours, 0.01, 24, "1日の利用可能時間");
        for (const field of kind === "agent" ? ["inputRate", "cachedRate", "outputRate"] : ["rate"]) {
          bounded(value[field], 0, 1e10, value.label + "の単価");
        }
        if (value.windows != null) {
          check(kind === "equipment", "予約時間帯は設備に指定してください。");
          for (const window of list(value.windows, "予約時間帯", 5000)) {
            scheduling.dateNumber(window.date);
            if (window.expires) scheduling.dateNumber(window.expires);
            if (window.status) check(["held", "confirmed", "expired"].includes(window.status), "予約状態を確認してください。");
            bounded(window.from, 0, 1, "予約開始");
            bounded(window.to, window.from, 1, "予約終了");
            check(window.from < window.to, "予約時間帯の範囲を確認してください。");
          }
        }
        resources.set(kind + "/" + value.id, value);
      }
    }

    const inputs = new Map([...keyed(list(bundle.inputs ?? [], "仮定", 700), "仮定")].map(([key, item]) => {
      line(item.label, "仮定の名称");
      check(Object.values(UNITS).includes(unit(item.unit)) || ["1", "暦日"].includes(unit(item.unit)), "仮定 " + key + " の単位を確認してください。");
      check(!item.integer || unit(item.unit) === "1", "整数の仮定は件数に指定してください。");
      return [key, readRange(item, item.label, asOf)];
    }));
    const bounds = new Map(inputs);
    const tasks = keyed(list(bundle.tasks, "作業", 1000, 1), "作業");
    check(isObject(bundle.progress ?? {}), "進捗は作業IDごとに指定してください。");
    for (const [key, row] of Object.entries(bundle.progress ?? {})) {
      check(tasks.has(key) && isObject(row), "進捗の対象作業を確認してください。");
      bounded(row.remaining, 0, 100, "残量比率");
      for (const label of ["actualCost", "actualHours"]) if (row[label] != null) bounded(row[label], 0, 1e14, label);
      if (row.completedOn) {
        scheduling.dateNumber(row.completedOn);
        check(row.remaining === 0 && row.completedOn <= settings.start, "完了日と残量、再見積着手日を確認してください。");
      }
    }
    const questions = readQuestions(bundle, inputs, bounds, tasks);
    if (bundle.qualityEvidence) {
      validateAnswers(bundle.qualityEvidence.answers, questions, "品質実績の前提");
      check(Object.keys(bundle.qualityEvidence.answers).length === questions.size, "品質実績の対象回答を明示してください。");
    }
    const derived = formulas(list(bundle.derived ?? [], "派生量", 100), bounds);
    for (const model of models.values()) {
      if (model.threshold != null) {
        integer(model.threshold, 1, 1e12, "長い入力の閾値");
        for (const field of ["inputRate", "cachedRate", "outputRate", "writeRate", "writeLongRate"]) {
          bounded(model[field], 0, 1e10, "標準単価");
          bounded(model.longContext?.[field], 0, 1e10, "長い入力の単価");
        }
      }
      if (model.tokenMultiplier == null) continue;
      const label = model.label + " のトークン使用量の倍率";
      const ref = reference(model.tokenMultiplier, "1", bounds, label);
      check(boundFor(ref, bounds).low > 0, label + "は正の値を指定してください。");
    }
    const conditions = keyed(list(bundle.conditions ?? [], "条件", 160), "条件");
    for (const item of conditions.values()) {
      check(owns(GROUPS, item.group), "係数の条件分類を確認してください。");
      line(item.label, "条件 " + item.id);
      line(item.baseline, "基準となる条件", 600);
      validateEvidence(item, item.label, asOf);
      evidenceQuote(project.source, item.quote, item.label);
      validateAnswers(item.when ?? {}, questions, item.label);
      refs(item.requirements ?? [], requirements, "条件の要求");
    }
    for (const question of questions.values()) evidenceQuote(project.source, question.quote, question.id);

    const lines = [];
    for (const task of tasks.values()) {
      line(task.label, "作業名");
      line(task.acceptance, "作業の完了条件", 700);
      check(owns(STAGES, task.stage), "作業の工程を確認してください。");
      if (task.split) {
        bounded(task.split.unitHours, .01, 1e6, "分割単位");
        bounded(task.split.setupHours ?? 0, 0, 24, "再準備時間");
        bounded(task.split.setupCost ?? 0, 0, 1e10, "再準備費");
      }
      if (task.environment) check(environments.has(task.environment), "作業の環境を確認してください。");
      refs(task.requirements, requirements, "作業の要求");
      validateAnswers(task.when ?? {}, questions, task.label);
      if (task.wait != null) reference(task.wait, "暦日", bounds, "回答待ち");
      list(task.dependencies, "依存作業", 1000);
      const components = keyed(list(task.items, "作業の資源明細", 50), "資源明細");
      check(components.size || task.wait != null, task.label + "の資源または待ちを指定してください。");
      const activities = new Set();
      let last;
      for (const item of components.values()) {
        check(owns(UNITS, item.kind), "作業の資源単位を確認してください。");
        const activity = item.activity || item.id;
        id(activity, "作業内の工程");
        if (activity !== last) {
          check(!activities.has(activity), "同時に行う明細は連続して配置してください。");
          activities.add(activity);
          last = activity;
        }
        const owner = ["input", "cached", "write", "writeLong", "output", "agent"].includes(item.kind) ? models
          : item.kind === "human" ? roles : item.kind === "equipment" ? environments : null;
        if (owner) check(owner.has(item.owner), item.id + " の資源が見つかりません。");
        if (item.kind === "fee") check(item.owner == null, "外部費に資源は指定できません。");
        reference(item.quantity, UNITS[item.kind], bounds, "明細 " + item.id + " の単位量");
        if (item.count != null) wholeNumber(item.count, bounds, item.id + " の件数");
        if (typeof item.quantity === "number") line(item.source, "明細 " + item.id + " の数量根拠", 700);
        refs(item.included ?? [], conditions, "基準量に含めた条件");
        if (item.label) line(item.label, "明細名");
        const ai = owner === models && item.kind !== "agent" ? models.get(item.owner) : null;
        if (item.alreadyAdjusted != null) check(typeof item.alreadyAdjusted === "boolean" && ai, "補正済みの指定はAIトークンに限ります。");
        if (item.requestInputTokens != null) integer(item.requestInputTokens, 0, 1e12, "1回の入力トークン数");
        const request = item.requestId == null ? null : bundle.requests?.[id(item.requestId, "課金リクエスト")];
        if (item.requestId != null) {
          check(ai && request?.model === item.owner && item.requestInputTokens == null, "課金リクエストと対象モデルを確認してください。");
          integer(request.inputTokens, 0, 1e12, "実際のリクエスト入力長");
        }
        const requestInputTokens = request?.inputTokens ?? item.requestInputTokens;
        if (ai) {
          const tier = requestInputTokens > ai.threshold ? ai.longContext : ai;
          bounded(tier?.[item.kind + "Rate"], 0, 1e10, "対象の料金区分・単価");
        }
        const tokenMultiplier = ai && !item.alreadyAdjusted ? ai.tokenMultiplier : undefined;
        lines.push({ ...item, requestInputTokens, activity, task, tokenMultiplier });
      }
    }
    const { order } = dependencyOrder([...tasks.values()]);
    for (const [key, row] of Object.entries(bundle.progress ?? {})) {
      if (row.remaining < 1) check(tasks.get(key).dependencies.every(id => bundle.progress[id]?.remaining === 0 ||
        tasks.get(id).items.length === 0 && !tasks.get(id).wait), "進行中の作業の先行条件が未完了です。");
    }

    const factors = keyed(list(bundle.factors ?? [], "係数", 320), "係数");
    for (const factor of factors.values()) {
      line(factor.version, "係数の版", 80);
      line(factor.reason, "係数の適用理由", 800);
      refs(factor.conditions, conditions, "係数の条件", 1);
      check(owns(UNITS, factor.kind) && factor.kind !== "fee", "係数の対象量を確認してください。");
      for (const key of ["task", "part", "environment", "stage", "owner"]) {
        if (factor[key] != null) id(factor[key], "係数の適用先");
      }
      const k = boundFor(reference(factor.coefficient, "1", bounds, "係数 " + factor.id), bounds);
      check(k.low !== 0 || typeof factor.elimination === "string" && factor.elimination.trim(), "係数0には省ける作業の根拠が必要です。");
      check(lines.some(item => matchesFactor(factor, item)), "係数 " + factor.id + " の適用先が見つかりません。");
    }

    const tests = keyed(list(bundle.tests ?? [], "試験群", 100), "試験群");
    for (const test of tests.values()) {
      line(test.label, "試験群名");
      line(test.method, "試験の実施方法", 1000);
      refs(test.requirements, requirements, "試験群の要求", 1);
      const cases = wholeNumber(test.cases, bounds, "固有ケース数");
      if (test.reruns != null) wholeNumber(test.reruns, bounds, "再実行件数");
      check(environments.has(test.environment), test.label + "の試験環境を確認してください。");
      validateAnswers(test.when ?? {}, questions, test.label);
      const ownTasks = [...list(test.setup ?? [], "共通準備作業", 1000),
        ...list(test.execution, "試験の実行作業", 1000, 1), ...list(test.additional ?? [], "追加照合", 1000), ...list(test.recovery ?? [], "復旧作業", 1000)];
      refs(ownTasks, tasks, "試験群の準備・実行・復旧作業", 1);
      check(test.execution.length && labelsMatchEnvironment(ownTasks, tasks, test.environment), "試験群と作業の環境が一致しません。");
      if (test.batchSize != null) {
        integer(test.batchSize, 1, 1e8, "一括実行件数");
        line(test.batchBasis, "一括実行の根拠");
      }
      checkCoverage(test, cases, requirements);
      if (test.coverage?.context) check(test.coverage.context === coverageContext(bundle, test), "回答・対象版が変わりました。網羅性を再検証してください。");
    }
    for (const row of requirements.values()) if (row.waiver) {
      line(row.waiver.reason, "検証免除の理由");
      line(row.waiver.approvedBy, "検証免除の確認者");
    }
    const usage = tokens.prepare(bundle, tasks, models, bounds, { id, list, line, wholeNumber, validateEvidence, isObject });
    return { bundle, requirements, quotes, roles, models, environments, resources, inputs, bounds, usage,
      derived, questions, conditions, factors: [...factors.values()], tasks, lines, order, tests };
  }

  function labelsMatchEnvironment(ids, tasks, environment) {
    return ids.every(key => tasks.get(key).environment === environment);
  }

  function matchesFactor(factor, item) {
    return item.kind === factor.kind && (factor.task == null || factor.task === item.task.id)
      && (factor.stage == null || factor.stage === item.task.stage)
      && (factor.environment == null || factor.environment === item.task.environment)
      && (factor.part == null || factor.part === item.id) && (factor.owner == null || factor.owner === item.owner);
  }

  const api = { tokens, coverageContext, VERSION, STAGES, GROUPS, UNITS, BASIS, MAX_SOURCE, MAX_RFP, MAX_SCENARIOS, point, prepare, matchesFactor,
    line, id, list, isObject, readRange, optionsForAnswers, rangesForOptions, needsExtraction, evidenceQuote, validateAnswers, timestamp };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).systemInput = api;
})(...(typeof module === "object" && module.exports
  ? [require("./model.js"), require("../estimation/fermi.js"), require("./schedule.js"), require("./system-tokens.js")]
  : [globalThis.Kakudo.effort.model, globalThis.Kakudo.estimation.fermi, globalThis.Kakudo.effort.schedule, globalThis.Kakudo.effort.systemTokens]));
