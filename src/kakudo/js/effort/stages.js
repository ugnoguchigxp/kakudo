(() => {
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

  const api = { stages, coefficients, resourceStages, unitLabels };
  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).effort ??= {}).stages = api;
})();
