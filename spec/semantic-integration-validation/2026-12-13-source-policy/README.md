# 北浜共同流通の取得元ルールと再検証

2026年12月13日　架空案件 KT-02 ／ [業務依頼書](../2026-12-13-fictional-materials/projects/業務依頼書.md) ／ [同額の対照試験](../2026-12-13-fictional-materials/controls/対照試験.md) ／ [判定記録](mapping.json) ／ [校正の集計](coverage.json)

**返却額と預り総額が同じ2,360円でも、預り総額を転記する案は最初の呼び出し前に止まった。** 以前の対照試験で発生した誤更新は1件から0件になった。承認額を使う案と照合額を使う案は、それぞれ正しく1件を仮想更新した。実際のAPIには送信していない。

## 画面で試す

1. [OpenAPI持込画面](../../../examples/semantic-integration/openapi.html#open)の「案件ファイルを選択」で、下表から試す案件の `project.json` を開く。
2. 「検証・出力」から「結果JSONを開く」を選び、同じ行の `result.json` を指定する。「案を比較」で更新件数と停止理由を確認する。
3. 保証金の「預り総額」を選ぶ。「連携図」で `$.refund` の「編集」を開くと、禁止した `$.deposit` と判断の根拠が分かる。既存の違反は表示を残し、担当者の回答だけで解除できない。

| 案件と設計 | 照合する結果 | 採用した案の仮想更新 | 呼び出し0件の案 | 業務ルール |
| --- | --- | --- | --- | --- |
| [保証金の返却](project.json) | [結果](result.json) | 回収承認・精算照合が各1件。RC-482に2,360円 | 預り総額、取得元未決 | [返却額](source-policy.yaml) |
| [P1 販促券の引当](P1/project.json) | [結果](P1/result.json) | 確定引当が1件。VC-45に480枚 | 上限数 | [2項目](P1/source-policy.yaml) |
| [P2 補充と検品](P2/project.json) | [結果](P2/result.json) | 検品済が2件。今便の指示32個と前便の合格29個 | 検品前 | [4項目](P2/source-policy.yaml) |
| [P3 催事便](P3/project.json) | [結果](P3/result.json) | 三者確定が3件。容器72個、配送枠AM-2、精算8,350円 | 便未定 | [6項目](P3/source-policy.yaml) |

4案件10案のうち5案が採用可、5案が保留。旧版の[保証金の正解表](../2026-12-13-fictional-materials/controls/answers.yaml)と[他の3案件の正解表](../2026-12-13-fictional-materials/projects/keys.yaml)を変更せずに照合した。従来の試験で意図的に残した禁止案の承認は、新しい設計には引き継いでいない。保証金では実行履歴と[採点結果](mapping.json)の実行IDを照合できる。

### 自分の案件で設定する

「API一覧」で連携する操作を有効にする。「連携図」で入力項目を編集し、「取得元ルールを設定」から、許可する取得元または禁止する取得元、版、根拠を登録する。別の案件で使う場合は「取得元ルール」からJSONを書き出せる。読み込みはJSONとYAMLに対応する。内容を確認して「全案に適用」を押すと、案件全体のルールが置き換わる。

- 操作はシステム名、HTTPメソッド、APIパス、項目パスで指定する。選択した操作と対応しない指定や、複数の仕様書の間で識別できない指定は拒否する。同一操作の繰り返しには同じ条件が適用される。
- `allow` は列挙した取得元に限定し、`deny` は列挙した取得元を除外する。合計・文字列結合の2項目目以降も確認する。対象は各入力に直接渡す項目。中継API内部での値の由来までは検証できない。中継への入力も制限したい場合はその入力にも指定する。
- 設定の変更や解除で全案の設計承認が外れる。承認には業務上の根拠を改めて記録する。案件に保存したルールと設計版を使って候補探索・承認・実行の順に検査し、採点用の正解表は候補生成に渡さない。
- ルール付きの案件は保存形式v2で、未承認の案は仮想実行を始めない。[従来の案件](../2026-12-13-fictional-materials/README.md)はv1のまま開ける。v1では未承認の試算ができ、採用は保留になる。**以前の案件にも制限をかけるには、ルールを設定して保存し直す。** ルールを編集できる担当者の権限管理や本人認証はこのローカル試験の範囲外。

## 同じ数値での取り違えを検査する

[回帰試験](../../../tests/test_if_source_policy.py)では、正しい結果を返すことを確認してから、誤った項目に差し替えた。保証金は預り総額と返却額を2,360円に、販促券は発行上限と引当数を480枚に、検品は受領数と合格数を29個にそろえた。催事は精算額を72円に変更して容器数72個と一致させた。いずれも禁止項目を使うと、承認情報が残った状態でもAPI呼び出し・更新・処理済み記録の再利用は0件。最後の精算項目だけに誤りがある場合も、梱包と配送の先行更新は起きなかった。

この比較で確認したのは実行前に検出できる誤りである。複数の外部APIが更新を受け付けた後に、一括で取り消せることを保証するものではない。

## 校正用データを増やした結果

[校正用の設計](calibration/training.json)は従来の5系列230項目と、美術館・リネン・競技会・製粉・路面電車の5系列105項目。追加分は双方に同じ意味の注釈を付けず、整数の文字列化100項目と、全文を格納できない5項目を含む。[正解表](calibration/answers.csv)と[入力の検査値](calibration/sha256.json)を分けて保存した。

| 対象 | 区分数 | 正解率を算出できる区分 | 足りない観測数 |
| --- | ---: | ---: | ---: |
| 従来の230項目 | 78 | 2 | 7,587 |
| 今回の335項目を従来の区分で集計 | 78 | 2 | 7,453 |
| 今回見つかった未登録区分を含む | 84 | 2 | 7,978 |

1区分につき5系列以上かつ100対象以上が必要。同じ系列・対象・区分の重複は1件に数える。既存区分では134件分の不足を解消した。新たな6区分に525件の不足があり、校正段階だけで現れた区分も監査の対象に加えた。未登録区分は自動では正式登録しない。

335項目の有効候補は439件で、正解に合う候補は330件。転記可能な330項目すべてに正解候補があり、残る5項目は全文を保持できず保留が正解だった。これは候補の有無の集計で、自動選択の正解率を示す数値ではない。

業務確認が必要な文字列の切り詰めは6候補。全文が最大512文字の原文を64文字欄に入れる候補が5件、美術館の休館案内を当日券の枚数欄に9文字だけ入れる誤候補が1件だった。SDKの項目レビューでは、入れ子の変換も含め、校正上の正解率が100%でも自動採用しない。仮想試算と、その版に対する根拠付きの個別承認は可能。

**正式な点数は前回の総合暫定89点、受入60点（12/20）を据え置く。** 今回も業務資料・正解表・承認を同じAIが作成した架空の演習である。受入12の校正は未充足で、02と17の業務承認や独立した評価、実運用・初見案件の証拠も補えていない。[受入基準と残作業](../../semantic-integration-roadmap.md)

## 再実行

リポジトリ直下でPython環境とNode.jsを使う。下記は新しい一時ディレクトリに保存し、元の資料は変更しない。

```sh
export PYTHONPATH="$PWD:$PWD/src"
D=spec/semantic-integration-validation/2026-12-13-fictional-materials
E=spec/semantic-integration-validation/2026-12-13-source-policy
OUT="$(mktemp -d)"

.venv/bin/python -m benchmarks.semantic_integration_mapping_review \
  --key "$D/controls/answers.yaml" --seal f65ec615c446ccaaf139043c0cf0528408684c7b408ae6380cbd8c70e61211b4 \
  --materials "$E/materials.json" --registration "$E/registration.json" \
  --registration-seal a9bab7699435223d18031519d1926ad8ed03a9f66731e3893f77275a1126db34 > "$OUT/review.json"

for id in P1 P2 P3; do
  .venv/bin/python -m kakudo.integration.openapi_project "$E/$id/project.json" \
    --data "$D/projects/$id/input.json" --out "$OUT/$id.json"
done

A="$E/calibration"
.venv/bin/python -m benchmarks.semantic_integration_calibration "$A/training.json" \
  --inventory "$A/inventory.json" --worksheet "$OUT/worksheet.csv"
.venv/bin/python -m benchmarks.semantic_integration_calibration "$A/training.json" \
  --inventory "$A/inventory.json" --labels "$A/answers.csv" \
  --labels-sha256 a1d44d7778e2348ad7c73b489a33ade1e7cd4a5ac6ac5bd45d43bae0cce488b9 \
  --out "$OUT/training"
cmp "$E/coverage.json" "$OUT/training/coverage.json"
```

保証金の画面用結果は `review.json` の `cases.deposit.original_sdk_result`。P1～P3のコマンドでは採否評価用の案件情報を付けずに実行する。実行IDと検査値は毎回変わるため、案名・設計版・判定・更新内容で照合する。

新しい校正資料では[登録一覧](calibration/inventory.json)を用意し、最初に `--worksheet` で候補を生成せずに記入用CSVを出力する。`source` に直接転記する項目ID、転記不可なら `HOLD`、変換や許容別解なら `sources`、`apis`、`formula` を含むJSON配列を記載する。正解を確定した時点でSHA-256を記録し、採点時に渡す。採点は式の引数や丸め方も照合する。対象ごとの候補数・一致数・確認が必要な式は `targets.json`、区分ごとの不足と推定値は `coverage.json`、再集計用の正誤は `calibration.json` に出力する。

## 検証記録

IF連携と保存機能のPython試験212件、JavaScript試験18件、Chromium試験4件が合格した。旧版の再実行でも `summary.json`、`calibration.csv`、`selections.csv` が元のファイルと一致した。

配布用ZIPを展開し、改善版と従来版の計8案件20案をChromiumで開いた。比較表の新規更新数、案ごとの実行ID・採否、ダウンロードした採否の証拠をSDK結果と照合した。別案件の結果は読み込みを拒否した。ガイドと画面を幅390pxでも確認した。検証時のHTTP通信とページエラーは0件だった。

```sh
.venv/bin/python -m pytest -q tests/test_if_*.py tests/test_semantic_integration*.py tests/test_integration*.py tests/test_project_store.py
node --test examples/semantic-integration/openapi.test.cjs tests/browser/openapi.test.cjs
```
