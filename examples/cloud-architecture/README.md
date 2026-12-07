# 確率的クラウド構成サイジング（合成データ）

画面で入力した負荷条件や Workload Profile をもとに、AWS/Azure の代表 SKU から構成候補を列挙し、適合性・モンテカルロ需要充足率・月額費用を比較します。ソースコードの再解析、Terraform生成、実リソース作成、負荷試験は対象外です。

## 使い方

`index.html` をブラウザで開くと、「画面で入力」に「小規模Web API（Bun＋SQLite）」の初期値が入り、初回の試算結果が表示されます。利用者100人、月間10万件、ピーク2件/秒、CPU処理時間は下限0.05・代表値0.2・上限1 ms/件です。常駐Bunと組み込みSQLiteを単一AZで運用する例として、AWSとAzureを比較します。

- **画面で入力**では、利用者数、リクエスト数、CPU処理時間、ランタイム、メモリ、DB構成を編集し、「試算する」を押します。待ち時間、DBの需要、実行環境の要件、保存容量、通信量は「負荷・DB・通信の詳細」で調整できます。「入力例に戻す」は負荷条件をサンプル値に戻して再試算します。
- **JSON / YAML を読み込む**では、既存の Workload Profile を選ぶと自動で試算します。「プロファイル本文を貼り付け・編集」を開いて入力することもできます。YAMLはこのドメインで使う1段の入れ子まで対応します。
- **比較の詳細設定**では、負荷倍率、目標CPU利用率、VM・WebアプリのOS予約、試行数、シード、可用性目標、対象サービスを指定でき、カタログ補足JSONも取り込めます。「HTTP公開経路」でロードバランサーとAPI Gatewayの利用を指定できます。既定の「自動」では単一AZのVM1台を直接公開として試算し、HTTPリクエストがある他の構成には両サービスの費用を計上します。
- **試算結果**から月額費用の内訳と構成候補一覧を確認できます。見出し横の「？」から提案アルゴリズムと表示中の試算条件を確認できます。「費用と規模の分析」には最小50% / 推奨80% / 余裕90%の比較とパレートフロントがあり、「サービス選定マップ」では利用者倍率とCPU時間倍率に応じた候補を確認できます。

ページはサーバーを起動せずに開けます。`catalog.json` / `profile.json` を編集して付属の初期データを差し替える場合は、`file://` 用の `catalog-data.js` / `profile-data.js` も同じ内容に更新してください。

## プロジェクトの記録

サーバー不要で使えるのは従来どおりです。`uv run dev` で起動したローカルのデモ画面では、「プロジェクトの記録」から、記録済みの Workload Profile を読み込み、試算結果を保存できます。`file://` で開いたページや、デモサーバーが応答しない場合は表示されません。保存先、プロジェクトの判定、保存件数、CLIは[プロジェクトの負荷推定](../workload-analysis/README.md#プロジェクトの記録)にまとめています。

- 「プロジェクト」の選択欄で、プロジェクトを選びます。この画面にはソースを選ぶ操作がないので、[プロジェクトの負荷推定](../workload-analysis/README.md)などで結果を記録したプロジェクトが並びます。
- **Profileを読み込む** は、「保存済み」の選択欄にある Workload Profile を「JSON / YAML を読み込む」の本文に入れ、すぐ試算します。負荷推定で **Profileを記録** したものに加え、[データ配置・処理分担最適化](../data-architecture/README.md#プロジェクトの記録)の分離後のProfileも選べます。`analysis_only` のスキャン結果は選択欄に出ません。読み込んだ Workload Profile にGitのコミットが記録されていて、そのプロジェクトのフォルダの `HEAD` が変わっている場合は、「走査後にソースのコミットが変わっています。」と表示します。
- **試算を記録** は、直近の試算結果を `kakudo.cloud-sizing.v1` として保存します。内容はプロファイル名、試算の条件（比較の詳細設定と負荷倍率）、結果です。同じ内容は重複して保存しません。「ラベル」欄は任意です。
- 保存した試算は、**Profileを読み込む** で読み込んだ Workload Profile を入力として結び付けます。本文を編集していない場合に限り、同じプロジェクトを選んでいれば対象です。画面で入力した条件や、本文を編集した試算は入力なしで保存します。結び付きは `kakudo projects show ID` で確認できます。

## 初期値の根拠

- **件数とピーク**。月10万件を小規模案件の目安として採用しました。20営業日・1日8時間に配分すると約0.17件/秒です。その10倍を切り上げてピークを2件/秒としました。VMは月730時間稼働する想定です。
- **CPU処理時間**。[計測コード](measure-sqlite.mjs)をApple M4とBun 1.4.4で実行しました。ファイル上のSQLiteに1万行を用意し、WAL・`synchronous=FULL` で、主キー検索90%と1行更新10%を同一プロセス内で処理しました。ウォームアップ後、5,000件ずつ5回のプロセスCPU時間を集計したところ、各回の平均は約0.008〜0.011 ms/件でした。初期値の0.05・0.2・1 msは、この計測を参考に、HTTP処理やクラウドVMとの差に余裕を持たせた仮定です。待ち時間を含む経過時間は別に0.5・3・15 msと置いています。 [BunのSQLiteドキュメント](https://bun.com/docs/runtime/sqlite) · [`process.cpuUsage()` の単位](https://nodejs.org/api/process.html#processcpuusagepreviousvalue)
- **メモリ、DB、通信**。計測時のBunプロセスは約20 MiBで、アプリの基礎メモリは0.1 GBに設定しました。DBは1 GB、リクエスト1件につきSQL文1回、4 KiB換算で1クエリあたり4 I/Oと仮定し、ピーク2 QPS・8 IOPSとしました。インターネット向け通信は1件10 kB、月1 GBです。

`bun examples/cloud-architecture/measure-sqlite.mjs` でローカル計測を再現できます。従来の月2,000万件・CPU代表値50 msはWorkload Analysisの出力を模した合成ケースで、[高負荷の比較用JSON](profile-high-load.json)から読み込めます。

## Workload Profile 入力契約

読み込んだプロファイルの配置対象サービス、ソース解析範囲、計測元・計測条件を結果に表示します。対象や計測条件が未記録のときは条件付きで候補を比較します。解析が未完了の場合や、試行データとCPU処理時間・ピーク負荷の情報が足りない場合は、推奨を保留して理由を表示します。

入力例は [profile.json](profile.json) です。`monthlyRequests` はHTTPリクエスト、`monthlyOperations` はCLIや背景処理を含む処理イベント数です。`db.mode` は外部DB、組み込みDB、DBなし、未確認を区別します。`estimate_status` が `analysis_only` のプロファイルは需要未確認として表示します。部分推定は確認できた負荷を表示し、構成の推奨を保留します。

`db.qpsCoverage` が `partial` の場合、`db.knownCallsQpsAtPeak` は確認できた発行分のピークです。構成の推奨には全処理のSQL発行回数が必要です。補正値で未確認の発行回数を試算した `assumed` は条件付きで扱います。

[データ配置・処理分担最適化](../data-architecture/README.md#cloud-resource-matching-との接続) で保存した JSON も読み込めます。コンポーネントの日次 CPU 需要、クエリ数、保存容量を表示し、ピーク需要やメモリが未確認の間は SKU の推奨を保留します。

`trials` があれば、読み込んだ試行に利用者数やCPU時間等の倍率を適用して同じ試行内の関係を保ちます。試行内の `independent` は利用者数に連動しない背景処理の寄与です。メモリはGBで受け取り、GiBに換算して比較します。基礎メモリは利用者倍率で増えません。

`memory` と `trials` のメモリ値はアプリ側の需要です。`memory.overheadGB` と `memory.alreadyIncludesOverhead` はアプリ側の追加メモリの扱いを指定します。以前のプロファイルでOS分を需要に含めていた場合は、その分をプロファイルから「VM・WebアプリのOS予約」に移してください。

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
- EC2、Azure VM、Elastic Beanstalk、App Serviceは、OSやプラットフォームの常駐処理が使う分を公称メモリから1台ごとに引きます。残りを台数見積もりと各試行のメモリ判定に使います。試算の初期値はグローバルバッチ計画と同じ0.5 GB/台で、公称2 GiBの1台では約1.53 GiBが利用可能です。比較の詳細設定で実行環境に合わせて変更できます。 [Elastic Beanstalkのプラットフォーム](https://docs.aws.amazon.com/elasticbeanstalk/latest/dg/GettingStarted.html#what-you-will-build) · [App Serviceのシステムプロセス](https://learn.microsoft.com/en-us/troubleshoot/azure/app-service/web-apps-performance-faqs#my-app-service-plan-displays-cpu-or-memory-usage-even-when-all-web-apps-are-stopped)
- FargateやContainer Appsはタスク・コンテナへの割当メモリ、LambdaやFunctionsは実行への割当メモリを使います。候補表の「利用可能メモリ」は構成全体の合計で、関数は1実行あたりの割当です。 [Fargateのタスクサイズ](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-size-best-practice.html) · [Container Appsの課金と割当リソース](https://learn.microsoft.com/azure/container-apps/billing) · [Lambdaのメモリ設定](https://docs.aws.amazon.com/lambda/latest/dg/configuration-memory.html)
- 需要充足率は各試行のCPU・メモリと、対象がある場合のDB QPSを同時に満たす割合です。DB候補はデータ容量、QPS、IOPS、接続数を確認し、一緒に評価します。組み込みDBはコンピュート側の永続領域を確認します。需要や容量が未確認の候補は推奨の判定を保留し、CPU・メモリの結果を確認できます。サンプルのQPS・IOPS・容量は計算を確認するための合成条件です。
- 費用: 常駐系は単価×730h×台数、関数は実行回数×（経過時間×メモリ GB単価＋リクエスト単価）。CPU処理時間と課金対象の経過時間は分ける。価格不明（`status: unknown`）は 0 円とみなさず未算出とし、不完全な候補は順位付けから外す。インターネット向け egress のみ課金対象とし、サービス間通信は区別する。
- 最適化は有限候補の列挙であり、大域的最適解ではない。評価範囲は画面と結果の `evaluatedScope` に明示する。

## 可用性・災害対策（DR）・Kubernetes

- 可用性目標（99% / 99.9% / 99.95% / 99.99%）を選ぶと、種類別の単体可用性の仮定と並列化 `1-(1-a)^n`、AZ共通障害の上限から構成可用性と月間停止分を概算し、目標を満たす候補だけを選定します。これは需要充足率とは別の概算で、実SLAの保証ではありません。単一AZでは99.99%に届かない、といった上限も結果に表れます。
- DRは単一AZ / マルチAZ（最低2台、DB費用2倍）/ マルチリージョン待機系（コンピュート1.3倍、DB2.5倍）から選び、RTO・RPOの想定を候補ごとに表示します。
- 組み込みSQLiteの複数ノード間の同期と切り替えは、このカタログの評価範囲外です。マルチAZなどを選んだときは、その条件での推奨を保留します。災害対策だけを単一AZに変えて需要充足率と可用性の目標を満たせる場合、結果欄に参考構成を表示します。「単一AZで試算」を押すと、その条件で候補一覧を再計算します。
- SQLiteをVM1台で試算するときは、代表負荷に足りないサイズも候補一覧に掲載します。需要充足率とCPU・メモリ・DBそれぞれの内訳から、推奨目標に届かない理由を確認できます。
- EKS/AKSはノードのシステム予約を15%と仮定し、CPUとメモリそれぞれで必要なノード数の大きい方を採用します。各試行のメモリ判定にも同じ予約後の容量を使います。HA時は3ノード以上とし、メモリはPod単位の配置を省略して合計で比較します。 [KubernetesのNode Allocatable](https://kubernetes.io/docs/tasks/administer-cluster/reserve-compute-resources/#node-allocatable)
- 「使うCloudサービス」のチェックでサービス単位の切替ができます（例: Lambdaのみ、EKSのみ）。プロバイダ切替と併用できます。

## カタログと価格インポート

[カタログ](catalog.json) は計算ロジックから分離し、provider / service / SKU / region / vCPU / メモリ / 最大実行時間 / 常駐・永続対応 / 課金方式 / 価格（出典・確認日時・状態）を持ちます。初期値は代表 SKU の合成価格です。

公式価格への差し替えは、対象 SKU を限定して次を行い、カタログの `price.status` を `official-import`、`source` に取得元、`checkedOn` に取得日を記録してください。取得失敗時は旧価格を `stale`、手入力は `manual`、不明は `unknown` と区別します。

- AWS: Price List Query API / Bulk API（東京 `ap-northeast-1`）で対象 SKU の単価を取得し、JSON でカタログへ反映。
- Azure: Retail Prices REST API（`https://prices.azure.com/api/retail/prices`、`armRegionName eq 'japaneast'` で絞り込み）で対象 SKU の単価を取得し、同様に反映。

画面の「カタログ補足JSON」に [価格表サンプル](price-table.sample.json) 形式のファイルを読み込むと、provider/service/SKU/region が一致した項目の価格が `official-import` になります。

関数を構成候補にする場合は、同じ形式で該当リージョン・SKUの `functionLimits` に `maxConcurrentExecutions`（この構成に割り当てる同時実行枠）と `maxRequestsPerSecond`（想定ピークで維持できる処理数/秒）を記録します。各試行のピークRPSと同時実行需要を、それぞれの上限と照合します。到着と処理時間の対がある場合は、各試行の負荷に合わせて間隔と処理時間の比を調整し、トレースで同時に処理中の件数を数えます。それ以外の場合はピークRPSと処理時間の積を使い、枠内の判定は条件付きになります。既定カタログでは枠が未確認のため、関数の推奨は保留します。

初期カタログには、`t4g.small`＋DB用EBS gp3 20 GiBと、`m7g.large`、`m7g.xlarge`、`c7g.2xlarge`＋DB用EBS gp3 100 GiBの構成があります。ディスクとVMのI/O上限には公開仕様の持続値を使い、月額には合成価格を使います。組み込みDBの容量は専用ディスクの設定か、旧形式のDB性能値に対応する設定済み容量で評価します。 [EC2のEBS最適化仕様](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ebs-optimized.html) · [EBS gp3の仕様](https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html)

組み込みDBの候補には、同じ行の `embeddedStorage` に次の性能情報を指定できます。リージョンの指定が必要です。

| 項目 | 内容 |
| --- | --- |
| `label`, `capacityGiB` | 永続ディスクの構成名とDBに使える容量 |
| `instanceIops`, `volumeIops` | VMとディスクの持続IOPS |
| `instanceMiBPerSecond`, `volumeMiBPerSecond` | VMとディスクの持続転送量 |
| `monthlyAmount` | このストレージ構成の月額 |

要求IOPSと転送量には構成内で小さい方の上限を使います。`db.ioUnitsPerStatement` はSQL文1回あたりの4 KiB換算I/Oです。持続IOPSと転送量をこの係数で割って、I/O予算からQPSの上限を推定します。仮定と公開仕様に基づく推定は `db.capacityBasis: "disk-io-estimate"` で指定します。同一処理のローカル測定値を使う場合は `db.referenceQps` を指定し、I/O予算と測定範囲の小さい方を上限にします。容量、`db.requiredIops`、`db.requiredMiBPerSecond`、QPSが収まる単一ノードの組み込みDBを条件付き推奨の対象にします。

画面で「組み込みSQLite」を選ぶと、必要IOPSをピーク時クエリ数で割ってSQL文1回あたりのI/Oを求めます。必要IOPSは4 KiB換算と仮定し、同じ値から転送量を概算します。小規模Web APIの入力例では2 QPSと8 IOPSなので、1クエリあたり4 I/Oです。条件付きの試算を実運用に使うには、同じクエリと読み書きの割合でSQLiteの処理性能を確認します。

## テスト

```sh
node examples/cloud-architecture/engine.test.cjs
```

手計算可能な合成ケースで、読み込み、vCPU換算、GB/GiB変換、OS・ノード予約による台数と充足率の変化、制約判定、不適合除外、DB判断保留、充足率、相関保持、固定費・従量費、価格不明、利用者増による構成変化、最小費用選定、適合なし、再現性を検証します。
