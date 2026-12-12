# examples の各ドメインを再利用できる SDK にする実装計画書

2026年12月13日作成。2026年12月13日に33件の移行と配布物の検証を完了した。結果は「検証と完了判定」に記録する。

[実装計画の一覧](README.md) ／ [デモ一覧](../docs/demos.md) ／ [SDK の利用ガイド](../docs/sdk.md)

## 1　目標と範囲

**利用者が自分のデータを渡し、デモと同じ計算、候補の比較、判定、根拠の確認までを、`examples/` のない環境で行えるようにする。** 各デモは SDK の利用例として、入力例を用意し、利用者の操作を受け取り、返された結果を表示する。

たとえば倉庫ピッキングでは、利用者が棚の配置、在庫、注文、搬送機を指定できる。経路の準備、補充の順序、納期判定、時刻ごとの状態復元は SDK が担う。デモに残るのは、比較用の倉庫を作る処理、方策の選択、再生操作と描画である。別の倉庫を試すためにデモのソースを編集する必要をなくす。

[デモ登録定義](../examples/shared/demo-navigation.js)の32件と、一覧外の取引照合を合わせた33件を対象にする。取引照合の公開範囲は変えない。`order-shipping`、`constraint-repair`、`workflow-delay` は入力例・検証資料として扱う。

[意思決定支援の SDK 化](decision-support-sdk-implementation-plan.md)の D・F と[デモの共通部品化](component-commonization-implementation-plan.md)で整えた機能を使う。今回の対象は各分野の業務ロジックである。画面の統一、CLI・MCP の全面改修、全計算の他言語への移植、モデルの精度改善は含めない。

## 2　何をどこに置くか

| 置き場所 | 担う処理 | 例 |
| --- | --- | --- |
| 本体の共通部品 | 複数の分野で意味と単位が一致する処理 | 乱数列、分布、台帳の実測反映、負荷プロファイルの読み取り |
| 本体のドメイン別 SDK | 入力検証、計算、制約、比較、推奨・保留とその根拠、結果の検証 | 倉庫の配車と在庫推移、SLO の達否、品質差の要因分解 |
| 各 `examples/<domain>/` | 入力例、画面の初期値、入力形式の変換、保存、描画、操作 | サンプル工場、単価表、フォーム、グラフ、再生速度 |
| `examples/shared/` | デモ間の表示・接続・生成処理 | DOM、表、グラフ、ナビゲーション、台帳からの JS ファイル生成 |

利用者が一つの判断を完了できるところまでを SDK に移す。たとえば画面で実行可能な案を絞って最安案を決めていれば、その絞り込みと同額時の選択も移す。表示順の変更や選択中の行の強調は画面に残す。一つの分野でだけ使う計算も、その分野の SDK として公開できる。

### 公開方法

- **Python**　[`kakudo.sdk`](../src/kakudo/sdk.py) の公開名は維持する。既存の `kakudo.<domain>` に計算があれば、その公開関数を整え、利用例とテストを追加する。新しい関数も該当する分野のモジュールに置く。基本の SDK だけを使うときに Node.js、MCP、機械学習モデルの読み込みを要求しない。
- **JavaScript**　`src/kakudo/js/<domain>/` を実装の正本とする。Node.js は `require`、ブラウザーは通常の `script` から `globalThis.Kakudo.<domain>.<module>` を使う。同じ実装を Worker からも読み込めるようにする。最初は依存ファイルを含む `js/` 一式を配布可能にし、npm 公開は別途判断する。
- **TypeScript**　表計算は `src/kakudo/ts/workbook/` に切り出し、React のないプロジェクトでビルドして実行できるようにする。表データ予測の Python 実装は既存のものを使う。

依存は「デモ・CLI・MCP → ドメイン別 SDK → 共通部品」の向きにする。別ドメインの計算が必要なら、その公開関数か版付きのデータ形式を使う。デモの起動・診断ツールとテストはサンプルを参照できる。SDK の計算から `examples/` のファイルやグローバル変数を参照する経路は、間接参照も含めてなくす。

### 入出力の約束

1. 必須入力、単位、値域、既定値の出所を関数ごとに記す。サンプルの係数や単価は呼び出し側が明示する。未知、ゼロ、対象外を区別し、不足した必須値をデモの値で埋めない。
2. 不正な形式は該当項目を示して拒否する。正しい入力でも判断できない場合は、不足する根拠、制約違反、探索打ち切りを区別する。実行可能性が未確認の案を最適と表示しない。
3. 既存の返り値を出発点にする。比較には採否と理由、試行には乱数の種と回数、台帳由来の値には出典と改訂を残す。表示用の丸めは判定後に行う。
4. 計算は DOM、保存先、通信、現在時刻に暗黙に依存させない。時計、観測関数、外部モデル、ソルバーが必要な場合は呼び出し側から渡せるようにする。入力の解釈と確認は利用側で行い、計算側は構造化した入力に規則を適用する。

### 利用例

以下は `js/` 一式をコピーした別プロジェクトでの呼び出し例。値は[既存の MCP 共通ケース](../tests/fixtures/kakudo-mcp-v1.json)から採る。

```js
const { evaluateSlo } = require("./js/performance/slo.js")
const result = evaluateSlo({ arrivalRps: 30, workers: 2, serviceMs: 40, targetMs: 300 })
console.log(result.status, result.p95Ms, result.sloLimitRps)
```

この条件では `within`、応答時間の95パーセンタイルは約177.34ミリ秒、目標を満たす上限は毎秒約39.40件になる。実測分布や負荷プロファイルから評価する場合は、適用するモデルとデータ不足の判定も SDK で行う。画面と MCP で同じ前提を使えば、同じ判定を得られるようにする。

## 3　移行順と完了条件

段階0の記録は各機能の移行直前に行う。最初は段階1の対象だけを記録し、配布物から計算を呼べるところまで進める。段階2では、計算式が中心の SLO と、状態遷移を持つ倉庫を選ぶ。この二つで移行手順を確かめてから、複数のデモやモデルにまたがる処理を移す。

| 段階 | 着手条件 | 作業順 | 次に進める状態 |
| --- | --- | --- | --- |
| 0　現状の記録 | なし | 対象機能の依存、入力例、出力、異常時の挙動、保存例を記録 | 移行前の関数とデモで結果を再現できる。MCP から使う機能はその出力も照合できる |
| 1　小さな計算の公開 | 0 | 確率・統計 → 品質の集計・分解 → HyperLogLog。既存の Python 機能は個別に公開範囲を確認 | 外部入力だけで3種の計算が動き、既存の読み込み経路も通る |
| 2　判定とシミュレーション | 1 | 負荷プロファイルの読み取り → SLO 評価 → 倉庫ピッキング | UI を介さず判定理由と時系列を得られ、同一条件で旧結果を再現できる |
| 3　推定と意思決定 | 1、2 の移行手順 | フェルミ推定 → 調査計画 → 新旧の開発見積もり | 比較から実測反映まで通り、両見積もりの単位、金額、日程と MCP の既存結果が保たれる |
| 4　負荷と運用 | 2 のプロファイル仕様 | 負荷推定 → データ配置・クラウド構成 → バッチ計画 → 障害復旧 | 出典と欠測を引き継ぎ、条件不足時の推奨保留を再現できる |
| 5　製造と物流 | 1 の品質分析、2 の状態遷移の検証 | 実験計画・品質の最適化 → 生産・検査 → 輸送・人員配置 | 目的値、資源・在庫の収支、違反理由を計算結果から照合できる |
| 6　空間モデルとその他の手法 | 1、2。各機能の追加依存を分離 | 経路・空間計算、熱計算、表計算、分類、質問選択を個別に移行 | 分野ごとの追加依存だけで使え、33件すべてで外部からの利用を確認できる |

表の順を既定とし、依存のない段階は独立して進められる。既存の Python 機能は、外部利用のテストと使い方が揃い、デモに業務判断が残っていなければ完了とする。確認のためだけにファイルを移動しない。

### 最初の4件の変更

| 差分 | 変更箇所と作業 | 合否を決める確認 |
| --- | --- | --- |
| 1　変更前の期待値 | [確率計算のテスト](../examples/shared/probability.test.cjs)と[品質分析のテスト](../examples/quality-decomposition/analysis.test.cjs)を基に、分位点と除外行の境界例、HyperLogLog の重複入力を追加する。ブラウザー・Node.js の利用箇所を記録 | 既存コードのままで、正常値、除外件数、重複、境界値のテストが通る |
| 2　確率・統計 | 確率計算を [`js/statistics/probability.js`](../src/kakudo/js/statistics/probability.js) に移す。配信設定と12デモ・13ページの参照を切り替える | 乱数列、分布、分位点のテストと、`examples/` を含めずに実行するテストが通る |
| 3　品質分析 | 集計、比較、寄与分解、区間推定を [`js/quality/analysis.js`](../src/kakudo/js/quality/analysis.js) に移す | 件数と不良数が (7, 1)、(4, 0)、(3, 4) の3行なら母数11、不良1、除外1行。最適化ライブラリなしで実行できる |
| 4　重複を除いた件数の推定 | `HyperLogLog` を [`js/statistics/hyperloglog.js`](../src/kakudo/js/statistics/hyperloglog.js) に移す | 同じ64ビットハッシュを再投入しても推定値が変わらない。ブラウザー ID や再生機能を必要としない |

差分2以降は一つの機能ごとに、本体への抽出、デモの切り替え、外部利用例の追加までを同じ変更に含める。既存の期待値は移行先の計算から再生成しない。

### 複数のデモから使う計算の切り出し

- **段階2**　[到着間隔の集計](../src/kakudo/js/workload/arrival-intervals.js)と負荷プロファイルの読み取りを `js/workload` に置き、SLO 評価と負荷推定から利用する。段階4でプロファイルの生成もここに加える。
- **段階3**　[情報価値の計算](../src/kakudo/js/information-value/value.js)を `js/information-value` に置き、調査計画と[開発見積もりの根拠評価](../src/kakudo/js/effort/evidence.js)から利用する。調査計画の画面やシナリオを読み込まずに、追加情報の価値を計算できるようにする。
- **段階4**　クラウドの料金表をバッチ計画の引数として渡す。拠点の設定例をデモ側で組み立て、[障害復旧の構成生成](../src/kakudo/js/incident/architecture.js)に渡す。別のデモの設定ファイルを直接読み込む依存をここで解消する。

## 4　ドメイン別の移行対象

左列は移行後の本体実装を示す。`js/` と `ts/` は `src/kakudo/` からの相対パス、`kakudo.` は Python のモジュール名を示す。

### ソフトウェア開発　11件

| 対象 | 段階 | 本体で提供する機能 | デモ側に残すもの |
| --- | --- | --- | --- |
| [プロジェクト価値評価](../src/kakudo/project_value/service.py) | 1 | 既存の `kakudo.project_value` で評価、前回比較、改善案を扱う。評価器を差し替えて検証する | 対象フォルダーの選択、評価器の接続、履歴の表示 |
| [開発見積もり](../src/kakudo/js/effort/system-estimate.js) | 3 | `js/effort` で入力整形、WBS、工数・費用・日程、追加回答による再計算。資料の取り込みは `kakudo.effort` を利用 | サンプル案件、体制、休日、単価、入力フォーム、レポート表示 |
| [異種システム連携](../src/kakudo/integration/__init__.py) | 1 | 既存の `kakudo.integration` で候補生成、対応付けの最適化、連携フローの組み立てと検証 | ERP・WMS の仕様例、検索結果の見本、模擬実行の操作 |
| [調査計画](../src/kakudo/js/information-value/plan.js) | 3 | `js/information-value` で比較結果からの起案、情報価値、予算・期限内の調査順、観測更新、実測案の生成 | 事前確率と調査候補の例、回答入力、分岐図 |
| [負荷推定](../src/kakudo/workload/analysis.py) | 4 | `kakudo.workload` で静的解析、`js/workload` で試行、実測との統合、プロファイル生成 | 対象の選択・取得、進捗、Worker の起動、保存 |
| [性能・SLO 評価](../src/kakudo/js/performance/slo.js) | 2 | `js/performance` で待ち行列・実測分布の評価、モデルの適用条件、達否と限界値の算出 | 入力フォーム、応答曲線の描画、評価記録の保存 |
| [データ配置](../src/kakudo/js/data-architecture/engine.js) | 4 | `js/data-architecture` で配置制約、費用、目的別順位、負荷分割、推奨の選択 | データセット例、価格の初期値、選定マップ |
| [クラウド構成](../src/kakudo/js/cloud/engine.js) | 4 | `js/cloud` で負荷の試行、候補評価、費用・達成率、パレート最適な候補の抽出 | 料金表と機種の例、価格の編集、散布図 |
| [テスト集合の最適化](../src/kakudo/test_optimization/planning.py) | 1 | 既存の `kakudo.test_optimization` で変更影響、予算内の計画、組み合わせ生成を提供 | プロジェクト選択、比較元の指定、ダウンロード |
| [グローバルバッチ計画](../src/kakudo/js/batch/analysis.js) | 4 | `js/batch` で暦、拠点別負荷、締切、配置と復旧の評価。構成評価は `js/cloud` を使用 | 拠点例、世界地図、ガントチャート |
| [障害診断・復旧](../src/kakudo/js/incident/engine.js) | 4 | `js/incident` で観測の整理、原因候補、復旧案の比較・検証。共通の時間計算は `js/batch` から利用 | 合成障害、観測の入力操作、経過表示 |

### 製造・物流　11件

| 対象 | 段階 | 本体で提供する機能 | デモ側に残すもの |
| --- | --- | --- | --- |
| [生産ライン](../src/kakudo/js/production-line/engine.js) | 5 | `js/production-line` で工程、作業者、炉、休憩を入力にしてシミュレーション、状態復元、案の比較 | 現行の5工程・勤務表の例、ラインの描画と再生 |
| [工程の渋滞周期](../src/kakudo/workflow_periodicity/analysis.py) | 1 | 既存の `kakudo.workflow_periodicity` の `detect_period` と `diagnose_cycle` を任意の工程ログに適用 | 生成ログの選択、表示区間、グラフ |
| [倉庫ピッキング・補充](../src/kakudo/js/warehouse/engine.js) | 2 | `js/warehouse` で経路準備、4方策、通路競合、在庫・納期、`simulate` と `snapshotAt` | 倉庫の生成例、方策の選択、地図、再生 |
| [製造品質の分析](../src/kakudo/js/quality/analysis.js) | 1・5 | `js/quality` で集計、層別比較、構成比と品質の寄与分解、区間推定を先行。施策の評価・最適化は段階5 | 工場データ例、比較軸の選択、ダッシュボード |
| [公差解析と選択組立](../src/kakudo/js/tolerance/engine.js) | 5 | `js/tolerance` で最悪値、二乗和平方根、共分散、感度、選択組立の評価 | 部品寸法の例、公差の入力、図示 |
| [集団検査](../src/kakudo/js/group-testing/optimization.js) | 5 | `js/group-testing` で検査計画、試行、見逃しリスクの上限と検査負荷の比較 | 工場の入力例、方式の説明、検査の再生 |
| [実験計画](../src/kakudo/js/experiment/engine.js) | 5 | `js/experiment` で候補生成、重複判定、予算、停止判定、実行可能な最良条件の選択。観測関数と評価基準を受け取る | 3D プリンター固有の因子、水準、模擬観測、操作画面 |
| [樹脂製造の歩留まり](../src/kakudo/js/polymer/planner.js) | 5 | `js/polymer` で物質収支、校正、順序・配分を計画。`kakudo.polymer` で [CP-SAT による求解](../src/kakudo/polymer/solver.py)を分離 | 樹脂・注文の例、バッチの図示 |
| [コンテナ積付け](../src/kakudo/js/shipping/planner.js) | 5 | `js/shipping` で入力正規化、在庫・日程・積付けの計画と `verifyShipment` による検証 | 貨物と航路の例、3D 表示 |
| [工場間輸送・空容器回収](../src/kakudo/manufacturing_logistics/planner.py) | 5 | 既存の `kakudo.manufacturing_logistics` の `plan` と `verify_result` を利用し、提案と収支を検証 | シナリオ選択、輸送計画の表示 |
| [工場人員計画](../src/kakudo/js/staffing/optimizer.js) | 5 | `js/staffing` で需要推定、シフト・予備人員の最適化、時系列を分けた検証 | サンプル実績、勤務条件の入力、シフト表 |

### 公共・暮らし　5件

| 対象 | 段階 | 本体で提供する機能 | デモ側に残すもの |
| --- | --- | --- | --- |
| [ごみ収集](../src/kakudo/js/collection/routing.js) | 6 | `js/collection` で道路網、回収量、車両容量を受け取り、経路と未収集量を評価 | 町の地形例、地図、車両表示 |
| [教室の冷房](../src/kakudo/cooling/thermal.py) | 6 | `kakudo.cooling` で熱負荷、温度推移、消費電力、運転計画を計算。追加依存を分離 | 教室の条件例、流体計算の記録と再生、プリセット出力 |
| [山岳捜索](../src/kakudo/js/search/planner.js) | 6 | `js/search` で空間分布、観測による確率更新、計画のシミュレーション | 仮想地形、シナリオ、地図表示 |
| [災害時の資源配分](../src/kakudo/js/disaster/simulation.js) | 6 | `js/disaster` で模擬条件下の資源配分と待ち時間を比較。最適化の実行環境を外から渡す | 仮想事例、設定画面、結果の可視化 |
| [群集流動](../src/kakudo/js/crowd/ctm.js) | 6 | `js/crowd` で経路網、流量・滞留、施策評価、流入出と人数の収支を扱う | 花火大会の会場例、混雑の描画 |

### データ分析と推定の手法　5件

| 対象 | 段階 | 本体で提供する機能 | デモ側に残すもの |
| --- | --- | --- | --- |
| [TabuLens](../src/kakudo/ts/workbook/index.ts) | 6 | `ts/workbook` で数式、依存グラフ、再計算、予測要求の生成と結果反映。予測は `kakudo.tabular_prediction` と `kakudo.tabulens` を利用 | React の表、選択状態、通信、グラフ |
| [問い合わせ分類](../src/kakudo/classification.py) | 6 | `kakudo.classification` で文字列・ベクトルの比較と分類。`kakudo.integration.retrieval` を再利用し埋め込み処理を差し替え可能にする | EC の問い合わせ例、モデル選択、予測後の正解との照合表示 |
| [フェルミ推定](../src/kakudo/js/estimation/fermi.js) | 3 | `js/estimation` で式の依存解決、単位検査、推定範囲、分布、調査対象の抽出。開発見積もりからも使う | 推定のお題、入力欄、比較表 |
| [質問による候補絞り込み](../src/kakudo/js/identification/engine.js) | 6 | `js/identification` で回答履歴から候補を順位付けし、次の質問と確定可否を求める | 題材、固有の質問文、対話演出、履歴の保存 |
| [HyperLogLog](../src/kakudo/js/statistics/hyperloglog.js) | 1 | `js/statistics` でハッシュの登録とユニーク数推定を提供 | 閲覧 ID の生成とハッシュ化、厳密な件数との比較、再生 |

### 一覧外　1件

| 対象 | 段階 | 本体で提供する機能 | デモ側に残すもの |
| --- | --- | --- | --- |
| [取引照合](../src/kakudo/reconciliation/report.py) | 1 | 既存の `kakudo.reconciliation` の `prepare`、`preflight`、`reconcile` で重複行を含む入力と前回結果を扱う | ファイル選択、アップロードの変換、例外一覧の表示と保存 |

## 5　移行時に守る既存の挙動

### 読み込みと配布

- HTML を直接開けるデモでは、`../../src/kakudo/js/…` を相対参照する。HTTP では[静的ファイルの配信処理](../examples/shared/serve-demo.cjs)に、公開する JS ファイルと URL の対応を追加する。対象は列挙したファイルの GET・HEAD に限り、現行の CSP を維持する。`src/` 全体は公開しない。
- [負荷推定の Worker](../examples/workload-analysis/simulation-worker.js) の `importScripts`、Node.js の `require`、ベンチマークも同じ差分で更新する。旧ファイル名や旧グローバル名を使う呼び出しがあれば、SDK に委譲するだけの互換処理を残し、最後の利用箇所の移行後に外す。
- 台帳の改訂解決と推定範囲の取得は [`kakudo.ledger`](../src/kakudo/ledger.py) を使う。[ledger_sync.py](../examples/shared/ledger_sync.py) から他の利用者にも必要な値の変換だけを抽出する。JS の出力形式、項目順、生成物の `--check` はデモ側に残す。
- [TypeScript の読み込み](../src/kakudo/project_typescript.cjs)は `KAKUDO_TYPESCRIPT_MODULE` の明示指定か SDK 側の依存を使う。テスト最適化と負荷推定で共用する。解析対象のプロジェクトからコンパイラを読み込まない。段階4の負荷推定でも走査範囲・件数・時間の上限を維持する。
- 品質最適化が参照する [HiGHS](../src/kakudo/js/quality/optimizer.js) は任意の実行環境として渡す。生成元とライセンス表示を維持する。教室の冷房で使う PyTorch・SciPy は[専用環境](../examples/classroom-cooling/pyproject.toml)で検証し、基本依存から外しておく。流体計算の記録と入力ハッシュは変更しない。

### 計算と保存データ

| 論点 | 移行方法 |
| --- | --- |
| 乱数と同順位 | クラウド構成とデータ配置の `mulberry32` は種が0なら1から始まる。共通の `randomGenerator(0)` と区別し、乱数を消費する順序も維持する。データ配置の最安同額時は `evaluateCell` が先頭、`rankPurposes` の `costMin` が末尾を採る。一本化する場合は別の仕様変更とする |
| SLO 評価 | [プロファイルの読み取りと描画](../examples/shared/workload-profile-evidence.js)から `read` を分ける。[画面内の判定](../examples/performance-slo/app.js)を抽出し、計算上の達否と、根拠による保留・条件付きを別々に返す。既存の `kakudo.slo-evaluation.v1` を読み戻せるようにする |
| 倉庫の状態遷移 | `prepareRouting` と ID 比較を [SDK の scenario.js](../src/kakudo/js/warehouse/scenario.js) に移し、倉庫の生成例をデモから渡す。`policies.js` と `traffic.js` を含め、同時刻イベントの順序、在庫、通路の占有を照合する |
| 開発見積もり | `system-input.js` と `system-estimate.js` の人時・トークン・原価と、[従来版](../src/kakudo/js/effort/simulation.js)の人日・日程を別の入口で維持する。[案件・チームの既定値](../examples/effort-estimation/estimate-input.js)を入力と分離する。MCP の既定の合成人材と単位工数は、互換用の版付き設定として呼び出し側から渡す |
| MCP と再計算 | [計算処理](../src/kakudo/mcp/calculations.cjs)と[起動時の検査](../src/kakudo/mcp/config.py)を段階2・3で機能別に切り替える。[`engine_revision`](../src/kakudo/mcp/rfp_tools.py)は段階1から移行済みの計算本体・設定と未移行の依存をハッシュに含める。移行後は表示だけの変更で再計算せず、計算の変更を検出する |

## 6　検証と完了判定

### 部分検証

各機能に、デモと異なる最小入力、従来の代表例、境界値・不正入力を用意する。識別子、採否、保留理由、除外件数、イベント順は一致を求める。浮動小数点は既存の許容差を維持し、新規項目は単位と許容差をテストに明記する。複数の最適解がある場合は制約充足、目的値、既存の同順位規則を検証する。

[CI](../.github/workflows/ci.yml) には既存の `node --test examples/*/*.test.cjs` に加えて `node --test tests/sdk/*.test.cjs` を登録する。Python は [SDK テスト](../tests/test_sdk.py)と各ドメインのテスト、表計算は単体ビルドと既存のフロントエンドテストを使う。

### 結合検証

- [静的配信テスト](../examples/shared/serve-demo.test.cjs)で許可・拒否の両方を確認し、[ブラウザーテスト](../tests/browser/demos.test.cjs)で直接読み込み、画面操作、Worker、旧データの復元を確認する。全デモの `sync_ledger.py --check` と既存ベンチマークを通す。
- [MCP](../tests/test_mcp.py) と [RFP](../tests/test_rfp_cases.py) のテストで従来の出力、エラー、再計算の要否を比較する。従来版の開発見積もりは共通ケースで乱数の種を481516、試行回数を10,000に固定する。WBS の17項目、受入までの工数（P50 約48.96人日、P80 約58.88人日）、完了までの日数（P50 約67.34日、P80 約85.91日）を丸める前の値で照合する。
- [配布物検証](../development/verify_release.py)で wheel・sdist の収録内容を点検する。別の作業ディレクトリで、インストールした Python パッケージ、取り出した `js/` 一式、単独ビルドした表計算をそれぞれ実行する。SDK の依存関係を検査し、チェックアウトやデモの資産がなくても計算が完了することを確かめる。

### 通し検証

| ケース | 入力と期待結果 |
| --- | --- |
| 利用者が定義した倉庫で納期の判定が変わる | 搬送機1台が棚から7秒で作業台に着き、時刻0に受けた2点を処理する。期限は16秒。1点4秒なら15秒で期限内、5秒なら17秒で期限超過になる。4方策とも完了時刻と期限内件数を確認する |
| 比較から実測を経て判断が変わる | [注文と出荷](../examples/order-shipping/comparison.json)を Python で比較し、調査計画に渡す。事前確率がなければ推奨を保留する。サンプルの調査条件を加え、境界7時間の `E-007` に8時間の実測を反映すると、`D-004` が見直し対象になり、[標準条件の差引効果](../examples/order-shipping/benefit-assumptions.json)がプラス2時間からマイナス1時間に変わる。同じ実測を再送しても二重計上しない |
| 負荷推定から構成を選ぶ | `kakudo.workload-profile.v1` を SLO、クラウド、データ配置、バッチ計画へ渡す。データ配置には必要なデータセットも与える。欠測を残した入力と補った入力を比較し、保留・条件付きの違いと出典を確認する。障害復旧では同じ拠点、暦、処理能力を用いて復旧案を検証する |

[生産工程デモの計画](production-suite-implementation-plan.md)の項目8にある確認実験から樹脂製造への連携は別途実装する。段階5では実験 ID、単位、出典、除外理由を受け渡せるようにし、連携機能の新設を既存計算の移行条件に含めない。

### 各ドメインの完了条件

- [x] `examples/` なしで独自入力を処理できる。必要な追加依存と最小の利用例を SDK の文書に記載した。
- [x] 入力検証、計算、採否、根拠の生成を本体に集約し、デモから本体の結果を使うようにした。
- [x] 既存の結果、保存データ、該当する公開経路を維持し、部分・結合・通しの各検証が通った。
- [x] 移行した関数、互換処理、テスト、利用例を差分全体で確認し、対象表のリンクを移行先に更新して検証先と完了日を記録した。

結果に差が出た場合は、該当機能の切り替えを止め、差を再現する入力をテストに残す。公開後の不具合は機能ごとの変更単位で戻せるようにする。計算仕様の訂正、保存形式の変更、互換処理の削除はそれぞれ別の差分で扱う。33件すべてが上記を満たし、配布物から通し検証を再現できた時点で移行完了とする。

### 2026年12月13日の実施結果

- Python は520件、Node.js は512件、TabuLens は72件のテストが通った。教室の熱計算と流体計算記録は専用環境の7件で確認した。 [Python の SDK テスト](../tests/test_sdk.py) ／ [JavaScript の SDK テスト](../tests/sdk/domain-sdk.test.cjs)
- Chromium で対象の33件を操作した。HTML の直接読み込み、HTTP 配信の経路、旧記録の読み戻し、負荷プロファイルを別のデモで使う経路を確認した。全台帳の生成検査と既存のベンチマークも通った。 [ブラウザーテスト](../tests/browser/demos.test.cjs)
- 従来版の MCP 見積もりでは、互換用の単位工数と合成人材を版付き設定に移し、同じ乱数の種と試行回数で、WBS 17項目と工数・完了日数の分位点が移行前と一致した。 [MCP の互換設定](../src/kakudo/mcp/legacy-effort-settings.json)
- wheel を別の環境にインストールし、同梱の JavaScript と TypeScript を実行した。注文・出荷の設計比較から実測反映までを通し、`E-007` の8時間の実測で見直し対象 `D-004` が検出され、差引効果がプラス2時間からマイナス1時間に変わった。 [配布物の検証](../development/verify_release.py) ／ [SDK の利用ガイド](../docs/sdk.md)
