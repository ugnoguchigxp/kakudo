# Kakudo

[English](README.en.md)

Kakudo は、案を比べて決めるときの前提を記録し、どの前提が変われば判断が変わるかを計算で示す道具です。

見積もりや案の比較は、数字が変わると結論も変わります。Kakudo は、判断に使った事実・見積もり・未確認の質問を残し、その前提のもとで最もよい案（最適解）を探します。そのうえで「この見積もりが何時間を超えると、別の案のほうがよくなる」といった境目を出し、実際に測った値に置き換えたときに、見直すべき判断を一覧にします。

> 付属のデモは、限られた条件で計算を試す例です。実際の課題に使うには、必要な条件やデータをそろえ、用途に合う推論モデル（データから結果を求める仕組み）を自分で作り、設定や数値を調整する必要があります。Kakudo は、条件を足して計算し直し、結果を実績などと照らし合わせる作業を支えます。

[Kakudo がすること](#kakudo-がすること) · [注文と出荷の例を試す](#注文と出荷の例を試す) · [手元のデータで使う](#手元のデータで使う) · [含まれるもの](#含まれるもの) · [デモを開く](#デモを開く)

## 利用者別の入口

| 利用者 | 最初にできること |
| --- | --- |
| エンジニア・アナリスト | 3案を比べ、採用条件と順番が変わる境目を確認する。[注文と出荷の例](#注文と出荷の例を試す) |
| 業務責任者・プロジェクト責任者 | 比較結果を読み、誰に何を確認して、いつ案を見直すかを決める。[比較レポート例](docs/decision-example.md) |
| 自分のツールに組み込む開発者 | Python で比較と再評価を実行し、JavaScript や TypeScript からもデモの計算を使う。[Kakudo SDK](docs/sdk.md) |

## Kakudo がすること

共通の仕組みは次の 3 段階です。分野別のツールやデモも、この流れの上に作っています。

| 段階 | すること | 使うもの |
| --- | --- | --- |
| 1. 前提を書く | 事実、見積もり（少なめ・標準・多め）、未確認の質問、判断を「仮定台帳」というファイルに残します。 | `kakudo init`、`kakudo ledger validate` |
| 2. 案を比べる | 条件に合う案を OR-Tools で探し、条件を守れているかを Z3 で確かめます。見積もりの幅で順位を出し、順位が入れ替わる境目の値を求めます。条件が両立しないときは、ぶつかっている条件と費用の少ない変更案を示します。 | `kakudo design --compare`、`kakudo constraint-repair` |
| 3. 判断を見直す | 見積もりを実際に測った値に置き換えると、その前提に頼っていた判断を一覧にします。 | `kakudo ledger record-measurement`、`kakudo ledger reassess` |

<a name="受注出荷の通し例"></a>

## 注文と出荷の例を試す

注文データの配送先が空欄でも、出荷には住所が要ります。付属のサンプルでは、注文担当と出荷窓口のどちらでも、その注文の配送先を確認できます。取引先の登録住所も含めて、出荷に渡す住所を 3 通りで比べます。

Python 3.11 以上と `uv` を用意し、`README.md` があるフォルダーで上から順に実行します。1 行目で必要なプログラムをそろえ、2 行目で比較レポートを表示します。 [uv の入れ方](https://docs.astral.sh/uv/)

```sh
uv sync --locked
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

レポートの「推定の幅で比べる」の表で、まず「標準」の列を見ます。時間には、住所や取引先 ID を渡せるようにする作業も含まれます。

| どの住所を使うか | 標準の見積もり | 採用の判定 |
| --- | ---: | --- |
| 注文担当が確認した住所 | 6 時間 | 1 位 |
| 出荷窓口が確認した住所 | 8 時間 | 2 位 |
| 取引先の登録住所 | 10 時間 | 試作まで。確認とやり直しにかかる見込みも含む |

登録住所がギフトの送り先と同じとは限りません。「確認してほしいこと」には、登録住所を使ってよい注文の条件を、出荷業務責任者に聞くように出ます。

「次に測る項目」を見ると、どの見積もりが順位を変えるかが分かります。ほかの見積もりを標準のままにして、注文担当が確認した住所を取り込む作業が **7 時間**になると、両案は合計 8 時間で並びます。これを超えると、出荷窓口の案のほうが短く済みます。 [比較に使うファイル](examples/order-shipping/comparison.json) · [条件を変えて試す](docs/guide.md#ケースを切り替える)

<a name="新しい接続設計を始める"></a>
<a name="インターフェースの取り込みと求解"></a>

## 手元のデータで使う

送る側と受け取る側の仕様ファイルがあれば、`kakudo init` で設定のひな形を作れます。どの項目を渡すかと、その根拠を記録してから、`kakudo design` で大事な項目が欠けないかを確かめます。 [ひな形を作って候補を一つ試す](docs/guide.md#新しい接続設計を始める) · [読み込める仕様](docs/guide.md#読み込める仕様)

- **決まりを全部守れるか調べる。** 5 分で 10,000 件を送りたいのに、今の上限では 5,000 件しか送れないとき、ぶつかっている条件と、費用の少ない変更案を確かめられます。 [両立しない条件を調べる](docs/guide.md#両立しない条件を見つける)
- **数字が変わったら判断を見直す。** 事実、見積もり、未確認の質問、判断を「仮定台帳」というファイルに残します。見積もりを実際に測った値に変えると、どの判断に影響するかを調べられます。 [仮定台帳の使い方](docs/guide.md#仮定台帳)
- **レポートを共有する。** サンプルの値を省いた JSON を作れます。手元で変換結果を調べるときは、値まで入った JSON を使えます。 [保存と共有の手順](docs/guide.md#共有用-json-を出す)

## 含まれるもの

Kakudo には、どの分野でも使う共通の仕組みと、それを分野ごとの課題に当てはめたツールやデモがあります。

### コマンド

| 分類 | コマンド | 用途 |
| --- | --- | --- |
| 判断の記録と比較（共通） | `init`、`ledger`、`design`、`constraint-repair`、`benefit` | 前提を台帳に書き、案と追加費用を比べ、両立しない条件を直す |
| 分野別のツール | `test-optimization`、`project-value`、`poc`、`reconcile`、`manufacturing-logistics` | テスト計画、プロジェクト評価、PoC の記録の検索、生産実績の照合、工場間輸送の計画 |
| 共有の記録 | `projects` | デモやツールが調べたプロジェクトの記録を一覧・整理する |
| デモと外部連携 | `doctor`、`serve`、`mcp` | 実行環境を確かめる。ブラウザでデモを使う。AI エージェントから MCP で呼び出す |

`uv run --locked kakudo --help` で一覧を、`uv run --locked kakudo <コマンド> --help` で各コマンドの使い方を表示します。

<a name="開発スイート"></a>
<a name="生産工程スイート"></a>

### デモの分類

33 件のデモを、どの分野の判断かで 4 つに分けています。各デモの内容は [デモ一覧](docs/demos.md) にまとめました。

| 分類 | 件数 | 扱う判断 |
| --- | ---: | --- |
| [ソフトウェア開発](docs/demos.md#ソフトウェア開発) | 11 | 見積もり、設計、テスト、運用の判断を、前提と根拠を残して比べます。 |
| [製造・物流](docs/demos.md#製造物流) | 12 | 工程、品質、在庫、輸送、人員の計画を、納期・費用・品質で比べます。 |
| [公共・暮らし](docs/demos.md#公共暮らし) | 5 | 収集、冷房、捜索、救急、人の流れなど、地域や施設の計画を、時間・電力・安全で比べます。 |
| [データ分析と推定の手法](docs/demos.md#データ分析と推定の手法) | 5 | 表データの学習、文章の分類、フェルミ推定など、分野を問わず使う推定の手法を単独で試します。 |

| ごみ収集 | 教室の冷房 |
| --- | --- |
| ![ごみ収集車の道順を3往復に色分けした地図](examples/demo-previews/waste-collection.webp) | ![教室の室温と冷房の電力を時刻ごとに比べたグラフ](examples/demo-previews/classroom-cooling.webp) |
| 丘や池の位置、ごみの量を変え、車がどこを何回回るかを見ます。 [ごみ収集の操作](docs/guide.md#ごみ収集ルートのデモ) | 授業前から冷やすと、午後に必要な電力と、一日で使う電力量がどう変わるかを見ます。 [教室の冷房の操作](examples/classroom-cooling/README.md) |

<a name="ブラウザデモ"></a>
<a name="デモ一覧を開く"></a>

## デモを開く

ごみ収集のように画面だけで動くデモは、`examples/waste-collection/index.html` のようにブラウザで直接開けます。全デモの一覧と、計算や AI 連携を使うデモは、手元でデモ用のサーバーを起動して開きます。

Python 3.11 以上と `uv` を用意します。`README.md` があるフォルダーでターミナル（コマンドを入力する画面）を開き、次を実行してください。初回はデモに必要なプログラムの準備に時間がかかることがあります。 [uv の入れ方](https://docs.astral.sh/uv/)

```sh
uv run --locked --extra prediction --extra mcp kakudo doctor
uv run --locked --extra prediction --extra mcp dev
```

最初の行で準備状況を確かめ、次の行でデモを起動します。AI 評価を試す場合は Codex CLI と認証を準備します。問い合わせ分類は文字列のみの方式から試せます。[プロジェクト価値評価](examples/project-value/README.md) · [Ruri の準備](examples/inquiry-classification/README.md)

ターミナルに表示されたアドレスをブラウザで開くと、33 件のデモを分類ごとに選べます。プロジェクト価値評価、負荷の見積もり、テスト計画、TabuLens の表データ分析、EC 問い合わせの分類比較、フェルミ推定はここから開きます。工場間輸送の再計算、魔法瓶の魔人の検索、AI に相談する機能も使えます。

## 構成と使っている技術

`src/kakudo/` に Python の計算処理とコマンド、`examples/` にブラウザの画面とサンプルのデータがあります。

| 使うところ | 技術と役割 |
| --- | --- |
| コマンドとデモの起動 | `kakudo` は Python で動きます。`uv run dev` で起動する Node.js は、デモ一覧を配信し、ブラウザから計算や AI 連携の依頼を受け付けます。 |
| 案を探して確かめる | OR-Tools で条件に合う案を探し、Z3 で条件を満たしているかを確かめます。 |
| 項目の検索と冷房の計算 | PyTorch は、対応しそうな項目を探す追加機能（Sentence Transformers）と、教室の冷房を試算する処理（SciPy と併用）で使います。 |
| 図やグラフを描く | 項目の対応図は SVG で描きます。温度などのグラフにはブラウザの Canvas と、Kakudo 共通の描画コード `chart.js` を使います。コンテナの積み付けを立体で見せる部分は Three.js です。 |

[Python の依存関係](pyproject.toml) · [冷房の計算に使うライブラリ](examples/classroom-cooling/pyproject.toml) · [共通のグラフ描画コード](examples/shared/chart.js)

`src/kakudo/` のモジュールも、同じ分け方で並んでいます。

| 分類 | モジュール |
| --- | --- |
| 判断の記録と比較（共通） | `ledger`、`ledger_measurement`、`mapping`、`design*`、`comparison*`、`constraint_repair` |
| 共有の記録 | `project_store`、`project_files`、`project_cli` |
| ソフトウェア開発 | `effort`、`rfp`、`integration`、`test_optimization`、`project_value`、`poc` |
| 製造・物流 | `manufacturing_logistics`、`reconciliation`、`workflow_periodicity` |
| データ分析と推定の手法 | `tabular_prediction`、`tabulens`、`problem`（業務課題の根拠と試行の比較） |
| ほかのツールから使う | `mcp`、`demo_server` |

## 開発と連携

<a name="開発環境"></a>
<a name="初見の仕様で手作業と比べる"></a>

- [開発環境、テスト、配布の手順](docs/guide.md#開発環境)
- [Kakudo を使った確認と、手作業での確認を比べる手順](docs/guide.md#初見の仕様で手作業と比べる)
- [Eumenes の会話からテスト計画や見積もりを頼む手順](docs/guide.md#eumenes-の会話から使う)
- [Codex と Kakudo MCP で業務課題を調べる](docs/guide.md#codex-から業務課題を調べる)
- [変更するときの確認とコミットの決まり](CONTRIBUTING.md)
- [実装計画と各計画の状態](spec/README.md)
- [変更履歴](CHANGELOG.md)

## ライセンス

Kakudo のコードと文書は MIT ライセンスで配布します。検証用のサンプル仕様 8 件とその正解データも同じライセンスです。 [MIT ライセンス](LICENSE) · [データのチェックサム](benchmarks/synthetic/SHA256SUMS)

- Three.js、HiGHS、js-yaml は MIT ライセンスです。著作権表示とライセンスの本文は、それぞれの同梱ファイルにあります。 [Three.js](examples/container-shipping/three-bundle.js) · [HiGHS](examples/disaster-response/highs-runtime.js) · [js-yaml](src/kakudo/js/vendor/js-yaml.js)
- フォークリフト、棚、パレットの3Dモデルは MIT ライセンスです。著作権表示とライセンスの本文は、同梱ファイルの先頭にあります。 [フォークリフト](examples/forklift-visibility/forklift-model.js) · [棚](examples/forklift-visibility/rack-model.js) · [パレット](examples/forklift-visibility/pallet-model.js)
- Natural Earth の地図データはパブリックドメインです。 [Natural Earth の利用条件](https://www.naturalearthdata.com/about/terms-of-use/)
- 工場間輸送デモの道路データは © OpenStreetMap contributors のデータをもとにしており、ODbL 1.0 で配布します。 [同梱の道路データ](examples/manufacturing-logistics-optimization/nationwide-roads.js) · [OpenStreetMap の著作権とライセンス](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)
