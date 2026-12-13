# 異種システムIF連携の追加実装と検証

2026-12-13 ／ [ロードマップ](../../semantic-integration-roadmap.md) ／ [受入基準](../../semantic-integration-openapi-implementation-plan.md#受入20項目) ／ [前回の記録](../2026-12-13-delivery/README.md)

受入18・19と順序制御の修正後の結果、現在の証拠形式と再現手順は[再レビューと監査修正](../2026-12-13-roadmap-audit/README.md)を参照。

合成仕様とローカル仮想実行で、混載の分割・再開、3構成の計測、校正対象との照合、採否・工数を比較する入口を確認した。今回の試験による受入の加点は0点。総合86点・受入60点は前回の自己評価で、同じ基準での第三者レビューを待つ。

## 02・17　混載と許容別解

| 入力 | 出庫・配車・仕訳 | 実行結果 |
| --- | --- | --- |
| 常温のみ | 各1件 | 36個、54,000円、`EXP-DRY-STD`、`4110-STD` |
| 冷蔵のみ | 各1件 | 12個、30,000円、`EXP-COOL-24H`、`4120-COLD` |
| 同梱の規則を適用 | 各1件 | 48個、84,000円、常温便・常温科目 |
| 分割の規則を適用 | 各2件 | 常温と冷蔵それぞれの便・科目。合計48個・84,000円 |
| 規則に未決欄、未定義の温度帯、冷蔵便の登録なし | 各0件 | 注文全体を保留 |

各条件で明細順を2通り試し、14条件が合成の正解表と一致した。分割の応答喪失では常温側と冷蔵側をそれぞれ試した。失敗時の件数は出庫2・配車2・仕訳1で、SQLiteを再度開くと仕訳が2件になり、受領待ちは0件になった。追加の再開で件数は増えなかった。倉庫検索は江東区×常温で見つからず、東京都×常温で `WH-TOKYO-01` を返した。[試行別の要求ハッシュ・受領ID](mixed-load.json)

注文合計の転記と明細小計の合算を許容。請求金額の転用、出荷IDと商品、配達時刻と出荷時刻の混同を拒否した。案の未確定は保留。正解・別解の誤棄却、禁止例の誤受理、保留漏れは各0件。既存の5変異と照会引数の2変異は全て F1 が 0.9333 から 0.8667 に下がり、仮想出庫0件だった。[合成の許容別解・禁止例](../../../examples/semantic-integration/benchmark/mapping-decisions.json)・[採点と実行結果](mixed-load.json)

分割は4システムの仮想経路で行い、温度帯と倉庫で明細をまとめる。分割先の参照は元の注文・注文版・規則版・温度帯・倉庫から作る。元の明細金額と既存の税区分を引き継ぐ。分割注文の出荷実績をERPへ逆流させる処理、税額・端数・費用の按分は追加していない。実業務規則の承認と、独立した業務担当による事前の正解・別解・禁止例が入手できれば02・17を判定できる。

## 15・16　構成別の計測と工数検算

同じ注文・2明細を、直接・中継・併用で個別に実行した。比較用に3案で変換表が使えると仮定した。通常、重複、配車応答喪失、配車停止、古い入数、入数更新を各20回ずつ試し、全360試行で期待と一致した。旧入数を使った試行は更新前に停止した。入数更新の試行は古い表のままでは更新0件で停止し、表を更新してから45個・84,000円を計上した。

| 構成 | 通常 完了 | 通常 中央値 / P95 | 通常 完了件数/秒 | 入数更新から反映 P95 | 配車停止後の復旧 中央値 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 直接 | 20/20 | 10.85 / 14.17 ms | 89.18 | 26.43 ms | 9.97 ms |
| 中継 | 20/20 | 14.08 / 27.52 ms | 64.29 | 45.88 ms | 10.77 ms |
| 併用 | 20/20 | 17.09 / 20.75 ms | 58.34 | 36.12 ms | 16.60 ms |

配車停止と応答喪失では、配車・仕訳の2件が未確認。復旧後は滞留0件で、全構成の最終残高が一致した。時間はローカルの逐次実行を計測。観測窓内の時間から完了件数/秒を求めた。[全試行の待ち時間・回復時間・残高](routes.json)

合成工数では共用作業を1回計上し、5か月で直接、6か月で直接と中継が同率、7か月で中継を再現した。遅延上限180・140 msでは併用、139 msでは全案保留。鮮度が上限を超えた場合も候補から外れる。既存例の直接案は必須31/34で引き続き保留。実績の下限・代表値・上限、出典、期間、処理量と別担当者の検算を受け取る入口を追加した。現場のログ・工数を使う15・16は証拠待ち。

## 12・18　対象、校正資料、候補を照合する

同梱例を別の出力先で再生成した。片方向24件、双方向88件、4システム96件の有効候補を数え、208件・78区分すべてで収集表と一致した。先頭の転記2区分は必須・単一候補・個別承認条件なしが延べ41件、区分内の重複を除くと32件。各区分とも正解ラベル100件、独立5系列が不足している。全区分の判定に必要な最少延べ件数は7,800件。[区分別の不足集計](calibration.json)

候補生成と採点の前に対象一覧を固定する。校正観測は系列・連携先・区分単位で重複を除外し、確信度とWilsonの95%信頼区間を再計算する。3方針のSDK保存結果を候補・選択の記録として照合する。評価結果と監査資料の両方で対象を消す試験と、両方で候補を消す試験が失敗になることを確認した。初見で現れなかった区分も対象一覧から不足を検出する。片方向・双方向・4システムの同梱例で、仮置きなしの3方針を保存し、未校正時の自動選択0件を確認した。同梱例は開発用系列を共有している。独立校正の正解記録と未使用の3系列・3形態は未入手。

## 19・20　案件別の採否、必須確認、工程別の時間

案件一覧と伏せた正解表を事前に固定できる。両方式の担当、順序、同じ資料のハッシュ、優先順位、期限を記録し、全案の採否、理由、必須確認の回答と採否の証拠を照合する。6工程の計測区間が欠けたり重なったりした場合は、総時間比を集計しない。テスト用の3案件で比率0.50・0.80・1.10を全て含め、中央値0.80、必須確認の未回答で品質未達、1工程の記録漏れで時間は未測定となった。

入社手続きの1仕様版と3ファイル版は、初回に案A 4/5・更新0件、案B 5/5・更新4件。同じDBで形式をYAMLからJSONへ変えて再開すると、案Bの新規更新は0件、受領済み4件を再利用した。ChromiumでSDKの採否の証拠と同じJSONを書き出し、別版の実行結果を拒否することを確認した。[再読込とSDKの結果](regression.json)

利用許諾のある匿名実案件と、案件ごとに担当を交替した手作業・Kakudo双方の評価記録は未入手。19の採否精度と20の時間短縮率は未測定。

## ローカルで再現する

リポジトリのルートで実行する。既存の同梱結果を保持するため、再生成には新しい出力先を指定する。

```sh
kakudo_check_dir=$(mktemp -d)
.venv/bin/python examples/semantic-integration/run_simulation.py --use-snapshot --skip-benchmark --output-dir "$kakudo_check_dir/demo"
.venv/bin/python -m benchmarks.semantic_integration_loads --mapping-design "$kakudo_check_dir/demo/artifacts/integration-design.json" --out "$kakudo_check_dir/mixed-load.json"
.venv/bin/python -m benchmarks.semantic_integration_routes -n 20 --out "$kakudo_check_dir/routes.json"
.venv/bin/python -m benchmarks.semantic_integration_quality --collection-summary "$kakudo_check_dir/demo/artifacts/scenarios-summary.json" --collection-csv spec/assets/semantic-integration-calibration-2026-12-13.csv
.venv/bin/python -m pytest -q
node --test examples/semantic-integration/openapi.test.cjs
KAKUDO_DEMOS=semantic-integration node --test --test-name-pattern='Chromiumでデモの閲覧|Chromium (imports|compares|opens)' tests/browser/{openapi,demos}.test.cjs
```

入社手続きの保存、仮想実行、再開と採否の証拠出力は[デモの操作方法](../../../examples/semantic-integration/README.md#案件を保存してローカルで仮想実行する)を参照。既存の基準25条件は成功・復旧11件と想定停止14件。片方向5案×13条件は直接0件、その他各3件の成功。試験条件に重複があるため合算しない。

リポジトリ全体の回帰試験は622件合格・1件スキップ。追加のSDK生成・同時再開を含む対象試験は245件合格。JavaScriptの部分試験14件とChromiumの操作試験5件も合格した。混載の照合結果と校正の不足集計は最終差分から再生成し、保存したJSONと一致した。

### 外部の証拠を受け取ったとき

- **15・16**　`python -m benchmarks.semantic_integration_operations --schema` の形式で3構成の計測と工数資料を用意する。独立の期待残高・入力ハッシュと、通常・マスター更新・配車停止・応答喪失の記録を渡す。同コマンドの `--check-schema` で、別担当が出した3工数帯の人時、推奨、逆転点を記録する。`measurements.json --check recalc.json` を渡すと同じ入力で照合結果を出す。
- **12・18**　`python -m benchmarks.semantic_integration_quality --inventory-schema` で開発・校正・初見・実案件を系列単位で登録する。仕様の改訂・別名・派生は同系列に入れる。連携先のIDと必須区分、全校正区分、案件の正解表・手順のハッシュを固定する。SDKの3方針の設計保存結果を、系列から方針、方針からJSONファイルへの対応表に記録し、`--inventory inventory.json --capture-runs designs.json` で候補の記録を作る。複数接続では対象IDを `接続ID|フィールドID` とする。
- **19・20**　同じ評価器の `--schema` と `--audit-schema` で記録を作る。初見評価・案件別結果を本体、校正の正解観測・候補の区分・前段の証拠を監査ファイルに置く。案件の正解は `--case-keys` に分けて渡せる。担当者の作業区間は共通の開始からの秒数で記録し、同じ工程を再開した区間も含める。Kakudo側の `evidence_ref` に結果の `resultChecksum`、`run_plans` に案IDと実行IDの対応を記録する。

```sh
.venv/bin/python -m benchmarks.semantic_integration_study_runs study-designs.json \
  --inventory inventory.json --calibration labels.json > policy-runs.json
.venv/bin/python -m benchmarks.semantic_integration_quality \
  --inventory inventory.json --capture-runs policy-runs.json > candidates.json
.venv/bin/python -m benchmarks.semantic_integration_quality evaluation.json \
  --audit audit.json --inventory inventory.json --capture candidates.json \
  --case-keys private-case-keys.json --case-evidence case1.json case2.json case3.json
```

持ち込んだOpenAPI 3.1のJSON・YAMLを評価するときは、`semantic_integration_study_runs --schema` で仕様ファイルと接続の指定方法を確認する。各仕様の元ファイルのSHA-256を系列一覧に固定する。出典と利用条件は系列ごとの根拠に記録する。校正資料を省略した生成は未校正の動作確認に使える。

受入判定には同じ版の前段証拠と、独立性・許諾・根拠を確認した評価者の記録を使う。合成の入力を入れた試行は診断用の結果として扱う。
