# ワンオフコンポーネントの共通部品化 実装計画書

2026年12月7日の作業ツリーをもとに、[共通部品化の提案書](component-commonization-proposal.md)を実施する計画。対象はブラウザデモ25件の表示・入力・配信の基盤であり、計算エンジンと画面デザインは変更しない。

## 目的と完了条件

- 同じ働きの部品がデモごとに重複定義された状態を解消し、共通の修正が全デモへ一度で届くようにする。
- 移行前後で、画面の見た目（色・余白・レイアウトの最終値）、表示文字列、計算結果、乱数列が変わらない。
- 新規デモが既存デモのコピーではなく、共通部品と規格チェックリストから作れるようになる。
- すべての段階はデモ単位の独立した差分で進め、途中で止めても未移行のデモが壊れない。

## 実装順

| 段階 | 内容 | 主な対象 | 段階の完了条件 |
| --- | --- | --- | --- |
| 0 | ベースライン固定と実測台帳の作成 | 全25デモ | 移行前のテスト結果、台帳生成物のハッシュ、CSS定義の棚卸しが記録されている |
| 1 | 整形・DOM基盤の共通化 | 整形ヘルパーを持つ20デモ | `KakudoFormat` へ移行したデモで表示文字列と入力エラーが移行前と一致する |
| 2 | 表・カード生成の共通化 | 表やカードを生成する18デモ | 生成される表とカードの構造・文字列が移行前と一致する |
| 3 | グラフ下準備の共通化 | `charts.js` のある8デモ、Canvasのみの10デモ | 描画寸法・目盛・色が移行前と一致する |
| 4 | CSS部品の集約と色トークンの統一 | 同名クラスを持つ最大17デモ | 移行したクラスの計算値が移行前と一致し、デモ側の重複定義が消える |
| 5 | 台帳生成の共通化 | `sync_ledger.py` のある13デモ | 生成物がバイト単位で一致し、`--check` が全デモで通る |
| 6 | 統計ヘルパーの条件付き統合 | 乱数・分布ヘルパーを持つデモ | 固定シードの出力列が一致したデモだけが移行し、不一致のデモは理由とともに残る |
| 7 | 規格の確定と新規デモ用チェックリスト | 提案書、規格、テスト | チェックリスト通りに新規デモの骨格が作れ、未移行デモの一覧が明示されている |

検証コマンドはリポジトリのルートで実行する。全体の確認は `node --test examples/*/*.test.cjs`、`uv run --locked pytest`、台帳の `for check in examples/*/sync_ledger.py; do uv run --locked python "$check" --check; done`、ブラウザの `npm test --prefix tests/browser` を使う（[CIの設定](../.github/workflows/ci.yml) と同じ組み合わせ）。個別段階では対象デモのテストだけを先に回し、段階の最後に全体を回す。

## 0. ベースライン固定と実測台帳の作成

**実装** 移行を始める前に、次を記録する。(1) 全デモのテスト（`node --test examples/*/*.test.cjs` とブラウザテスト）の結果。(2) 台帳生成物（`ledger-data.js`、`ledger-settings.js`）のハッシュ。(3) 各デモの `styles.css` にある同名クラス定義と色変数の一覧。(4) 整形・表・グラフ・統計ヘルパーの定義場所の一覧。本計画書の対象リストはこの実測を正とし、実装時に差異があれば対象リストを更新してから進める。サーバーの起動が要る確認は実装者が行い、本計画では起動手順を新設しない。

**受け入れ** 上記4点が作業記録として残り、移行後の比較に使える。ベースラインで既に失敗しているテストは、失敗内容を記録し、移行の成否判定から分ける。

## 1. 整形・DOM基盤の共通化

**実装** `examples/shared/format.js`（公開名 `KakudoFormat`）を新設し、次を公開する。数値の整形（桁数・単位・パーセント・欠測時の `—` 表示）、要素取得、数値入力の検証（有限値・整数・非負などの条件と項目名入りのエラー文）、エラー表示と消去（`role="alert"` の付け替え）。既存の [CSV読み取り](../examples/shared/csv.js) と同じく、ブラウザでは `globalThis.KakudoFormat`、Nodeでは `module.exports` の二重公開とし、単体テスト `examples/shared/format.test.cjs` を添える。

移行は、対象ヘルパーをすべて持つ [公差解析](../examples/tolerance-analysis/app.js)（`format`、`percent`、`numberField`、`showError`）を試行対象とし、問題がなければ残りへ広げる。対象は `format`/`percent`/`fmt`/`formatNumber`/`numberField`/`showError`/`$`/`byId` のいずれかを定義する20デモ（answer-detective、classroom-cooling、cloud-architecture、container-shipping、data-architecture、disaster-response、effort-estimation、experiment-design、fermi-estimation、global-batch-scheduling、group-testing、incident-recovery、mountain-search、performance-slo、polymer-yield、quality-decomposition、test-optimization、tolerance-analysis、waste-collection、workload-analysis）。デモ側では、共通部品の関数をこれまでと同じ名前で受けて（例：`const { format, percent } = globalThis.KakudoFormat;`）呼び出し側を変えず、桁数・単位・文言は引数で渡す。表示文字列が現行と異なるデモは、その差異を引数で吸収できない限り移行しない。

**受け入れ** 試行対象と移行した各デモで、`node --test examples/<demo>/*.test.cjs` とブラウザテストの該当ケースが通り、代表画面の数値・パーセント・エラー文が移行前と一致する。共通部品の単体テストで、欠測（`NaN`、無限大）、負数、整数条件、範囲外の入力に対する文言を確認する。

## 2. 表・カード生成の共通化

**実装** `examples/shared/table.js`（公開名 `KakudoTable`）を新設し、見出し行とセルを持つ表の生成、カード（見出しと本文）の生成、`.table-scroll` のスクロール領域への収納を公開する。列の定義、セルの整形方法、並び替えや強調の条件はデモ側に残す。対象は表またはカードを動的に生成する18デモ（classroom-cooling、cloud-architecture、crowd-flow、data-architecture、disaster-response、effort-estimation、experiment-design、fermi-estimation、group-testing、mountain-search、performance-slo、polymer-yield、production-line、quality-decomposition、semantic-integration、test-optimization、tolerance-analysis、workload-analysis）。試行対象は表とカードの両方を持つ [公差解析](../examples/tolerance-analysis/app.js) とし、段階1の移行が済んだ後に行う。

**受け入れ** 移行したデモで、生成される表の見出し・セル文字列・カードの見出しが移行前と一致し、空データ時の表示（該当なし、目標を満たす案なし等）が変わらない。ブラウザテストの表に関する検証が通る。

## 3. グラフ下準備の共通化

**実装** `examples/shared/chart.js`（公開名 `KakudoChart`）を新設し、CanvasのDPR対応の拡縮と消去、描画領域と余白の計算、軸線・目盛・目盛ラベルの描画を公開する。系列の描画、凡例、色の割り当てはデモ側に残し、色とフォントは引数で現行値を渡す。まず `charts.js` のある8デモ（classroom-cooling、crowd-flow、effort-estimation、experiment-design、global-batch-scheduling、group-testing、polymer-yield、quality-decomposition）を対象とし、試行対象はDPR対応の `setupCanvas` を持つ [人流デモのグラフ](../examples/crowd-flow/charts.js) とする。次に `charts.js` がなくCanvasを直接使う10デモ（cloud-architecture、container-shipping、incident-recovery、mountain-search、performance-slo、production-line、test-optimization、tolerance-analysis、waste-collection、workload-analysis）へ広げるかどうかを、デモごとに描画構造を見て判断する。

**受け入れ** 移行したデモで、Canvasの実寸と描画寸法、目盛の値とラベルが移行前と一致する。ブラウザテストで対象デモを開き、グラフを含む画面がエラーなく表示される。色は引数経由で現行値が使われ、変わっていない。

## 4. CSS部品の集約と色トークンの統一

**実装** [共通レイアウト](../examples/shared/demo-layout.css) へ、次の順で定義を移す。(1) 値が一致する同名クラスの定義を移し、デモ側の重複定義を消す。対象は `.table-scroll`（9デモ）、`.card`（7デモ）、`.panel`（16デモ）、`.primary`（17デモ）、`.workspace`（11デモ）、`.controls`（6デモ）、`.error`（6デモ）など、段階0の棚卸しで一致が確認できたもの。(2) 値が違う定義はデモ側に残し、共通側へ寄せない。(3) 色変数は、`--accent`、`--green`、`--plant` などデモごとに異なる名前を、各デモの `:root` で `--accent: var(--demo-accent);` のように既存トークンへのエイリアスへ置き換えてから参照側を置き換え、最終値を変えない。読み込み順（`demo-layout.css` の後に `styles.css`）は変更しない。

**受け入れ** 移行したクラスについて、ブラウザで取得した計算値（色、余白、境界、角丸）が移行前と一致する。デモ側の `styles.css` から移行済みクラスの重複定義が消え、残った定義はデモ固有の差分だけになる。ブラウザテストのレイアウトと操作の検証が通る。

## 5. 台帳生成の共通化

**実装** 台帳の読み込み、推定値の展開、JSON化、生成物への埋め込み、`--check` を持つ共通の生成処理を `examples/shared/sync_ledger.py` として新設する。各デモの `sync_ledger.py` は、入力（`ledger.yaml`）、出力（`ledger-data.js` 等）、公開名、整形モード（推定値の展開あり／entriesのみ）を指定する薄い呼び出しに置き換え、CIが回す `examples/*/sync_ledger.py --check` という呼び出し形式は変えない。対象は13デモ（crowd-flow、data-architecture、disaster-response、effort-estimation、experiment-design、global-batch-scheduling、group-testing、incident-recovery、mountain-search、polymer-yield、quality-decomposition、semantic-integration、waste-collection）。実測では12デモが推定値の展開ありで data-architecture だけが entries のみ、生成物の公開名はデモごとに異なる（`crowdLedgerData`、`DataArchLedger`、`effortLedger` など）。公開名は既存デモでは変更せず、生成物がバイト単位で一致する移行だけを行う。生成物の公開名を `KakudoLedger` に統一するのは新規デモからとし、既存デモの改名は本計画の対象外とする。[ごみ収集デモ](../examples/waste-collection/sync_ledger.py) は出力が `ledger-settings.js` で形式が異なるため、共通処理の対象にできるか最初に確認し、できなければ対象外として理由を記録する。

**受け入れ** 移行した全デモで、生成前後で生成物のハッシュが一致する。`for check in examples/*/sync_ledger.py; do uv run --locked python "$check" --check; done` が通り、[台帳テスト](../tests/test_demo_ledgers.py) を含む `uv run --locked pytest` が通る。

## 6. 統計ヘルパーの条件付き統合

**実装** [確率ユーティリティ](../examples/shared/probability.js) に、正規分布まわりのヘルパー（乱数から正規分布を作る処理、誤差関数、正規分布の累積分布）を追加するかどうかを、値の一致を確認して決める。対象候補は `mulberry32`／正規分布／`erf`／`normalCdf` を持つ [クラウド構成](../examples/cloud-architecture/engine.js) と [公差解析](../examples/tolerance-analysis/engine.js)、`mulberry32` を持つ crowd-flow、data-architecture、experiment-design、`mean` のみを持つ fermi-estimation、group-testing、performance-slo、polymer-yield、production-line、workload-analysis。移行の条件は、固定シードに対する乱数列と、分布関数の代表値が移行前と一致することとする。一致しない場合は、そのデモの実装を残し、一致しなかった理由（種の扱いの違い等）をそのデモのテストか台帳に記録する。既存の `randomGenerator` の名前と意味は変えない。

**受け入れ** 移行したデモでは、固定シードの乱数列と画面の代表数値が移行前と一致し、そのデモの `*.test.cjs` とブラウザテストが通る。移行しなかったデモは、対象外の一覧と理由が段階7の記録に残る。

## 7. 規格の確定と新規デモ用チェックリスト

**実装** [提案書](component-commonization-proposal.md) の規格表を、移行で確定した内容（共通部品の名前、公開名、引数の渡し方）に合わせて更新する。新規デモ用に、骨格（ヘッダー、`calculation-help`、`data-demo` 付きナビゲーション）、共通部品の読み込み順、台帳生成の指定方法、テストの置き場をまとめたチェックリストを用意する。個別の `serve.cjs`（answer-detective、fermi-estimation）は既に [静的配信](../examples/shared/serve-demo.cjs) の `createDemoFiles` を使っており、残りはデモ固有の経路処理であるため、本計画では共通化の対象にしない。未移行として残った部品とデモは、理由とともに一覧化する。

**受け入れ** チェックリストだけを見て、新規デモの骨格（空の画面、共通部品の読み込み、台帳生成、プレースホルダのテスト）が作れる。未移行の一覧が提案書または本計画書の追記として残り、理由が付いている。

## 実施状況（2026年12月7日）

段階0〜7を実施した。結果は次の通り。

- 段階1: `examples/shared/format.js`（`KakudoFormat`）を新設し、公差解析を試行対象として、answer-detective、classroom-cooling、waste-collection、disaster-response、fermi-estimation、container-shipping、group-testing、global-batch-scheduling、incident-recovery、quality-decomposition、mountain-search、hyperloglog、effort-estimation（表の土台として）へ広げた。
- 段階2: `examples/shared/table.js`（`KakudoTable`）を新設し、公差解析のカードと表、global-batch-scheduling、incident-recovery、effort-estimation のDOM表を移行した。
- 段階3: `examples/shared/chart.js`（`KakudoChart`）を新設し、crowd-flow、group-testing、experiment-design の下準備を移行した。
- 段階4: 値が完全に一致した `.muted` と `.secondary:hover` だけを `examples/shared/demo-components.css` へ移した（answer-detective、disaster-response、quality-decomposition、container-shipping、fermi-estimation）。同名でも値が違うクラスと、`--demo-accent` の最終値が変わる色変数のエイリアス化は、デザインを変えるため実施しなかった。
- 段階5: `examples/shared/ledger_sync.py` にCLIと生成ラッパーを共通化し、12デモの `sync_ledger.py` を薄い呼び出しにした。生成物のハッシュは移行前と一致する。waste-collection はエラー処理が異なるため `main` を残した。各デモの推定値の抽出処理はデモ固有のため残した。
- 段階6: `examples/shared/probability.js` に `erf`、`normalCdf`、`makeNormal` を追加し、公差解析エンジンを移行した。固定入力に対する出力JSONが移行前とバイト単位で一致することを確認した。`mulberry32` は種の扱いがデモごとに違うため移行しなかった。cloud-architecture のエンジンは、同デモの `index.html` に未コミットの変更があるため触らなかった。
- 未移行（理由つき）: cloud-architecture、data-architecture、performance-slo、test-optimization、workload-analysis は未コミットの変更が対象ファイルにあるため本回は触っていない。container-shipping の表、data-architecture の表、その他のグラフ描画は構造がデモ固有で、共通部品の対象外とした。新規デモは下記のチェックリストに従う。

### 新規デモ用チェックリスト

1. `examples/<demo>/` に `index.html`、`app.js`、`styles.css` を置き、計算はDOMに触れない `engine.js` に分ける。
2. `<head>` で `../shared/demo-layout.css`、`../shared/demo-components.css`、自デモの `styles.css` の順に読み、スクリプトは `../shared/demo-navigation.js`、`../shared/calculation-help.js`、必要に応じて `../shared/dom.js`、`../shared/format.js`、`../shared/table.js`、`../shared/chart.js`、`../shared/api.js`、`../shared/probability.js`、`../shared/csv.js` を自デモのスクリプトより前に `defer` で読む。
3. DOM操作・タブ(`bindTabs`)・ファイル選択(`bindFilePicker`)・保存(`download`/`downloadJson`)・再生(`createPlayback`)は `KakudoDom`、整形・要素取得・入力検証・`aria-invalid`管理・エラー表示は `KakudoFormat`、表・カード・KPI帯(`renderMetrics`)は `KakudoTable`、Canvas準備(`prepareCanvas`)・目盛(`niceDomain`/`ticksForRange`)・軸描画(`drawAxes`)・リサイズ監視(`observeResize`)は `KakudoChart`、ローカルJSON API通信は `KakudoApi`、確率・分布は `KakudoProbability` を使い、デモ内に同等の部品を新設しない。公開は `module.exports` と `globalThis.Kakudo*` の二重形式にする。
4. 台帳がある場合は `ledger.yaml` を置き、`sync_ledger.py` から `examples/shared/ledger_sync.py` の `run_cli` を呼び、公開名は `KakudoLedger` とする。生成後に `--check` が通ることを確認する。
5. テストはデモ内に `*.test.cjs`、共有部品には `examples/shared/<名前>.test.cjs` を置き、`node --test examples/*/*.test.cjs`、台帳の `--check`、`uv run --locked pytest tests/test_demo_compliance.py` で確認する。

## 追加調査とその実施（2026年12月7日）

実施後に残存重複を再計測した結果、まだ統一が効く候補があったため、続けて実施した。

- CSSは土台＋差分方式へ進め、`.panel`、`.card`、`.table-scroll`、`.primary` の共通プロパティを [demo-components.css](../examples/shared/demo-components.css) へ移し、15デモの `styles.css` からは該当プロパティだけを外した。
- 要素生成は `examples/shared/dom.js`（`KakudoDom`）を新設し、disaster-response、effort-estimation、global-batch-scheduling、incident-recovery、container-shipping、answer-detective、waste-collection、fermi-estimation の `element`/`node` をラッパーにした。選択肢設定は incident-recovery、保存処理は disaster-response、experiment-design、global-batch-scheduling、CSV出力は experiment-design の測定モジュール、再生は mountain-search を移行した。
- グラフは [chart.js](../examples/shared/chart.js) に目盛計算（`niceDomain`、`ticksForRange`）、ResizeObserverによる再描画、寸法指定の `fitCanvas` を追加し、polymer-yield、global-batch-scheduling、quality-decomposition、classroom-cooling を移行した。
- 台帳は [ledger_sync.py](../examples/shared/ledger_sync.py) に推定値構築（`build_estimates`、`estimate_ranges`、`notes`、`entry_summaries`）を追加し、10デモの推定値構築を共通化した。生成物のハッシュは移行前と一致する。quality-decomposition と waste-collection は構築方法が異なるため残した。
- 統計は [probability.js](../examples/shared/probability.js) に `sum`、`mean`、`median`、`clamp` を追加し、fermi-estimation、experiment-design、global-batch-scheduling を移行した。入力は要素から読む `fieldNumber` を [format.js](../examples/shared/format.js) に追加した（新規デモ向け）。
- 残したもの: タブ切り替えと凡例は、デモごとの処理との結び付きが強く、共通部品だけでは置き換えにならないため、部品を新設せず見送った。incident-recovery の保存はリンクを本文へ追加する方式で方式が違うため残した。quality-decomposition の要素生成は子要素の追加方式が違うため残した。

以下は追加調査時点の記録である。

### 効果が大きい候補

- **CSSの土台＋差分方式**: 前回は値が完全に一致したルールだけを移したが、`.panel` は border・border-radius・background が10〜11デモで共通し、違うのは主に padding である。`.card`、`.table-scroll`、`.primary` も土台のプロパティは共通率が高い。[demo-components.css](../examples/shared/demo-components.css) に土台を置き、デモ側に差分だけを残す方式なら、計算値を変えずに前回より広く統一できる。
- **要素生成ヘルパー**: `element`/`node` という要素生成が11デモにある。引数の順序が3流派（タグ・内容・クラス／タグ・クラス・内容／タグ・属性・子要素）に分かれているため、新規格 `KakudoDom` を作り、既存の呼び出しは薄いラッパーで受ける。
- **保存（ダウンロード）処理**: BlobとURL生成による保存が13デモ・32件にあり、実装差はURLの解放タイミング（0ミリ秒／1000ミリ秒）程度である。`KakudoFormat` への保存関数の追加で吸収できる。
- **グラフの目盛と軸**: グラフの文字描画が15デモ・108件、凡例が10デモにある。樹脂歩留まりの `setupCanvas` は [chart.js](../examples/shared/chart.js) とほぼ同一であり、目盛刻みの選定（1・2・2.5・5・10）も品質KPIと教室冷却で同型である。`KakudoChart` に目盛計算、軸、凡例、ResizeObserverによる再描画を追加する。
- **台帳の推定値構築（Python）**: 各 `sync_ledger.py` に残した推定値の構築は、`replacement_index` と `estimate_limits` を使う同型の処理が12デモにある。[ledger_sync.py](../examples/shared/ledger_sync.py) に推定値の辞書構築を追加すれば、各デモはさらに薄くなる。

### 中程度の候補

- **CSV出力**: [csv.js](../examples/shared/csv.js) は読み取りのみで、出力の組み立てが13デモにある。引用符の規則を確認した上で、出力関数を追加する。
- **選択肢の生成**: selectへの選択肢設定が9デモ・31件にあり、現在の値を保持する形が incident-recovery にある。これを標準形とする。
- **入力フィールドの読み取り**: `valueAsNumber` が13デモ・50件にある。要素から読む検証付きの読み取りを `KakudoFormat` に追加し、`numberField` のID前提を外す。
- **再生制御とタブ**: 再生タイマーが5デモ、タブ切り替えが7デモにある。状態管理はデモ固有だが、再生・停止の土台と `aria-selected` の付け替えは共通化できる。
- **統計の基本量**: 平均・合計・中央値が各所にある。空配列の扱いなどの意味が一致するものだけを `KakudoProbability` 側へ寄せる。

### 統一しない方がよいもの

同名でも中身がドメイン固有の `render`、`evaluate`、`simulate`、各デモの `benchmark.cjs`／`run.cjs`、経路処理が中心の `routes.cjs` は、名前だけの統一になるため対象外とする。HTML骨格は24ファイルに同型のヘッダーがあるが、生成や注入に変えると初期表示が変わるため、現行のチェックリスト方式を維持する。

## 対象外とリスク

- 計算エンジン本体、3D表示、地図、再生制御は対象外とする。これらを統一すると計算結果と見た目の両方が変わるためである。
- 最大のリスクは、統計ヘルパーの置き換えで乱数列が変わり、画面の数値とテストの期待値がずれることである。段階6の条件付き統合とし、証明できないデモを移行しないことで防ぐ。
- CSSの集約では、同じクラス名でもデモによって値が違う場合がある。段階0の棚卸しで一致した定義だけを移し、違う定義を共通側へ寄せないことで防ぐ。
- 共通部品の読み込み忘れや公開名の衝突は、移行したデモを1件ずつテストすることで早期に見つける。全デモを一度に切り替える変更は行わない。
- 各段階の差分はデモ単位で分け、問題があればそのデモだけを未移行に戻せるようにする。

## 第2フェーズ実施状況（2026年12月7日）

第1フェーズ後に残っていた未移行デモ・重複CSS・共有APIの分裂・UIパターンの重複を解消するため、Phase A〜D を実施した。

- **Phase A（共有API整理・テスト拡充・自動コンプライアンス検査）**:
  - `examples/shared/dom.js`（`KakudoDom`）にアクセシブルなタブ切替 `bindTabs` とレース防止付きファイル読込 `bindFilePicker` を追加。
  - `examples/shared/format.js`（`KakudoFormat`）の `validateNumber`/`fieldNumber` に `min`/`max` 範囲検証と `markInvalid`（`aria-invalid` 自動付与）および `clearInvalid` を追加。
  - `examples/shared/table.js`（`KakudoTable`）の内部 `element` を `KakudoDom.el` 連携に統一し、KPIサマリー帯用の `renderMetrics` を追加。
  - `examples/shared/chart.js`（`KakudoChart`）に統一Canvas準備 `prepareCanvas` と軸・目盛描画 `drawAxes` を追加（既存の `setupCanvas`/`surface`/`fitCanvas` は互換維持）。
  - `examples/shared/api.js`（`KakudoApi`：`requestJson`/`postJson`）を新設し、`examples/shared/project-records.js` に `KakudoProjectRecords` 公開名・Node用 `module.exports`・`KakudoApi` 連携を追加（`ProjectRecords` は互換維持）。
  - 単体テストを拡充（`api.test.cjs`, `demo-navigation.test.cjs`, `project-records.test.cjs` を新設し、`dom.test.cjs`, `format.test.cjs`, `table.test.cjs`, `chart.test.cjs` を拡充）。Python側にも `tests/test_ledger_sync.py` と静的規格検査 `tests/test_demo_compliance.py` を新設。
- **Phase B（CSS基盤拡充と重複削除）**:
  - `examples/shared/demo-layout.css` にセマンティック状態トークン（`--demo-accent-dark`, `--demo-danger*`, `--demo-warn*`, `--demo-ok*`）を追加。
  - `examples/shared/demo-components.css` を `@layer kakudo-base, kakudo-components` 構成に拡充し、リセット・`.numeric`・`.kakudo-kpi-strip`・`.kakudo-badge`・`.kakudo-alert` を追加。
  - 未読込だったクリーン8デモ（`cloud-architecture`, `data-architecture`, `performance-slo`, `workload-analysis`, `production-line`, `effort-estimation`, `hyperloglog`, `waste-collection`）の `index.html` に `demo-components.css` を追加し、クリーン21デモの `styles.css` から完全一致の単独リセット定義（計30行）を削除。
- **Phase C（未移行クリーンデモ回収＆取りこぼし統一）**:
  - 未移行だったクリーン6デモ（`cloud-architecture`, `data-architecture`, `performance-slo`, `workload-analysis`, `production-line`, `semantic-integration`）を `KakudoFormat` / `KakudoDom` / `KakudoTable` / `KakudoChart` / `KakudoProbability` へ移行（`cloud-architecture/engine.js` の `mulberry32` は種0処理差異のため残し、`workload-analysis/app.js` の `request()` はストリーム応答利用のため維持）。
  - 既存クリーンデモの取りこぼしを回収：`download`/`downloadJson`（`fermi-estimation`, `polymer-yield`, `container-shipping`, `effort-estimation`）、`observeResize`（`classroom-cooling`, `container-shipping`, `global-batch-scheduling`, `incident-recovery`, `mountain-search`, `waste-collection`）、`numberFormat`/`locale`（`hyperloglog`, `waste-collection`, `effort-estimation`, `group-testing`, `quality-decomposition`, `global-batch-scheduling`）。
- **Phase D（UIコンポーネントの水平展開）**:
  - `KakudoDom.bindTabs` を `container-shipping`, `crowd-flow`, `effort-estimation`, `polymer-yield`, `waste-collection` へ展開。
  - `KakudoDom.bindFilePicker` を `classroom-cooling`, `experiment-design`, `polymer-yield`, `container-shipping`, `effort-estimation` へ展開。
- **対象外（未コミット作業中デモ）**:
  - 作業ツリーに未コミットの変更が含まれていた7デモ（`constraint-repair`, `factory-staffing`, `information-value-optimization`, `test-optimization`, `transaction-reconciliation`, `warehouse-picking` など）は衝突回避のため今回編集対象外とした。

