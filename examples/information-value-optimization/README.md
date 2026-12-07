# 調査計画

[画面を開く](index.html)と、次の調査を1件行う場合と、今の情報で決める場合を比較できます。ブラウザで直接開けます。インフラ構成と受注・出荷IFの操作例は合成データです。

## 設計比較から計画を作る

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare --format json > design-comparison.json
```

1. **JSONを読み込む** で比較レポートを開きます。同じ費用単位で比較できる採用可能案を取り込みます。採用が保留の案と関連する確認事項は「採用条件を確認する案」に出ます。
2. 複数の見積で採用順位が逆転する場合は「調べる見積」を選びます。下限・標準・上限を代表する状態を作り、ほかの見積は標準値で固定します。状態確率とその根拠を入力します。比較レポートの3点見積は費用の幅を示します。状態確率は、計測や類似案件などの根拠から別途設定します。
3. **調査を追加** して、費用、日数、情報源、判定の根拠と、各状態でどの結果が出るかの確率を設定します。確率の各行は合計100%です。費用、待ちの費用と構成案の費用は同じ単位・評価期間で比較し、追加調査は案の費用に含まれていない分を入力します。判断期限を指定すると、残り日数で間に合う調査を順位に入れます。
4. **計画を保存** すると、比較の出典と版、判断の前提、調査候補と観測をJSONに保存できます。同じ画面で読み込むと、観測を事前確率から順に再適用します。

独自の判断をモデル化する場合は、保存した `kakudo.information-value.v1` のJSONを使えます。`actions` が案、`states` が相互排他的な状態です。各状態の `costs` を案の順に並べます。`studies` の `likelihoods` は、状態の順に、各結果の条件付き確率を並べます。JSONの確率は0〜1です。判断に関係する複数の仮定を扱う場合は、同時に起こる状態として確率と費用を設定します。

## 観測と仮定台帳

**結果を記録** から実際の結果、所要日数、資料名と該当箇所を入力します。確率を更新し、ここから先の費用で採用候補と残りの調査を比較します。異なる情報源の調査は、状態を固定したとき独立と仮定します。同じ資料や計測を使う調査は同じ情報源名にまとめてください。一つの結果を反映すると、その情報源を使う残りの候補は保留になります。

受注・出荷IFの合成例では、注文担当側の変換工数 `E-007` が7時間を境に採用順位が変わります。「試作記録を照合」で「7時間超と判定」を記録すると、確率を更新し、出荷窓口側が優先になります。実測8時間を台帳にも渡す場合は、同じ範囲の実測と確認できたことを根拠に、記録時に実測値、記録者、記録日を入力します。記録に表示される **実測JSONを保存** から、台帳に反映するデータを取得します。実測値の桁を保つため、`measurement.value` は10進文字列で保存する場合があります。

```sh
uv run --locked kakudo ledger record-measurement examples/order-shipping/ledger.yaml E-007-measurement.json > reviewed-ledger.yaml
uv run --locked kakudo ledger validate reviewed-ledger.yaml
uv run --locked kakudo ledger reassess reviewed-ledger.yaml
```

`record-measurement` は、比較時の見積と単位が台帳の見積に一致することを検証し、見積を事実で置き換えた台帳を標準出力に返します。出力先には元の台帳と別のパスを指定します。この例では `D-004` が再評価に出ます。設計比較をやり直す場合は、設計ファイルの `ledger` に再評価した台帳を設定します。

## 計算

- **今決める**。状態の確率で各案の費用を平均し、最小の案を選びます。
- **調査後に決める**。結果ごとに事後確率で案の期待費用を比較し、その結果で選ぶ案の期待費用を結果の確率で平均します。
- **期待純便益**。今決める場合の期待費用から、調査後の期待費用、調査費、待ちの費用を引きます。0以下の候補と今決める場合の間では、今決める場合を優先します。

インフラ構成の合成例では、構成案Aの800万円に対し、負荷PoC後の期待費用は692万円です。調査費30万円を加えると722万円、期待純便益は78万円です。 [情報価値の定義](https://www.degruyterbrill.com/document/doi/10.1515/em-2021-0012/html)

## 検証

```sh
node --test examples/information-value-optimization/model.test.cjs examples/effort-estimation/effort.test.cjs
uv run --locked pytest tests/test_ledger_measurement.py tests/test_comparison.py
KAKUDO_DEMOS=information-value-optimization node --test --test-name-pattern='閲覧・キーボード操作・復旧' tests/browser/demos.test.cjs
```
