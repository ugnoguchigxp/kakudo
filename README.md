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

CLI では `--help` と `--version` が使えます。最初の実装対象は仮定台帳です。

実案件の資料や対応表をローカル評価に使う場合は、利用許可を得て `local/` に置いてください。テストには合成データを使います。
