# Kakudo

Kakudo は、入出力仕様と仮定台帳をもとに、システム間の項目マッピングを設計・比較する Python ライブラリと CLI です。候補の採否、変換の根拠、確認が必要な事項をレポートに出力します。計算の前提や条件の変化を試せるブラウザデモも収録しています。

## 最初に試す

Python 3.11 以上と uv を用意し、リポジトリのルートで受注・出荷の合成例を実行します。[uv の導入](https://docs.astral.sh/uv/)

```sh
uv sync --locked
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

標準見積もりでは、注文担当が確認した配送先を使う案が採用順位 1 位です。レポートでは、マスタ住所を使える条件の確認先と、注文担当側の変換工数が **7 時間**で両案の工数が並ぶことを確認できます。[受注・出荷の通し例](#受注出荷の通し例)

- [自分の仕様で設計を始める](#新しい接続設計を始める) では、JSON Schema または OpenAPI から台帳と設計のひな形を作ります。
- [開発スイート・生産工程スイート・応用デモ](#ブラウザデモ) では、条件を変更して試算結果を比較できます。
- [要件の矛盾診断](#要件の矛盾診断) では、同時に満たせない要件の組み合わせと、費用が最小の修正案を求めます。
- [開発環境](#開発環境) に、自動検証と配布物の確認手順があります。

## ブラウザデモ

リポジトリのルートで実行します。

```sh
uv run dev
```

初回は Node.js、npm など必要な依存関係を自動で取得します。起動後は、ジャンル別の画面プレビューと説明からデモを選べます。ポートの変更は `--port 4180`、停止は `Ctrl+C` です。[デモ一覧を開く](http://127.0.0.1:4178/)

各デモの `index.html` もブラウザで直接開けます。負荷推定、テスト集合の最適化、フェルミ推定、魔法瓶の魔人の Web 検索、工数見積と救急トリアージの AI 機能はローカル版を使います。

### 開発スイート

| デモ | 試せること | 手順・資料 |
| --- | --- | --- |
| [ソフトウェア工数見積](examples/effort-estimation/index.html) | 架空の8案件で、AI活用の個人差、人員配置、レビューや外部依存が工数と納期に与える影響を比較 | [数理モデルと検証](examples/effort-estimation/README.md) · [仮定台帳](examples/effort-estimation/ledger.yaml) |
| [異種システムIF連携設計](examples/semantic-integration/index.html) | 架空の受注ERPと倉庫WMS間で、Ruri意味検索・型付きDSL・CP-SAT・Z3形式検証・仮想実行・仕様変更影響分析の結果を確認 | [詳細解説と実行手順](examples/semantic-integration/README.md) · [仮定台帳](examples/semantic-integration/ledger.yaml) |
| [調査計画](examples/information-value-optimization/index.html) | 今決める場合と、ヒアリングやPoCを行ってから決める場合の期待費用を比べる | [比較レポートの取込と調査結果の記録](examples/information-value-optimization/README.md) |
| [プロジェクトの負荷推定](examples/workload-analysis/index.html) | ローカルのPython・JavaScript・TypeScript・SQLを走査し、利用者数とデータ量から需要分布を推定してWorkload Profileを保存 | [起動・計算・検証手順](examples/workload-analysis/README.md) |
| [性能の事前推定・SLO評価](examples/performance-slo/index.html) | Workload Profile と待ち行列モデルから、p95 応答時間と目標を満たせる負荷の上限を推定 | [操作と計算式](examples/performance-slo/README.md) · [仮定台帳](examples/performance-slo/ledger.yaml) |
| [データ配置・処理分担最適化](examples/data-architecture/index.html) | テーブルとクエリの明細をもとに、データの配置先、同期方法、負荷や費用を比較 | [操作と計算の前提](examples/data-architecture/README.md) · [仮定台帳](examples/data-architecture/ledger.yaml) |
| [確率的クラウド構成サイジング](examples/cloud-architecture/index.html) | 画面入力やWorkload ProfileからAWS/Azureの候補・需要充足率・月額費用・選定マップを比較 | [操作と計算の前提](examples/cloud-architecture/README.md) · [仮定台帳](examples/cloud-architecture/ledger.yaml) |
| [テスト集合の最適化](http://127.0.0.1:4178/test-optimization/index.html) | Git差分からpytest・Bun・Node.jsの実行計画を作り、時間予算と組合せ網羅率を比較 | [起動・CLI・検証手順](examples/test-optimization/README.md) |
| [グローバルバッチ計画](examples/global-batch-scheduling/index.html) | 24拠点の開始時刻を分散し、共有資源のピーク、Service・Batchの配置、完了期限と月額費用を比較 | [入力・計算・検証](examples/global-batch-scheduling/README.md) · [仮定台帳](examples/global-batch-scheduling/ledger.yaml) |
| [障害診断・復旧計画](examples/incident-recovery/index.html) | 24拠点の観測から原因と次の調査を絞り込み、停止時間・再処理件数・安全条件をもとに復旧案を比較 | [入力・CLI・評価](examples/incident-recovery/README.md) · [仮定台帳](examples/incident-recovery/ledger.yaml) |

### 生産工程スイート

| デモ | 試せること | 手順・資料 |
| --- | --- | --- |
| [生産ラインシミュレーター](examples/production-line/index.html) | 切断から検査までの5工程を再生し、全力生産・かんばん・DBR・投入ルール探索を共通の勤務条件で比較 | [工程パラメータと計算の前提](examples/production-line/README.md) |
| [倉庫ピッキング・補充シミュレーター](examples/warehouse-picking/index.html) | 可動棚の搬送を再生し、ピック・補充の順番と補充先を変える4方式を同じ注文・入荷で比較 | [試算条件と検証結果](examples/warehouse-picking/README.md) |
| [製造品質のKPI分析](examples/quality-decomposition/index.html) | 架空の 24 か月の実績から、不良率の変化を区分ごとの率と生産構成の寄与に分ける | [操作と計算式](examples/quality-decomposition/README.md) · [仮定台帳](examples/quality-decomposition/ledger.yaml) |
| [公差解析と選択組立](examples/tolerance-analysis/index.html) | 寸法のばらつきと選択組立の適合率を試算し、目標適合率を満たす公差と原価を比較 | [モデルと検証](examples/tolerance-analysis/README.md) · [仮定台帳](examples/tolerance-analysis/ledger.yaml) |
| [少ない検査で不良品を見つける](examples/group-testing/index.html) | 架空の工場で、個別検査や混合検査の回数、時間、費用、見逃しリスクを比較 | [操作と計算式](examples/group-testing/README.md) · [仮定台帳](examples/group-testing/ledger.yaml) |
| [少ない実験で品質を満たす製造条件](examples/experiment-design/index.html) | 架空の FDM 造形工程で、実験予算と品質制約のもとで探索方式を比較 | [数学的背景と操作](examples/experiment-design/README.md) · [仮定台帳](examples/experiment-design/ledger.yaml) |
| [樹脂製造の歩留まり最適化](examples/polymer-yield/index.html) | 架空の 3D プリンター工場で、バッチ構成、材料切替、端材転用と再生材配合を比較 | [数理モデルと検証](examples/polymer-yield/README.md) · [仮定台帳](examples/polymer-yield/ledger.yaml) |
| [コンテナ最適化](examples/container-shipping/index.html) | 10 工場・20 品目の国内輸送、港の在庫、4 仕向地への積付けと補充期限を試算 | [操作と計算の前提](examples/container-shipping/README.md) |
| [工場間輸送・空容器回収](http://127.0.0.1:4178/manufacturing-logistics-optimization/index.html) | 本州・四国・九州の19拠点で配車を試算し、地図上で19便の部品供給と空箱回収を再生 | [操作と検証](examples/manufacturing-logistics-optimization/README.md) · [仮定台帳](examples/manufacturing-logistics-optimization/ledger.yaml) |
| [工場人員・シフト・予備人員計画](examples/factory-staffing/index.html) | 6ヶ月日次×シフト実績から必要人時と欠勤リスクを予測し、固定配置と共有予備人員を比較 | [入出力仕様と数理モデル](examples/factory-staffing/README.md) · [仮定台帳](examples/factory-staffing/ledger.yaml) |

### 応用デモ

| デモ | 試せること | 手順・資料 |
| --- | --- | --- |
| [ごみ収集](examples/waste-collection/index.html) | 地形と収集量に応じた巡回順、必要な往復数、積載リスクを比較 | [操作と検証](#ごみ収集ルートのデモ) |
| [教室の冷房](examples/classroom-cooling/index.html) | 通常運転と予冷を許可した運転の室温、最大電力、総消費電力量を比較 | [操作と任意条件での計算](examples/classroom-cooling/README.md) |
| [山岳捜索](examples/mountain-search/index.html) | 架空の山で手がかりや人員を変え、発見までの時間と確率を比較 | [操作と検証](#山岳捜索計画のデモ) |
| [フェルミ推定](examples/fermi-estimation/index.html) | 問いを分解し、出典付きの統計や仮定から中心値と推定幅を計算 | [ローカルアプリの起動と推定手順](#フェルミ推定のデモ) |
| [魔法瓶の魔人](examples/answer-detective/index.html) | 3 択の回答から候補を絞り、次の質問を選ぶ過程を確認 | [遊び方と Web 検索の起動](#魔法瓶の魔人のデモ) |
| [救急トリアージ](examples/disaster-response/index.html) | 合成症例 200 人をスタッフ 20 人で受け入れ、処置配分を比較 | [訓練の前提と AI 相談の起動](examples/disaster-response/README.md) |
| [閲覧数の推定演算](examples/hyperloglog/index.html) | 疑似閲覧を再生し、HyperLogLog の推定誤差と保存データ量を比較 | [再生と結果の見方](#閲覧数の推定演算デモ) |
| [花火大会の群集流動](examples/crowd-flow/index.html) | 架空の花火大会で、自由帰宅や時差退場を含む 6 施策を比較 | [数理モデルと検証](examples/crowd-flow/README.md) · [仮定台帳](examples/crowd-flow/ledger.yaml) |

## 受注・出荷の通し例

リポジトリのルートで実行します。既定のケースでは、注文別配送先がある受注だけを自動連携する案を出します。`address-present` のギフト注文サンプル（台帳 `F-004` の `SAMPLE-01`）では、注文別配送先とマスタ住所を別の値にしています。

```sh
uv run --locked kakudo design examples/order-shipping/design.json
uv run --locked kakudo design examples/order-shipping/design.json --case missing-evidence --format json
```

| `--case` | 何を確かめるか | 結果 |
| --- | --- | --- |
| `address-present` | 注文別配送先がある受注 | その住所を渡す案が採用可能 |
| `missing-evidence` | 配送先が空欄で、マスタ住所を使える条件が未確認 | 照合用 ID と一緒にマスタ住所を渡す部分案 |
| `insufficient-candidates` | 配送先が欠けることがあり、代わりの候補がない | 出荷の配送先に候補不足。実行不可能 |
| `infeasible` | 候補はあるが、旧形式の取引先 ID を出荷へ渡せない | マスタ住所を使うための前提を満たせず、実行不可能 |
| `timeout` | 探索と検証の時間上限をどちらも 0 ミリ秒にした場合 | 未判定 |

[設計ファイル](examples/order-shipping/design.json)で、入出力の仕様、台帳、手入力した変換式、各ケースに提出する候補を指定します。ファイルへの相対パスは設計ファイルの場所を基準にします。出力は標準出力に書き込みます。設計ファイルの誤りや探索器と検証結果の不整合は、エラーとして通知します。

Markdown の冒頭には決めてほしいことと確認先を載せます。本文には出荷項目の対応、根拠 ID、見送り理由、変換の概算工数、判断を見直す条件が続きます。[正解表](examples/order-shipping/expected.json)は 5 ケースの判定を記録しており、テストでは JSON と Markdown の出力全体も照合します。

`samples` には仕様に沿った JSON 値を指定できます。小数は元の桁を保った固定小数点に正規化し、JSON レポート上は文字列で表します。サンプルの変換に失敗した案は採用を保留し、レポートにサンプル番号、項目位置、エラーを表示します。ある候補が必要とする前提候補がケースに含まれない場合は、その候補を選択できなくなります。

CLI が設計レポートを出力できた場合の終了コードは 0 です。受け入れ可否を自動処理で判定するときは、JSON の `solve.status` と `adoption` を確認します。上の `missing-evidence` の例では `solve.status` が `optimal`、`adoption` が `partial` です。入力・実行エラーは終了コードと標準エラー出力で確認します。

### 推定の幅で案を比べる

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

注文別配送先が空欄で、注文担当と出荷窓口のどちらにも確認済みの配送先がある合成受注を使います。得点で求めた最適解に加え、同じ出力を争う候補や意味が未確認の候補を一つずつ固定して解き直します。変換の実装工数、未確認事項の確認工数、手戻りの見込みは台帳を参照し、求解後に合計します。

ほかの見積もりを標準値に固定すると、注文担当側の変換工数 `E-007` が **7 時間**で両案の合計が 8 時間になります。7 時間未満では注文担当側 `M-004`、7 時間超では出荷窓口側 `M-005` が採用順位 1 位です。マスタ住所を使う `M-006` は部分案で、費用順だけを表示します。

レポートには、比較した案の件数、費用順位と採用順位それぞれの対象件数、見積もりを一項目ずつ動かしたときの境目が出ます。この例の費用順位は 3 案、採用順位はそのうち採用可能な 2 案の間で付けます。`--format json` で内訳、根拠 ID、固定した候補の検証結果も確認できます。`E-007` を実測 8 時間の事実で置き換えた合成検証では、出荷窓口側が 8 時間、注文担当側が 9 時間になり、`kakudo ledger reassess` に判断 `D-004` が出ます。

比較レポートの JSON は[調査計画](examples/information-value-optimization/index.html)で読み込めます。確認手段の費用、日数、結果の確率を設定すると、今決める場合と比べてどの確認に価値があるかを試算できます。 [取込と台帳反映の手順](examples/information-value-optimization/README.md)

### 合成例で設計とレビューの時間を測る

注文別配送先が空欄のケースを使います。通常手順では[入力仕様](examples/order-shipping/confirmed-addresses.schema.json)、[出力仕様](examples/order-shipping/shipment.schema.json)、[台帳](examples/order-shipping/ledger.yaml)から人が比較材料を作ります。Kakudo を使う手順では、同じ資料から設計 JSON を用意して比較レポートを作ります。準備時間は資料を受け取ってから比較材料を渡せるまでです。レビュー時間はその材料を受け取ってから、標準の採用案、確認先と確認内容、採用順位が変わる工数を回答するまでです。確認した順番と、既存の設計 JSON を再利用したかを記録します。

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
uv run --locked pytest tests/test_comparison.py::test_recorded_measurement_changes_the_leading_plan_and_queues_the_decision
```

計測後の照合では、標準では注文担当側を採用候補とし、マスタ住所を使える条件は出荷業務責任者に確認します。`E-007` の境目は 7 時間です。実測 8 時間に置き換えた場合は出荷窓口側が先になり、`D-004` が再評価に出ます。コマンドの実行時間と人のレビュー時間は別々に記録します。

比較対象の資料と回答項目は `--brief` で一覧にできます。参加者の識別子、実行順、既存設計の再利用、準備・レビューの時間と回答を記録した JSON 配列は `--records` で採点できます。時間は秒単位です。`participant`、`method`（`manual` または `kakudo`）、`order`、`preparation_seconds`、`review_seconds`、`reused_design`、`answers` を記録します。

```sh
uv run --locked python benchmarks/review_order_shipping.py --brief
uv run --locked python benchmarks/review_order_shipping.py
uv run --locked python benchmarks/review_order_shipping.py --records local/review-records.json
```

許可を得た実案件の計測では、ローカルの回答キーを `--answer-key` で指定できます。回答キーには `decisions` と `confirmations` のオブジェクトを置き、各項目のキーと正解を記録します。仕様の前処理時間を測る場合は、準備時間に含めたうえで `normalization_seconds` にも記録します。

## インターフェースの取り込みと求解

Python から `kakudo.mapping.intake.intake` と `normalized_pair` を使い、OpenAPI 3.1 の操作・入出力や JSON Schema 2020-12 の対応範囲を正規化できます。数値の単位はスキーマの `x-unit` で宣言し、変換式の `scale` に倍率と変換後の単位を指定します。

対応範囲は、オブジェクトの直下のスカラー項目と、レコードを要素に持つ配列です。参照は同一文書内の JSON Pointer を扱います。外部 `$ref`、`oneOf` などの合成キーワードや、配列を介さない入れ子オブジェクトを使う仕様は、対象操作を絞って平坦化したスキーマを用意してください。`number` 型は固定小数点で扱える `multipleOf` が必要です。

`SpecPair.templates` に手入力したマッピング候補を `build_problem(spec, experiment)` で検査し、`solve(problem)` で選択します。候補の `ledger_id` に台帳の `M-` ID、根拠の `ledger_id` に台帳の根拠 ID を指定できます。型や単位などの検査に通った要確認候補を選ぶと、結果の `partial` が `true` になります。

求解結果には `status`、候補の `selection`、得点と検証結果の `proof` が含まれます。CP-SAT が候補を選択し、Z3 が実行可能性とより良い解の有無を検証します。CP-SAT が `UNKNOWN` を返したときに Z3 が実行可能解を見つけた場合、`status` は `unknown` で、Z3 の解は `proof.witness` に記録します。Z3 が CP-SAT の `OPTIMAL` または `INFEASIBLE` を反証した場合は `SolverInconsistency` が発生します。

Interface Foundry から複製した合成 8 件と正解は [benchmarks/synthetic](benchmarks/synthetic) にあります。コピー元のファイルごとの SHA-256 は `SHA256SUMS` に記録しました。`discovery-diagnostics.json` は移植元で候補を生成した際の診断です。照合では元の候補生成と根拠の扱いを指定し、元の求解状態 `feasible` と検証結果 `UNSAT` の組を Kakudo の `optimal` に対応させています。

仕様を前処理する場合は、元の項目への対応と、必須・欠損・値域・件数の制約を記録します。

| 入力の構造 | 前処理の例 |
| --- | --- |
| 別ファイルへの参照 | 手元に揃えた参照先を同一文書の `$defs` へ取り込み、元ファイルと参照位置を台帳に記録します。 |
| `oneOf` などの合成 | 業務上選ぶ型を確定してケース別に仕様を切り出します。選ぶ条件と根拠をケースに記載します。 |
| 入れ子のオブジェクト | スカラー項目を平坦な設計用の仕様へ写します。親オブジェクトが欠ける場合の扱いも出力の制約に含めます。 |
| 名称が違うレコード配列 | 同じレコードの集まりだと確認してから、共通の配列名に投影します。元の名称、件数、項目の制約を記録します。 |
| 固定小数点の刻みがない数値 | 連携契約で許容する刻みと範囲を確認して `multipleOf` 等に記載します。 |

### 新しい接続設計を始める

2つのローカル JSON Schema がある場合は、`init` で入力・出力の根拠と必須出力の制約を記入した台帳と設計 JSON を作れます。出力先には新規ディレクトリを指定します。

```sh
uv run --locked kakudo init local/sample-design \
  --source examples/order-shipping/confirmed-addresses.schema.json \
  --target examples/order-shipping/shipment.schema.json
uv run --locked kakudo design local/sample-design/design.json
```

初回のレポートで必須項目と候補不足を確認できます。対応の意味を確認したら、台帳に根拠と `M-` の候補を記録し、設計 JSON の `candidates` と `cases.initial.candidates` に加えます。

この例では、生成した `local/sample-design/ledger.yaml` の `entries` の末尾に、既存の項目と同じ字下げで次の候補を追加します。記録日と記入者は作業に合わせて更新します。

```yaml
- id: M-001
  kind: candidate
  author: 設計担当
  recorded_on: 2026-12-05
  statement: 確認済みの注文担当側配送先を出荷へ渡す。
  depends_on: [F-001, F-002]
  input_fields: [order.confirmed_shipping_address]
  output_fields: [shipment.destination]
```

設計 JSON の `candidates` を次の値に設定します。

```json
{
  "M-001": {
    "basis": "F-001",
    "outputs": {
      "shipment.destination": {
        "op": "ref",
        "field": "order.confirmed_shipping_address"
      }
    }
  }
}
```

`cases.initial.candidates` を `["M-001"]` にし、もう一度 `kakudo design` を実行すると、必須の配送先の候補を検証できます。

OpenAPI を取り込むときは、対象の操作とメッセージを指定します。出力側に OpenAPI を使う場合は、`--target-operation` と、応答のときに `--target-status` を指定します。

```sh
uv run --locked kakudo init local/order-api \
  --source examples/order-shipping/orders.openapi.yaml \
  --source-operation GET /orders/with-address response --source-status 200 \
  --target examples/order-shipping/shipment.schema.json
```

`init` は仕様ファイルの SHA-256 を根拠の版として記録します。ファイルの内容が変わると `schema_versions` と古い根拠のIDを表示します。新しい内容を確認したら、台帳で事実を置き換え、設計と候補が参照する根拠を更新します。版を記録した根拠がある場合に `schema_versions` が出力されます。

## 要件の矛盾診断

すべての要件を同時に満たす値がないとき、矛盾している要件の組み合わせ、費用が最小の修正案、代替案、1件だけ変える場合に必要な値を返します。要件は変更禁止・削除可・緩和可・未確認に分けて YAML に書きます。CP-SAT で探索した結論は Z3 で独立に確かめます。変更禁止の要件だけで矛盾する場合は、修正案を作らずに関係者への確認を求めます。

```sh
uv run --locked kakudo constraint-repair check examples/constraint-repair/if-throughput.yaml --ledger examples/constraint-repair/ledger.yaml
uv run --locked kakudo constraint-repair check examples/constraint-repair/two-teams.yaml --hard A
```

IF性能の例では、5分で10,000件を送る要件に対し、API上限では5,000件しか送れません。費用が最小の案として、未確認の呼出上限を毎分10回から20回にする案（10万円）を返し、変える前に台帳 `H-001` の前提を確認するよう求めます。期限を10分にする案と、対象を5,000件に絞る案は代替案として出ます。[制約ファイルの書き方と結果の読み方](examples/constraint-repair/README.md)

`kakudo design` で解がない場合も、同時に満たせないモデル制約と台帳 ID を「成立しない理由」に表示します。

## 仮定台帳

[受注・出荷の合成例](examples/order-shipping/ledger.yaml)で、台帳の検証と再評価が必要な判断の表示を試せます。`reassess` の既定出力は Markdown です。

```sh
uv run --locked kakudo ledger validate examples/order-shipping/ledger.yaml
uv run --locked kakudo ledger reassess examples/order-shipping/ledger.yaml
uv run --locked kakudo ledger reassess examples/order-shipping/ledger.yaml --format json
```

合成例では、一件あたり 2〜4 分と推定した転記時間 `E-001` を、実測の中央値 0.5 分を記録した事実 `F-005` で置き換えています。CLI では、直接依存する試作判断 `D-001` と、日次工数 `E-003` を介して依存する実装枠の判断 `D-002` が表示されます。

台帳は `entries` の一覧を持つ YAML です。各項目に `id`、`kind`、`author`、`recorded_on`（年月日）、`statement` を記録します。`status` は `active`（既定）、`replaced`、`withdrawn` のいずれかです。

| 種別 | `kind` | ID の例 |
| --- | --- | --- |
| 事実 | `fact` | `F-001` |
| 推定 | `estimate` | `E-001` |
| 未確認事項 | `question` | `Q-001` |
| 制約 | `constraint` | `C-001` |
| 目的 | `objective` | `O-001` |
| 仮説 | `hypothesis` | `H-001` |
| 試作・実測 | `trial` | `T-001` |
| 判断 | `decision` | `D-001` |
| マッピング候補 | `candidate` | `M-001` |

- 事実には根拠の文書と位置を、推定には根拠・少なめ・標準・多めの値と単位を記録します。仮説には `unknown_other: true` の「未知・その他」を含めます。
- 未確認事項には `contact`、`question`、`fallback` を記録します。LLM の提案は `kind: question` で登録し、`generated_by` に生成元を記録します。
- `depends_on` は判断が前提として使う項目、`supports` は裏付ける項目、`replaces` は置き換える既存項目です。
- 推定を実測で置き換えるときは、元の推定を残して `status: replaced` にし、新しい事実の `replaces` に元の ID を記録します。再評価を終えるときも、元の判断を残し、新しい ID の判断から同じ方法で置き換えます。

段階 1 の合格条件と見直し条件は、[Kakudo 自身の台帳](development/ledger.yaml)に記録しています。

`ledger reassess` は置換された事実からも、再評価が必要な判断と依存経路を表示します。JSON の理由には事実なら `fact_id`、推定なら `estimate_id` が入り、共通で `replacement_id` と `dependency_path` を返します。

## デモの操作と検証

### ごみ収集ルートのデモ

[デモの HTML](examples/waste-collection/index.html) をローカルのブラウザで開きます。インストールやサーバーの起動は不要です。架空の青葉町で、住宅地の集積スポットを回り、地図左下のごみ集積場に戻って荷下ろしします。地図で便を切り替えると、その便の走行経路と集積スポットを確認できます。「地図の地点」の一覧でも、集積スポットや集積場を選べます。

- **地形**では、丘の高さ、保全区域と池の半径、車両の最大勾配を変更できます。「丘を移動」「池を移動」を選んで地図上の新しい中心を指定できます。池や保全区域と建物が重なる世帯は対象外です。対象世帯の担当スポットに車両が行けない場合は、スポットにその理由を表示します。
- **収集量**は、集積スポットの担当世帯数 × 世帯あたりの日量 × 収集間隔で推定します。日ごとの増減を固定シードで 2,048 回試算し、予定の便だけでは運び切れず追加の荷下ろしが必要な日の割合を表示します。
- **車両・運行**では、積載上限、許容する追加往復リスク、計画できる往復回数、優先する指標を指定します。各便の標準積載量を車両の上限内に収め、必要に応じて同じスポットの荷量を世帯分で複数便に分けます。往復回数の上限では運べない場合は、標準量を運ぶのに必要な最少回数を表示します。容量内の候補が許容リスクを超える場合は、比較した中で最もリスクが低い案を参考表示します。

標準条件では集積スポット35か所・821世帯分を、積載上限1,000 kgの車両で3往復して運びます。「ごみ量増加」では4往復です。標準条件で往復回数の上限を2回にすると、標準量さえ運び切れないことを表示します。地形も推定値もデモ用の合成データです。[仮定台帳](examples/waste-collection/ledger.yaml)

道路の勾配は丘の標高モデルから求め、Dijkstra 法でスポット間の経路をつなぎます。近いスポットを順に回る案や、スポットを便に収めてから回る案を作り、動的計画法で積載に収まる位置に往復の区切りを入れます。多めのごみに備える積載の余裕も複数比較します。走行は幹線24 km/h、生活道路16 km/hと仮定し、上り1 mにつき1.5秒、集積スポットでの作業は立ち寄り1回35秒と1世帯分4秒、荷下ろしは1回4分とします。

```sh
node --test examples/waste-collection/*.test.cjs
uv run --locked kakudo ledger validate examples/waste-collection/ledger.yaml
uv run --locked python examples/waste-collection/sync_ledger.py --check
```

収集量と変動幅の初期値・範囲は、台帳の `E-001`〜`E-004` から生成します。推定の改訂や同じ単位の実測を台帳に記録したら、`sync_ledger.py` を `--check` なしで実行してからデモを開き直します。初回読み込み時と「標準」に戻したときに、生成後の値で試算します。

### 山岳捜索計画のデモ

[デモの HTML](examples/mountain-search/index.html) をブラウザで開きます。正解ピンを地図に置くか、そのまま再生して、発見まで捜索を見守れます。ピンを置かない試行では、初期分布から選んだ正解地点を発見まで隠します。ピンを置くと、同じ地点で16回の合成試行を行い、発見時刻の中央値と累積発見確率を表示します。

- 徒歩組は線を分担し、30分ごとに実際に探した位置と未発見・犬の報告を引き継ぎます。「草地が本命」では、担当の列を探し終えた組から、近くの未捜索区域に分かれます。移動のあとに新たに目視できる面積を比べ、累積の目視網羅率を時計の下に表示します。90分で未発見の場合は、全域をたどる捜索線の近くにいる組が、その線の途中から入ります。
- 捜索人員はハンドラーを含めて2人1組です。徒歩の目視半径は経路捜索で12座標単位、ローラー捜索で18座標単位です。犬班は徒歩組と独立して動き、半径115.2座標単位の帯を探査します。3分ごとに匂いを確かめ、続けて同じ方角か隣の方角に反応したらその方向を追います。普段は探査が少ない場所を選び、いずれの場合も直近の経路の再通過を避けます。地図の茶色い帯は犬が探査した範囲です。
- 「犬の反応で見直す」と「犬の到着が遅い」では、手がかりなしで始め、地図上のどの地点も同じ確率とします。最初の入口はあらかじめ決まっています。到着した犬の反応や反応なしを踏まえて推定位置を更新し、人が目視で確認します。
- 正解ピンを置いて「犬あり・なしの発見時間を比較」を開くと、同じ地点・総人数・乱数で発見までを比べられます。犬なしでは全組が徒歩です。同じ犬班で方角を伏せた場合の発見時刻も表示します。犬が0頭の設定では、比較するときだけ犬ありに1頭を想定します。
- 比較表は最初の60分の作戦を評価します。早期の発見も重視し、30分と60分を35対65で重み付けします。犬班が複数いる場合は報告の組み合わせを代表試算に分けて評価します。再生は発見まで続き、1倍・4倍・16倍で切り替えられます。

対象は地図内の一点に固定します。人が捜索した経路から、対象地点が目視の範囲に入っていた時間に応じて発見確率が上がります。地形や犬の方向の信頼度は合成値です。[仮定台帳](examples/mountain-search/ledger.yaml)

```sh
node --test examples/mountain-search/*.test.cjs
uv run --locked kakudo ledger validate examples/mountain-search/ledger.yaml
uv run --locked python examples/mountain-search/sync_ledger.py --check
```

台帳の数値を変えた場合は、`sync_ledger.py` を `--check` なしで実行してブラウザ用の値を更新します。

### フェルミ推定のデモ

問いを入力すると、Codex SDKのLunaが対象範囲、仮定、計算式を組み立てます。別の呼び出しで、答えに依存する入力、式に欠けた主要因、対象や期間のずれ、根拠の弱い仮定を検索なしで検査します。問題があれば統計を調べる前に計画を見直し、採用した主要因と対応する仮定・式を結果に表示します。たとえばピアノ調律師の人数は、家庭や施設の稼働台数、年間調律頻度、一人あたりの年間対応件数を分けます。

計画の検査後に、Lunaへ統計の項目名・地域・期間・単位を個別に渡して調べます。条件に合う出典付きの値を試算に反映します。主要な統計が見つからない場合は、その情報を使って別の基礎量から一度組み直します。統計を仮定で補った結果は「暫定試算」と表示します。調査した項目、検索語句、出典、仮定で試算した箇所を画面で確認できます。四則演算と単位の検査で中心値を求め、5,000回のモンテカルロ試算で推定の幅を表示します。仮定を変更して再計算でき、計画、式、調査結果はJSONで保存できます。

`gpt-6-luna` を利用できる Codex にログインし、リポジトリのルートで起動します。[Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

```sh
uv run dev
```

起動後にブラウザで問いを入力します。[フェルミ推定のローカル版](http://127.0.0.1:4178/fermi-estimation/index.html)

基礎統計の調査後、Lunaが式の入力と比較先を選びます。実績の検索には、対象を含まない比較先、統計項目、同じ対象年を渡します。出典を確認できた比較先が 12 グループ以上そろうと、グループ単位で学習と検証を行います。FBIの2019年州別表を使う場合は、Lunaが出典を確認し、アプリが `curl` で原表を取得して各都市の人口と警察官数を読み取ります。初回の州で件数が足りない場合は、事前に選んだ予備の州も調べます。比率の分子と母数を取得した場合は、アプリが比率を計算します。推定対象の特徴量が未取得の場合も、比較先での検証誤差を確認できます。

比較先の約4分の1を検証用に取り分け、残りで距離加重k近傍法とランダムフォレストを比べます。選んだモデルが検証で基準の入力値と比較先の平均を上回り、対象の特徴量が学習範囲内なら、式に反映します。分子と母数を取得した場合は、学習用の比較先を合算した比率を基準とし、母数を掛けた総数の誤差も比べます。基準の比率が別に取得できなければ、推定対象の特徴量と比較先の実績が揃ったときに合算比率を使います。検証用に取り分けた比較先は合算から外します。「比較データ」と保存するJSONで、比較先ごとの値と出典、検索の記録、検証誤差を確認できます。

比較先のデータを反映し終えた時点の推定を確定してから、対象の公表実績を検索します。検索には指標、地域、期間、単位を渡します。「実績との比較」には、確定時の推定、定義が一致した実績、差と差の割合、実績が推定の中央80%に入るかを表示します。対象の定義に合う公開資料が見つからない場合や資料同士で値が食い違う場合は、確認できた範囲を表示します。確定値と照合結果はJSONに保存でき、仮定を変えて再計算した値は照合時の値と区別できます。

推定方法の精度を比べるには、公表実績がある異なる種類の問いを先に選び、その値を伏せて試算します。定義をそろえたうえで、差の大きさ、中央80%に入った割合、照合できた件数を記録します。実績から外れた問いでは、式の検査と感度を見て、見直すべき仮定を絞ります。

`npm test --prefix examples/fermi-estimation` で、計画の差し戻し、推定前の検索範囲、確定後の実績照合、定義違いの資料の扱いを確認できます。

### 魔法瓶の魔人のデモ

[デモの HTML](examples/answer-detective/index.html) をブラウザで開きます。動物、実在の人物や物語の登場人物、身近な道具、名所からひとつ思い浮かべ、魔法瓶から現れた魔人の質問に「はい」「いいえ」「わからない」で答えます。内蔵候補は人物16件、動物・道具・名所は各12件です。

- 回答との一致に応じて候補の重みを更新し、候補を分けられる質問を優先します。「わからない」を選んだ質問は、候補の重みを保って先に進みます。画面で質問ごとの情報利得、候補の重み、回答履歴を確認できます。
- ローカル版では、手掛かりがそろい、候補や質問の根拠が必要になるとCodex SDKの `gpt-6-luna` が検索します。検索中は吹き出しで待機を案内し、結果が届いてから回答と照合します。候補ごとの一致・矛盾・未確認の件数と、検索に使った回答も確認できます。
- 候補の重みは、読み込んだ候補の合計を1とした値です。内蔵候補の重みが十分に高まると答え合わせに進みます。矛盾のない候補が1件だけで、その候補が3種類以上の手掛かりすべてに一致する場合は、重みが75%以上で提示します。出典のある手掛かりで検索候補を特定した場合も答え合わせに進みます。「はい」でクリアし、「いいえ」ならその候補を外して推理を続けます。検索で得た候補と出典は、同じブラウザの次のプレイにも使えます。

Web 検索つきで遊ぶ場合は、`gpt-6-luna` を利用できる Codex にログインし、リポジトリのルートから起動します。[Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

```sh
uv run dev
```

「デモ一覧」から魔法瓶の魔人を選ぶと自動検索が有効になります。検索を中止した場合は「検索を再開」で続けられます。検証は `npm test --prefix examples/answer-detective` で実行できます。[魔法瓶の魔人のローカル版](http://127.0.0.1:4178/answer-detective/index.html)

`node benchmarks/answer-detective/run.cjs` では、合成候補100件に対し、「わからない」を0〜2件含めた判定を両方の接続モードで再現できます。

`node benchmarks/answer-detective/real-run.cjs` では、歴史上の人物20件、2026年の年間チャート・グラミー賞資料から選んだ歌手20件、動物25件、名所25件、道具10件を使います。検証用カタログには参照先のWikidata項目を記録しています。各候補で実際に出た質問を0〜2件保留し、残りの事実から一意に区別できる場合は正解が提示されるか、候補が残る場合は答え合わせを保留するかを両方の接続モードで確かめます。

### 災害時の救急トリアージデモ

[デモの HTML](examples/disaster-response/index.html) をブラウザで開くと、外傷や低血糖・発作などの内科急変を含む200人を、医療スタッフ20人で受け入れる訓練を試せます。応急処置、再トリアージ後の安定化、緊急手術、術後監視・経過観察を、受付順・段階ごとの配分・全工程の同時配分で比べます。

データと結果モデルは合成値で、医療的な妥当性は検証していません。実患者データや個人の優先順位は扱いません。[訓練の前提と検証方法](examples/disaster-response/README.md)

### 閲覧数の推定演算デモ

[デモの HTML](examples/hyperloglog/index.html) をブラウザで開くと、100秒で30万PVに達する疑似閲覧を再生できます。「同じIDで100回」で再閲覧を追加でき、未実行なら50秒で自動追加します。時系列グラフを見ながら、ユニーク数の推定誤差と方式ごとの保存データ量を比較できます。

## 段階 5 の候補検索と意味照合

[手書きの合成評価セット](benchmarks/ranking/suite.json)は、入力先や発生時点が似ていても意味が異なるもの、説明だけでは判定できないものを含む 60 対です。上位 2 件に残った正解候補は、語彙一致が 10 件中 2 件、ruri 埋め込みが 8 件、リランカー併用が 9 件でした。ruri は、埋め込みで上位 4 件に絞ってからリランカーで並べ替えます。

`--suggest` で型や単位の検査に通った参照の候補を各項目につき最大 2 件表示します。スコアとモデルの固定版は JSON で確認できます。候補は要確認として出力し、採用する場合は根拠を確認して設計ファイルへ記録します。実行には、指定版のモデルのローカルキャッシュと `ranking-eval` が必要です。[埋め込みモデル](https://huggingface.co/cl-nagoya/ruri-v3-30m/tree/24899e5de370b56d179604a007c0d727bf144504) · [リランカー](https://huggingface.co/cl-nagoya/ruri-v3-reranker-310m/tree/bb46934ee9ed09f850b9fcff17501b3ef7ddb2b3)

```sh
uv run --locked --extra ranking-eval --python 3.12 kakudo design examples/order-shipping/design.json --suggest --format json
uv run --locked python benchmarks/ranking/run.py local
uv run --locked python benchmarks/ranking/run.py decisions --snapshot benchmarks/ranking/luna-snapshot.json
```

Luna Decisions の実測では、送信が承認された固定の合成評価セットから項目名、説明、型、単位を送ります。API キーは環境変数または `.env` の `OPEN_AI_API_KEY` か `OPENAI_API_KEY` に設定します。環境変数が優先されます。別の環境ファイルを使う場合は `--env-file` を指定します。実行前に公式の料金とデータ保持条件を確認してください。[Decisions の料金](https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability) · [データ保持](https://developers.openai.com/api/docs/guides/your-data)

```sh
mkdir -p local
uv run --locked --extra decisions-eval python benchmarks/ranking/run.py capture-decisions \
  --send-synthetic-metadata --output local/luna-new.json
```

保存したスコアと応答の再生には API キーもモデルのロードも不要です。今回の Luna の実測では、誤った確定候補と正解候補の誤除外はともに 0 件でした。モデルの振り分けで確認対象を絞った場合は 60 対中 9 対が残ります。実際の提案は全件を未確認の台帳項目として出力します。人による照合時間を計測したら、`decisions_digest`、`without_seconds`、`with_seconds` を記録した JSON を `decisions --review-times` に渡せます。

### 独立した評価セットで再生する

追加の合成セットは30対、正解5件です。上位2件に残った正解は、語彙一致1件、埋め込み2件、再順位付け5件でした。既存の60対とは別に集計します。Luna の保存応答を用いた人手照合用の問題は `review-sheet` で作成でき、`--condition unaided` と `--condition assisted` で同じ項目対を使います。

```sh
uv run --locked python benchmarks/ranking/run.py --suite benchmarks/ranking/holdout.json local \
  --snapshot benchmarks/ranking/holdout-ruri-snapshot.json
uv run --locked python benchmarks/ranking/run.py review-sheet \
  --snapshot benchmarks/ranking/luna-snapshot.json --condition unaided
```

## 性能とデモの試算を検証する

`mapping_scale.py` は指定した項目数と候補数で、台帳、取り込み、候補検査、CP-SAT、Z3、レポートを計測します。依存・排他と入力容量を含む合成例を生成し、`--compare` で案の比較時間も記録できます。時間上限の動きを確認する場合は `--search-ms 0 --verify-ms 0` を指定します。依存版、入力ハッシュ、未判定率と、利用できる環境ではプロセスのピークメモリも出力します。

```sh
uv run --locked python benchmarks/mapping_scale.py --compare
uv run --locked python benchmarks/mapping_scale.py --fields 96 --alternatives 4 --conflicts 24
node benchmarks/demo_models.cjs
uv run --locked python benchmarks/constraint_repair_scale.py --sizes 300 3000
```

`constraint_repair_scale.py` は、最小費用が分かる矛盾を埋め込んだ合成要件で、矛盾集合の数、修正案の費用と既知の最小費用との差、段階ごとの時間を出力します。 [計測結果](examples/constraint-repair/README.md#規模の計測)

デモの検証は代表条件、資源が足りない条件、乱数シード、比較方式をJSONで出力します。フェルミ推定では、過去の世帯当たり人員と2020年の一般世帯人員で試算し、式を実行した後に公表された一般世帯数と照合します。入力と正解の出典は[評価データ](benchmarks/fermi-households.json)に記載しています。

## Eumenes の会話から使う

Eumenes から、差分のテスト計画、開発工数の概算、p95・SLO の試算を依頼できます。Kakudo の stdio MCP は3操作を公開し、既存の計算と走査を使って結果を返します。

```sh
uv sync --locked --extra mcp
```

同じホストに Kakudo と Eumenes のチェックアウトを置き、管理用 JSON を用意します。Bun・Node.js のテスト計画に使う TypeScript は、Kakudo の `examples/fermi-estimation` で `npm ci` を実行して準備できます。別の配置を使う場合は `typescriptModule` にコンパイラーの絶対パスを指定します。

```json
{
  "kakudoRoot": "/path/to/kakudo",
  "nodePath": "/path/to/node",
  "projects": [
    { "id": "kakudo", "name": "Kakudo", "root": "/path/to/kakudo" }
  ]
}
```

Eumenes の起動環境で `EUMENES_KAKUDO_CONFIG` にこの JSON の絶対パスを指定します。テスト計画で指定できる対象は `projects` に登録した作業ツリーです。登録先が1件なら会話で名前を省略できます。Kakudo CLI から直接接続する場合は `.venv/bin/kakudo mcp --config /path/to/config.json` を MCP クライアントの stdio コマンドに指定します。

入力は64 KiB、ツール結果は互換用 JSON のコピーを含めて8 MiBまでです。Kakudo の作業ツリーを使った検証では、380ファイルのテスト計画が約0.90 MB、応答は初回約1.36秒、キャッシュ利用時は約0.33秒でした。固定試験では、互換用のコピーを含めると上限を超える応答が `result_too_large` になることを確認しています。[実装計画と入出力の詳細](spec/eumenes-mcp-implementation-plan.md)

## 開発環境

既定の Python は 3.11 です。CLI とデモのテストには Node.js 24 と npm も用意します。負荷推定などのテストが使う TypeScript コンパイラーは、フェルミ推定デモの依存関係としてインストールします。

### CLI とデモのテスト

```sh
uv python install 3.11
uv sync --locked
npm ci --ignore-scripts --prefix examples/fermi-estimation
uv run --locked pytest
uv run --locked kakudo --help
node --test examples/*/*.test.cjs
```

実案件の資料や対応表をローカル評価に使う場合は、利用許可を得て `local/` に置いてください。テストには合成データを使います。

CI は Python 3.11〜3.14 の CLI、Node.js 24 のデモ、冷房モデルの独立環境、台帳と生成ファイルの同期、候補検索・意味照合の保存済み評価を検証します。[CI の設定](.github/workflows/ci.yml)

### Chromium でブラウザを検証する

ローカルの HTML と模擬応答を使い、デモの切り替え、キーボード操作、計算結果、エラーからの復旧を確認します。

```sh
uv sync --locked
npm ci --ignore-scripts --prefix examples/fermi-estimation
npm ci --prefix tests/browser
npm exec --prefix tests/browser -- playwright install chromium
npm test --prefix tests/browser
```

一つのデモを確認する場合は、`KAKUDO_DEMOS=quality-decomposition npm test --prefix tests/browser` のようにデモのディレクトリ名を指定します。

### 配布物を検証する

`uv run --locked python development/verify_release.py` でソース配布と wheel を作り、隔離した環境で CLI と受注・出荷の判定を検証します。`dist/release-manifest.json` に版、基点コミット、作業ツリーの状態、成果物の SHA-256 が出ます。タグ付き配布候補は `--tag v0.1.0` のように既存のタグを指定してコミットと照合し、対応する GitHub Release に変更点と成果物を添えます。

## ライセンス

Kakudo のコードとドキュメントは MIT ライセンスで配布します。Kakudo に収録した Interface Foundry 由来のコード、合成仕様と正解データ8件も対象です。[MIT ライセンス本文](LICENSE) · [移植範囲](spec/plan.md#interface-foundry-との関係) · [合成データのチェックサム](benchmarks/synthetic/SHA256SUMS)

同梱の第三者素材には以下の利用条件が適用されます。

- Three.js と HiGHS は MIT ライセンスです。同梱ファイルにそれぞれの著作権表示とライセンス本文があります。[Three.js](examples/container-shipping/three-bundle.js) · [HiGHS](examples/disaster-response/highs-runtime.js)
- Natural Earth の地図データはパブリックドメインです。[Natural Earth の利用条件](https://www.naturalearthdata.com/about/terms-of-use/)
- 製造・物流最適化デモの道路形状データは © OpenStreetMap contributors のデータをもとにしており、ODbL 1.0 で配布します。[同梱の道路データ](examples/manufacturing-logistics-optimization/nationwide-roads.js) · [OpenStreetMap の著作権とライセンス](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)
