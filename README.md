# Kakudo

Kakudo は、数学と機械学習を使い、判断に役立つ案や見積もりを出すための実行基盤です。

条件を満たす案を比べ、費用や時間など、決めた基準で最もよい案（最適解）を探します。過去の記録から、これからかかる作業時間や必要な人数を見積もることもできます。条件や根拠を残しておけば、数字が変わったときに判断を見直せます。

> 付属のデモは、限られた条件で計算を試す例です。Kakudo は、精度を上げるために条件を足して計算し直し、結果を実績などと照らし合わせる作業を支えます。実際の課題に使うには、必要な条件やデータをそろえ、用途に合う推論モデル（データから結果を求める仕組み）を自分で作り、設定や数値を調整する必要があります。

[デモを選ぶ](#ブラウザデモ) · [注文と出荷の例を試す](#注文と出荷の例を試す) · [手元のデータで使う](#手元のデータで使う) · [構成と技術](#構成と使っている技術)

## ブラウザデモ

架空の町のごみ収集を試すには、手元の Kakudo にある `examples/waste-collection/index.html` をブラウザで開きます。「2便目」を選ぶと、収集車が 2 回目に回る道が強調されます。「ごみ量増加」に切り替えると、必要な往復が 3 回から 4 回に増えます。

| ごみ収集 | 教室の冷房 |
| --- | --- |
| ![ごみ収集車の道順を3往復に色分けした地図](examples/demo-previews/waste-collection.webp) | ![教室の室温と冷房の電力を時刻ごとに比べたグラフ](examples/demo-previews/classroom-cooling.webp) |
| 丘や池の位置、ごみの量を変え、車がどこを何回回るかを見ます。 [ごみ収集の操作](docs/guide.md#ごみ収集ルートのデモ) | 授業前から冷やすと、午後に必要な電力と、一日で使う電力量がどう変わるかを見ます。 [教室の冷房の操作](examples/classroom-cooling/README.md) |

### デモ一覧を開く

Python 3.11 以上と `uv` を用意します。`README.md` があるフォルダーでターミナル（コマンドを入力する画面）を開き、次を実行してください。初回はデモに必要なプログラムの準備に時間がかかることがあります。 [uv の入れ方](https://docs.astral.sh/uv/)

```sh
uv run dev
```

ターミナルに表示されたアドレスをブラウザで開くと、31 件のデモを選べます。プロジェクト価値評価、開発計画見積、負荷の見積もり、テスト計画、フェルミ推定はここから開きます。工場間輸送の再計算や、AI に相談する機能も使えます。

<a name="開発スイート"></a>

### ソフトウェア開発

| データの受け渡し | 調査計画 |
| --- | --- |
| ![注文側の項目と倉庫側の項目を結び、箱数を個数に直す設定を表示した画面](examples/demo-previews/semantic-integration.webp) | ![調査結果によって次の行動が分かれ、結果を記録できる画面](examples/demo-previews/information-value-optimization.webp) |
| 左の注文データから右の倉庫データへ線をたどると、どの項目に何を渡すかが分かります。 | 「調査結果を入力」で結果を選ぶと、試作に進むか、その場で案を決めるかが変わります。 |

| デモ | 何を変えるか | 何が分かるか |
| --- | --- | --- |
| [プロジェクト価値評価](examples/project-value/README.md) | 対象フォルダ、利用者、評価軸、比較元 | 現在の評点と根拠、前回との差、次に取り組む改善案 |
| [開発の作業時間](examples/effort-estimation/README.md) | 人数、担当、AI の使い方、回答待ちの日数 | 全員の作業時間と、完了日の見込み |
| [開発計画見積](examples/development-planning/README.md#専用画面で操作する) | 予約や調査の結果、試験の証拠 | 品質・納期・予算を満たす実行案と、受入に必要な記録 |
| [データの受け渡し](examples/semantic-integration/README.md) | 注文と出荷の項目の組み合わせ、単位の換え方 | 渡される値と、仕様を変えたときに直す箇所 |
| [調査計画](examples/information-value-optimization/README.md) | 聞き取りや試作の費用、日数、予想される答え | 今決める場合と、調べてから決める場合の費用の差 |
| [システムにかかる負荷](examples/workload-analysis/README.md) | 調べるコード、利用者数、データ量 | 必要な処理能力やメモリの見込み |
| [応答の速さ](examples/performance-slo/README.md) | アクセスの量と、応答時間の目標 | 100 件のうち約 95 件が何秒以内に応答するか。目標を守れるアクセスの量 |
| [データの置き場所](examples/data-architecture/README.md) | 保存する場所、更新を伝える方法 | 処理にかかる負荷と運用費用 |
| [クラウドの構成](examples/cloud-architecture/README.md) | 想定する負荷、AWS や Azure の機器構成 | 各構成が負荷をまかなえる割合と月額費用 |
| [テスト計画](examples/test-optimization/README.md) | コードの変更範囲、テストに使える時間 | 時間内に実行するテストと、確かめられる範囲 |
| [24 拠点の処理予定](examples/global-batch-scheduling/README.md) | 拠点ごとの処理開始時刻 | 混みやすい時間、完了予定、稼働費用 |
| [障害からの復旧](examples/incident-recovery/README.md) | 拠点から得られた記録、復旧の手順 | 次に調べること、停止時間、やり直す処理の件数 |

<a name="生産工程スイート"></a>

### 工場と物流

| 生産ライン | 工場の人員配置 |
| --- | --- |
| ![切断から検査までの5工程の稼働状況と、待っている品物の数を示す再生画面](examples/demo-previews/production-line.webp) | ![工場で必要な作業時間の見積もりと、4通りの人員配置の費用を示すグラフ](examples/demo-previews/factory-staffing.webp) |
| 「再生」で切断から検査までを追い、どの工程で品物が止まるかを見ます。 | 勤務記録から必要な作業時間を見積もり、予備人員の置き方などが異なる 4 案の費用を比べます。 |

| デモ | 何を変えるか | 何が分かるか |
| --- | --- | --- |
| [生産ライン](examples/production-line/README.md) | 材料を入れる順番と休憩の取り方 | 納期までに完成する数と、工程の途中で待つ数 |
| [工程の渋滞周期](examples/workflow-periodicity/README.md) | 模擬ログの乱数シード | 待ち件数が増える周期と、処理停止・一括投入の原因候補 |
| [倉庫での品出しと補充](examples/warehouse-picking/README.md) | 棚から取る順番、補充する場所と順番 | 締切までに処理できる注文の割合 |
| [不良率の変化](examples/quality-decomposition/README.md) | 比較する期間や製品のグループ | 製品ごとの不良率と、作る製品の割合が全体に与えた影響 |
| [部品の寸法と組み立て](examples/tolerance-analysis/README.md) | 許す寸法の差、部品の組み合わせ方 | 完成品の合格率と材料・加工の費用 |
| [不良品を見つける検査](examples/group-testing/README.md) | 個別に調べるか、まとめて調べるか | 検査回数、時間、費用、見逃しやすさ |
| [3D プリンターの設定](examples/experiment-design/README.md) | 実験の予算と、合格とする品質 | 予算内で品質を満たす設定が見つかるか |
| [樹脂の使い方](examples/polymer-yield/README.md) | 何をどの順で作るか、余った材料をどう使うか | 新しく使う樹脂の量と、製品にできる割合 |
| [コンテナ輸送](examples/container-shipping/README.md) | 工場から港への運び方と、コンテナの積み方 | 届け先に必要な品物が期限までに届くか |
| [工場間輸送と空箱の回収](examples/manufacturing-logistics-optimization/README.md) | 各便の時刻と、荷物を受け入れる時間帯 | 19 拠点で部品の配送と空箱の回収が間に合うか |
| [工場の人員配置](examples/factory-staffing/README.md) | 配置する人数、欠勤時の予備人員の使い方 | 作業の不足や残業がどう変わるか |

### 暮らしと身近な題材

| デモ | 何を変えるか | 何が分かるか |
| --- | --- | --- |
| [ごみ収集](docs/guide.md#ごみ収集ルートのデモ) | 地形、ごみの量、車に積める量 | 収集車が通る道と、必要な往復数 |
| [教室の冷房](examples/classroom-cooling/README.md) | 早めに冷やすか、電力の上限をいくつにするか | 授業中の室温、午後の最大電力、一日の電力量 |
| [山岳捜索](docs/guide.md#山岳捜索計画のデモ) | 人数、犬の有無、目撃情報 | どこを探すか、何分で見つけられそうか |
| [フェルミ推定](docs/guide.md#フェルミ推定のデモ) | 見積もりたい問いと、計算に使う仮定 | 統計をもとにしたおよその値と、その幅 |
| [魔法瓶の魔人](docs/guide.md#魔法瓶の魔人のデモ) | 質問への「はい」「いいえ」「わからない」 | 回答を重ねると、どの候補が残るか |
| [災害時の救急](examples/disaster-response/README.md) | 架空の訓練で、処置の順番やスタッフの配分 | 何人が処置を受け、何人が待つか |
| [閲覧数の見積もり](docs/guide.md#閲覧数の見積もりデモ) | 同じ ID で閲覧する回数 | 異なる ID の正確な数と見積もりの差 |
| [花火大会の帰り道](examples/crowd-flow/README.md) | 出口や帰り始める時間 | どこに人が集まり、会場が空くまでに何分かかるか |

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

## 構成と使っている技術

`src/kakudo/` に Python の計算処理とコマンド、`examples/` にブラウザの画面とサンプルのデータがあります。

| 使うところ | 技術と役割 |
| --- | --- |
| コマンドとデモの起動 | `kakudo` は Python で動きます。`uv run dev` で起動する Node.js は、デモ一覧を配信し、ブラウザから計算や AI 連携の依頼を受け付けます。 |
| 案を探して確かめる | OR-Tools で条件に合う案を探し、Z3 で条件を満たしているかを確かめます。 |
| 項目の検索と冷房の計算 | PyTorch は、対応しそうな項目を探す追加機能（Sentence Transformers）と、教室の冷房を試算する処理（SciPy と併用）で使います。 |
| 図やグラフを描く | 項目の対応図は SVG で描きます。温度などのグラフにはブラウザの Canvas と、Kakudo 共通の描画コード `chart.js` を使います。コンテナの積み付けを立体で見せる部分は Three.js です。 |

[Python の依存関係](pyproject.toml) · [冷房の計算に使うライブラリ](examples/classroom-cooling/pyproject.toml) · [共通のグラフ描画コード](examples/shared/chart.js)

## 開発と連携

<a name="開発環境"></a>
<a name="初見の仕様で手作業と比べる"></a>

- [開発環境、テスト、配布の手順](docs/guide.md#開発環境)
- [Kakudo を使った確認と、手作業での確認を比べる手順](docs/guide.md#初見の仕様で手作業と比べる)
- [Eumenes の会話からテスト計画や見積もりを頼む手順](docs/guide.md#eumenes-の会話から使う)
- [Codex と Kakudo MCP で業務課題を調べる](docs/guide.md#codex-から業務課題を調べる)

## ライセンス

Kakudo のコードと文書は MIT ライセンスで配布します。検証用のサンプル仕様 8 件とその正解データも同じライセンスです。 [MIT ライセンス](LICENSE) · [データのチェックサム](benchmarks/synthetic/SHA256SUMS)

- Three.js と HiGHS は MIT ライセンスです。著作権表示とライセンスの本文は、それぞれの同梱ファイルにあります。 [Three.js](examples/container-shipping/three-bundle.js) · [HiGHS](examples/disaster-response/highs-runtime.js)
- Natural Earth の地図データはパブリックドメインです。 [Natural Earth の利用条件](https://www.naturalearthdata.com/about/terms-of-use/)
- 工場間輸送デモの道路データは © OpenStreetMap contributors のデータをもとにしており、ODbL 1.0 で配布します。 [同梱の道路データ](examples/manufacturing-logistics-optimization/nationwide-roads.js) · [OpenStreetMap の著作権とライセンス](https://www.openstreetmap.org/copyright) · [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)
