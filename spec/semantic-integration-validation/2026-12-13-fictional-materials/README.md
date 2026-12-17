# 北浜共同流通の受入試験資料

2026年12月13日　架空案件 KT-01 ／ [業務決定表](business/決定表.md) ／ [変換の正解表](projects/deposit/answers.yaml) ／ [配付用の実施票](実施票.md) ／ [実行結果](results/summary.json)

**受入02と17の通常試験は、事前に定めた業務規則と一致した。** 混載注文は4回に分納しても6,650円を維持し、保証金返却では許容した2案だけが各1件を仮想更新した。ただし、同額の誤転記を意図的に承認した対照試験では、SDKが1件を仮想更新した。採点器は取得元の誤りを検出した。

[前回のレビュー](../2026-12-13-acceptance-review/README.md)の総合暫定89点、受入60点（12/20）は据え置く。今回の資料は全て演習用で、業務規則・正解表・運用記録・比較回答は同じAIが作成した。SDKの実行結果と、あらかじめ設定した工数や担当者の回答を分けて扱う。

## 画面で4案件を試す

[OpenAPI持込画面](../../../examples/semantic-integration/openapi.html#open)の「案件ファイルを選択」で、下表の案件に対応する `project.json` を開く。「検証・出力」から「結果JSONを開く」を選び、同じ行の結果を指定する。案名を切り替えると更新件数と保留理由が見える。「案を比較」で全案を横に並べられる。元のJSON・YAMLを使って一から試す場合は[実施票](実施票.md)を使う。

| 案件ファイル | 読み込む結果 | 採用できる案と仮想更新 | 保留する案 |
| --- | --- | --- | --- |
| [保証金の返却](projects/deposit/project.json) | [deposit.json](results/sdk/deposit.json) | 回収承認・精算照合は各1件。RC-482に2,360円 | 預り総額4,800円は上限3,000円を超過。取得元未決も保留 |
| [P1 販促券の引当](projects/P1/project.json) | [P1.json](results/sdk/P1.json) | 確定引当は1件。VC-45に480枚 | 発行上限1,000枚は登録上限600枚を超過 |
| [P2 補充と検品](projects/P2/project.json) | [P2.json](results/sdk/P2.json) | 検品済は2件。PO-732に32個を指示し、前便PO-703に合格29個を返す | 検品前は合格数の取得元が欠ける。受領数31個で代用しない |
| [P3 催事便](projects/P3/project.json) | [P3.json](results/sdk/P3.json) | 三者確定は3件。EV-59で容器72個、配送枠AM-2、精算8,350円 | 便未定は配送枠が欠ける。梱包と精算も更新しない |

編集後は別名で保存する。画面で再保存すると未指定の初期値2項目（`repeats` と `lookupOffered`）が補われる。4案件とも設計版と結果の照合は変わらなかったが、ファイルのハッシュは変わる。原本を上書きすると再実行時の入力検査で止まる。

## 受入項目ごとの根拠

### 02・17　物流と経理の判断

- **02**　[配送・精算規程](business/決定表.md)で商品代6,005円、共通費40円、税605円と定めた。[明細別の期待値](business/expected.json)と照合し、残数は43、34、9、0個。出庫・配車・仕訳は各2件、出荷実績は4件。ERP反映後の応答喪失、保存状態からの再開、再送でも新規実績は増えなかった。規則の未決、版違い、1個超過、税額1円差は初回更新前に停止。数量を変えた再送も拒否した。
- [順序を入れ替える試験](controls/routes.json)では常温のみ、冷蔵のみ、混載、未定義の冷凍を各2通り実行した。出庫・配車・仕訳はそれぞれ1、1、2、0件。常温の倉庫検索は「江東区」で該当なし、「東京都」で WH-TOKYO-01 となった。
- **17**　[依頼書](projects/業務依頼書.md)から[正解・許容別解・禁止・保留](projects/deposit/answers.yaml)を固定し、[4案の設計版](projects/deposit/registration.json)を照合した。通常試験の誤受理、誤棄却、誤更新、保留漏れは各0件。禁止案と未決案の更新試行も各0件だった。
- **対照試験**　[預り総額も2,360円になる入力](controls/対照試験.md)で禁止案に演習用の承認を残すと、上限検査を通り、SDKは採用可とした。採点器は誤受理と誤更新を各1件検出し、意図どおり不合格とした。送信前に誤転記を止めるには、承認時に「預り総額 → 返却額」を禁止する業務規則との照合が必要になる。

### 15・16　構成比較と工数

[比較条件](operations/conditions.md)は3構成、4条件、各20注文。[演習用の記録](operations/measurements.json)を評価器に渡し、計240件分の集計と[別計算の検算表](operations/recalc.json)を照合した。9か月の代表値は直接212人時、中継188人時、併用216人時。6か月で直接と中継が同率になった。9か月で応答時間の上限を160 msにすると併用だけが残り、120 msでは全案保留となった。運用ログと人時は設定値であり、実測と第三者の検算は未実施。

### 12・18　校正と初見試験

[項目辞書](assessment/dictionary.csv)では、転記元が存在しない場合を HOLD とした。[校正用](assessment/training.json)は図書・生花・自転車・スタジオ・陶芸の5系列230項目。[初見用](assessment/designs.json)は海象観測・加工検査・新聞発行の3系列で、片方向・双方向・4システムの計6接続を使った。[対象一覧](assessment/targets.json)と[正解・禁止候補](assessment/key.json)は初見用の候補を生成する前に固定した。

| 照合範囲 | 実行結果 | 解釈 |
| --- | --- | --- |
| [12　全78区分](results/calibration.csv) | 先頭2区分は5系列で115件と102件。別の1区分が13件、残り75区分が0件 | 各区分100件を基準に演習内でも7,587件不足。余剰17件は他の区分に振り替えない |
| [18　初見126項目](results/selections.csv) | 3方針とも120件を選択し全件正解。対応先への入力を作れない6件は保留。重大な誤り0件 | 適合率・再現率・上位3件への正解包含率は各100%。確信度の平均誤差は0ポイント |

両側の仕様に同じ意味を示す `x-semantic-role` を付けた。選択した120件は全て候補が1件で、確信度は99%以上の帯に集中した。競合、複雑な変換、意味の注釈がない仕様にこの精度を当てはめることはできない。今回の数値は作成者が同じ合成例に限られ、独立校正の件数には含めない。

### 19・20　採否と時間の比較

[採点者用の正解表](projects/keys.yaml)と[架空の回答記録](projects/records.yaml)を照合した。回答欄の順序は担当役、方式、6工程の秒数、回答。回答は推奨案、更新件数、確認2問の順とした。SDK側の案は実際の仮想実行と突き合わせ、送信先、要求内容のハッシュ、応答、採否、更新件数を確認した。

| 対象 | 手作業の設定秒数 | 支援時の設定秒数 | 支援時 ÷ 手作業 |
| --- | ---: | ---: | ---: |
| P1 | 1,000 | 680 | 0.68 |
| P2 | 1,500 | 1,110 | 0.74 |
| P3 | 1,800 | 1,890 | 1.05 |

3案件とも回答と正解は一致した。支援時に遅くなるP3も含め、時間比の中央値は0.74。人間の作業時間や短縮率は測っていない。

## 受入点への反映

[評価器](../../../benchmarks/semantic_integration_quality.py)の単独集計では18・19・20の数値条件を満たした。監査では12が `fail`、18・19・20が `blocked`。先行項目の合格証拠は代入していない。合成試験を正式な受入から除外する条件も維持した。15は運用の根拠、16は第三者の検算が残る。

[ロードマップ](../../semantic-integration-roadmap.md)では、02と17の業務承認・独立採点まで満たすと70点、15・16までで80点、12・18までで90点。90点を超えるには、19の許諾済み匿名案件での比較まで必要になる。

## ローカルで再現する

リポジトリ直下で、既存のPython環境とNode.jsを使う。サーバーの起動や外部APIへの送信は不要。[再実行用スクリプト](replay.py)は[本試験の入力ハッシュ](input-sha256.json)、[対照試験の入力ハッシュ](controls-sha256.json)、[事前登録](inventory.json)を検査する。既存デモは一時フォルダーで再生成し、現行の収集表と照合する。

```sh
D=spec/semantic-integration-validation/2026-12-13-fictional-materials
OUT="$(mktemp -d)/run"
PYTHONPATH="$PWD:$PWD/src" .venv/bin/python "$D/replay.py" --out "$OUT" --details
diff -u "$D/results/summary.json" "$OUT/summary.json"
diff -u "$D/results/calibration.csv" "$OUT/calibration.csv"
diff -u "$D/results/selections.csv" "$OUT/selections.csv"
```

`--details` で出力される `raw` には3方針の全候補、案件ごとの元の実行結果、校正記録、監査入力が入る。実行IDとそれを含むハッシュは毎回変わる。上の3ファイルで、識別子に依存しない結果を比較する。採点器のコマンドからも照合できる。

```sh
R="$OUT/raw"
PYTHONPATH="$PWD:$PWD/src" .venv/bin/python -m benchmarks.semantic_integration_quality "$R/evaluation.json" \
  --audit "$R/audit.json" --inventory "$D/inventory.json" --capture "$R/capture.json" \
  --policy-runs "$R/policy-runs.json" --held-out-key "$D/assessment/key.json" \
  --case-evidence "$R"/evidence-*.json --case-results "$R"/original-*.json
```

Pythonの関連158試験とJavaScriptの14試験が合格。Chromiumで4案件10案を読み込み、画面上の採否・更新数・実行IDとダウンロードした証拠を照合した。P3にP1の結果を渡すと読み込みを拒否した。
