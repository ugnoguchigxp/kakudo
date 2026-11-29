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
