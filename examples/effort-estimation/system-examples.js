(function (defaults) {
  "use strict";

  const { pricing, developmentPricing } = defaults;

  const approvalRfp = "既存の社内認証を利用して、社員が申請し、担当者が承認または差し戻しできるシステムを開発する。\n"
    + "申請者は、処理状況と履歴を照会できる。権限外の履歴を表示しない。\n"
    + "承認規程を全社共通にするか部門別にするかは関係部門と決める。\n"
    + "既存仕様の参照には権限が必要で、変更の依存先は調査して確かめる。\n"
    + "結合試験で連携処理を個別に起動し、中間結果を照合できるかは確認中。";
  const knowledgeRfp = "社内規程と議事録を取り込み、閲覧権限を守って検索できる社内システムを開発する。\n"
    + "担当者は取り込んだ文書を更新でき、閲覧者は検索結果から出典を開ける。\n"
    + "既存の文書は対象部署と件数を決めて移行する。\n"
    + "検索結果の受入基準と検証用文書を顧客の情報管理担当と合意する。";
  const demoDate = "2026-12-12T09:00:00.000Z";
  const states = (value, low = value, high = value, kind = low === high ? "fixed" : "triangular") => ({
    low, base: value, high, kind, basis: "provisional", source: "サンプルの計算を照合するための仮定",
  });
  const variable = (id, label, unit, value, low, high, kind) => ({
    id, label, unit, ...states(value, low, high, kind), ...(unit === "1" ? { integer: true } : {}),
  });
  const quantity = (id, kind, owner, value, count) => ({
    id, kind, owner, quantity: value, ...(count != null ? { count } : {}),
    source: "架空案件の内訳を検算するための基準量",
  });
  const assumption = (id, label, group, baseline, when, requirements = []) => ({
    id, label, group, baseline, when, requirements, basis: "provisional", source: "サンプルの条件別検算",
  });
  const factor = (id, conditions, kind, task, coefficient, reason, part) => ({
    id, conditions, kind, task, coefficient, reason, ...(part ? { part } : {}), version: "sample-1",
  });

  function demo(id, title, sourceText, scope, outside, inputs, derived = []) {
    return {
      schemaVersion: 2, project: { id, title, asOf: demoDate, synthetic: true, scope, outside,
        source: { name: "架空のRFP", text: sourceText } },
      inputs, derived, pricing: developmentPricing(demoDate.slice(0, 10), inputs, derived),
      settings: { start: "2026-12-14", holidays: [], trials: 400, seed: 2026, budget: null },
    };
  }

  function task(id, label, stage, dependencies, requirements, acceptance, items, extra) {
    return { id, label, stage, dependencies, requirements, acceptance, items, ...extra };
  }

  // Illustrative per-call assumptions only. The saved default remains the original estimate.
  function developmentUses(taskId, units, repairs) {
    return [
      ["research", 1, 6, 80000, 2200, "関連仕様・コードを探索し、影響範囲を6回照合"],
      ["plan", 3, 4, 65000, 3200, "計画書の初稿と改訂2回を各4往復で作成"],
      ["build", units, 10, 85000, 3500, "変更箇所ごとに10往復で実装"],
      ["diagnose", repairs, 4, 90000, 1600, "失敗した試行ごとにログと実装を4回照合"],
      ["repair", repairs, 6, 85000, 2800, "原因ごとに修正と再確認を6往復"],
      ["review", 3, 5, 90000, 1800, "3つの観点で差分をレビュー"],
      ["refactor", 2, 8, 95000, 3200, "重複排除と共通化の後に再レビュー"],
    ].map(([purpose, runs, calls, inputTokens, outputTokens, source]) => ({
      id: "sample_" + purpose, task: taskId, purpose, runs, calls, inputTokens, outputTokens,
      status: "priced", basis: "provisional", source: "検算用の仮定。 " + source,
    }));
  }

  function approval({ withUsage = false } = {}) {
    const inputs = [
      variable("rules", "承認規程", "1", 1), variable("fixed_cases", "共通の受入ケース", "1", 2),
      variable("cases_per_rule", "規程ごとの許可と拒否", "1", 2), variable("reruns", "再実行する試験", "1", 0),
    ];
    const derived = [
      { id: "rule_cases", label: "承認規程の受入ケース", unit: "1", op: "multiply", inputs: ["rules", "cases_per_rule"] },
      { id: "cases", label: "固有の受入ケース", unit: "1", op: "add", inputs: ["fixed_cases", "rule_cases"] },
      { id: "runs", label: "のべ受入試験実行", unit: "1", op: "add", inputs: ["cases", "reruns"] },
    ];
    const bundle = demo("sample_approval", "社内申請・承認システム", approvalRfp,
      "申請・承認・差し戻し・履歴照会と権限管理を既存の社内認証に接続し、受入テストを経て初回導入する。", "既存の申請履歴の移行", inputs, derived);
    // One named person can cover all roles in this worked example. The dependencies below make the work serial.
    bundle.pricing.roles = [{ id: "engineer", label: "担当者（要件・実装・試験）", rate: 6000, dailyHours: 6, slots: 1 }];
    const req = ["approval", "history"];
    const usage = [
      ...developmentUses("build", 3, 2),
      { id: "setup_manual", task: "setup", purpose: "test", status: "none", source: "初回の接続は担当者が手動確認" },
      { id: "logs", task: "execution", purpose: "test", status: "priced", count: "runs", calls: 1, runs: 1,
        inputTokens: 50000, outputTokens: 10000, source: "初回と再試験の各実行でログを読み、期待結果と照合" },
      { id: "reset", task: "restore", purpose: "recovery", status: "none", source: "担当者が状態を復旧" },
    ];
    return { ...bundle, ...(withUsage ? { aiUsage: { mode: "legacy", lines: usage } } : {}),
      requirements: [
        { id: "approval", label: "申請の承認と差し戻し", acceptance: "規程に従い、許可と拒否を判定し履歴を残す。",
          basis: "stated", quote: "社員が申請し、担当者が承認または差し戻しできる" },
        { id: "history", label: "処理状況と履歴の照会", acceptance: "権限のある申請者だけに履歴が表示される。",
          basis: "stated", quote: "権限外の履歴を表示しない" },
      ],
      questions: [
        { id: "rules", label: "承認規程は全社共通ですか？", owner: "業務責任者", checkHours: 1,
          impact: "対象規程と許可・拒否ケースの件数が変わります。", defaultOption: "common", options: [
            { id: "common", label: "全社共通", values: { rules: states(1) } },
            { id: "department", label: "部門別4規程", values: { rules: states(4) } },
          ] },
        { id: "policies", label: "規程は複数部門の資料で照合しますか？", owner: "業務責任者", checkHours: 1,
          impact: "1件の業務判断を照合する時間が変わります。", defaultOption: "simple", options: [
            { id: "simple", label: "単一の規程で照合" }, { id: "joint", label: "2部門の規程で照合" },
          ] },
        { id: "access", label: "AIに渡せる既存仕様と依存先資料を確認できますか？", owner: "既存システム担当",
          checkHours: 0.5, impact: "実装案の人手照合と、AIが読む資料量が増えます。", defaultOption: "open", options: [
            { id: "open", label: "参照可能" }, { id: "limited", label: "参照制限あり" },
            { id: "joint", label: "参照制限・依存先調査あり" },
          ] },
        { id: "execution", label: "対象処理を個別に試せますか？", quote: "結合試験で連携処理を個別に起動し、中間結果を照合できるかは確認中。",
          owner: "試験環境の管理者", checkHours: 0.5, impact: "通し試験が必要なら、初回配備と各ケースの手動照合に工数が加わります。",
          defaultOption: "through", options: [{ id: "through", label: "通し実行・手動照合" }, { id: "direct", label: "個別実行・直接照合" }] },
        { id: "retry", label: "失敗後は前段から試し直しますか？", owner: "試験担当",
          impact: "復旧時間と実行回数が変わります。", defaultOption: "none", options: [
            { id: "none", label: "再実行なし", values: { reruns: states(0) } },
            { id: "once", label: "1件を前段から再実行", values: { reruns: states(1) } },
          ] },
      ],
      answers: { rules: "common", policies: "joint", access: "joint", retry: "none" },
      conditions: [
        assumption("cross_policy", "部門規程の突合", "business", "単一の規程で照合", { policies: "joint" }, ["approval"]),
        assumption("limited_ai", "AIによる参照の制限", "ai", "必要な仕様を参照可能", { access: "limited" }, req),
        assumption("limited_joint", "資料の参照制限", "ai", "必要な仕様を参照可能", { access: "joint" }, req),
        assumption("legacy_links", "不明な既存依存先", "legacy", "依存先を資料から把握", { access: "joint" }, req),
        assumption("fullflow", "通し実行・手動照合", "integration", "単独実行・直接照合", { execution: "through" }, req),
      ],
      factors: [
        factor("business_effort", ["cross_policy"], "human", "requirements", 1.5, "同じ判断を複数部門の規程と突き合わせる。"),
        factor("ai_effort", ["limited_ai"], "human", "build", 1.5, "8人時のうち、人による仕様照合に4人時を追加。"),
        factor("joint_effort", ["limited_joint", "legacy_links"], "human", "build", 1.875, "参照制限で12人時、依存先の調査も必要な場合は15人時。"),
        factor("extra_read", ["legacy_links"], "input", "build", 1.5, "既存仕様の依存先調査に使う30万トークンの読み込みが1.5倍。"),
        factor("test_setup", ["fullflow"], "human", "setup", 3, "接続先に合わせた配備・データ準備が2人時から6人時になる。"),
        factor("test_judgment", ["fullflow"], "human", "execution", 2, "操作と手動照合が1件あたり1人時増える。"),
      ],
      tasks: [
        task("requirements", "規程の整理と業務判断", "business", [], req, "代表例を業務責任者が承認している。", [
          quantity("common", "human", "engineer", 2), quantity("rules", "human", "engineer", 2, "rules"),
          quantity("input", "input", "ai", 100000, "rules"), quantity("output", "output", "ai", 20000, "rules"),
        ]),
        task("design", "認証と履歴の設計", "design", ["requirements"], req, "申請の状態遷移と権限の設計が合意済み。", [
          quantity("design", "human", "engineer", 8), quantity("input", "input", "ai", 200000), quantity("output", "output", "ai", 40000),
        ]),
        task("build", "既存仕様の調査と実装・レビュー", "build", ["design"], req, "申請・承認・履歴照会が実装され、差分のレビュー済み。", [
          quantity("build", "human", "engineer", 8), quantity("input", "input", "ai", 300000), quantity("output", "output", "ai", 60000),
        ]),
        task("setup", "結合環境の初回配備・接続", "environment", ["build"], req, "試験に必要な設定とデータを準備済み。", [
          quantity("setup", "human", "engineer", 2), quantity("licence", "fee", null, 4000),
        ], { environment: "integration" }),
        task("execution", "受入ケースの実行・判定", "test", ["setup"], req, "各ケースを実行し期待値との照合を完了。", [
          quantity("cases", "human", "engineer", 1, "runs"), quantity("input", "input", "ai", 50000, "cases"),
          quantity("output", "output", "ai", 10000, "cases"),
        ], { environment: "integration" }),
        task("restore", "失敗時の状態復旧", "test", ["setup"], req, "必要に応じて入力と中間状態を復旧する。", [
          quantity("recovery", "human", "engineer", 2, "reruns"),
        ], { environment: "integration" }),
        task("delivery", "導入と受入の確認", "delivery", ["execution", "restore"], req, "利用開始の手順と受入結果を共有済み。", [
          quantity("delivery", "human", "engineer", 4), quantity("input", "input", "ai", 100000),
        ]),
      ],
      tests: [{ id: "acceptance", label: "申請・承認の受入試験", environment: "integration", requirements: req,
        method: "申請者・承認者の許可と拒否、履歴照会を確認。試験環境によって操作・結果照合の方法が変わる。",
        cases: "cases", reruns: "reruns", setup: ["setup"], execution: ["execution"], recovery: ["restore"],
        mandatory: [{ label: "権限外の履歴照会", expected: "履歴が表示されない。", requirements: ["history"] },
          { label: "規程に基づく承認", expected: "承認され、状態が履歴に残る。", requirements: ["approval"] }] }],
    };
  }

  function knowledge({ withUsage = false } = {}) {
    const inputs = [
      variable("batches", "移行対象の部署数", "1", 2),
      variable("search_cases", "検索の固有試験ケース", "1", 8, 6, 14, "bounds"),
      variable("curation", "受入条件の合意に必要な確認", "人時", 12, 8, 18),
      variable("migration_hours", "文書移行と突合の一部署分", "人時", 10, 8, 16),
      variable("wait", "検証用文書の回答待ち", "暦日", 2),
    ];
    const bundle = demo("sample_knowledge", "文書検索・閲覧権限システム", knowledgeRfp,
      "規程と議事録の取込・更新、部署ごとの移行、権限内の文書検索、出典表示と受入までを見積もる。", "全社共通の文書管理基盤の刷新", inputs);
    const req = ["documents", "search"];
    if (withUsage) bundle.aiUsage = { mode: "legacy", lines: [
      ...developmentUses("build", 8, 5),
      { id: "setup_manual", task: "setup", purpose: "test", status: "none", source: "試験担当者が環境と検証文書を準備" },
      { id: "search_checks", task: "search_test", purpose: "test", status: "priced", count: "search_cases",
        runs: 1, calls: 1, inputTokens: 10000, source: "各ケースで検証文書を1回読み込み、出典と権限の判定は担当者が実施" },
      { id: "handover", task: "delivery", purpose: "docs", status: "none", source: "業務担当者が移行報告を確認して引き継ぐ" },
    ] };
    return { ...bundle,
      requirements: [
        { id: "documents", label: "文書の取込と更新", acceptance: "担当部署の既存文書を移し、更新履歴が確認できる。",
          basis: "stated", quote: "担当者は取り込んだ文書を更新でき" },
        { id: "search", label: "閲覧権限に従った検索", acceptance: "閲覧可能な出典が表示され、権限外の文書が結果に出ない。",
          basis: "stated", quote: "閲覧権限を守って検索できる" },
      ],
      questions: [
        { id: "migration", label: "既存文書は何部署分を移行しますか？", owner: "情報管理担当", checkHours: 1,
          impact: "移行・目視照合の対象件数とAIの読込量が変わります。", defaultOption: "pilot", options: [
            { id: "pilot", label: "先行2部署", values: { batches: states(2) } }, { id: "all", label: "対象6部署", values: { batches: states(6) } },
          ] },
        { id: "standard", label: "検索結果の受入基準に第三者確認が必要ですか？", owner: "情報管理担当", checkHours: 2,
          impact: "確認に使う文書の入手時期と、関連度・権限判定のテスト量に影響します。", defaultOption: "internal", options: [
            { id: "internal", label: "社内確認", values: { wait: states(2) } },
            { id: "extended", label: "第三者確認・5日待ち", values: { wait: states(5) } },
            { id: "blocked", label: "検証用文書を提供できない", blocks: ["search_test"] },
          ] },
      ],
      conditions: [assumption("external_review", "受入の第三者確認", "quality", "業務担当者が見本で確認", { standard: "extended" }, ["search"])],
      factors: [factor("quality_review", ["external_review"], "human", "search_test", 1.6, "出典ごとの判定根拠を第三者へ提示する。")],
      tasks: [
        task("rules", "閲覧権限と検索基準の合意", "business", [], req, "権限表、代表クエリと期待結果を合意済み。", [
          quantity("review", "human", "analyst", "curation"), quantity("input", "input", "ai", 200000),
        ]),
        task("build", "取込と権限付き検索の実装", "build", ["rules"], req, "取込、更新、検索、出典参照が結合できる。", [
          quantity("build", "human", "engineer", 40), quantity("input", "input", "ai", 960000), quantity("output", "output", "ai", 160000),
          quantity("assist", "agent", "ai", 2),
        ]),
        task("migration", "既存ファイルの部署別移行", "build", ["rules"], req, "取込件数と権限が部署ごとに突き合う。", [
          quantity("migration", "human", "engineer", "migration_hours", "batches"), quantity("input", "input", "ai", 90000, "batches"),
        ]),
        task("access", "検証文書の提供待ち", "environment", ["rules"], req, "試験に使える文書と権限表が届く。", [], { wait: "wait" }),
        task("setup", "検索環境・検証文書の準備", "environment", ["build", "access"], req, "検証用の権限と文書を準備済み。", [
          quantity("setup", "human", "tester", 4),
        ], { environment: "integration" }),
        task("search_test", "文書取込・検索の受入試験", "test", ["setup", "migration"], req, "許可と拒否、出典の期待結果を照合済み。", [
          quantity("review", "human", "tester", 1, "search_cases"), quantity("input", "input", "ai", 10000, "search_cases"),
          quantity("occupancy", "equipment", "integration", 0.25, "search_cases"),
        ], { environment: "integration" }),
        task("delivery", "移行・検索の受入と引継ぎ", "delivery", ["search_test"], req, "移行報告と運用の引継ぎが完了。", [
          quantity("delivery", "human", "analyst", 6),
        ]),
      ],
      tests: [{ id: "search_accept", label: "文書検索と権限の受入試験", environment: "integration", requirements: req,
        method: "対象部署、文書種、利用者権限を変えて検索結果と出典を確認する。",
        cases: "search_cases", setup: ["setup"], execution: ["search_test"],
        coverageModel: { parameters: { "権限": ["許可", "拒否"], "文書種": ["規程", "議事録"], "部署": ["自部署", "別部署"] }, strength: 2 },
        mandatory: [{ label: "権限外の文書を検索", expected: "結果一覧と出典に表示されない。", requirements: ["search"],
          assignment: { "権限": "拒否", "文書種": "議事録", "部署": "別部署" } },
        { label: "移行した規程の変更を検索", expected: "更新した規程の出典を参照できる。", requirements: req }],
      }],
    };
  }

  const api = { approval, knowledge, pricing };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.KakudoSystemExamples = api;
})(typeof module === "object" && module.exports ? require("./system-pricing.js") : globalThis.KakudoSystemPricing);
