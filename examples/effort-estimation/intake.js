(function (model, scenarios) {
  "use strict";

  const { requireValue, integer, range } = model;
  const limit = 28;
  const complexityLevels = { unknown: "未確認", standard: "標準", complex: "複雑" };
  const sharedWaitStages = ["fit", "architecture", "environment", "system", "performance", "security", "release", "handover"];
  const types = {
    feature: { label: "機能を追加", question: "実装する機能は何件ありますか？", unit: "機能",
      complexityHint: "権限別の処理、複数段の承認、例外ルール",
      stages: scenarios.resourceStages },
    change: { label: "既存機能を変更", question: "変更する機能は何件ありますか？", unit: "機能",
      complexityHint: "既存データとの互換性、複数機能への波及、切り戻し",
      stages: [...scenarios.resourceStages, "regression"] },
    api: { label: "システムを連携", question: "接続するAPIの操作は何件ありますか？", unit: "API操作",
      complexityHint: "認証・署名、項目変換、再送や二重更新防止",
      stages: scenarios.resourceStages },
    migration: { label: "データを移行", question: "移行するデータの種類はいくつありますか？", unit: "データ種別",
      complexityHint: "データ補正、変換や突合、停止時間の制約",
      stages: ["detail", "migration", "integration"] },
    infrastructure: { label: "環境を構築", question: "構築する環境はいくつありますか？", unit: "環境",
      complexityHint: "環境ごとの権限差、可用性、復旧要件",
      stages: ["detail", "infrastructure", "integration"] },
  };

  const example = {
    problem: "入出庫を表計算で記録しているため、担当者が倉庫の現在庫をすぐ確認できません。\n入出庫の記録・倉庫別の在庫照会・棚卸し差異の確認をWebで行えるようにしたいです。",
    items: [
      { label: "入出庫を記録する", type: "feature", count: 3 },
      { label: "倉庫別の在庫を照会する", type: "feature", count: 2 },
      { label: "棚卸し差異を確認する", type: "feature", count: 2 },
    ],
    outside: "会計システムとの連携\n過年度の在庫履歴の移行",
    acceptance: "入庫10個と出庫2個を登録すると倉庫別に8個と表示され、実地棚卸しが7個の場合には差異1個を確認できる。",
    acceptanceCount: 3,
    dependency: "none",
    dependencyDetail: "",
    allowAssumptions: false,
  };

  function exampleDraft() {
    return structuredClone(example);
  }

  function emptyItem() {
    return { label: "", type: "feature", count: null };
  }

  function newDraft(problem) {
    return { problem, items: [emptyItem()], outside: "", acceptance: "", acceptanceCount: null,
      dependency: "unknown", dependencyDetail: "", dependencyWait: null, dependencyStages: [], allowAssumptions: false };
  }

  function text(value, title, max, required = true) {
    requireValue(typeof value === "string" && value.trim().length <= max && (!required || value.trim()),
      `${title}を${required ? "1〜" : ""}${max}文字${required ? "で" : "以内で"}入力してください。`);
    return value.trim();
  }

  function readScope(draft) {
    const problem = text(draft.problem, "解決したい課題", 1200);
    requireValue(Array.isArray(draft.items) && draft.items.length > 0 && draft.items.length <= limit,
      `対象にする成果を1〜${limit}件入力してください。`);
    const items = draft.items.map((item, index) => {
      requireValue(Object.hasOwn(types, item.type), `${index + 1}件目の作業の種類を指定してください。`);
      const result = { label: text(item.label, `${index + 1}件目の成果・機能`, 160), type: item.type, count: item.count ?? null };
      if (item.complexity !== undefined) {
        requireValue(typeof item.complexity === "string" && Object.hasOwn(complexityLevels, item.complexity),
          `${result.label}の複雑さを選んでください。`);
        result.complexity = item.complexity;
        result.complexityDetail = item.complexity === "complex" ? text(item.complexityDetail ?? "", `${result.label}の追加条件`, 160, false) : "";
      }
      return result;
    });
    return { problem, items, outside: text(draft.outside ?? "", "対象外の内容", 600, false) };
  }

  function dependencyTargets(items) {
    return [
      ...items.flatMap(({ label, type }, index) => types[type].stages.map(stage => ({
        id: `${index}/${stage}`, requirement: `INTAKE-${index + 1}`, stage, label: `${label} ／ ${scenarios.stages[stage][0]}`,
      }))),
      ...sharedWaitStages.map(stage => ({ id: `shared/${stage}`, stage, label: `案件全体 ／ ${scenarios.stages[stage][0]}` })),
    ];
  }

  function readDependencySchedule(draft, items) {
    if (draft.dependency !== "required") return { dependencyWait: null, dependencyStages: [] };
    const wait = draft.dependencyWait ?? null;
    let dependencyWait = null;
    if (wait !== null) {
      const { base } = wait;
      dependencyWait = { low: wait.low ?? base, base, high: wait.high ?? base };
      range(dependencyWait, "外部待ちの暦日（少なめ・標準・多め）", 0, 365);
    }
    const selected = draft.dependencyStages ?? [];
    const valid = new Set(dependencyTargets(items).map(target => target.id));
    requireValue(Array.isArray(selected) && selected.every(id => valid.has(id)), "外部待ちで止まる工程を確認してください。");
    return { dependencyWait, dependencyStages: [...new Set(selected)] };
  }

  function quantity(low, base, high, basis, certainty = "assumed") {
    return { low, base, high, basis, certainty };
  }

  function answered(value, label) {
    return quantity(value, value, value, `回答した${label}`, "counted");
  }

  function estimateItems(items, external) {
    return items.map(({ label, count, type, complexity, complexityDetail }, i) => {
      const { unit, stages } = types[type];
      const countEstimate = count === null
        ? quantity(1, 3, 8, `${unit}数が未確認のため1・3・8件を仮置き`)
        : answered(count, unit + "数");
      const { low, base, high } = countEstimate;
      const counted = { ...countEstimate, perItem: { low: 1, base: 1, high: 1 } };
      const derived = (minimum, standard, maximum, basis) => ({
        ...quantity(low * minimum, base * standard, high * maximum, basis),
        perItem: { low: minimum, base: standard, high: maximum },
      });
      const estimates = {
        units: counted,
        rules: derived(1, 1, 2, `${unit}ごとに仕様ルール1〜2件を仮定`),
        unitCases: derived(1, 2, 3, `${unit}ごとに単体テスト1〜3件を仮定`),
        integrationCases: derived(1, type === "api" ? 2 : 1, 3, `${unit}ごとに結合テスト1〜3件を仮定`),
      };
      if (type === "change") estimates.regressionCases = derived(1, 2, 3, "変更する機能ごとに回帰テスト1〜3件を仮定");
      if (type === "api") estimates.operations = counted;
      if (type === "migration") estimates.entities = counted;
      if (type === "infrastructure") estimates.environments = counted;
      return {
        id: "INTAKE-" + (i + 1), label, stages,
        subject: ["api", "migration", "infrastructure"].includes(type) ? external[0]?.id : undefined,
        ...(complexity === "complex" ? { complexityDetail } : {}),
        source: { kind: "scope-interview", document: "課題の確認回答", location: `対象 ${i + 1}`, certainty: "source" },
        metrics: Object.fromEntries(Object.entries(estimates).map(([key, value]) => [key, value.base])),
        metricEstimates: estimates, countEstimate,
      };
    });
  }

  function recordInterview(draft) {
    const { model, version } = draft.interview ?? {};
    if (typeof model !== "string" || typeof version !== "string") return undefined;
    const dependencyText = { none: "外部待ちなし", required: "外部待ちあり", unknown: "未確認" };
    const waitText = draft.dependencyWait ? [draft.dependencyWait.low, draft.dependencyWait.base, draft.dependencyWait.high].join("・") + " 暦日" : "";
    const gateLabels = dependencyTargets(draft.items).filter(target => draft.dependencyStages?.includes(target.id)).map(target => target.label);
    const answers = {
      scope: draft.items.map(item => item.label).join("、"), outside: draft.outside,
      acceptance: draft.acceptance, "acceptance-count": draft.acceptanceCount,
      dependency: dependencyText[draft.dependency],
      "dependency-detail": draft.dependency === "none" ? "該当なし" : draft.dependencyDetail,
      "dependency-wait": draft.dependency === "none" ? "該当なし" : waitText,
      "dependency-stages": draft.dependency === "none" ? "該当なし" : gateLabels.join("、"),
    };
    for (const [index, item] of draft.items.entries()) {
      answers["count-" + index] = item.count == null ? "" : String(item.count) + " " + types[item.type].unit;
      answers["complexity-" + index] = complexityLevels[item.complexity];
      answers["complexity-detail-" + index] = item.complexity === "standard" ? "該当なし" : item.complexityDetail;
    }
    const entries = field => Array.isArray(draft.interview[field]) ? draft.interview[field] : [];
    const isQuestion = entry => typeof entry?.target === "string" && Object.hasOwn(answers, entry.target)
      && typeof entry.question === "string" && typeof entry.reason === "string";
    const scopeQuestions = entries("scopeQuestions").filter(isQuestion);
    const questions = entries("questions").filter(isQuestion);
    const proposals = entries("proposals").filter(entry => typeof entry?.label === "string" && typeof entry.type === "string" && Object.hasOwn(types, entry.type)
      && typeof entry.quote === "string" && entry.quote && draft.problem.includes(entry.quote));
    const exchange = [...scopeQuestions, ...questions].map(({ target, question, reason }) => ({
      target, question, reason, answer: String(answers[target] ?? "") || "未確認",
    }));
    return { model, version, proposals, scopeQuestions, questions, exchange };
  }

  function toBundle(draft) {
    const { problem, items, outside } = readScope(draft);
    const acceptance = text(draft.acceptance, "受け入れられる状態", 600);
    for (const item of items) {
      if (item.count !== null) integer(item.count, 1, 100, item.label + "の件数");
      if (item.complexity === "complex") text(item.complexityDetail, `${item.label}の追加条件`, 160);
    }
    const unknown = items.filter(item => item.count === null);
    requireValue(!unknown.length || draft.allowAssumptions === true, "件数を入力するか、未確認の件数を仮置きすることを選んでください。");
    const acceptanceCount = draft.acceptanceCount ?? null;
    if (acceptanceCount !== null) integer(acceptanceCount, 1, 400, "受入テストの件数");
    requireValue(["none", "required", "unknown"].includes(draft.dependency), "外部からの回答や承認待ちの有無を選んでください。");
    const dependencyDetail = draft.dependency === "required"
      ? text(draft.dependencyDetail, "待つ相手と必要な回答・承認", 160)
      : "";
    const schedule = readDependencySchedule(draft, items);
    const { dependencyWait, dependencyStages } = schedule;
    const gates = dependencyTargets(items).filter(target => dependencyStages.includes(target.id))
      .map(({ requirement, stage }) => ({ ...(requirement ? { requirement } : {}), stage }));
    const external = draft.dependency === "none" ? [] : [{
      id: "interview-external", label: dependencyDetail || "外部の回答・承認（未確認）", ledger: "Q-001",
      ...(dependencyWait ? { wait: dependencyWait } : {}), ...(gates.length ? { gates } : {}),
    }];

    const requirements = estimateItems(items, external);
    const interview = recordInterview({ ...draft, items, outside, acceptance, acceptanceCount, dependencyDetail, ...schedule });
    const acceptanceEstimate = acceptanceCount === null
      ? quantity(items.length, items.length * 2, items.length * 3, "成果ごとに受入テスト1〜3件を仮定")
      : answered(acceptanceCount, "受入テスト件数");
    const common = {
      gaps: quantity(1, 1, Math.max(2, items.length), "初回に確認する仕様の差異を仮置き"),
      environments: quantity(1, 1, 2, "共通の開発・検証環境を仮置き"),
      acceptanceCases: acceptanceEstimate,
      controls: quantity(1, 1, 3, "権限・監査の確認件数を仮置き"),
      handoffs: quantity(1, 1, 2, "運用引継先の数を仮置き"),
      milestones: quantity(2, 2, 3, "初回リリースまでの区切りを仮置き"),
      workshops: quantity(1, 1, 3, "調整会議数を仮置き"),
      releases: quantity(1, 1, 1, "最初のリリースを対象にする"),
      loadCases: quantity(1, 1, 2, "性能の確認件数を仮置き"),
    };
    const assumptions = [
      ...unknown.map(item => `${item.label}の${types[item.type].unit}数は未確認。1・3・8件を仮置き。`),
      ...(!outside ? ["対象外にする項目は未確認。確認した成果を初回の対象にする。"] : []),
      ...(acceptanceCount === null ? ["受入テスト件数は未確認。成果ごとに1〜3件を仮置き。"] : []),
      ...(draft.dependency === "unknown" ? ["外部からの回答や承認の要否は未確認。外部待ちを仮置き。"] : []),
      ...(external.length && !dependencyWait ? ["外部待ちの日数は未確認。台帳 E-020 と試算条件の追加待ちを使用。"] : []),
      ...(external.length && !gates.length ? ["外部待ちで止まる工程は未確認。連携・移行・環境構築の関連工程と案件全体の受入・リリースに反映。"] : []),
      ...items.filter(item => !item.complexity || item.complexity === "unknown")
        .map(item => `${item.label}の複雑さは未確認。標準の単位工数を使用。`),
      "仕様ルール、工程別のテスト件数、環境や運用引継などの共通作業量は工程テンプレートで仮置き。",
    ];
    const headline = problem.split(/[\n。！？]/u, 1)[0].trim() || problem;
    const title = [...headline].length > 42 ? [...headline].slice(0, 41).join("") + "…" : headline;
    return {
      schemaVersion: 1,
      project: { title, description: problem, family: "scope-interview", stack: "未確認", acceptance, quality: acceptance,
        outside: outside ? outside.split(/\r?\n/u).map(line => line.trim()).filter(Boolean) : ["未確認"],
        constraints: [], novelty: "未確認", complexity: "未確認", reuse: "未確認", release: "初回リリース",
        metricEstimates: common },
      counts: Object.fromEntries(Object.entries(common).map(([key, value]) => [key, value.base])),
      external, requirements,
      intake: { problem, items, outside, acceptance, acceptanceCount, dependency: draft.dependency, dependencyDetail,
        ...schedule, allowAssumptions: draft.allowAssumptions === true, assumptions, ...(interview ? { interview } : {}) },
    };
  }

  function restoreQuantities(bundle) {
    const legacy = req => req.source?.kind === "scope-interview" && !req.countEstimate;
    if (!bundle.intake || !bundle.requirements.some(legacy)) return bundle.requirements;
    const { items } = readScope(bundle.intake);
    const defaults = new Map(estimateItems(items, bundle.external ?? []).map(req => [req.id, req]));
    return bundle.requirements.map(req => {
      const expected = defaults.get(req.id);
      if (!legacy(req) || expected?.label !== req.label) return req;
      const estimates = Object.fromEntries(Object.entries(req.metricEstimates ?? {}).map(([unit, estimate]) => {
        const calculated = expected.metricEstimates[unit];
        const unchanged = calculated && ["low", "base", "high"].every(key => calculated[key] === estimate[key]);
        return [unit, unchanged ? { ...estimate, perItem: calculated.perItem } : estimate];
      }));
      return { ...req, metricEstimates: estimates, countEstimate: expected.countEstimate };
    });
  }

  const api = { limit, types, complexityLevels, exampleDraft, emptyItem, newDraft, readScope, dependencyTargets,
    readDependencySchedule, recordInterview, toBundle, restoreQuantities };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortIntake = api;
})(
  typeof module === "object" && module.exports ? require("../shared/effort-model.js") : globalThis.KakudoEffortModel,
  typeof module === "object" && module.exports ? require("./scenarios.js") : globalThis.EffortScenarios,
);
