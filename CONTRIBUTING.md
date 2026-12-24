# 開発の進め方

[README に戻る](README.md) · [English README](README.en.md)

Kakudo に変更を加えるときの約束です。手順の詳細は [docs/guide.md の開発環境](docs/guide.md#開発環境) にあります。

## 変更を送る前に

```sh
uv sync --locked --extra mcp --extra prediction
uv run --locked python development/check.py
```

`development/check.py` は CI と同じ確認をまとめて実行します。lint（ruff）、型チェック（pyright）、Python のテストを、追加機能（`mcp`、`prediction`）を入れた環境と入れていない環境の両方で実行します。追加機能の有無で読み込みやスキップが変わるテストがあるため、片方だけでは CI の失敗を見逃します。

画面やデモを変えた場合は、次も実行します。

```sh
node --test examples/*/*.test.cjs
npm test --prefix tests/browser
```

`src/kakudo/ts/` の `warehouse/`（倉庫）と `visibility/`（運転席の死角）の TypeScript を変えた場合は、[Bun](https://bun.sh/) 1.5.0 で次を実行します。1行目が `src/kakudo/js/` の同じ名前のフォルダーの JavaScript を作り直します。JavaScript は手で直さず、TypeScript と同じコミットに入れます。

```sh
bun development/build_typescript.mjs
bun check -p src/kakudo/ts/visibility
bun check -p src/kakudo/ts/warehouse
bun lint src/kakudo/ts/visibility src/kakudo/ts/warehouse development/build_typescript.mjs
bun fmt src/kakudo/ts/visibility src/kakudo/ts/warehouse development/build_typescript.mjs
node examples/warehouse-picking/results-baseline.cjs --check
```

最後の行は、倉庫の計算結果が記録と同じことを確かめます。計算を意図して変えたときだけ、`--write` で記録を作り直します。

- パスは省けません。省くと、Bun は既存のファイルまで整形と lint の対象にします。
- Bun の版が違うと生成物が変わるため、生成は 1.5.0 以外では止まります。版を上げるときは、作り直しだけのコミットにします。
- Bun が要るのは TypeScript を変える人だけです。デモと SDK は Node.js とブラウザーだけで動きます。
- `src/kakudo/ts/workbook/` は利用者が `tsc` でビルドする別の仕組みなので、この手順の対象外です。

## デモのサーバー

すべてのブラウザデモは 1 つのサーバー（`examples/fermi-estimation/serve.cjs`）で動きます。`kakudo dev` はこのファイルを起動します。置き場所がフェルミ推定のフォルダーなのは、AI の呼び出しに使う Codex SDK をこのフォルダーにインストールしているためです。

- **API を追加するとき**は、デモのフォルダーに `routes.cjs` を作り、`serve.cjs` から呼び出します。
- **状態を変える要求**（GET と HEAD 以外）は、`examples/shared/request-guard.cjs` が最初に Origin を確かめます。`serve.cjs` の中で同じ確認を繰り返す必要はありません。デモのフォルダーの `routes.cjs` は単独でも作ってテストするので、それぞれ自分でも確かめます。

## コミットの単位

- **1 つのコミットには 1 つの目的だけを入れます。** 機能の追加、文書の書き直し、lint の修正は分けます。レビューする人が、コミットの説明と差分を突き合わせて読める大きさにします。
- **生成したファイルは、生成元と同じコミットに入れます。** `.gitattributes` で印を付けたファイル（台帳から作る `ledger-data.js` など）は手で直さず、各ファイルの先頭に書かれたスクリプトで作り直します。
- **記録済みの結果と照合するファイルに注意します。** 教室の冷房の流体計算（`examples/classroom-cooling/fluid/`）は、入力ファイルのハッシュで記録済みの結果と照合しています。これらを変えたら、結果も作り直します。

## 同時に作業するとき

1 つのチェックアウトを、複数の人や AI エージェントが同時に編集しないでください。未コミットの変更が混ざると、コミットを目的ごとに分けられなくなり、誰の変更かも分からなくなります。並行して作業するときは、作業者ごとに別のチェックアウトかブランチを使います。

## 型チェックの範囲

pyright は `src/kakudo` のすべてのファイルを確認します（`pyproject.toml` の `[tool.pyright]`）。型エラーを残したままコミットしないでください。任意の追加機能（`ranking-eval` など）の import のように、CI の環境に入れていないものだけ、その行に `# pyright: ignore[...]` と理由を書きます。
