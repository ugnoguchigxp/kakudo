# Kakudo

根拠をたどりながら、曖昧な業務課題を設計案にするプロジェクトです。システム間の項目マッピングを設計・比較する Python ライブラリと CLI、およびブラウザで動くシミュレーションデモを収録しています。

## 開発環境

Python 3.11 以上と [uv](https://docs.astral.sh/uv/) を使います。既定の Python は最低対応版の 3.11 です。

```sh
uv python install 3.11
uv sync --locked
uv run --locked pytest
uv run --locked kakudo --help
```

実案件の資料や対応表をローカル評価に使う場合は、利用許可を得て `local/` に置いてください。テストには合成データを使います。

CI は Python 3.11〜3.14 で既定のテストを実行します。Python 3.11 のジョブでは、Node.js 24 でデモを検証し、保存済みの候補検索・意味照合の評価と Python パッケージのビルドも実行します。配布前は `uv build` で `dist/` にソース配布と wheel を作り、配布する版のタグと GitHub Release を対応づけます。

## ごみ収集ルートのデモ

[デモの HTML](examples/waste-collection/index.html) をローカルのブラウザで開きます。インストールやサーバーの起動は不要です。架空の青葉町で、住宅地の集積スポットを回り、地図左下のごみ集積場に戻って荷下ろしします。地図で便を切り替えると、その便の走行経路と集積スポットを確認できます。「地図の地点」の一覧でも、集積スポットや集積場を選べます。

- **地形**では、丘の高さ、保全区域と池の半径、車両の最大勾配を変更できます。「丘を移動」「池を移動」を選んで地図上の新しい中心を指定できます。池や保全区域と建物が重なる世帯は対象外です。対象世帯の担当スポットに車両が行けない場合は、スポットにその理由を表示します。
- **収集量**は、集積スポットの担当世帯数 × 世帯あたりの日量 × 収集間隔で推定します。日ごとの増減を固定シードで 2,048 回試算し、予定の便だけでは運び切れず追加の荷下ろしが必要な日の割合を表示します。
- **車両・運行**では、積載上限、許容する追加往復リスク、計画できる往復回数、優先する指標を指定します。各便の標準積載量を車両の上限内に収め、必要に応じて同じスポットの荷量を世帯分で複数便に分けます。往復回数の上限では運べない場合は、標準量を運ぶのに必要な最少回数を表示します。容量内の候補が許容リスクを超える場合は、比較した中で最もリスクが低い案を参考表示します。

標準条件では集積スポット35か所・821世帯分を、積載上限1,000 kgの車両で3往復して運びます。「ごみ量増加」では4往復です。標準条件で往復回数の上限を2回にすると、標準量さえ運び切れないことを表示します。地形も推定値もデモ用の合成データです。[仮定台帳](examples/waste-collection/ledger.yaml)

道路の勾配は丘の標高モデルから求め、Dijkstra 法でスポット間の経路をつなぎます。近いスポットを順に回る案や、スポットを便に収めてから回る案を作り、動的計画法で積載に収まる位置に往復の区切りを入れます。多めのごみに備える積載の余裕も複数比較します。走行は幹線24 km/h、生活道路16 km/hと仮定し、上り1 mにつき1.5秒、集積スポットでの作業は立ち寄り1回35秒と1世帯分4秒、荷下ろしは1回4分とします。

```sh
node --test examples/waste-collection/*.test.cjs
uv run --locked kakudo ledger validate examples/waste-collection/ledger.yaml
uv run --locked python examples/waste-collection/sync_ledger.py --check
```

収集量と変動幅の初期値・範囲は、台帳の `E-001`〜`E-004` から生成します。推定の改訂や同じ単位の実測を台帳に記録したら、`sync_ledger.py` を `--check` なしで実行してからデモを開き直します。初回読み込み時と「標準」に戻したときに、生成後の値で試算します。

## 輸出コンテナ積付けのデモ

[デモの HTML](examples/container-shipping/index.html) をブラウザで開くと、10工場が生産する20品目をトラック・鉄道で名古屋港倉庫に集め、4仕向地へ輸出する計画を試算できます。国内便、入出庫、輸出コンテナへの積付けに加え、現地在庫・日次使用量と船便所要日数から不足日と補充の出港期限を求めます。[操作方法と試算の前提](examples/container-shipping/README.md)

## 教室の冷房のデモ

[デモの HTML](examples/classroom-cooling/index.html) では、通常運転と予冷を許可した最適化運転を、授業中の室温・最大電力・総消費電力量で比較できます。外気の最高気温、授業時間、午後の電力上限を切り替えられます。[PyTorchで任意条件を計算する方法](examples/classroom-cooling/README.md)

## 山岳捜索計画のデモ

[デモの HTML](examples/mountain-search/index.html) をブラウザで開きます。正解ピンを地図に置くか、そのまま再生して、発見まで捜索を見守れます。ピンを置かない試行では、初期分布から選んだ正解地点を発見まで隠します。ピンを置くと、同じ地点で16回の合成試行を行い、発見時刻の中央値と累積発見確率を表示します。

- 徒歩組は線を分担し、30分ごとに実際に探した位置と未発見・犬の報告を引き継ぎます。「草地が本命」では、担当の列を探し終えた組から、近くの未捜索区域に分かれます。移動のあとに新たに目視できる面積を比べ、累積の目視網羅率を時計の下に表示します。90分で未発見の場合は、全域をたどる捜索線の近くにいる組が、その線の途中から入ります。
- 捜索人員はハンドラーを含めて2人1組です。徒歩の目視半径は経路捜索で12座標単位、ローラー捜索で18座標単位です。犬班は徒歩組と独立して動き、半径115.2座標単位の帯を探査します。3分ごとに匂いを確かめ、続けて同じ方角か隣の方角に反応したらその方向を追います。普段は探査が少ない場所を選び、いずれの場合も直近の経路の再通過を避けます。地図の茶色い帯は犬が探査した範囲です。
- 「犬の反応で見直す」と「犬の到着が遅い」では、手がかりなしで始め、地図上のどの地点も同じ確率とします。最初の入口はあらかじめ決まっています。到着した犬の反応や反応なしを踏まえて推定位置を更新し、人が目視で確認します。
- 正解ピンを置いて「犬あり・なしの発見時間を比較」を開くと、同じ地点・総人数・乱数で発見までを比べられます。犬なしでは全組が徒歩です。同じ犬班で方角を伏せた場合の発見時刻も表示します。犬が0頭の設定では、比較するときだけ犬ありに1頭を想定します。
- 比較表は最初の60分の作戦を評価します。早期の発見も重視し、30分と60分を35対65で重み付けします。犬班が複数いる場合は報告の組み合わせを代表試算に分けて評価します。再生は発見まで続き、1倍・4倍・16倍で切り替えられます。

対象は地図内の一点に固定します。人が捜索した経路から、対象地点が目視の範囲に入っていた時間に応じて発見確率が上がります。地形や犬の方向の信頼度は合成値です。[仮定台帳](examples/mountain-search/ledger.yaml)

```sh
node --test examples/mountain-search/*.test.cjs
uv run --locked kakudo ledger validate examples/mountain-search/ledger.yaml
uv run --locked python examples/mountain-search/sync_ledger.py --check
```

台帳の数値を変えた場合は、`sync_ledger.py` を `--check` なしで実行してブラウザ用の値を更新します。

## フェルミ推定のデモ

問いを入力すると、Codex SDKのLunaが対象範囲、仮定、計算式を組み立てます。計算と検索の前に、対象の概数や定員などを答えの代用にしていないか、計画を別のLunaの呼び出しで検査します。たとえば地域の人数は、地域の人口と全国や比較地域の比率など、別々に確認できる値から推定します。

計画の検査後に、Lunaへ統計の項目名・地域・期間・単位を個別に渡して調べます。条件に合う出典付きの値を試算に反映します。主要な統計が見つからない場合は、その情報を使って別の基礎量から一度組み直します。統計を仮定で補った結果は「暫定試算」と表示します。調査した項目、検索語句、出典、仮定で試算した箇所を画面で確認できます。四則演算と単位の検査で中心値を求め、5,000回のモンテカルロ試算で推定の幅を表示します。仮定を変更して再計算でき、計画、式、調査結果はJSONで保存できます。

Node.js 22以上と、`gpt-6-luna` を利用できるCodexのログインが必要です。リポジトリのルートで起動して、[フェルミ推定](http://127.0.0.1:4178/)を開きます。[Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

```sh
npm ci --prefix examples/fermi-estimation
npm start --prefix examples/fermi-estimation
```

基礎統計の調査後、Lunaが式の入力と比較先を選びます。実績の検索には、対象を含まない比較先、統計項目、同じ対象年を渡します。出典を確認できた比較先が12件以上揃うと学習と検証を行います。FBIの2019年州別表を使う場合は、Lunaが出典を確認し、アプリが `curl` で原表を取得して各都市の人口と警察官数を読み取ります。初回の州で件数が足りない場合は、事前に選んだ予備の州も調べます。比率の分子と母数を取得した場合は、アプリが比率を計算します。推定対象の特徴量が未取得の場合も、比較先での検証誤差を確認できます。

比較先の約4分の1を検証用に取り分け、残りで距離加重k近傍法とランダムフォレストを比べます。選んだモデルが検証で基準の入力値と比較先の平均を上回り、対象の特徴量が学習範囲内なら、式に反映します。分子と母数を取得した場合は、学習用の比較先を合算した比率を基準とし、母数を掛けた総数の誤差も比べます。基準の比率が別に取得できなければ、推定対象の特徴量と比較先の実績が揃ったときに合算比率を使います。検証用に取り分けた比較先は合算から外します。「比較データ」と保存するJSONで、比較先ごとの値と出典、検索の記録、検証誤差を確認できます。

`npm test --prefix examples/fermi-estimation` で、式と単位、推定結果の再現性、計画から調査に渡す項目、比較データの検証を確認できます。

## 魔法瓶の魔人のデモ

[デモの HTML](examples/answer-detective/index.html) をブラウザで開きます。動物、実在の人物や物語の登場人物、身近な道具、名所からひとつ思い浮かべ、魔法瓶から現れた魔人の質問に「はい」「いいえ」「わからない」で答えます。内蔵候補は人物16件、動物・道具・名所は各12件です。

- 回答との一致に応じて候補の重みを更新し、候補を分けられる質問を優先します。「わからない」を選んだ質問は、候補の重みを保って先に進みます。画面で質問ごとの情報利得、候補の重み、回答履歴を確認できます。
- ローカル版では、分野などの手掛かりがそろうとCodex SDKの `gpt-6-luna` が出典付きの候補を検索します。検索中も質問に答えられ、届いた候補は最新の回答と照合します。候補ごとの一致・矛盾・未確認の件数と、実際に検索に使った回答を確認できます。
- 候補の重みは、読み込んだ候補の合計を1とした値です。候補の確認で「いいえ」を選ぶとその候補を外して推理を続けます。回答と検索で得た出典から一つに特定できたら、答え合わせに進みます。「はい」でクリアです。検索で得た候補と出典は、同じブラウザの次のプレイにも使えます。

Web検索つきで遊ぶ場合は、Node.js 24と `gpt-6-luna` を利用できるCodexログインを用意し、リポジトリのルートから起動します。[Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

```sh
npm ci --prefix examples/answer-detective
npm start --prefix examples/answer-detective
```

[ローカルのデモ](http://127.0.0.1:4179/) を開くと自動検索が有効になります。検索を中止した場合は「検索を再開」で続けられます。`npm ci --prefix examples/answer-detective` を済ませていれば、[フェルミ推定側のローカル版](http://127.0.0.1:4178/answer-detective/index.html)でも同じように遊べます。検証は `npm test --prefix examples/answer-detective` で実行できます。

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

対応範囲は、オブジェクトの直下のスカラー項目と、レコードを要素に持つ配列です。参照は同一文書内の JSON Pointer を扱います。外部 `$ref`、`oneOf` などの合成キーワードや、配列を介さない入れ子オブジェクトを使う仕様は、対象操作を絞って平坦化したスキーマを用意してください。`number` 型は固定小数点で扱える `multipleOf` が必要です。

`SpecPair.templates` に手入力したマッピング候補を `build_problem(spec, experiment)` で検査し、`solve(problem)` で選択します。候補の `ledger_id` に台帳の `M-` ID、根拠の `ledger_id` に台帳の根拠 ID を指定できます。型や単位などの検査に通った要確認候補を選ぶと、結果の `partial` が `true` になります。

求解結果には `status`、候補の `selection`、得点と検証結果の `proof` が含まれます。CP-SAT が選択し、Z3 が選択の実行可能性とより良い解の有無を検証します。CP-SAT の最適宣言に反する解、または CP-SAT が解を返さなかった場合の実行可能解を Z3 が見つけると、`SolverInconsistency` が発生します。

Interface Foundry から複製した合成 8 件と正解は [benchmarks/synthetic](benchmarks/synthetic) にあります。コピー元のファイルごとの SHA-256 は `SHA256SUMS` に記録しました。`discovery-diagnostics.json` は移植元で候補を生成した際の診断です。照合では元の候補生成と根拠の扱いを指定し、元の求解状態 `feasible` と検証結果 `UNSAT` の組を Kakudo の `optimal` に対応させています。

### 新しい接続設計を始める

2つのローカル JSON Schema がある場合は、`init` で入力・出力の根拠と必須出力の制約を記入した台帳と設計 JSON を作れます。出力先には新規ディレクトリを指定します。

```sh
uv run --locked kakudo init local/sample-design \
  --source examples/order-shipping/confirmed-addresses.schema.json \
  --target examples/order-shipping/shipment.schema.json
uv run --locked kakudo design local/sample-design/design.json
```

初回のレポートで必須項目と候補不足を確認できます。対応の意味を確認したら、台帳に根拠と `M-` の候補を記録し、設計 JSON の `candidates` と `cases.initial.candidates` に加えます。OpenAPI の操作を指定する場合は、下の受注・出荷例の `operation` を参照してください。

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

`samples` には仕様に沿った JSON 値を指定できます。小数は元の桁を保った固定小数点に正規化し、JSON レポート上は文字列で表します。サンプルの変換に失敗した案は採用を保留し、レポートにサンプル番号、項目位置、エラーを表示します。ある候補が必要とする前提候補がケースに含まれない場合は、その候補を選択できなくなります。

### 推定の幅で案を比べる

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
```

注文別配送先が空欄で、注文担当と出荷窓口のどちらにも確認済みの配送先がある合成受注を使います。得点で求めた最適解に加え、同じ出力を争う候補や意味が未確認の候補を一つずつ固定して解き直します。変換の実装工数、未確認事項の確認工数、手戻りの見込みは台帳を参照し、求解後に合計します。

ほかの見積もりを標準値に固定すると、注文担当側の変換工数 `E-007` が **7 時間**で両案の合計が 8 時間になります。7 時間未満では注文担当側 `M-004`、7 時間超では出荷窓口側 `M-005` が採用順位 1 位です。マスタ住所を使う `M-006` は部分案で、費用順だけを表示します。

レポートには、すべての見積もりを一斉に少なめ・標準・多めにした場合の順位と、一項目ずつ動かしたときの境目が出ます。`--format json` で内訳、根拠 ID、固定した候補の検証結果も確認できます。`E-007` を実測 8 時間の事実で置き換えた合成検証では、出荷窓口側が 8 時間、注文担当側が 9 時間になり、`kakudo ledger reassess` に判断 `D-004` が出ます。

### 合成例で設計とレビューの時間を測る

注文別配送先が空欄のケースを使います。通常手順では[入力仕様](examples/order-shipping/confirmed-addresses.schema.json)、[出力仕様](examples/order-shipping/shipment.schema.json)、[台帳](examples/order-shipping/ledger.yaml)から人が比較材料を作ります。Kakudo を使う手順では、同じ資料から設計 JSON を用意して比較レポートを作ります。準備時間は資料を受け取ってから比較材料を渡せるまでです。レビュー時間はその材料を受け取ってから、標準の採用案、確認先と確認内容、採用順位が変わる工数を回答するまでです。確認した順番と、既存の設計 JSON を再利用したかを記録します。

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare
uv run --locked pytest tests/test_comparison.py::test_recorded_measurement_changes_the_leading_plan_and_queues_the_decision
```

| 手順 | 設計準備（秒） | レビュー（秒） | 採用判断の誤り | 確認事項の漏れ |
| --- | ---: | ---: | ---: | ---: |
| 通常手順 |  |  |  |  |
| Kakudo |  |  |  |  |

計測後の照合では、標準では注文担当側を採用候補とし、マスタ住所を使える条件は出荷業務責任者に確認します。`E-007` の境目は 7 時間です。実測 8 時間に置き換えた場合は出荷窓口側が先になり、`D-004` が再評価に出ます。コマンドの実行時間と人のレビュー時間は別々に記録します。

## 段階 5 の候補検索と意味照合

[手書きの合成評価セット](benchmarks/ranking/suite.json)は、入力先や発生時点が似ていても意味が異なるもの、説明だけでは判定できないものを含む 60 対です。上位 2 件に残った正解候補は、語彙一致が 10 件中 2 件、ruri 埋め込みが 8 件、リランカー併用が 9 件でした。ruri は、埋め込みで上位 4 件に絞ってからリランカーで並べ替えます。

`--suggest` で型や単位の検査に通った参照の候補を各項目につき最大 2 件表示します。スコアとモデルの固定版は JSON で確認できます。候補は要確認として出力し、採用する場合は根拠を確認して設計ファイルへ記録します。実行には、指定版のモデルのローカルキャッシュと `ranking-eval` が必要です。[埋め込みモデル](https://huggingface.co/cl-nagoya/ruri-v3-30m/tree/24899e5de370b56d179604a007c0d727bf144504) · [リランカー](https://huggingface.co/cl-nagoya/ruri-v3-reranker-310m/tree/bb46934ee9ed09f850b9fcff17501b3ef7ddb2b3)

```sh
uv run --locked --extra ranking-eval --python 3.12 kakudo design examples/order-shipping/design.json --suggest --format json
uv run --locked python benchmarks/ranking/run.py local
uv run --locked python benchmarks/ranking/run.py decisions --snapshot benchmarks/ranking/luna-snapshot.json
```

Luna Decisions の実測を追加するには、キーを環境変数 `OPEN_AI_API_KEY` に設定するか、リポジトリの `.env` に同じ名前の項目を置きます。`OPENAI_API_KEY` にも対応し、環境変数を優先します。`.env` のパスは `--env-file` で指定できます。実測で送るデータはこの評価セットにある合成項目の名前、説明、型、単位です。2026 年 11 月 29 日に確認した通常の入力単価は、非キャッシュ入力 100 万トークンあたり 0.10 米ドルです。既定では不正利用監視ログが最大 30 日間保存される場合があります。[Decisions の料金](https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability) · [データ保持](https://developers.openai.com/api/docs/guides/your-data)

```sh
mkdir -p local
uv run --locked --extra decisions-eval python benchmarks/ranking/run.py capture-decisions \
  --send-synthetic-metadata --output local/luna-new.json
```

保存したスコアと応答の再生には API キーもモデルのロードも不要です。今回の Luna の実測では、誤った確定候補と正解候補の誤除外はともに 0 件でした。モデルの振り分けで確認対象を絞った場合は 60 対中 9 対が残ります。実際の提案は全件を未確認の台帳項目として出力します。人による照合時間を計測したら、`decisions_digest`、`without_seconds`、`with_seconds` を記録した JSON を `decisions --review-times` に渡せます。
