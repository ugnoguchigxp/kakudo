# テスト集合の最適化

ローカルの Python、JavaScript、TypeScript プロジェクトを選ぶと、Git の変更とパッケージの依存関係からテストの実行計画を作ります。結果に、パッケージごとの実行範囲、選定理由、実行コマンド、追加確認が必要なCI手順を表示します。pytest はテスト ID、Bun と Node.js の組み込みテストランナーはテストファイルを選定単位にします。

## 起動と操作

uv を用意し、Kakudo のルートで起動します。差分の解析には Git が必要です。フォルダ選択には macOS の選択ダイアログ、または Linux のグラフィカルセッション上の `tkinter` を使います。

```sh
uv run dev
```

上部の「フォルダを選択」でプロジェクトを開き、比較基準とモードを選んで「計画を作成」を押します。別のフォルダに切り替えるときはプロジェクト名の隣の「変更」を使います。`HEAD` は未コミットの変更、`HEAD~1` は直近のコミットを含む変更を比較します。 [テスト集合の最適化を開く](http://127.0.0.1:4178/test-optimization/index.html)

「詳細設定」を押すと、右側で選択フォルダと Git ルート、分岐点の候補、時間予算、計測レポートを確認できます。計測レポートは選んだフォルダからの相対パスで指定し、別のフォルダを選ぶと入力欄が空になります。「対象データ」を「操作例（合成データ）」に切り替えると、5件の重み付き集合被覆などの計算例を試せます。

選定結果の上部に絞り込み後の件数と推定直列時間の比較が表示されます。「変更と選定理由」「パッケージごとの実行範囲」「CIのテスト手順との照合」を確認し、結果の見出しからコマンドをコピーできます。条件を変更した後も前回の計画を確認でき、現在の条件で作成し直すとコピーや保存ができます。設定値の組み合わせを作るときは「組合せテスト」を使います。

JavaScript・TypeScript の構文解析器は起動時に準備します。構文解析が使えない場合も、明示的に検出したランナーについて、テストファイル名から保守的に計画を作ります。インストール済みの Python パッケージから利用する場合は、必要に応じて `KAKUDO_TYPESCRIPT_MODULE` に信頼できる TypeScript コンパイラーの `lib/typescript.js` の絶対パスを指定できます。

画面のコピーまたは CLI のコマンド出力は、選んだフォルダで実行します。サブディレクトリが必要なコマンドには、そのディレクトリに移動する操作も含まれます。JSON の `execution.commands` にはコマンドの引数 `argv` と作業ディレクトリ `cwd` を収録します。計画生成は、対象フォルダ内のファイルと計測レポートのローカル読み取りで完結します。組合せ生成の結果をテストに適用するときは、各ケースの期待結果を設定してください。

実行順序は、明示された前提テストを先に置き、変更箇所との関係、重要度、前回までの成否、検証価値と時間を考慮します。pytest プラグインや並列ランナーを使う場合、実際の順序はランナーの設定にも依存します。

## プロジェクトの記録

`uv run dev` で起動したローカルのデモ画面では、選んだフォルダの計画を記録できます。「プロジェクトの記録」は、ローカルのデモサーバーが応答するときだけ表示されます。保存先、プロジェクトの判定、保存件数、CLIは[プロジェクトの負荷推定](../workload-analysis/README.md#プロジェクトの記録)にまとめています。

- 「フォルダを選択」で選んだフォルダから、サーバーがプロジェクトを決めます。初めてのフォルダは新しいプロジェクトとして記録し、記録済みのフォルダは同じプロジェクトを選びます。フォルダを移動しても、元のパスが残っていなければ同じプロジェクトとして扱います。
- **計画を記録** は、「操作例（合成データ）」ではなく、選んだプロジェクトで作成した計画の JSON（`kakudo.test-plan.v1` または `kakudo.pytest-plan.v1`）を `test_plan` として保存します。計画を作成した後に押せます。「ラベル」欄は任意です。同じ内容は重複して保存しません。この画面から計画を読み込む操作はありません。
- 開いているフォルダのプロジェクトで最後に記録した計画に比較基準のコミットがあれば、「前回記録した計画の比較基準 … を使う」を表示します。押すと、比較基準にそのコミットを入れます。
- フォルダをコピーした、別のパスから開いたなどで同じ作業が別のプロジェクトになった場合は、選択欄で統合先のプロジェクトを選び、**選択したソースをこのプロジェクトに統合** を押します。選んだフォルダが属するプロジェクトのソースと計画が統合先へ移り、元のプロジェクトは削除されます。統合ボタンは、フォルダを選んだ後に別のプロジェクトを選んだときだけ表示します。
- 保存済みの計画は `kakudo projects export ID` でJSONとして取り出せます。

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

`plan` は JSON、CSV、Markdown、実行コマンドを出力します。pytest の作業ディレクトリが1つの場合は、`--format pytest-args > pytest-args.txt` で引数を保存できます。複数の場合、長い引数ファイルは JSON の各コマンドの `args_file` に含まれ、画面からも作業ディレクトリごとに保存できます。引数ファイルを使う場合は、指定された作業ディレクトリに置くか、pytest 8.2 以上で `python -m pytest @/path/to/pytest-args.txt` のように保存先を指定します。 [pytest の実行方法](https://docs.pytest.org/en/stable/how-to/usage.html)

複数パッケージでは、`package.json` や `pyproject.toml` などの配置と、宣言されたローカルパッケージへの依存を使います。Bun・Node.js はパッケージのテストコマンドや `bun:test`・`node:test` の import から特定し、相対 import、再 export、`exports`、定義を読めた `tsconfig.json` の `paths` をたどります。ランナーの追加オプションがある場合は、画面の案内と元の実行設定を照合してください。動的なパラメータ化を含む JavaScript・TypeScript のテストではファイル全体が実行単位です。 [Bun のテスト探索とファイル指定](https://bun.com/docs/test/discovery) · [Node.js のテストランナー](https://nodejs.org/api/test.html)

| モード | 選定範囲 |
| --- | --- |
| Quick | 変更箇所に直接関連するテスト、スモーク、重要・必須テスト |
| Standard | 依存関係で影響を受けるテストと必須テスト。定義済みの組合せ条件も生成 |
| Optimized | 影響範囲内の集合被覆、または時間予算付き最大被覆。検証範囲を絞る実験モード |
| Deep | 広範囲の回帰テスト。通常の組合せ条件に `deep_groups` の高強度グループを追加 |
| Full | 検出したランナーの収集範囲全体 |

未知の依存、直近の失敗、スモーク、既知の不具合に対応するテスト、明示した必須テストとその前提テストを保持します。共有設定・スキーマ・共通フィクスチャの変更や不明な依存がある場合は、関係するパッケージやランナーの収集範囲まで広げます。pytest 収集レポートがある場合は実際の収集件数を使い、通常は静的に把握した件数を示します。

`.github/workflows` のテスト手順は、作業ディレクトリとランナーで計画に照合します。`npm test`、独自の引数、マトリクスや条件式、`cd` を含む複数コマンドなどは、確認が必要なCI手順として表示します。対応状況は JSON の `execution.ci_scope` と Markdown にも記録します。

## 計測レポートと選定条件

| 入力 | 既定ファイルと内容 |
| --- | --- |
| Coverage.py | `coverage.json`。pytest-cov の `nodeid｜setup/run/teardown` コンテキストからテスト別の実行行を読みます。集約しかない場合は実行行の集計が使えます。 |
| JUnit XML | `junit.xml`、`pytest-report.xml`、`bun.xml`。pytest はテスト ID、Bun はファイルごとの時間と成否を読み取ります。 |
| 履歴 JSON | `test-history.json`。`runs` に `nodeid`（選んだフォルダからの pytest の node ID または JavaScript・TypeScript の相対パス）、`seconds`、`outcome`（`passed`、`failed`、`skipped`）、タイムゾーン付き `recorded_at` を収録します。 |
| 収集済み node ID | 任意の `--collection`。対象と同じ構成で収集した node ID を1行ずつ収録します。変更したテストや収集設定の影響がある場合、現在のファイル定義を優先します。 |
| 選定条件 | `test-optimization.json`。必須テスト、検証条件、所要時間、前提テスト、重みを指定できます。 |

### pytest の収集フックがあるプロジェクト

マーカーによる除外や収集フックで対象が決まるプロジェクトでは、専用のPython環境で収集したテスト一覧を使えます。`collect` は対象プロジェクトで pytest の収集を実行し、`pytest-collection.json` を保存します。計画の作成時はこのファイルを読み取ります。

```sh
uv run --locked kakudo test-optimization collect /path/to/project --python /path/to/project-venv/bin/python
uv run --locked kakudo test-optimization plan /path/to/project --static-impact --format command
uv run --locked kakudo test-optimization plan /path/to/project --static-impact --format pytest-args > /path/to/project/pytest-args.txt
```

生成されたコマンドは、収集に使った pytest 8 以上のPython環境で、保存した引数ファイルとともに対象フォルダで実行します。実行時もマーカーによる除外と収集フックを適用し、保存時のテスト一覧と一致したときに選んだテストだけを残します。一覧に違いがあれば、その実行で収集した全テストを実行します。ソースを編集した後は、変更箇所に合わせて計画を作り直します。ブラウザから使う場合は「詳細設定」内の「計測レポートと選定条件」で実験案を選び、「pytest 引数を保存」で実行用の一覧を保存します。

通常の Standard は、間接依存に不明点があるテストを保持します。`--static-impact` は実験用で、静的に変更の影響をたどれるテスト、テスト自身の依存が不明なもの、設定で必須としたものなどを保持します。間接経路にしか不明点が見つからないテストは省略候補になります。省略した件数を見て、同じ変更で全件実行の結果と照合してください。

### pytest の全件実行履歴で絞り込む

Python の型検査ガードで実行されない import は実行時依存から除外します。実行時に呼ばれ得る import が公開APIを経由して広くつながる場合は、基準コミットの全件実行を利用して Standard の選定を絞れます。対象は既存の Python 関数・メソッド本体の行数が変わらない編集です。直接依存、変更ファイルを実行したテスト、収集時に変更行を通ったテストファイルとその依存元、個々の依存が不明なテスト、必須テストを保持します。基準実行でスキップや xfail になったテストは、この方法による省略の対象外です。

同じ依存関係と pytest 設定を使い、変更前のクリーンなチェックアウトで全件を実行します。対象の環境に pytest-cov を用意します。Coverage.py の設定で `[json]` の `show_contexts = true` を指定します。`[run]` の `include` で変更対象のファイルだけを記録することもできます。`record-baseline` は pytest-cov のテスト別コンテキストに加え、テストモジュールごとの収集コンテキストを記録します。pytest の設定上の全件を実行し、JUnit は `xunit1` にします。

```sh
uv run --locked kakudo test-optimization record-baseline /path/to/clean-checkout \
  --python /path/to/project-venv/bin/python \
  --pytest-arg=-o --pytest-arg=junit_family=xunit1 --pytest-arg=--junitxml=baseline.xml \
  --pytest-arg=--cov --pytest-arg=--cov-context=test --pytest-arg=--cov-report=json:baseline-coverage.json \
  --pytest-arg=--cov-config=/path/to/coveragerc
```

出力された2ファイルを変更後のフォルダに置き、そのフォルダでの収集レポートを保存します。 `$revision` には全件実行を記録した完全なコミット ID を指定します。画面でも「Git 比較基準」「実行履歴の基準コミット」と各レポートを指定できます。

```sh
uv run --locked kakudo test-optimization collect /path/to/changed-checkout --python /path/to/project-venv/bin/python
uv run --locked kakudo test-optimization plan /path/to/changed-checkout \
  --baseline "$revision" --runtime-baseline "$revision" --coverage baseline-coverage.json --junit baseline.xml \
  --format command
```

実行用のテスト一覧は、同じ計画オプションで `--format pytest-args` に変えて `pytest-args.txt` に保存します。基準の JUnit と収集結果のテスト ID が一致する場合に絞り込みを適用します。失敗のある基準実行や、変更行の実行元を判別できない計測では通常の選定を使います。絞り込み後にも pytest は全件を収集し、テスト ID が計画時と異なる場合は収集した全件を実行します。過去の実行範囲を根拠にした選定なので、同じ変更での全件実行と定期的に照合してください。

### 実行履歴と検証条件

既にテスト別に記録済みの Coverage.py データがある場合、`coverage json --show-contexts` で JSON に変換できます。テスト別情報を今後収集する場合は、通常の pytest 実行に pytest-cov の `--cov-context=test` を使用してください。pytest-testmon の独自データベースを使った選定結果は、後述の比較用 node ID 一覧に取り込めます。[Coverage.py の JSON 出力](https://coverage.readthedocs.io/en/latest/commands/cmd_json.html) · [pytest-cov のテスト別コンテキスト](https://pytest-cov.readthedocs.io/en/latest/contexts.html) · [pytest の JUnit 出力](https://docs.pytest.org/en/latest/how-to/output.html) · [pytest-testmon](https://www.testmon.org/)

履歴 JSON の最上位か個別の実行記録に、任意で `revision`、`job`、`environment`、`runner`（`pytest`、`bun`、`node`）、`cwd`（選んだフォルダからの作業ディレクトリ）を指定できます。ランナーやディレクトリが計画上のテストと一致しない記録は未照合になります。並列実行の過去の実測は、`wall_clock` に `workers`、`seconds`、`recorded_at` を持つ記録を入れ、上記の `runner`、`cwd`、`environment` を添えると、実測時の条件とともに表示されます。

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

ファイルのメタデータ、内容ハッシュ、構文と依存の情報、レポートの解析結果を対象外の SQLite に保存します。既定は `$XDG_CACHE_HOME/kakudo/test-optimization` または `~/.cache/kakudo/test-optimization` です。再解析でファイル一覧を照合し、メタデータが変わったファイルを読み込みます。ファイル名の集合と依存解決の設定が一致する場合は、内容が同じファイルの依存関係を再利用します。収集設定が変わった場合は、該当する作業ディレクトリのテスト候補を再解析します。

解析の上限は 585 秒、ソースの構文解析は1ファイル最大 2 MiB、ソース読み取りの合計は 256 MiB です。構文解析の上限を超えたファイルも、総量と時間内で順次読み込み、Git のハッシュと照合します。照合できない場合は変更状態を不明と表示します。symlink、ハードリンク、認証情報に使われる名前、依存・ビルドディレクトリを除きます。改行コード変換によって Git のハッシュと一致しない場合は、安全側で変更扱いになります。

JSON には選択順、必須理由、未網羅チェック、選択テストとの対応が不明なファイル、対応する呼び出しを特定できなかった変更シンボル、取り込んだレポートと未解析理由を収録します。過去の実行行はその実行時点の証拠です。静的な関連やテスト名は影響候補を示します。

## 検証と性能測定

```sh
uv run --locked pytest tests/test_test_optimization_math.py tests/test_test_optimization_project.py tests/test_test_optimization_javascript.py
node --test tests/browser/test-optimization.test.cjs
uv run --locked python examples/test-optimization/benchmark.py --project . --scale
```

ブラウザ検証では、既存アプリの実ハンドラーを Chromium から呼び出します。OS のフォルダ選択結果をテスト用フォルダで代用し、初期画面からのフォルダ選択、差分解析、キャッシュ再利用、計画のダウンロード、組合せの独立検証を確認します。

手計算例の集合被覆は 185 秒から 20 秒へ短縮し、計画上の削減率は 89.19% でした。20 個の 2 値パラメータでは、2-way が 8 ケースで 760 相互作用、3-way が 31 ケースで 9,120 相互作用、4-way が 78 ケースで 77,520 相互作用をそれぞれすべて網羅しました。

| 合成ベンチマーク | 計測例 |
| --- | --- |
| 146万行、Python 1,200 ファイル、20,000 テスト | 初回解析 11.02 秒。1 モジュール変更後の解析 0.21 秒、再解析 1 ファイル、選定 1.96 秒 |
| 重複を含む 24,000 テスト、600 秒予算 | 195 件、計画上 599.92 秒。検証価値 390 / 894。選定 2.57 秒 |

Kakudo の 「Improve development and production suites」 では、クリーンな状態を `HEAD` と比較すると差分は0件です。サイズ上限を超えた JavaScript 資材2件は未解析として表示されます。コンテナのパッケージ内の1ファイルを変更した計画では、`examples/container-shipping` の4テストファイルが選ばれます。依存を確認できないテストと、照合が必要なCI手順も計画に残ります。

同じ Kakudo の一時コピーで、コンテナ積載の上限値を等号で拒否する不具合を入れ、CIのデモ用 Node.js 手順 `node --test examples/*/*.test.cjs` と、その手順に該当する推奨コマンドを比較しました。全件実行は409テスト・14.91秒、推奨範囲は132テスト・5.56秒で、両方で同じ11テストが失敗しました。推奨範囲の経過時間に解析・選定の0.99秒を足すと約6.54秒です。Node.js 24.11.1 のローカル環境での1事例です。

SymPy 1.14.0（`fe935ce`）のローカルコピーでは、Python 1,571ファイルと静的に検出したテスト12,482件を扱いました。解析は初回13.74秒、再実行0.45秒、1ファイル変更後0.54秒でした。1ファイル変更後は残り1,570ファイルの依存情報を再利用しました。選定には各回約1.3秒かかり、pytestの収集に不確かな点があったため実行計画は全件を保持しました。この計測は解析と選定までです。 [対象のリリース](https://github.com/sympy/sympy/releases/tag/1.14.0)

### SymPy の全件実行との照合

先の計画が全件になった理由は、`pyproject.toml` のマーカー除外と `conftest.py` の収集フックを検出すると全件に戻す実装だったためです。依存関係でも、動的な処理などを含む54ファイルから依存不明の判定が、静的に検出した608テストファイルすべてに伝わっていました。実際の pytest 収集結果は13,660件でした。 [マーカー設定](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/pyproject.toml#L1-L14) · [収集フック](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/sympy/conftest.py#L71-L78)

同じ `fe935ce` の一時コピーで、`sympy/physics/hep/gamma_matrices.py` のトレース計算を `gctr = 4` から `gctr = 3` に変えて回帰を再現しました。Python 3.11.14、pytest 8.4.2、xdist 3.8.0 の4ワーカーで、既定のマーカー設定と同じ Hypothesis シードを使いました。変更前の全件実行では予期しない失敗は0件でした。実験案は、直接影響が見つかった5件と、テスト自身の依存に不明点がある2,002件を選びました。

| 同じ変更での実行 | JUnit のテスト数 | 経過時間 | 全件実行比 |
| --- | ---: | ---: | ---: |
| 全件実行 | 13,660 | 312.76秒 | 基準 |
| 実験案の実行。実行時の収集照合を含む | 2,007 | 71.12秒 | 77.3%短縮 |
| 収集レポートを再利用し、計画を作成して実行 | 2,007 | 73.97秒 | 76.3%短縮 |
| 収集レポートの作成と初回解析から実行まで | 2,007 | 135.34秒 | 56.7%短縮 |

全件と実験案の JUnit をテスト ID で照合すると、ともに `test_gamma_matrix_trace` と `test_bug_13636` の2件が失敗しました。見逃しと実験案だけの失敗は0件で、実行されたテスト ID は計画の2,007件と一致しました。これは局所変更1件で各条件を1回計測した結果です。

### SymPy でベクトル演算も変更した場合

ガンマ行列の変更に加え、`sympy/vector/basisdependent.py` の `BasisDependentMul._new` で浮動小数のゼロを処理する条件を外し、過去の回帰を再現しました。LaTeX 出力コードが型検査用に `BasisDependent` を読み込む経路は、以前の静的解析で実行時と同様に扱われていました。この経路を除いても、公開APIから読み込まれる描画コードが関数内でベクトルを読み込むため、静的な計画は13,660件のままでした。 [ベクトル演算の修正](https://github.com/sympy/sympy/commit/5628125) · [LaTeX の型検査用 import](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/sympy/printing/latex.py#L29-L34) · [描画関数の import](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/sympy/plotting/plot.py#L749-L755)

テスト収集時にもベクトル側の変更行が実行されました。収集の呼び出し元は `sympy/vector/tests` 内の `test_field_functions.py`、`test_functions.py`、`test_operators.py`、`test_printing.py` の4ファイルです。基準の Coverage.py JSON にこれらの収集コンテキストを記録し、4ファイルのテストを保持しました。 [収集時に実行されるテストデータの生成例](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/sympy/vector/tests/test_field_functions.py#L164-L173)

同じ作業ツリーで2変更を適用したまま、Python 3.11.14、pytest 8.4.2、xdist 3.8.0 の4ワーカーで各実行を1回測りました。通常のマーカー設定と同じ乱数シードを使い、実行時間は pytest の起動から終了までです。絞り込み時は収集一覧の照合時間を含みます。

| 同じ変更での実行 | JUnit のテスト数 | 経過時間 | 予期しない失敗 |
| --- | ---: | ---: | ---: |
| 全件 | 13,660 | 322.98秒 | 2 |
| 実行履歴で絞り込み | 2,864 | 88.35秒 | 2 |

実行時間は72.6%短縮しました。変更前の基準実行に予期しない失敗は0件でした。変更後の両方の JUnit で `test_bug_13636` と `test_gamma_matrix_trace` が失敗し、全件実行でのみ失敗したテストと、絞り込み後にのみ失敗したテストはともに0件でした。テスト数はスキップと xfail を含み、実行された ID は収集一覧と計画にそれぞれ一致しました。

基準コミットの全件カバレッジの採取には620.06秒かかりました。レポートを再利用した計画作成は初回18.09秒、キャッシュがある場合は3.10秒でした。キャッシュを使った計画作成とテスト実行の合計は91.44秒です。

追加確認では、`CoordSys3D("N").i * 0.0` が変更前に `Vector.zero` を返し、変更後は `AttributeError` になりました。既存の `test_vector` はベクトルの和に `0.0` を掛けるケースを検証し、変更後の両方の実行で通過しました。この基底ベクトルの不具合は既存の全件実行でも検出されませんでした。 [既存のアサーション](https://github.com/sympy/sympy/blob/fe935ceb303891d1f8bea4c03b19fd9ec9464b02/sympy/vector/tests/test_vector.py#L121-L132)

過去の不具合を評価するときは、対象のリビジョンを作業ツリーにしたうえで `plan --baseline <比較元> --history-cutoff <ISO 8601>` で計画を保存します。`replay experiment.json --plan standard.json --plan budgeted.json` に、`revision`、`as_of`、後日取得の全件 `observations`（`nodeid`、`seconds`、`outcome`、`recorded_at`）を渡します。対応する `cwd`、`runner`、`job`、不具合IDの `defects` が分かる場合は併記します。同じテストIDを複数のCI環境で実行した場合は、環境ごとに集計します。比較には再生上の直列時間、最初の失敗までの時間、検出・見逃し不具合と失敗テストが含まれます。
