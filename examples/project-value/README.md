# プロジェクト価値評価

Kakudo のデモ一覧から「プロジェクト価値評価」を開きます。Codex CLI を導入し、ログインした状態で利用します。設定画面の **接続を確認** で利用できる状態と自動選択されるモデルを確認できます。モデルを指定すると、そのモデルで評価します。

1. **フォルダを選ぶ** で対象プロジェクトを選びます。**評価条件** では目標、対象利用者、対象業務、評価軸を変えられます。
2. **評価する** を押します。進捗の後に、各軸の点数、判断の根拠、未確認事項が出ます。**評価を記録** で現在のプロジェクトに保存できます。
3. 結果の評価軸を選んで **改善案を生成** を押します。案には評価のどの指摘を受けたかと、改善を確認する項目が付きます。元の評価を記録すると **改善案を記録** が使えます。
4. 次に開くときは **プロジェクトの記録** でプロジェクトと成果物を選び、**記録から開く** を押します。元のフォルダを選び直さず閲覧できます。再評価するときは、現在のフォルダを選んだ後で比較する評価を開き、**再評価する** を押します。

## プロジェクトの記録

負荷推定やテスト計画と同じフォルダを選ぶと、同じプロジェクトに評価が並びます。改善案の元になった評価と、再評価で指定した基点は成果物同士の参照として残ります。保存前や保存先を開けないときも、結果を JSON ファイルに保存できます。 [共通の保存先と保持件数](../workload-analysis/README.md#プロジェクトの記録)

評点は渡した資料に基づく Codex の評価です。ビルドや試験の結果が必要な観点は、未確認事項や次に集める証拠を見て判断してください。開発計画見積に渡すときは、改善案の確認項目を `quality.checks[].expected`、元の評価と改善案の ID を `source` に記入し、必要な工数と費用を見積もります。 [開発計画見積](../development-planning/README.md)

## CLI

`--project` に評価するフォルダを指定します。保存したいときは、出力した JSON を既存の記録コマンドで取り込めます。

```sh
uv run --locked kakudo project-value evaluate --project /path/to/project > project-evaluation.json
uv run --locked kakudo projects import project-evaluation.json --project PROJECT_ID
```

## 実装の参照先

評価表示の部品とスタイルは ProjectValueEvaluator の `efc7262` をもとにしています。 [元のリポジトリ](https://github.com/ugnoguchigxp/projectValueEvaluator/tree/efc7262183f9bcf24f1402509ca3dfde2da26cd6) · [MIT ライセンス](UPSTREAM-LICENSE.md) · [実装計画書](../../spec/project-value-evaluation-implementation-plan.md)
