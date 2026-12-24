# 実装計画の一覧

[README に戻る](../README.md)

このフォルダーには、機能ごとの実装計画と設計メモを置いています。どれも書いた時点の記録です。デモの分類名（「開発スイート」「生産工程スイート」など）やファイルの場所は当時のままで、今の README とは異なる場合があります。現在の分類は [デモ一覧](../docs/demos.md) を見てください。

2026年12月12日に、既存の計画をコード・テスト・文書と照らし合わせて実装状況を確認しました。実装を始める前の計画は「未着手」としています。

- **完了**：計画の主な成果物が、コードとテストにあります。
- **完了（実データは未）**：合成データでの検証までは終わっていて、実案件や実データでの評価が残っています。
- **一部**：主な成果物の一部がまだありません。
- **参考**：実装を含まない提案や設計メモです。

## 進行中・残りがあるもの

| 計画 | 状態 | 日付 | 内容 | 残っていること |
| --- | --- | --- | --- | --- |
| [開発AIのトークン見積もり](software-system-estimation-token-implementation-plan.md) | 一部 | 2026-12-13 | 人時を固定して、調査・計画・再読・手戻り・リファクタリング・再試験の使用量と費用を比較。[17条件の検算](effort-estimation-validation/token-scenarios-89a842b.csv)と実績照合を実装 | 初見RFPの実モデル試験と、独立した20案件・2群以上での10倍の仮説と用途別の予測の検証 |
| [開発見積もりの品質改善](software-system-estimation-quality-implementation-plan.md) | 一部 | 2026-12-13 | [12領域の再評価](effort-estimation-validation/README.md)は暫定94点。新規RFPのAstra単価、試験、日程、予算、実績、版管理、公開経路を改善 | I04は初見の実モデル試験で未達。別資料での独立評価と実案件の検証が残る |
| [異種システムIF連携の実装計画](semantic-integration-openapi-implementation-plan.md) | 一部 | 2026-12-13 | [OpenAPI持込画面](../examples/semantic-integration/openapi.html)とローカルSDKで比較・再開。分割出荷のERP反映と按分、正解表と設計版の照合、公開仕様5系列を検証。[再レビュー](semantic-integration-validation/2026-12-13-acceptance-review/README.md)で総合暫定89点、受入60点。[架空案件の決定表と正解表](semantic-integration-validation/2026-12-13-fictional-materials/README.md)と[取得元ルール付きの4案件、335項目の校正](semantic-integration-validation/2026-12-13-source-policy/README.md) | [ロードマップ](semantic-integration-roadmap.md)の業務承認・独立した正解表、運用実績、校正、初見・実案件の検証が残る |
| [物流の計算の TypeScript 化と 3D 試作](logistics-3d-prototypes-design.md) | 完了 | 2026-12-25 | 倉庫の計算4ファイルの TypeScript 化、倉庫ピッキングの3D再生、フォークリフトの死角の表示。React を使う範囲も定める | GitHub での CI の確認。ほかの分野へ広げるかの判断 |
| [SDK 共通部品化](sdk-component-commonization-implementation-plan.md) | 未着手 | 2026-12-13 | SDK の6件の重複を小さな部品にまとめる | ドメインごとの切り替えと既存結果の照合 |
| [意思決定支援の SDK 化](decision-support-sdk-implementation-plan.md) | 完了（実データは未） | 2026-12-12 | 利用者別の案内、AI 評価の資料収集、環境診断、費用対効果、Python SDK、計算と画面処理の共通化 | 初見利用者による操作時間と実案件での導入効果の計測 |
| [生産工程デモの改修](production-suite-implementation-plan.md) | 一部 | 2026-12-07 | 製造・物流の 7 デモの改修 | 項目 8：3D プリンターの確認実験の結果を、樹脂製造の歩留まりデモへ渡す |
| [改善計画 A〜D](implementation-plan.md) | 完了（実データは未） | 2026-12-05 | 誤採用の防止、導線、CI、配布、計測 | C：実案件での計測 |
| [テスト集合の最適化](test-optimization-implementation-plan.md) | 完了（実データは未） | 2026-12-07 | プロジェクトの変更から、推奨するテストと実行計画を出す | 段階 5：実リポジトリでの評価 |
| [ソフトウェア開発見積もり](software-system-estimation-implementation-plan.md) | 完了（実データは未） | 2026-12-13 | RFPからの人時・AIトークン・費用・期間の見積もりと初回予測の実績照合 | 段階5の集計は合成例で検証。[実案件での精度と補正効果](effort-estimation-validation/README.md)は未評価 |
| [RFP 提案の品質改善](rfp-decision-quality-implementation-plan.md) | 完了（実データは未） | 2026-12-10 | 原文の証拠、失効の判定、損失の比較、実績での校正 | 項目 6：実案件での校正。合成データでの結果は [rfp-validation](rfp-validation/) |
| [工場間輸送と空容器回収](manufacturing-logistics-optimization-implementation-plan.md) | 完了（実データは未） | 2026-12-08 | 便の計画・検証・変更案 | 段階 5：協力先の実データでの試行 |

## 完了したもの

| 計画 | 日付 | 内容 |
| --- | --- | --- |
| [初期開発計画](plan.md) | 2026-12-03 | 仮定台帳、CP-SAT による選択、Z3 による検証、推定幅での比較 |
| [Kakudo MCP と Eumenes の連携](eumenes-mcp-implementation-plan.md) | 2026-12-06 | MCP サーバーと 3 操作の入出力 |
| [デモ部品の共通化](component-commonization-implementation-plan.md) | 2026-12-07 | 整形・表・グラフ・CSS・台帳生成の共通部品 |
| [プロジェクト記録の設計](project-store-design.md) | 2026-12-07 | デモの結果をローカルの SQLite に記録する |
| [倉庫のピッキングと補充](warehouse-picking-implementation-plan.md) | 2026-12-07 | 可動棚倉庫のシミュレーター |
| [矛盾する要件の診断](constraint-repair-implementation-plan.md) | 2026-12-07 | 矛盾する条件の組と、費用の少ない修正 |
| [RFP 検証（第 2 世代）](rfp-verification-implementation-plan.md) | 2026-12-10 | 案件の版、実行履歴、成立の判定、期限別の選択肢 |
| [PoC の記録の検索](poc-knowledge-base-implementation-plan.md) | 2026-12-10 | 過去の PoC 検証の検索と統計 |
| [表データの予測検証（TabuLens）](tabular-prediction-implementation-plan.md) | 2026-12-11 | TabuLens の移植と、業務課題での予測の検証 |
| [確認の順番と判断の期限](decision-timing-and-question-priority-implementation-plan.md) | 2026-12-12 | RFP で次に確かめる事項と、その期限 |
| [教室の冷房の熱流体計算](classroom-cooling-fluid-simulation-implementation-plan.md) | 2026-12-12 | 3D の熱流体計算と、予冷 2 案の比較 |
| [プロジェクト価値評価](project-value-evaluation-implementation-plan.md) | 2026-12-12 | AI によるプロジェクト評価と記録 |
| [工程の渋滞周期](workflow-delay-fft-implementation-plan.md) | 2026-12-12 | FFT で渋滞の周期を判定する |
| [各ドメインの SDK 化](domain-sdk-implementation-plan.md) | 2026-12-13 | 33件のデモから計算・判定を本体へ集約し、独自入力での利用と配布物を検証 |

## 参考

| 文書 | 日付 | 内容 |
| --- | --- | --- |
| [デモ部品の共通化の提案](component-commonization-proposal.md) | 2026-12-07 | 共通化の提案。実施結果は「デモ部品の共通化」にあります |
