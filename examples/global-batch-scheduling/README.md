# グローバルバッチ計画

拠点ごとの現地カレンダーから実行可能な範囲を求め、業務上の期限を固定したまま開始時刻を調整します。共有API・DBへの負荷と実行環境の費用を比較できる、16種類の合成プリセットを用意しています。通常のジョブ実行やクラウドの操作を伴わない試算です。

## ブラウザで試す

[index.html](index.html) をブラウザで開きます。サーバー起動は不要です。既定のシナリオでは、アジア・太平洋9、欧州7、米州8の各拠点が、現地営業時間外ですでに異なる開始時刻を計画しています。合成の24拠点を、実行時間、処理量、開始可能な範囲が異なる条件で比較します。ベンガルールとシドニーには引継ぎ時刻に合わせた固定枠があります。

1. **シナリオ**で条件を選びます。既定の評価日では、最大同時実行が6件から4件、共有APIの60秒窓のピークが約912回から約678回になります。上限は780回です。調整後も実行の重なりがあり、既定の200試行では4試行でAPI上限を超えます。
2. **世界地図から拠点を選ぶ**と、その拠点の現行・調整後の開始日時を現地時刻で比較できます。数字のピンは地図上で重なりやすい拠点をまとめたもので、開くと個別の拠点とUTCオフセットが表示されます。同じ日に複数回の処理がある場合は、比較するデータ生成回も選べます。ガントチャートにも選んだ拠点が反映され、現行と調整後を共通の時間軸で確認できます。
3. **拠点の時刻条件を編集**でIANAタイムゾーンを変更できます。単一時刻の日次ジョブでは、現地のデータ生成時刻と、生成からの経過時間で表す開始・完了条件も調整できます。評価開始日を変えると、その日に適用される夏時間を使って同じ現地時刻をUTCに換算します。複数時刻や詳細な業務カレンダー、共有資源は「拠点・ジョブ設定（JSON）」から編集できます。
4. **実行環境と月額費用**の構成名を選ぶと、SKU、台数、リージョン、課金単位、価格確認日、採否理由、費用内訳を確認できます。分離判断マップでは、CPU需要を変えた場合の構成を比較できます。
5. **根拠とプロファイル出力**から、Schedule Profile、Workload Profile、Architecture DecisionをJSONで保存できます。

24から4コア相当になる均質な15分周期のケースは、理論下限を確認するために使えます。拠点別の運用条件を試す場合は既定のシナリオを選びます。

世界地図は Natural Earth v5.1.2 の国境データを同梱し、デモ拠点の座標には都市の代表点を使っています。時刻の換算は拠点に指定したIANAタイムゾーンと評価日に従います。[国境データ](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/) · [都市データ](https://www.naturalearthdata.com/downloads/50m-cultural-vectors/50m-populated-places/)

## CLI

リポジトリのルートから Node.js 22以上で実行します。

```sh
node examples/global-batch-scheduling/run.cjs --list
node examples/global-batch-scheduling/run.cjs --preset global --profile workload > /tmp/batch-workload.json
node examples/global-batch-scheduling/run.cjs --preset dst --profile schedule --format csv > /tmp/batch-schedule.csv
node examples/global-batch-scheduling/run.cjs scenario.json --workload workload.json --history history.json --profile decision
```

引数のない実行では、現地時間で計画済みの24拠点を評価し、入力、スケジュール、Workload Profile、配置候補、制約違反、価格の来歴、仮定台帳を1つのJSONにまとめます。`--preset stagger` で均質な15分周期の手計算ケースを選べます。`--summary` は実行明細とマップを省きます。`--trials 0` は代表条件のみです。`--seed` と `--trials` で確率試算を再現できます。`--time-limit-ms` はオフセット探索の予算です。現行の検証を必ず実行し、候補ごとの検証が終わった時点と貪欲法の探索中に打ち切りを確認します。残り時間内に検証済みの候補を返します。

`--prices` は [クラウドサイジングの価格表](../cloud-architecture/price-table.sample.json) を受け取ります。標準カタログは合成価格です。地域マッピングにSKUがない場合は判断保留となります。`allowRegionalPriceProxy: true` を指定した場合は同一プロバイダーの合成SKUだけを代理使用し、試算のリージョンと単価の参照リージョンを記録します。

## データの入力

JSONの全項目を含む例は [presets.js](presets.js) にあります。ブラウザから各プリセットの設定をJSONで保存できます。期間とアンカーはUTCオフセット付きISO日時、周期・遅延・処理時間は秒、メモリ・転送量は十進GBです。曜日は日曜が0です。

| 入力 | 指定する内容 |
| --- | --- |
| `start`, `end`, `source`, `assumptions`, `unknowns` | 評価期間、入力の出所（`synthetic`、`estimate`、`observed`、`user`）、判断に使った根拠と未確認事項 |
| `sites[]` | ID、国、地域、IANAタイムゾーン、営業・交代・メンテナンス時間帯、稼働曜日、休日、処理量倍率、優先度、実行先、共有システム、ネットワーク遅延と転送割合。範囲の終端は `24:00` に対応。世界地図に表示する場合は、任意の `location: {latitude, longitude}` を十進度で指定 |
| `sites[].service` | 営業時間内のCPU、基礎・処理用メモリ、利用者、RPS、I/O、資源別需要、時間外倍率。または `timeline` のUTC区間ごとの入力値。Serviceなしは `null` を明示 |
| `jobs[]` | 拠点、処理特性、周期、各時刻・期限、優先度、依存ジョブ、排他グループ、最大同時実行数、実行先・必要環境、リトライ、タイムアウト、中断可否 |
| `jobs[].durationSeconds` と `history[]` | 秒の固定値または `{low,base,high}`。履歴 `{jobId,durationSeconds,source}` がある場合、そのジョブは経験分布を使用 |
| `jobs[].usage` と `resources[]` | IDで引く資源別の需要。処理中の占有量は `mode: capacity`、DBクエリ数・転送量・API回数など1実行の総量は `mode: rate` |
| `architecture` | 目標CPU使用率、プロバイダー・リージョン、VMあたりWorker/メモリ/I/O、レプリカと冗長化、Service CPU予約、Batch上限、オンデマンド準備・課金、費用 |
| `uncertainty`, `outage`, `seed`, `trials` | 共通の処理時間・サービス／バッチ需要の倍率と障害確率、停止した資源・期間・復旧能力、乱数条件 |

`sites[].service.latencyTargetMs` を指定すると、容量や期限を満たした配置案を条件付きで表示します。Serviceの応答時間はBatchと同時に動かす検証環境で照合してください。JSONの配置判断にも確認条件を記録します。

Workload Profileの注意事項は配置判断とともに保存します。適用先、対象範囲、配置に必要な需要や上限が未確認の場合は、配置判断を保留します。DB発行分が一部しか分からない旧形式でも、既知分はDB容量の確定値に使いません。

`schedule.kind` は次の4方式です。

| 方式 | 内容 |
| --- | --- |
| `elapsed` | `periodSeconds` と `anchor` からUTCの経過時間で繰り返します。60、300、900、1800、3600秒を含む任意の間隔を設定可能 |
| `local` | 現地時刻の `times`、任意の `weekdays` または `dates`。日次・週次や特定日の実行を設定可能 |
| `once` | UTCオフセット付きの日時 `times` を直接指定 |
| `after` | `jobId` の成功後に起動。開始オフセットは起動元の完了から数え、完了・鮮度期限は元データの生成時刻から数える |

ジョブの実行可能時間を `availability`（`any`、`business`、`outside-business`、`shift`）、`windows`、`onlyWorkdays` で指定できます。休日と稼働曜日は業務・勤務の区間に適用します。`onlyWorkdays` を指定した納期付きの発生枠も結果に残り、実行できないと期限未達になります。ジョブのデータ生成日を限定する場合は `schedule.weekdays` または `schedule.dates` を指定します。

`earliestStartSeconds`、`latestStartSeconds`、`deadlineSeconds`、`maxFreshnessSeconds` は元の生成時刻からの秒数です。依存ジョブは生成時刻が同じか、それ以前の最新の枠に対応します。Queueは前回の完了を待ち、Skipは未完了として記録します。Mergeは実行前に揃った複数の枠をまとめ、処理時間と処理量を合計して元の各期限を確かめます。Skip/Mergeには `acceptResultChange: true` が必要です。Overlapに限り `maxConcurrency` を2以上に設定できます。

共有資源の `scope` は `global`、`region`、`site`、`system`、`vm` です。`system` は資源定義の `system` と拠点の `systems` から接続先を求めます。配置を変えても同じ物理リソースキーを使います。配置別のCPU、メモリ、I/OとWorkerの容量は各VMプール側で評価します。APIの `capacity` は連続レート、`windowSeconds` と `windowLimit` は移動時間窓、`burstSeconds` と `burstLimit` はバースト窓です。`{total,bursts:[{atSeconds,count}]}` で実行開始からの呼出し集中を指定できます。残りの総量は実行中に均等配分します。短時間の発行状況が未計測の場合、均等配分で実際のバーストを確定できません。

## 数理モデル

- **時刻**。IANAタイムゾーンを参照する `Intl.DateTimeFormat` でUTCと現地時刻を変換します。夏時間の欠落時刻は初期値の `skip` または移行幅だけ繰り下げる `forward`。重複時刻は `earlier` または `later` の一方です。営業時間の区間は両方の折り返しを含みます。実行区間は半開区間で、評価期間前からの稼働と、期間後に終わるジョブの期限・競合を確認します。履歴を再現する有限の準備期間を持ち、その開始時点ではキューは空と仮定します。
- **探索と検証**。現行、Random、Uniform、Hash、Greedyを比較します。貪欲法は既定30秒の近似グリッドで高優先度・高負荷のジョブを配置します。等間隔候補は37.5秒のような端数も扱います。選定は業務制約、期限、容量違反、ピーク、費用、待ち時間の順です。独立したイベント集計はミリ秒で実行区間、依存、期限、排他、資源容量を再計算します。有限の候補探索なので、成立する配置が見つからない場合は不足容量や条件を示します。
- **並列数**。均質な周期ジョブの並列数下限は `ceil(拠点数 × 処理時間 ÷ 周期)`。必要な追加枠、現行・最適化後のピークを個別に表示します。処理量倍率は処理時間と指定した資源需要に反映し、同じ倍率で両方が増える前提です。
- **サイジング**。共用CPUピークは `max(S(t) + B(t))`、分離側は `max(S) + max(B)`。CPU容量は需要を目標使用率とSKU性能係数で割り、選べるSKU・台数へ増やします。メモリからOS分を、稼働容量から予備レプリカを差し引きます。複数VMの負荷はプールで集計し、単一ジョブが1台に収まることを確認します。ジョブ単位のVMへの詰め合わせや実測レイテンシは別途評価が必要です。
- **Service保護**。共用、予約付き共用、専用、オンデマンド、地域別を同条件で比較します。CPU/I/O競合とメモリ・Worker不足を時間量で測定します。CPU不足による期限超過の追加件数は不足した実行時間を使う近似です。上限を超える構成は採用候補から除外します。可用性の概算は既存クラウドカタログのモデルを使います。
- **費用**。常時稼働は月730時間で、オンデマンドは起動、停止待ち、最低課金時間を含む稼働時間を月に外挿します。準備の先行時間で埋められない起動時間を開始に加え、元の期限を再確認します。停止中のストレージ、DB、転送、監視、ライセンス、運用費も費用比較に含めます。費用が未入力の場合は月額を未算出とします。
- **不確実性**。ジョブ時間を三角分布または履歴からサンプルし、共有遅延などの倍率を同じ試行内で共有します。各試行では決定済みのオフセットと実行ポリシーを使います。決定済みのSKUで同時に充足できる割合、期限達成率、API・DB超過確率、待機件数、CPU・メモリ・課金の分位点を出します。CPUとメモリは同一試行内のUTC時系列を合算してからピークを取ります。確率評価の前半と全体の差は試行数による安定性の確認に使えます。
- **復旧**。障害中に発生した枠と障害開始時に実行中の枠を滞留として集計し、通常到着分を引いた復旧能力で解消時刻を近似します。復旧後の処理率が通常到着率以下なら自然解消しません。波形や待ちの比較には再処理単位の近似を使います。冪等性が未確認の場合は自動リトライ・再処理に回しません。
- **判断マップ**。縦軸がBatch CPU、横軸がService CPU。各セルは同じ実行計画の負荷を変換し、全候補のSKU・容量・期限・共有資源を代表条件で再評価します。試行を含む構成選定は配置表で確認できます。

## Workload Profile連携と根拠

Workload Analysisの `kakudo.workload-profile.v1` を取り込めます。既存のHTTPとそれ以外の需要は、同一試行の値を使って区別します。変換先をシナリオの `workloadBinding.siteId`、DBクエリ数の取込先を `dbQueriesResource` で指定します。業務カレンダーとデータ生成時刻はシナリオで設定します。

配置対象サービス、解析範囲、計測元・計測条件、バッチ計画での適用先を結果に表示します。適用先が決まっていない場合や解析が未完了の場合は、配置の判定を保留します。適用先を確認できても、計測条件などが未記録なら、候補が成立する場合は条件付きで表示します。

取り込んだDB需要が未確認の場合は、シナリオに設定済みの値を使用し、未確認事項として記録します。需要が0と確認できた場合は `0` を取り込みます。

Workload Analysisが出力する `batchJobs` の処理IDから、`workloadBinding.batchJobs` でシナリオのジョブIDへ対応付けます。処理別の平均CPU秒/回を入力した処理時間で割ってCPUコア相当に換算します。メモリと転送量も取り込み、DBクエリ数と外部API呼出し数は `dbQueriesResource`、`dbReadQueriesResource`、`dbWriteQueriesResource`、`apiCallsResource` に指定したレート資源へ結び付けます。HTTP以外の総量しか得られない場合は、まとめ先を `aggregateBatchJobId` で明示できます。推定を割り付けた箇所、処理時間として残した入力値、分解できない負荷を結果に記録します。

出力のWorkload Profileは既存の [クラウド構成サイジング](../cloud-architecture/index.html) の入力です。UTC時系列、地域別・共用のピークと平均、DB・API資源、稼働時間、同じ試行のCPU・メモリ・DB需要を持ちます。Architecture Decisionは採用・棄却理由、差額、資源不足と未確認事項を返します。業務期限や同期周期はSchedule Profileで下流へ渡せます。

[仮定台帳](ledger.yaml) は既存の `kakudo ledger` で検証できます。処理時間、目標使用率、起動時間、復旧能力の推定を台帳上で置き換え、次のコマンドでブラウザ・CLIへ反映します。元の項目と実測値の参照は出力に残ります。

```sh
uv run --locked kakudo ledger validate examples/global-batch-scheduling/ledger.yaml
uv run --locked python examples/global-batch-scheduling/sync_ledger.py
```

## 検証と性能計測

```sh
node --test examples/global-batch-scheduling/engine.test.cjs
node examples/global-batch-scheduling/benchmark.cjs
KAKUDO_DEMOS=global-batch-scheduling npm test --prefix tests/browser
```

| 手計算ケース | 照合する値 |
| --- | --- |
| A・24拠点、15分周期、2分処理 | 24 → 4コア、平均3.2コア、約83.33%減、総CPU処理量一定 |
| B・ServiceとBatchのピーク分離 | 共用7.14vCPU → 8、専用5.71vCPUずつ → 8＋8 |
| C・ServiceとBatchの同時ピーク | 共用・分離ともに8コア需要。SKUは16vCPUまたは8＋8 |
| D・96件滞留、到着1.6件/分、復旧3件/分 | 約68.57分。復旧率が到着率以下の場合は解消不能 |

Apple M4のmacOS、Node.js 24.11.1で各ケースを3回実行した中央値です。720定義のケースは1分から日次までの周期を混在させています。

| 条件 | ジョブ定義 / 24時間の発生枠 | 試行数 | 集計・出力の作成を含む時間 | 開始オフセット探索 |
| --- | ---: | ---: | ---: | ---: |
| 15分周期・明細とマップあり | 24 / 2,304 | 200 | 0.725秒 | 0.083秒 |
| 処理時間と需要が変動・集計のみ | 24 / 2,304 | 200 | 6.120秒 | 0.083秒 |
| 周期混在・明細あり | 720 / 48,864 | 0 | 2.758秒 | 1.436秒 |

計測範囲はエンジンで結果を作るまでです。全ケースを連続して実行したベンチマークプロセスの最大常駐メモリは約1.88GiBでした。
