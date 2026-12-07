# 障害診断・復旧計画

[デモを開く](index.html)と、24拠点の受注連携を使って、原因候補、次の調査、復旧案を比較できます。観測と計算はブラウザ内で処理します。合成ケースを選んでから観測ファイルを追加するか、「システム構成と基準時刻」で入力JSON全体を読み込んでください。調査結果の入力と新しいファイルの追加は、診断・再処理判定・復旧計画を更新します。

復旧目標があるケースでは、RTO達成率の下限で表示する案を絞り込めます。概要の復旧時間とRTO達成率は、復旧計画で選択した案に連動します。画面から保存した診断JSONの `recovery.choices` は絞り込み後の候補です。`recovery.selection` には目的、表示中の計画ID、RTO達成率の下限（0〜1）が入ります。

## CLI

リポジトリのルートで Node.js 24 を使います。ブラウザと同じ計算エンジンで `kakudo.incident-report.v1` のJSONを出力します。

~~~sh
node examples/incident-recovery/run.cjs --list
node examples/incident-recovery/run.cjs --preset s12 --seed 42 --trials 400 > incident-report.json
node examples/incident-recovery/run.cjs --preset s01 --sample > incident-input.json
node examples/incident-recovery/run.cjs incident-input.json --observations cloud.csv --observations app.jsonl
~~~

`--sample` で取り出す入力は合成ケースの答えを含みません。`--as-of 2026-03-09T01:25:00Z` で診断基準時刻を変更できます。出力の `topology`、`observationSet`、`timeline`、`diagnosis`、`probes`、`recovery`、`reprocessing`、`recoveryTimeEstimate`、`observability` がそれぞれの構造化データです。`architecture` に構成別の比較、`assumptionLedger` に前提・証拠・判断の参照を記録します。

## 入力

### 観測ファイル

CloudWatch、EC2 Status Checks、Azure Monitor、Resource Health、Network Watcher、systemd、OpenTelemetry、DB統計、ジョブ履歴、デプロイ、設定履歴、アプリ・外部APIログなどのエクスポートを、以下の観測形式に整形して読み込みます。構成内の `componentId` とカタログの信号名を共通のキーに使います。

| ファイル | 入力形式 |
| --- | --- |
| CSV | ヘッダーに `eventType`、`componentId`。ほかの観測項目は同名の列を指定 |
| JSON | 観測の配列、または `observations` を持つオブジェクト |
| JSONL | 1行に1件の観測オブジェクト。読めない行は確認事項に記録 |
| テキスト | 例 `2026-03-09T01:11:00Z [db] ERROR too many connections`。対象や時刻のない行も未確認の観測として保持 |

| 観測項目 | 内容 |
| --- | --- |
| `id`、`componentId`、`eventType`、`source` | レコードID、対象、イベント、観測元 |
| `occurredAt`、`receivedAt`、`timeZone` | 発生・取得のISO 8601日時。発生が現地時刻だけの場合はIANAゾーンを指定。未入力なら拠点のゾーンを使用 |
| `clockOffsetSeconds`、`clockUncertaintySeconds`、`transportDelayMaxSeconds` | 時計の進みを差し引き、残る誤差を区間にする。発生時刻が欠けている場合は取得時刻と転送遅延上限から範囲を推定 |
| `severity`、`value`、`normalRange`、`message` | 重大度、測定値、正常範囲、本文。CSVの正常範囲は `0;80` のように指定 |
| `eventId`、`traceId`、`correlationId`、`evidenceGroup` | アラートや同一事象を照合するキー。明示の `evidenceGroup`、相関ID、トレースID、事象IDの順にグループを特定 |
| `jobId`、`transactionId`、`affectedSites` | 処理・トランザクションの照合と部分障害の範囲。CSVの拠点IDはセミコロン区切り |
| `reliability`、`maxAgeMinutes` | 0〜1の信頼性と有効時間。基準時刻より古い観測は履歴に残し、現在の正常性の判定から外す |

取得時刻が空のファイルを追加するときは、診断基準時刻を取得時刻として補います。元ファイルと行番号または配列位置を記録します。夏時間で同じ現地時刻が二度ある場合は両方を含む時刻区間とし、存在しない現地時刻は取り込み時の確認事項に記録します。同一事象の別ソース通知は証拠グループを共有します。明示のキーがない場合は対象・観測種別・値が一致する近接した別ソースの報告をまとめます。

ログ本文と構造化された観測値では、既知の認証情報や個人情報のパターンをマスキングします。観測値は文字列として表示します。既存のLLM ProviderはIF項目の対応候補を作るインターフェースなので、このデモでは構造化形式とテキスト分類規則を使います。

### 構成、処理状態、操作候補

- `topology.nodes` にノードID・種別・所属拠点・担当・正常性を、`topology.edges` に依存の向きと種別を指定します。通常は `from` が処理側、`to` が依存先です。`triggers` と `precedes` は前段から後段、`replicates_to` は正本から複製先です。複製エッジはデータの関係を表し、停止を同期伝播させません。`confirmed: false` の経路は診断探索に残し、確認済みの影響の算出から外します。構成の `complete` は確認済みの範囲を表します。
- 同じ `alternativeGroup` に属する依存先は代替可能です。`availability: "verified"` と稼働の観測が揃った経路だけが影響を打ち消します。`failover_to` は明示の切替に使用し、待機先の稼働、到達性、余力、データ同期とRPOを検証します。
- `transactions` にJOB・TRANSACTION・DATAの状態を指定します。入力範囲が確認済みであれば空配列も指定できます。コミット済み・未実行・副作用なしの根拠は `stateVerified`、業務の検証結果は `invariantsVerified`、再処理入力の検証結果は `replayInputsVerified` です。元処理の停止と遅延リクエストの排除を確認するか、`fencingVerified` を指定します。`idempotencyVerified` と `idempotencyKey`、または `exclusiveReplayVerified` が必要です。
- `UNKNOWN_OUTCOME` に対しては、正本側への照会結果を `statusChecks` または `transaction_status` 観測で与えます。`statusChecks` は `id`、`transactionId`、`checkedAt`、`state`、`reliability`、`authoritative: true`、`side: "target"` を持ちます。観測の場合は対象コンポーネントと `transactionId` を指定し、`value` に `state`、`authoritative`、`side` を入れます。矛盾した照会結果は保留します。部分処理には `expectedUnits`、`committedUnits`、`missingUnits`、`segmentReplayVerified` を与え、範囲が重ならず欠けていない場合に不足部分だけを候補とします。
- `recovery.goals` に正常化するノード、`recovery.actions` にRunbookの操作と効果、`recovery.conditions` に確認済みの操作前提を指定します。`permissions` と `recovery.approvals` はシミュレーションで確認済みとする権限・操作IDです。操作に `minutes`、`rpoMinutes`、`safety`、`verify` を設定し、先行操作を `dependsOn` で指定します。読み取り・操作の候補は [カタログ](recovery.js) を参照してください。
- `recovery.selectiveReplay` を設定すると必要な処理を候補操作にまとめます。計画の `recordScopes` が各処理の対象範囲を示します。追加の比較案は `recovery.routes` に設定できます。Global Batch Scheduling の `kakudo.batch-scenario.v1` を `batchScenario` に指定すると、構成比較に拠点・ジョブ・稼働カレンダーを反映します。

### 計算

1. **診断**。異常の依存先と稼働中の依存先を比較します。直接の支持と矛盾は、鮮度・信頼性を反映し証拠グループあたり一度だけ加点します。異常への到達範囲と稼働が確認された範囲を見て順位を調整します。上位18の単一候補から、互いに異なる異常を説明する二原因の組み合わせも調べます。`UNKNOWN_OTHER` を常に保持します。観測の欠落や監視停止では正常性を補いません。
2. **調査**。定性的な診断では、調査で区別できる仮説の組数を信頼性と時間で調整します。確率を与える場合は `probabilityModel` に根拠 `basis`、`exclusive: true`、`independentGroups: true` と、合計1の `priors` を指定します。キーは `Fault ID@ノードID`、複合原因は単一候補IDを昇順に並べ `+` で結んだものです。`UNKNOWN_OTHER` を含めます。`groupLikelihoods` に証拠グループの条件付き尤度、`probeOutcomes` に調査IDごとの `abnormal`・`normal`・`inconclusive` の確率を指定できます。グループ間の条件付き独立を置き、事後確率は指定の仮説集合に条件づけます。尤度のないグループは記録に残します。調査結果ごとの期待エントロピーを現在のエントロピーから引き、分あたりの情報利得で比較します。副作用、必要権限、必須確認も優先順位に反映します。
3. **復旧計画**。指定案と最大3件の復旧操作を組み合わせる有限探索を行います。操作の効果を状態遷移として扱い、独立した検証処理で先行条件、排他、権限、承認、RPO、正常性、再処理の範囲を照合します。確認できない条件は条件付き、制約違反は除外です。操作を始められる時刻は先行作業の終了時刻の最大値です。同じ拠点の追加停止時間は重なりを除きます。
4. **時間と費用**。実測履歴 `history` を経験分布として優先し、それ以外は `{low, base, high}` の三角分布を使います。検知・調査・暫定復旧・恒久対策・業務データ復旧の所要を記録します。計画比較に同じ乱数シード・試行数と共有依存先の遅延係数を使います。バックログはグローバルバッチ計画と同じ到着率・処理率のモデルで計算します。分位点は完了試行から算出し、RTO達成率の分母は失敗を含む全試行です。単価、時間、失敗率は入力か合成の前提です。
5. **診断可能性**。上位の単一原因と観測の対応を行列にし、現在の観測で区別できる組と、追加監視で新たに区別できる組を数えます。監視費用と時間短縮の実測値がない場合は未算出です。

## テストと性能測定

~~~sh
node --test examples/incident-recovery/engine.test.cjs
node examples/incident-recovery/benchmark.cjs --repeat 10
KAKUDO_DEMOS=incident-recovery npm test --prefix tests/browser
uv run --locked python examples/incident-recovery/sync_ledger.py --check
~~~

18件の合成障害を、別ファイルに保持した真因と照合します。情報利得の1 bit・約0.811 bit、同一事象の重複、複合障害、監視欠落、再処理の33件、共有DB停止、計画の安全制約、モンテカルロの再現性を自動検証します。性能測定では定性的な診断、Severity、依存関係だけの診断を比較し、調査では固定チェックリストと情報利得を比較します。全再起動・全件再処理との比較も合成ケースを使用します。

モデルの合成値や必須条件は [仮定台帳](ledger.yaml) に記録しています。デモとCLIは分析結果と計画を生成します。権限や承認の入力はシミュレーション内の条件です。
