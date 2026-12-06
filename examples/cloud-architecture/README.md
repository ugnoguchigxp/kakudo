# 確率的クラウド構成サイジング（合成データ）

Workload Profile を入力に、AWS/Azure の代表 SKU から構成候補を列挙し、適合性・モンテカルロ需要充足率・月額費用を比較する軽量ドメインです。前回のクラウドアーキテクチャ最適化構想は今回の軽量設計を優先し、有限候補の列挙比較に置き換えました。ソースコードの再解析、Terraform生成、実リソース作成、負荷試験は対象外です。

## 使い方

`index.html` をブラウザで開きます（サーバー不要）。`catalog.json` / `profile.json` が正本で、`catalog-data.js` / `profile-data.js` は `file://` でも動くようにした同内容のコピーです。JSON を編集したら両 JS も同じ内容に更新してください。画面は 4 部構成です。

1. Workload Profile: ファイル読み込み（JSON 完全対応、YAML は本ドメインの平坦な記法のみ）、利用者・負荷倍率、目標利用率、試行数、シード、不確実性と仮定の表示。
2. クラウド構成比較: 候補一覧（適合 FIT/CONDITIONAL/UNKNOWN/NOT FIT、充足率、費用、選定・除外理由）。
3. 費用と規模の分析: 最小50% / 推奨80% / 余裕90% のプリセットとパレートフロント。目標変更は `engine.js` の `presets(candidates, targets)` で可能。
4. サービス選定マップ: 利用者倍率 × CPU時間倍率のヒートマップ。AWSのみ / Azureのみ / 両者比較を切替可能。

## Workload Profile 入力契約

読み込んだプロファイルの配置対象サービス、ソース解析範囲、計測元・計測条件を結果に表示します。対象や計測条件が未記録のときは条件付きで候補を比較します。解析が未完了の場合や、試行データとCPU処理時間・ピーク負荷の情報が足りない場合は、推奨を保留して理由を表示します。

入力例は [profile.json](profile.json) です。`monthlyRequests` はHTTPリクエスト、`monthlyOperations` はCLIや背景処理を含む処理イベント数です。`db.mode` は外部DB、組み込みDB、DBなし、未確認を区別します。`estimate_status` が `analysis_only` のプロファイルは需要未確認として表示します。部分推定は確認できた負荷を表示し、構成の推奨を保留します。

[データ配置・処理分担最適化](../data-architecture/README.md#cloud-resource-matching-との接続) で保存した JSON も読み込めます。コンポーネントの日次 CPU 需要、クエリ数、保存容量を表示し、ピーク需要やメモリが未確認の間は SKU の推奨を保留します。

`trials` があれば、読み込んだ試行に利用者数やCPU時間等の倍率を適用して同じ試行内の関係を保ちます。試行内の `independent` は利用者数に連動しない背景処理の寄与です。メモリはGBで受け取り、GiBに換算して比較します。基礎メモリは利用者倍率で増えません。

YAML は以下の平坦な記法（1段ネストまで）に対応します。

```yaml
name: 手入力プロファイル
runtime: node
users: 100
peakRps: 10
monthlyRequests: 1000000
cpuSecondsPerRequest:
  low: 0.02
  base: 0.05
  high: 0.12
```

## 数理モデル

- 必要 vCPU はピークのコア相当需要を目標利用率と性能係数で割ります。読み込んだ試行があればコア相当需要のP50を使います。バースト型は持続可能 vCPU（`vcpuSustained`）で上限を取ります。
- 需要充足率は各試行のCPU・メモリと、対象がある場合のDB QPSを同時に満たす割合です。DB候補はデータ容量、QPS、IOPS、接続数を確認し、一緒に評価します。組み込みDBはコンピュート側の永続領域を確認します。需要や容量が未確認の候補は推奨の判定を保留し、CPU・メモリの結果を確認できます。サンプルのQPS・IOPS・容量は計算を確認するための合成条件です。
- 費用: 常駐系は単価×730h×台数、関数は実行回数×（経過時間×メモリ GB単価＋リクエスト単価）。CPU処理時間と課金対象の経過時間は分ける。価格不明（`status: unknown`）は 0 円とみなさず未算出とし、不完全な候補は順位付けから外す。インターネット向け egress のみ課金対象とし、サービス間通信は区別する。
- 最適化は有限候補の列挙であり、大域的最適解ではない。評価範囲は画面と結果の `evaluatedScope` に明示する。

## 可用性・災害対策（DR）・Kubernetes

- 可用性目標（99% / 99.9% / 99.95% / 99.99%）を選ぶと、種類別の単体可用性の仮定と並列化 `1-(1-a)^n`、AZ共通障害の上限から構成可用性と月間停止分を概算し、目標を満たす候補だけを選定します。これは需要充足率とは別の概算で、実SLAの保証ではありません。単一AZでは99.99%に届かない、といった上限も結果に表れます。
- DRは単一AZ / マルチAZ（最低2台、DB費用2倍）/ マルチリージョン待機系（コンピュート1.3倍、DB2.5倍）から選び、RTO・RPOの想定を候補ごとに表示します。
- EKS/AKSはノードのシステム予約15%を差し引き、CPU・メモリの大きい方で必要ノード数を決める簡易ビンパッキングで見積もり、HA時は3ノード以上とします。詳細なスケジューリングは対象外です。
- 「使うCloudサービス」のチェックでサービス単位の切替ができます（例: Lambdaのみ、EKSのみ）。プロバイダ切替と併用できます。

## カタログと価格インポート

[カタログ](catalog.json) は計算ロジックから分離し、provider / service / SKU / region / vCPU / メモリ / 最大実行時間 / 常駐・永続対応 / 課金方式 / 価格（出典・確認日時・状態）を持ちます。初期値は代表 SKU の合成価格です。

公式価格への差し替えは、対象 SKU を限定して次を行い、カタログの `price.status` を `official-import`、`source` に取得元、`checkedOn` に取得日を記録してください。取得失敗時は旧価格を `stale`、手入力は `manual`、不明は `unknown` と区別します。

- AWS: Price List Query API / Bulk API（東京 `ap-northeast-1`）で対象 SKU の単価を取得し、JSON でカタログへ反映。
- Azure: Retail Prices REST API（`https://prices.azure.com/api/retail/prices`、`armRegionName eq 'japaneast'` で絞り込み）で対象 SKU の単価を取得し、同様に反映。

画面の「カタログ補足JSON」に [価格表サンプル](price-table.sample.json) 形式のファイルを読み込むと、provider/service/SKU/region が一致した項目の価格が `official-import` になります。

組み込みDBの候補には、同じ行の `embeddedStorage` に次の性能情報を指定できます。リージョンの指定が必要です。

| 項目 | 内容 |
| --- | --- |
| `label`, `capacityGiB` | 永続ディスクの構成名とDBに使える容量 |
| `instanceIops`, `volumeIops` | VMとディスクの持続IOPS |
| `instanceMiBPerSecond`, `volumeMiBPerSecond` | VMとディスクの持続転送量 |
| `monthlyAmount` | このストレージ構成の月額 |

要求IOPSと転送量には構成内で小さい方の上限を使います。`db.ioUnitsPerStatement` はSQL文1回あたりの4 KiB換算I/Oです。持続IOPSと転送量をこの係数で割って、I/O予算からQPSの上限を推定します。仮定と公開仕様に基づく推定は `db.capacityBasis: "disk-io-estimate"` で指定します。同一処理のローカル測定値を使う場合は `db.referenceQps` を指定し、I/O予算と測定範囲の小さい方を上限にします。容量、`db.requiredIops`、`db.requiredMiBPerSecond`、QPSが収まる単一ノードの組み込みDBを条件付き推奨の対象にします。

## テスト

```sh
node examples/cloud-architecture/engine.test.cjs
```

手計算可能な合成ケースで、読み込み、vCPU換算、GB/GiB変換、制約判定、不適合除外、DB判断保留、充足率、相関保持、固定費・従量費、価格不明、利用者増による構成変化、最小費用選定、適合なし、再現性を検証します。
