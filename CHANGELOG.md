# 変更履歴

版の付け方は [セマンティック バージョニング](https://semver.org/lang/ja/) に従います。`0.x` の間は、入出力の形式が版ごとに変わることがあります。保存した記録の形式は `schema_version` で区別し、古い版も読み込めるようにしています。

## 0.1.0 — 2026-12-13

最初の公開版です。

### 判断の記録と比較（共通の仕組み）

- **仮定台帳**（`kakudo ledger`）　判断に使った事実、見積もり、未確認の質問を YAML に記録します。実測値に置き換えたときに見直す判断を一覧にします（`ledger reassess`）。
- **案の比較**（`kakudo design`）　OR-Tools CP-SAT で最適な案を探し、Z3 で結果を検証します。どの見積もりがいくつを超えると別の案がよくなるか、境目を出します（`--compare`）。
- **矛盾の修正**（`kakudo constraint-repair`）　両立しない条件の組み合わせを見つけ、緩める・外す候補を費用の小さい順に出します。
- **意思決定の費用対効果**（`kakudo benefit`）　比較前に予定していた案と選んだ案の費用差から、比較のための調査費と分析費を引いて差引効果を出します。
- **Python SDK**（`kakudo.sdk`）　上の比較、再評価、実測値の記録、矛盾の診断、費用対効果を Python から呼び出せます。

### 分野別のツール

テスト計画（`test-optimization`）、プロジェクト価値評価（`project-value`）、PoC の記録の検索（`poc`）、生産実績の照合（`reconcile`）、工場間輸送の計画（`manufacturing-logistics`）。

### デモと外部連携

- **ブラウザデモ 32 件**（`uv run --locked --extra prediction --extra mcp dev`）　開発、生産、地域、手法の 4 分類で選べます。一覧は [docs/demos.md](docs/demos.md) にあります。
- **環境の確認**（`kakudo doctor`）　デモと追加機能に必要なプログラムやモデルがそろっているかを、何も書き換えずに確認します。
- **MCP サーバー**（`kakudo mcp`）　AI エージェントから見積もり、テスト計画、RFP の検証を呼び出せます。

### 開発

- ruff（F・B 規則）と pyright を CI で実行します。pyright は `src/kakudo` のすべてのファイルが対象です。
- テストは追加機能（`mcp`、`prediction`）を入れた環境と入れていない環境の両方で実行し、カバレッジを記録します。`development/check.py` で CI と同じ確認をまとめて実行できます。
- 配布物（wheel と sdist）を新しい環境に入れて CLI と SDK を動かす確認（`development/verify_release.py`）を、タグを付けたときに CI で実行します。
