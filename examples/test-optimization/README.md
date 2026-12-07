# テスト集合の最適化

Kakudo がローカルの Python、JavaScript、TypeScript プロジェクトを読み取り、Git の変更、テスト定義、任意の計測レポートから実行計画を作ります。pytest はテスト ID 単位、Bun と Node.js の組み込みテストランナーはテストファイル単位で選定します。ブラウザでは合成データでテスト選定を試し、設定値の被覆配列を生成できます。

## 起動と操作

uv を用意し、リポジトリのルートで起動します。ローカルプロジェクトの解析には Git が必要です。Browse は macOS のフォルダ選択または Linux のグラフィカルセッション上の `tkinter` を使います。

```sh
uv run dev
```

[テスト集合の最適化](http://127.0.0.1:4178/test-optimization/index.html)を開きます。「5件の重み付き集合被覆」では 185 秒から 20 秒になる例を確認できます。「ローカルプロジェクト」を選んだ場合は Browse で対象を選び、比較基準とモードを設定して「計画を作成」を押します。任意の計測レポートは、選択したフォルダからの相対パスで指定します。初回の計画後、同じフォルダで再度計画するとキャッシュの再利用件数を確認できます。

JavaScript・TypeScript の構文解析器は起動時に準備します。構文解析が使えない場合も、明示的に検出したランナーについて、テストファイル名から保守的に計画を作ります。インストール済みの Python パッケージから利用する場合は、必要に応じて `KAKUDO_TYPESCRIPT_MODULE` に信頼できる TypeScript コンパイラーの `lib/typescript.js` の絶対パスを指定できます。

画面または CLI が生成したコマンドは、対象のプロジェクトルートで実行します。計画生成時は、対象のモジュールや設定を実行せず、ソースはローカルで解析します。組合せ生成は設定の候補を出力します。各ケースに期待結果を設定してから既存のテストに適用してください。

実行順序は、明示された前提テストを先に置き、変更箇所との関係、重要度、前回までの成否、検証価値と時間を考慮します。pytest プラグインや並列ランナーを使う場合、実際の順序はランナーの設定にも依存します。

## CLI

```sh
uv run --locked kakudo test-optimization demo set-cover
uv run --locked kakudo test-optimization demo overlap --budget 600
uv run --locked kakudo test-optimization plan /path/to/project --baseline HEAD --mode standard
uv run --locked kakudo test-optimization plan /path/to/bun-project --baseline HEAD~1 --format command
uv run --locked kakudo test-optimization plan /path/to/project --baseline HEAD~1 \
  --mode optimized --budget 600 --coverage coverage.json --junit junit.xml --format markdown
uv run --locked kakudo test-optimization cover model.json > cases.json
uv run --locked kakudo test-optimization verify model.json cases.json
uv run --locked kakudo test-optimization cover model.json --format pytest
```

`plan` は JSON、CSV、Markdown、実行コマンドを出力します。選択した pytest node ID が長い場合は `--format pytest-args > pytest-args.txt` で引数ファイルを保存し、対象のディレクトリで `python -m pytest @/path/to/pytest-args.txt` を実行できます。この形式は pytest 8.2 以上で利用できます。選択がゼロ件の場合は、全件収集につながる空の引数ファイルの出力を拒否します。[pytest の実行方法](https://docs.pytest.org/en/stable/how-to/usage.html)

Bun・Node.js の計画では、`package.json` のテストコマンドや `bun:test`・`node:test` の import からランナーを特定します。相対 import、再 export、パッケージ自身の `exports`、定義を読めた `tsconfig.json` の `paths` をたどります。Bun の選定結果は `bun test ./test/example.test.ts` のように出力します。ランナーの設定で追加オプションを指定している場合は画面に表示されます。動的なパラメータ化を含むテストファイルは、選定するとファイル全体を実行対象にします。[Bun のテスト探索とファイル指定](https://bun.com/docs/test/discovery) · [Node.js のテストランナー](https://nodejs.org/api/test.html)

| モード | 選定範囲 |
| --- | --- |
| Quick | 変更箇所に直接関連するテスト、スモーク、重要・必須テスト |
| Standard | 依存関係で影響を受けるテストと必須テスト。定義済みの組合せ条件も生成 |
| Optimized | 影響範囲内の集合被覆、または時間予算付き最大被覆。検証範囲を絞る実験モード |
| Deep | 広範囲の回帰テスト。通常の組合せ条件に `deep_groups` の高強度グループを追加 |
| Full | 検出したランナーの収集範囲全体 |

未知の依存、直近の失敗、スモーク、既知の不具合に対応するテスト、明示した必須テストとその前提テストを保持します。設定・依存定義・共通認証・スキーマ・共通フィクスチャの変更、Git が使えない場合などは、保守的に影響範囲を広げます。動的な収集や未解析部分がある場合は、ランナーの収集範囲全体を対象にします。件数は静的に把握した範囲です。

`.github/workflows` にあるテスト手順のうち、確認できたものを計画の対象ランナーと照合します。サブディレクトリの `npm test`、個別パスを指定した `node --test`、`cd` などを含む複数コマンドの手順は、実行範囲の照合が必要なCIジョブとして表示します。対応状況は JSON の `execution.ci_scope` と Markdown に記録します。

## 計測レポートと選定条件

| 入力 | 既定ファイルと内容 |
| --- | --- |
| Coverage.py | `coverage.json`。pytest-cov の `nodeid｜setup/run/teardown` コンテキストからテスト別の実行行を読みます。集約しかない場合は実行行の集計が使えます。 |
| JUnit XML | `junit.xml`、`pytest-report.xml`、`bun.xml`。pytest はテスト ID、Bun はファイルごとの時間と成否を読み取ります。 |
| 履歴 JSON | `test-history.json`。`runs` に `nodeid`（pytest の node ID または JavaScript・TypeScript の相対パス）、`seconds`、`outcome`（`passed`、`failed`、`skipped`）、タイムゾーン付き `recorded_at` を収録します。 |
| 収集済み node ID | 任意の `--collection`。対象と同じ構成で収集した node ID を1行ずつ収録します。変更したテストや収集設定の影響がある場合、現在のファイル定義を優先します。 |
| 選定条件 | `test-optimization.json`。必須テスト、検証条件、所要時間、前提テスト、重みを指定できます。 |

既にテスト別に記録済みの Coverage.py データがある場合、`coverage json --show-contexts` で JSON に変換できます。テスト別情報を今後収集する場合は、通常の pytest 実行に pytest-cov の `--cov-context=test` を使用してください。pytest-testmon の独自データベースを使った選定結果は、後述の比較用 node ID 一覧に取り込めます。[Coverage.py の JSON 出力](https://coverage.readthedocs.io/en/latest/commands/cmd_json.html) · [pytest-cov のテスト別コンテキスト](https://pytest-cov.readthedocs.io/en/latest/contexts.html) · [pytest の JUnit 出力](https://docs.pytest.org/en/latest/how-to/output.html) · [pytest-testmon](https://www.testmon.org/)

選定条件の例です。ケース全体で共有したいルールにはパラメータを除いた関数の selector を使えます。

```json
{
  "tests": {
    "tests/test_health.py::test_smoke": {"mandatory": true, "importance": 5},
    "tests/test_order.py::test_refund": {
      "checks": ["二重返金が起きない"],
      "requires": ["tests/test_db.py::test_schema_ready"],
      "defects": ["ORDER-427"]
    }
  },
  "required_checks": ["二重返金が起きない"],
  "weights": {"二重返金が起きない": 10}
}
```

検証条件は、既定ではテスト ID 単位です。コード上の関連と同じカバレッジがあっても、別々のアサーションを持つテストは個別に扱います。明示的な `checks` はそのテストの検証条件を置き換えるので、別々の境界や不変条件は個別の名前で指定してください。必須のチェックを網羅できない場合や、必須テストだけで予算を超える場合は計画に表示します。直列の計画コストは履歴の中央値か明示値を使用し、未計測の初期値は 1 テスト 5 秒です。予測では計測履歴を再標本化し、未計測分には 0.5、1、2 を端点と最頻値とする共通の三角分布係数を使います。P50、P80、P90 と予算内完了率はこのモデルに基づきます。[仮定台帳](ledger.yaml)

`--semantic-query` は既存の Ruri Embedding と Reranker を使って関連テスト候補を順位付けします。ローカルにキャッシュされたモデルを使い、その候補は実行計画の選択条件に加えません。

## 組合せモデル

```json
{
  "parameters": {
    "cache": [true, false],
    "ttl": [null, 30, 60],
    "db": ["sqlite", "postgres"],
    "tls": [true, false]
  },
  "strength": 2,
  "forbidden": [
    {"cache": false, "ttl": 30},
    {"cache": false, "ttl": 60},
    {"db": "sqlite", "tls": true}
  ],
  "groups": [{"preset": "persistence", "parameters": ["db", "cache", "ttl"]}]
}
```

禁止条件は、それに列挙した値が同時に現れる入力を除きます。全体強度は 2、3、4 です。グループの既定強度は `general=2`、`api=3`、`persistence=3`、`concurrency=4`、`critical=4` で、`strength` で変更できます。6-way は 6〜8 パラメータのグループに指定できます。並行実行の順序や複数操作の状態遷移には、それぞれの順序や状態を検証する専用テストが必要です。

アルゴリズムは有効な t-way 相互作用を起点に、未網羅部分を多く覆う完全設定を追加します。制約のある相互作用は、既存の Z3 で完全設定へ拡張できるか確認します。生成後は元のモデルと出力ケースから被覆を再集計します。最大 160,000 相互作用と 2,000 ケースを扱います。制約付きの全組合せ数を数え切れない場合は上限を表示し、独立検証が時間切れなら被覆率は UNKNOWN です。ACTS の IPOG、混合強度および制約検証と、Python の allpairspy を参照しました。既存の Python 環境で構成と検証を共用するため、依存を追加せず Z3 と NumPy を使います。[NIST ACTS User Guide](https://csrc.nist.gov/csrc/media/Projects/automated-combinatorial-testing-for-software/documents/acts_user_guide_3.2.pdf) · [allpairspy](https://github.com/thombashi/allpairspy)

## 差分キャッシュと未検証範囲

ファイルのメタデータと内容ハッシュ、解析バージョン、Git の比較基準、AST から得た構造・依存情報とレポートの解析結果を、対象外の SQLite に保存します。既定は `$XDG_CACHE_HOME/kakudo/test-optimization` または `~/.cache/kakudo/test-optimization` です。再解析ではメタデータを照合し、差分のあるファイルだけ読み込みます。収集設定が変わった場合はテスト候補を再解析します。初回は最大 585 秒、対象ファイルあたり最大 2 MiB、読み取り合計 256 MiB です。symlink、ハードリンク、認証情報に使われる名前、依存・ビルドディレクトリを除きます。Git の作業ツリーの照合はファイル内容のハッシュを使うため、改行コード変換などがあると安全側で変更として扱います。

JSON には選択順、必須理由、未網羅チェック、選択テストとの対応が不明なファイル、対応する呼び出しを特定できなかった変更シンボル、取り込んだレポートと未解析理由を収録します。過去の実行行はその実行時点の証拠です。静的な関連やテスト名は影響候補を示します。

## 検証と性能測定

```sh
uv run --locked pytest tests/test_test_optimization_math.py tests/test_test_optimization_project.py tests/test_test_optimization_javascript.py
node --test tests/browser/test-optimization.test.cjs
uv run --locked python examples/test-optimization/benchmark.py --project . --scale
```

ブラウザ検証では、既存アプリの実ハンドラーを Chromium から呼び出します。OS のフォルダ選択結果だけをテスト用フォルダで代用します。組合せの独立検証、Browse 後の差分解析、2回目のキャッシュ再利用、計画のダウンロードまで確認できます。

手計算例の集合被覆は 185 秒から 20 秒へ短縮し、計画上の削減率は 89.19% でした。20 個の 2 値パラメータでは、2-way が 8 ケースで 760 相互作用、3-way が 31 ケースで 9,120 相互作用、4-way が 78 ケースで 77,520 相互作用をそれぞれすべて網羅しました。

| 合成ベンチマーク | 計測例 |
| --- | --- |
| 146万行、Python 1,200 ファイル、20,000 テスト | 初回解析 11.02 秒。1 モジュール変更後の解析 0.21 秒、再解析 1 ファイル、選定 1.96 秒 |
| 重複を含む 24,000 テスト、600 秒予算 | 195 件、計画上 599.92 秒。検証価値 390 / 894。選定 2.57 秒 |

同じ計測で実リポジトリの Kakudo も走査しました。Python 105 ファイルの初回解析は 0.83 秒、キャッシュ再利用時は 0.09 秒でした。Python の AST は全ファイルを解析し、容量上限を超えた JavaScript 資材 2 件が未解析でした。作業ツリーの広範な変更により、Standard は静的に把握したテストをすべて保持しました。ここでの実測は解析・選定の時間です。

過去の不具合を評価するときは、対象のリビジョンを作業ツリーにしたうえで `plan --baseline <比較元> --history-cutoff <ISO 8601>` で計画を保存します。`replay experiment.json --plan standard.json --plan budgeted.json` は、`revision`、`as_of`、後日取得の全件 `observations`（`nodeid`、`seconds`、`outcome`、`recorded_at`、任意の `defects`）と比較します。`other_strategies` に pytest-testmon などの node ID 一覧を渡せます。比較には再生上の直列時間、最初の失敗までの時間、検出・見逃し不具合、利用可能なら組合せ設計の被覆率が含まれます。
