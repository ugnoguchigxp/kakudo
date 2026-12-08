# ERP・MESの取引照合

1拠点・1本の生産実績IFについて、同じ時点のERPとMESの実績を取得し、指図・品目ごとに数量を比較します。分割や集約で対応する明細、その根拠、未照合の明細、修正候補を確認できます。修正は作業用データ上で試算し、担当者に渡すレビュー記録を作ります。

## 試す

起動中のローカル版で `/transaction-reconciliation/index.html` を直接開くと、デモ用APIからERP・MESの明細と送受信履歴を取得し、10:00の照合結果を表示します。

1. 初期表示の「要対応」で実績の差がある指図を確認します。MO-2401の「取消を試算」を選ぶと、ERPに多く登録された60個が取消でどう変わるかを確認できます。
2. 「比較した元明細を見る」と「判定の根拠・送受信履歴を見る」から、数量や履歴の出典をたどれます。MO-2402では候補を切り替え、残る明細を比較できます。
3. 取得時点を「10:12　訂正・反映後」に変えて取得すると、既に訂正・反映されたデモ明細を再照合します。初回から解消した差分を確認できます。

`index.html` を直接開いた場合や、起動中のローカル版にデモ用APIがまだ登録されていない場合は、同じ照合エンジンで生成した同梱結果を表示します。どちらの開き方でも、デモで使うファイルの準備は不要です。

## APIの取得条件

ローカルデモは `/api/transaction-reconciliation/demo/erp`、`/api/transaction-reconciliation/demo/mes`、`/api/transaction-reconciliation/demo/trace` に、拠点 `site` と比較時点 `as_of` を付けて問い合わせます。各応答には元の実績と収録範囲が入ります。照合はそのJSONを受け取り、実績CSVと共通の数量換算・照合ルールを適用します。

運用で使う場合も、同じ拠点と業務期間を指定し、各システムから何時まで収録済みかを取得時に確認します。デモの接続先は合成データを返すAPIです。

## CSVで照合する

抽出済みの実績で照合する場合は、画面下部の「CSV・保存済み結果を使う」を開きます。

CLIではリポジトリのルートから実行します。

```sh
uv run --locked kakudo reconcile \
  --profile examples/transaction-reconciliation/sample/profile.yaml \
  --erp examples/transaction-reconciliation/sample/erp.csv \
  --mes examples/transaction-reconciliation/sample/mes.csv \
  --trace examples/transaction-reconciliation/sample/trace.csv
```

同じコマンドに `--preflight` を付けると、照合前に収録範囲、対象行数、行ごとの確認事項をJSONで確認できます。通常の出力は結果JSONです。`--format csv` では差分と入力の確認事項をCSVで出力します。ファイルに保存する場合は出力をリダイレクトします。画面では「保存済みの結果JSONを開く」から、CLIの結果もレビューできます。

## 入力

| ファイル | 必須項目と扱い |
| --- | --- |
| IFプロファイル（YAML） | `name`、`version`、`site`、`period_start`、`period_end`、`as_of`、両側の `coverage_start` と `coverage_through`、`default_unit` を指定します。 |
| ERP・MES明細（UTF-8 CSV） | `record_id`、`site`、`order_id`、`item`、`quantity`、`unit`、`occurred_at`、`posted_at`。任意列は `event_id`、`reversal_of`、`reversible` です。 |
| 送受信履歴（UTF-8 CSV、任意） | `kind`（`sent`、`posted`、`rejected`）、`event_id`、`mes_record_id`、`at`。登録結果には `erp_record_id` を、登録した数量が分かる場合は `allocated_quantity` と `allocation_unit` も指定します。再試行可能な拒否には `retryable=true` を指定します。 |

- `coverage_start` は対象にした業務上の発生時刻の下限です。`coverage_through` は、対応する登録時刻までの明細がそろっていると確認できた時刻です。抽出ファイルの作成時刻と収録済み時刻はそれぞれ別に管理します。
- 時刻はUTCオフセット付きのISO 8601形式で記録します。元の実績が `period_start ≤ occurred_at < period_end` にあり、基準時点までに登録された明細を集計します。その実績への取消は、基準時点までに登録されていれば反映します。
- プロファイルの `erp.columns` または `mes.columns` に標準項目名とCSV列名の対応を書けます。`site_codes`、`order_codes`、`item_codes` は各システムのコードから比較用コードへの対応です。共通の `event_id` は、連携の両側が同じイベントを指すと合意した識別子を使います。同じIDが異なる指図や品目に現れる場合や、一つのMES明細に異なるIDの履歴がある場合は確認事項にします。
- 各明細の `record_id` は、選択した拠点とシステム内で一意にします。取消は負の数量と `reversal_of` で元明細を参照します。`reversible=true` は、締め期間や後続伝票を確認でき、当該ERP明細を個別に取り消せる場合に使います。
- `default_unit` または品目別の `units` に `base`、換算係数 `factors`、小数桁 `scale`、許容差 `tolerance` を設定します。`rounding` は既定で `exact` です。IFの仕様で丸めが許される場合は `half_even` を選べます。

[サンプルのプロファイル](sample/profile.yaml) · [ERP明細](sample/erp.csv) · [MES明細](sample/mes.csv) · [送受信履歴](sample/trace.csv)

## 判定と修正案

1. 共通イベントIDや登録履歴で対応を確認できる明細を固定します。対応が分かる組に残差がある場合は、その組の数量差も表示します。
2. 残る明細を拠点・指図・品目・時刻で絞り、1対1・1対多・多対1の候補を作ります。CP-SATで比較できる数量が最大となる組を選び、各明細の使用は一度に制約します。数量から推定した組と同等の別案は要確認です。`search.max_group_size` はIFで許される分割・集約の明細数です。候補・探索時間の上限に達した範囲は保留として表示します。
3. 同じMESイベントの全数量が複数のERP明細に計上されたことを、丸めの入らない登録数量で確認できれば二重計上と判定します。登録数量はイベントと登録先明細の組ごとの合計を指定します。確認できた最初の送信から `delay_minutes` の期限までは反映待ちとし、収録済みの範囲で期限を過ぎたものは欠落疑いとして扱います。
4. 訂正可能で二重計上の数量を特定できる場合は取消を試算します。再試行可能な拒否では、`repair.idempotent_replay` で同じイベントIDの再処理が安全と確認した場合に再処理を候補にします。試算は対象指図・品目の数量と判定を再計算します。確認できた原因を解消できる案を優先し、同じ範囲を解消する案は影響度、変更する明細数、作業見積の順で比較します。

画面で記録した修正案は同じ入力の照合結果にひも付き、同じブラウザに保存されます。「レビュー記録JSON」で担当者に引き継げます。修正後は、同じIF・拠点・対象期間で新しい抽出を照合し、前回の結果JSONを指定します。CLIでは `--previous` を使います。同じルールで一致を確認できた差分を解消として表示します。

## 検証

合成データには、二重計上、同じ数量を説明する別の組、反映待ち、正常な集約、再処理が可能な拒否を含めています。Pythonのテストでは、共通キーでの単純集計だと相殺される差分、探索上限、登録が分割される場合と二重に入る場合の区別、取消後の再照合も確認します。

```sh
uv run --locked pytest tests/test_reconciliation.py
uv run --locked python examples/transaction-reconciliation/sync_demo.py --check
```
