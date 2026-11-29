# Kakudo

根拠をたどりながら、異なるシステム間の項目マッピングを設計・比較するための Python ライブラリとローカル CLI です。

## 開発環境

Python 3.11 以上と [uv](https://docs.astral.sh/uv/) を使います。既定の Python は最低対応版の 3.11 です。

```sh
uv python install 3.11
uv sync --locked
uv run --locked pytest
uv run --locked kakudo --help
```

実案件の資料や対応表をローカル評価に使う場合は、利用許可を得て `local/` に置いてください。テストには合成データを使います。

## 仮定台帳

[受注・出荷の合成例](examples/order-shipping/ledger.yaml)で、台帳の検証と再評価が必要な判断の表示を試せます。`reassess` の既定出力は Markdown です。

```sh
uv run --locked kakudo ledger validate examples/order-shipping/ledger.yaml
uv run --locked kakudo ledger reassess examples/order-shipping/ledger.yaml
uv run --locked kakudo ledger reassess examples/order-shipping/ledger.yaml --format json
```

合成例では、一件あたり 2〜4 分と推定した転記時間 `E-001` を、実測の中央値 0.5 分を記録した事実 `F-005` で置き換えています。CLI では、直接依存する試作判断 `D-001` と、日次工数 `E-003` を介して依存する実装枠の判断 `D-002` が表示されます。

台帳は `entries` の一覧を持つ YAML です。各項目に `id`、`kind`、`author`、`recorded_on`（年月日）、`statement` を記録します。`status` は `active`（既定）、`replaced`、`withdrawn` のいずれかです。

| 種別 | `kind` | ID の例 |
| --- | --- | --- |
| 事実 | `fact` | `F-001` |
| 推定 | `estimate` | `E-001` |
| 未確認事項 | `question` | `Q-001` |
| 制約 | `constraint` | `C-001` |
| 目的 | `objective` | `O-001` |
| 仮説 | `hypothesis` | `H-001` |
| 試作・実測 | `trial` | `T-001` |
| 判断 | `decision` | `D-001` |
| マッピング候補 | `candidate` | `M-001` |

- 事実には根拠の文書と位置を、推定には根拠・少なめ・標準・多めの値と単位を記録します。仮説には `unknown_other: true` の「未知・その他」を含めます。
- 未確認事項には `contact`、`question`、`fallback` を記録します。LLM の提案は `kind: question` で登録し、`generated_by` に生成元を記録します。
- `depends_on` は判断が前提として使う項目、`supports` は裏付ける項目、`replaces` は置き換える既存項目です。
- 推定を実測で置き換えるときは、元の推定を残して `status: replaced` にし、新しい事実の `replaces` に元の ID を記録します。再評価を終えるときも、元の判断を残し、新しい ID の判断から同じ方法で置き換えます。

段階 1 の合格条件と見直し条件は、[Kakudo 自身の台帳](development/ledger.yaml)に記録しています。

## インターフェースの取り込みと求解

Python から `kakudo.mapping.intake.intake` と `normalized_pair` を使い、OpenAPI 3.1 の操作・入出力や JSON Schema 2020-12 の対応範囲を正規化できます。数値の単位はスキーマの `x-unit` で宣言し、変換式の `scale` に倍率と変換後の単位を指定します。

`SpecPair.templates` に手入力したマッピング候補を `build_problem(spec, experiment)` で検査し、`solve(problem)` で選択します。候補の `ledger_id` に台帳の `M-` ID、根拠の `ledger_id` に台帳の根拠 ID を指定できます。型や単位などの検査に通った要確認候補を選ぶと、結果の `partial` が `true` になります。

求解結果には `status`、候補の `selection`、得点と検証結果の `proof` が含まれます。CP-SAT が選択し、Z3 が選択の実行可能性とより良い解の有無を検証します。CP-SAT の最適宣言に反する解、または CP-SAT が解を返さなかった場合の実行可能解を Z3 が見つけると、`SolverInconsistency` が発生します。

Interface Foundry から複製した合成 8 件と正解は [benchmarks/synthetic](benchmarks/synthetic) にあります。コピー元のファイルごとの SHA-256 は `SHA256SUMS` に記録しました。`discovery-diagnostics.json` は移植元で候補を生成した際の診断です。照合では元の候補生成と根拠の扱いを指定し、元の求解状態 `feasible` と検証結果 `UNSAT` の組を Kakudo の `optimal` に対応させています。

## 受注・出荷の通し例

リポジトリのルートで実行します。既定のケースでは、注文別配送先がある受注だけを自動連携する案を出します。`address-present` のギフト注文サンプル（台帳 `F-004` の `SAMPLE-01`）では、注文別配送先とマスタ住所を別の値にしています。

```sh
uv run --locked kakudo design examples/order-shipping/design.json
uv run --locked kakudo design examples/order-shipping/design.json --case missing-evidence --format json
```

| `--case` | 何を確かめるか | 結果 |
| --- | --- | --- |
| `address-present` | 注文別配送先がある受注 | その住所を渡す案が採用可能 |
| `missing-evidence` | 配送先が空欄で、マスタ住所を使える条件が未確認 | 照合用 ID と一緒にマスタ住所を渡す部分案 |
| `insufficient-candidates` | 配送先が欠けることがあり、代わりの候補がない | 出荷の配送先に候補不足。実行不可能 |
| `infeasible` | 候補はあるが、旧形式の取引先 ID を出荷へ渡せない | マスタ住所を使うための前提を満たせず、実行不可能 |
| `timeout` | 探索と検証の時間上限をどちらも 0 ミリ秒にした場合 | 未判定 |

[設計ファイル](examples/order-shipping/design.json)で、入出力の仕様、台帳、手入力した変換式、各ケースに提出する候補を指定します。ファイルへの相対パスは設計ファイルの場所を基準にします。出力は標準出力に書き込みます。設計ファイルの誤りや探索器と検証結果の不整合は、エラーとして通知します。

Markdown の冒頭には決めてほしいことと確認先を載せます。本文には出荷項目の対応、根拠 ID、見送り理由、変換の概算工数、判断を見直す条件が続きます。[正解表](examples/order-shipping/expected.json)は 5 ケースの判定を記録しており、テストでは JSON と Markdown の出力全体も照合します。

### 推定の幅で案を比べる

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

注文別配送先が空欄で、注文担当と出荷窓口のどちらにも確認済みの配送先がある合成受注を使います。得点で求めた最適解に加え、同じ出力を争う候補や意味が未確認の候補を一つずつ固定して解き直します。変換の実装工数、未確認事項の確認工数、手戻りの見込みは台帳を参照し、求解後に合計します。

ほかの見積もりを標準値に固定すると、注文担当側の変換工数 `E-007` が **7 時間**で両案の合計が 8 時間になります。7 時間未満では注文担当側 `M-004`、7 時間超では出荷窓口側 `M-005` が採用順位 1 位です。マスタ住所を使う `M-006` は部分案で、費用順だけを表示します。

レポートには、すべての見積もりを一斉に少なめ・標準・多めにした場合の順位と、一項目ずつ動かしたときの境目が出ます。`--format json` で内訳、根拠 ID、固定した候補の検証結果も確認できます。`E-007` を実測 8 時間の事実で置き換えた合成検証では、出荷窓口側が 8 時間、注文担当側が 9 時間になり、`kakudo ledger reassess` に判断 `D-004` が出ます。
