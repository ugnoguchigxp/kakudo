(function () {
  "use strict";

  // explicitly counted scope signals and separate acceptance deliverables for each stage
  const stages = {
    requirements: ["要求分析", "要求一覧", "対象範囲と受入基準を承認", "design", "requirements", 0.18, 0.42],
    fit: ["Fit & Gap分析", "適合・差異表", "各差異に対応方針または確認先がある", "design", "gaps", 0.22, 0.48],
    architecture: ["アーキテクチャ設計", "構成図・設計判断", "境界、運用方針、非機能要件をレビュー", "design", "components", 0.25, 0.53],
    detail: ["詳細設計", "コンポーネント詳細設計", "入出力と例外条件を確定", "development", "rules", 0.52, 0.82],
    implementation: ["実装", "動作する変更と差分", "変更がビルドされ詳細設計の例を満たす", "development", "units", 0.77, 1, ["build"], true],
    review: ["コードレビュー", "レビュー記録", "人が受入基準と変更差分を照合し指摘を解消", "review", "units", 0.08, 0.4, ["review"]],
    unit: ["単体テスト", "境界値・正常異常系のテスト", "対象ルールの全ケースが成功", "development", "unitCases", 0.73, 0.95, ["build"], true],
    integration: ["結合テスト", "連携テスト結果", "正常系・再送・障害復帰のケースが成功", "qa", "integrationCases", 0.35, 0.55, ["test", "external"]],
    system: ["システムテスト", "受入試験結果", "全必須シナリオが成功し顧客が結果を確認", "qa", "acceptanceCases", 0.12, 0.45, ["test"]],
    regression: ["回帰テスト", "影響範囲の回帰結果", "既存の保護対象ケースが成功", "qa", "regressionCases", 0.38, 0.62, ["test"], true],
    performance: ["性能テスト", "負荷試験結果", "要求に記載した負荷と応答時間を満たす", "qa", "loadCases", 0.15, 0.5, ["test"]],
    security: ["セキュリティ対応", "権限・運用確認票", "対象の権限と監査項目を担当者が承認", "platform", "controls", 0.16, 0.52],
    migration: ["データ移行", "移行スクリプト・突合結果", "移行件数とサンプル値が照合基準を満たす", "data", "entities", 0.55, 0.77, ["test", "build"], true],
    infrastructure: ["インフラ構築", "環境設定と構成管理", "環境再作成と復旧手順を検証", "platform", "environments", 0.63, 0.88, ["build"], true],
    environment: ["環境準備", "共有開発・検証環境", "権限と結合先への疎通を確認", "platform", "environments", 0.38, 0.68, ["build"]],
    release: ["リリース", "切替手順と完了記録", "承認と切り戻し確認を経て公開", "platform", "releases", 0.10, 0.42, ["merge"]],
    handover: ["運用移管", "運用手順と引き継ぎ記録", "運用担当が障害一次対応を再現", "design", "handoffs", 0.38, 0.64],
    management: ["プロジェクト管理", "進捗・リスク・判断記録", "各マイルストーンで状況と判断を共有", "design", "milestones", 0.10, 0.31],
    coordination: ["顧客・ベンダー調整", "合意記録・回答記録", "外部依存の回答と検収日を記録", "design", "workshops", 0.03, 0.21],
  };
  const coefficients = Object.fromEntries(Object.keys(stages).map((key, i) => [key, "E-" + String(i + 1).padStart(3, "0")]));
  const resourceStages = ["detail", "implementation", "review", "unit", "integration"];
  const unitLabels = {
    requirements: "要求", gaps: "差異", components: "構成要素", rules: "仕様ルール", units: "実装単位",
    unitCases: "単体ケース", integrationCases: "結合ケース", acceptanceCases: "受入ケース",
    regressionCases: "回帰ケース", loadCases: "負荷条件", controls: "権限・監査項目", entities: "エンティティ",
    environments: "環境", releases: "切替単位", handoffs: "引継先", milestones: "マイルストーン", workshops: "調整会議",
  };

  const commonSkills = ["design", "development", "review", "qa", "data", "platform"];
  const people = [
    ["P01", "設計・開発 A", 96000, 0.78, 1.15, ["design", "development", "review", "platform"], 8],
    ["P02", "開発・データ B", 82000, 0.95, 1.04, ["development", "review", "data", "platform"], 16],
    ["P03", "品質・運用 C", 83000, 0.84, 1.06, ["qa", "platform", "review", "design"], 4],
    ["P04", "開発・品質 D", 73000, 0.88, 0.98, ["development", "qa", "review", "data"], 4],
    ["P05", "開発・基盤 E", 78000, 0.72, 1.01, ["development", "platform", "data"], 8],
    ["P06", "業務・品質 F", 69000, 0.75, 0.94, ["design", "qa", "review"], 2],
    ["P07", "開発支援 G", 88000, 0.85, 1.03, commonSkills, 8],
    ["P08", "開発支援 H", 91000, 0.78, 1.09, commonSkills, 8],
  ].map(([id, name, dayRate, allocation, ability, skills, maxAgents], index) => ({
    id, name, skills, dayRate, maxAgents, external: index >= 6,
    availability: { low: allocation * 0.75, base: allocation, high: Math.min(1, allocation * 1.1) },
    traditional: { low: ability * 0.83, base: ability, high: ability * 1.16 },
    skillRates: { [skills[0]]: 1.11, [skills.at(-1)]: 1.05 },
    aiSkills: { context: index % 2 ? 1.04 : 0.91, decomposition: 1.02, toolSelection: 0.97,
      automation: index % 2 ? 1.14 : 0.96, codebase: 0.97, debugging: 1.05, review: skills.includes("review") ? 1.12 : 0.9,
      errorDetection: skills.includes("qa") ? 1.13 : 0.99 },
  }));

  function requirement(id, label, primary, counts, options = {}) {
    const { units = primary, rules = units, unitCases = rules * 2, integrationCases = units, ...extra } = counts;
    return { id, label, size: { unit: options.unit ?? "実装単位", value: primary },
      metrics: { units, rules, unitCases, integrationCases, ...extra },
      stages: options.stages ?? resourceStages,
      subject: options.subject ?? "",
      source: { kind: "synthetic-spec", document: "Kakudo 合成RFP", location: id, certainty: "source" },
    };
  }

  function project(id, title, description, stack, deadline, budget, requirements, options = {}) {
    return {
      id, family: id, title, description, stack, start: "2026-12-07", deadline, budget,
      requirements, quality: options.quality ?? "必須受入ケース合格・重大欠陥ゼロ",
      acceptance: options.acceptance ?? "受入試験全件合格、未解決の重大な指摘が0件",
      outside: options.outside ?? ["24時間365日の有人監視", "多言語展開"],
      constraints: options.constraints ?? ["テスト用と本番用の認証情報を分離", "検収時に操作と復旧の手順を提示"],
      external: options.external ?? [{ id: "customer", label: "検収担当からの回答", ledger: "Q-001" }],
      counts: { gaps: 3, environments: 2, acceptanceCases: 11, controls: 6, handoffs: 2,
        milestones: 4, workshops: 5, releases: 1, loadCases: 2, ...options.counts },
      release: options.release ?? "単一リリース", novelty: options.novelty ?? "新規",
      complexity: options.complexity ?? "中", reuse: options.reuse ?? "部分再利用", people,
    };
  }

  const projects = [
    project("web", "新規Webアプリケーション開発", "架空のアーク商事で、社内の備品申請と承認をWebへ移行します。", "TypeScript/PostgreSQL", "2027-05-07", 165, [
      requirement("R-01", "備品の台帳・検索・権限付き更新", 9, { rules: 13, unitCases: 20, integrationCases: 6 }, { subject: "catalog" }),
      requirement("R-02", "管理者の承認・却下・通知", 6, { rules: 11, unitCases: 18, integrationCases: 7 }, { subject: "approval" }),
      requirement("R-03", "権限、監査ログ、利用状況レポート", 5, { rules: 8, unitCases: 12, integrationCases: 5 }, { subject: "audit" }),
    ], { acceptance: "承認・取り消しを含む受入ケースがすべて成功。500同時接続で検索のP95が500ms以内。" }),
    project("change", "既存システムの改修", "請求システムの丸め規則を変更し、照会結果とCSV出力の整合性を保ちます。", "Java/Oracle", "2027-06-18", 190, [
      requirement("R-01", "請求締めと税額の端数処理を更新", 12, { rules: 19, unitCases: 34, integrationCases: 8, regressionCases: 18 },
        { stages: [...resourceStages, "regression"] }),
      requirement("R-02", "既存帳票・再発行・夜間バッチで互換維持", 7, { rules: 14, unitCases: 24, integrationCases: 7, regressionCases: 26 },
        { stages: [...resourceStages, "regression"] }),
    ], { novelty: "改修", complexity: "高", counts: { gaps: 8, controls: 8 } }),
    project("if", "異種システム間のIF開発", "受注管理から出荷システムへ、確認済みの送付先と出荷明細を連携します。", "Python/OpenAPI", "2027-05-31", 165, [
      requirement("R-01", "出荷依頼 API 認証・再送制御", 6, { rules: 9, unitCases: 16, integrationCases: 10, operations: 3 },
        { subject: "carrier" }),
      requirement("R-02", "受注明細のデータ変換・マスターデータ照合", 8,
        { rules: 13, unitCases: 26, integrationCases: 9, fields: 22, mappings: 15, transformations: 7, lookups: 3 }, { subject: "carrier" }),
      requirement("R-03", "障害復旧・例外キュー・突合の確認", 5,
        { rules: 7, unitCases: 16, integrationCases: 8, exceptions: 6, stateTransitions: 4 }, { subject: "carrier" }),
    ], { counts: { gaps: 7, workshops: 7 }, external: [{ id: "carrier", label: "外部出荷APIの仕様回答・ステージング利用枠", ledger: "Q-001" }],
      constraints: ["既存ERPのDBを直接更新しない", "メッセージの再送は冪等に処理"], outside: ["ERPの業務画面改修", "過年度受注の移行"] }),
    project("cloud", "クラウドインフラ構築", "新しい顧客ポータルに、ネットワーク、監視、バックアップと復旧手順を用意します。", "Terraform/AWS", "2027-05-25", 143, [
      requirement("R-01", "ネットワークと実行基盤をIaC化", 7, { environments: 3, rules: 11, unitCases: 15, integrationCases: 10 },
        { stages: [...resourceStages, "infrastructure"] }),
      requirement("R-02", "監視、監査、バックアップと復旧手順", 8, { environments: 2, rules: 9, unitCases: 12, integrationCases: 9 },
        { stages: [...resourceStages, "infrastructure"] }),
    ], { counts: { controls: 12, loadCases: 4, environments: 3 }, acceptance: "本番相当環境をコードから再構築。復旧演習のRTOが2時間以内、監査証跡を確認。" }),
    project("migration", "データ移行", "旧顧客台帳の履歴を新しいCRMへ移し、異常値を隔離して件数・金額を突合します。", "Python/PostgreSQL", "2027-05-27", 153, [
      requirement("R-01", "取引先・担当者・活動履歴のデータ変換", 6, { entities: 8, rows: 420000, rules: 14, unitCases: 20, integrationCases: 11 },
        { stages: [...resourceStages, "migration"], subject: "legacy" }),
      requirement("R-02", "重複除去、例外処理、再移行と件数突合", 6, { entities: 3, rows: 180000, rules: 16, unitCases: 25, integrationCases: 10 },
        { stages: [...resourceStages, "migration"], subject: "legacy" }),
    ], { external: [{ id: "legacy", label: "データ提供と不整合データの確認", ledger: "Q-003" }],
      acceptance: "全対象エンティティの件数一致。金額差ゼロ、異常データは例外一覧で説明できる。" }),
    project("rollout", "複数拠点へのシステム展開", "架空の倉庫5拠点に在庫アプリを展開し、疎通確認と現地での受入を行います。", "TypeScript/PostgreSQL", "2027-06-28", 190, [
      requirement("R-01", "先行2拠点の設定とバーコード端末確認", 7, { environments: 2, sites: 2, rules: 10, unitCases: 15, integrationCases: 8 },
        { stages: [...resourceStages, "infrastructure"], subject: "local" }),
      requirement("R-02", "後続3拠点のデータ投入と現地UAT", 9, { entities: 3, sites: 3, rows: 90000, rules: 12, unitCases: 16, integrationCases: 12 },
        { stages: [...resourceStages, "migration", "regression"], subject: "local" }),
    ], { counts: { handoffs: 5, releases: 5, workshops: 12, milestones: 7, environments: 5 },
      external: [{ id: "local", label: "現場担当との作業枠調整", ledger: "Q-001" }], release: "5拠点に段階展開" }),
    project("agents", "AIエージェント主体のソフトウェア開発", "共通規約とテスト環境がある環境で、業務用の複数クライアントと問い合わせ画面を開発します。", "TypeScript/OpenAPI", "2027-05-28", 155, [
      requirement("R-01", "APIクライアントと型定義生成", 12, { rules: 14, unitCases: 24, integrationCases: 10, operations: 10 }),
      requirement("R-02", "業務照会・フィルタ・例外表示", 9, { rules: 12, unitCases: 22, integrationCases: 8 }),
      requirement("R-03", "運用トレースとテストデータ作成", 5, { rules: 8, unitCases: 16, integrationCases: 5 }),
    ], { reuse: "既存規約とテストあり", counts: { gaps: 2 } }),
    project("sdk", "共通SDK・プラットフォーム開発", "認証・データ変換・ログの共通SDKと、後続案件で使うテスト・モックを整備します。", "Python/OpenAPI", "2027-06-02", 182, [
      requirement("R-01", "共通認証、APIクライアントとデータ変換SDK", 10, { packages: 3, rules: 14, unitCases: 28, integrationCases: 10 }),
      requirement("R-02", "リファレンス、モックAPI・自動テスト基盤", 9, { environments: 2, packages: 2, rules: 13, unitCases: 26, integrationCases: 9 },
        { stages: [...resourceStages, "infrastructure"] }),
    ], { counts: { handoffs: 4, controls: 10 }, acceptance: "利用チーム2組が共通SDKとモックだけで連携先サンプルを動かせる。" }),
  ];

  const teamModes = {
    traditional: "従来型チーム",
    uniform: "AIを一律導入",
    random: "無作為配置",
    single: "20倍の人材を1名配置",
    small: "少人数のAI専門家",
    specialists: "並列運用の専門家",
    optimized: "適合性で配置",
  };

  const presets = [
    ["traditional", "全員が従来型開発", "if", "traditional"],
    ["different", "AI活用の個人差", "if", "random"],
    ["chance", "高度な人材の出現確率", "if", "random", { headcount: 8 }],
    ["twenty", "20倍の人材が1名", "if", "single"],
    ["small", "少人数のAIチームと従来チーム", "web", "small"],
    ["optimized", "AI適合性による配分", "if", "optimized"],
    ["review", "レビューの処理待ち", "agents", "single", { agents: 8, objective: "effort", resources: { review: 1 } }],
    ["parallel", "過剰並列による統合負荷", "agents", "specialists", { agents: 32, resources: { model: 32 } }],
    ["quality", "品質問題による手戻り", "agents", "single", { reworkScale: 6, environment: { modelQuality: 0.38, docs: 0.46, tests: 0.43 } }],
    ["reciprocal", "平均倍率による過小見積", "if", "random"],
    ["sdk", "SDK・自動テストへの投資", "sdk", "specialists", { agents: 8 }],
    ["calibrated", "実績による分布の更新", "if", "random", { useCalibration: true }],
    ["departure", "キーパーソンの離脱", "if", "single", { departure: true }],
    ["vendor", "外部回答待ちが支配的", "if", "single", { vendorDelay: 74 }],
    ["analogy", "類似案件で見積の偏りを確認", "change", "optimized"],
  ].map(([id, label, project, team, settings = {}]) => ({ id, label, project, team, settings }));

  function buildTeam(project, mode, headcount) {
    const roster = project.people ?? people;
    const count = headcount ?? ({ small: 3, specialists: 4 }[mode] ?? 6);
    const fixed = multiplier => ({ kind: "discrete", rows: [{ multiplier, probability: 1 }] });
    const selected = roster.slice(0, count).map((person, i) => {
      if (mode === "uniform") return { ...person, distribution: fixed(2) };
      if (mode === "single" && i === 1) return { ...person, distribution: fixed(20), maxAgents: 32 };
      if (mode === "small" || mode === "specialists") {
        return { ...person, dayRate: person.dayRate * 1.24, maxAgents: 32,
          distribution: fixed(i < 2 ? (i ? 20 : 5) : 5) };
      }
      return { ...person };
    });
    if (count < 3 && project.people === people) {
      return selected.map(person => ({ ...person, skills: commonSkills }));
    }
    return selected;
  }

  function inferRequirements(text, source = "貼り付けた仕様") {
    const lines = text.split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !line.startsWith("#")).slice(0, 20);
    if (!lines.length) throw new Error("要求事項を1行以上入力してください。");
    return lines.map((line, i) => {
      const label = line.replace(/^(?:[-*+]\s+|\d+[.)]\s*)/, "").slice(0, 500);
      const extra = [];
      if (/移行|ETL|migration/i.test(label)) extra.push("migration");
      if (/基盤|クラウド|インフラ|IaC|環境|infrastructure/i.test(label)) extra.push("infrastructure");
      if (/改修|回帰|互換|refactor/i.test(label)) extra.push("regression");
      return { ...requirement("INPUT-" + (i + 1), label, 1,
        { units: 1, rules: 1, unitCases: 2, integrationCases: 1, entities: 1, environments: 1, regressionCases: 2 },
        { stages: [...resourceStages, ...extra] }),
        source: { document: source, location: "項目 " + (i + 1), certainty: "source", kind: "requirements-text" } };
    });
  }

  const api = { stages, resourceStages, coefficients, unitLabels, projects, people, teamModes, presets, buildTeam, inferRequirements };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.EffortScenarios = api;
})();
