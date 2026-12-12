# Kakudo の使い方と開発手順

[README に戻る](../README.md)

以下のコマンドは、Kakudo の `README.md` があるフォルダーで実行します。初めて使う場合は Python 3.11 以上と `uv` を用意し、`uv sync --locked` で必要なプログラムをそろえます。 [注文と出荷の例を実行する](../README.md#注文と出荷の例を試す)

- 業務やシステムを調べる担当者は、[データの渡し方を確かめる](#データの渡し方を確かめる)から始めます。
- 結果を見て次の判断をする方は、[比較レポート例](decision-example.md)で案の採用条件と見直し時期を確認できます。
- Python、JavaScript、TypeScript で業務ツールに組み込む場合は、[SDK の使い方](sdk.md)を参照してください。

## データの渡し方を確かめる

### ケースを切り替える

注文と出荷のサンプルには、住所がある場合や、住所が足りずに案が成立しない場合など 5 つの条件があります。`--case` に調べたい条件を書きます。指定しなければ、注文ごとの配送先がある場合を調べます。

```sh
uv run --locked kakudo design examples/order-shipping/design.json
uv run --locked kakudo design examples/order-shipping/design.json --case missing-evidence --format json
```

| `--case` | 試す条件 | 結果 |
| --- | --- | --- |
| `address-present` | 注文に配送先が入っている | その住所を渡す案を採用できる |
| `missing-evidence` | 登録住所はあるが、どの注文で使えるかが未確認 | 照合用の取引先 ID と一緒に登録住所を渡す案が出る。本番で使う前に確認が必要 |
| `insufficient-candidates` | 配送先が空になることがあり、代わりの候補がない | 必須の配送先を渡す案が足りない |
| `infeasible` | 登録住所を使いたいが、古い形式の取引先 ID を渡せない | 登録住所を使う条件を守れない |
| `timeout` | 案を探す時間と、結果を確かめる時間がどちらも 0 ミリ秒 | 未判定 |

コマンドの終了コードが `0` なら、レポートは作成できています。プログラムで採用の可否を読むときは、JSON の `solve.status`（計算結果）と `adoption`（採用の判定）を確認します。`missing-evidence` では、計算結果は `optimal`、採用の判定は「確認が残っている」を表す `partial` です。ファイルの読み込みなどに失敗した場合は、終了コードとエラー出力を確認します。 [サンプルの設定](../examples/order-shipping/design.json) · [期待する結果](../examples/order-shipping/expected.json)

### 新しい接続設計を始める

`init` に、送る側（`--source`）と受け取る側（`--target`）の仕様ファイルを渡します。次のコマンドは、付属の仕様を使って `local/sample-design` を作ります。すでに同名のフォルダーがある場合は、別の名前を指定してください。

```sh
uv run --locked kakudo init local/sample-design \
  --source examples/order-shipping/confirmed-addresses.schema.json \
  --target examples/order-shipping/shipment.schema.json
uv run --locked kakudo design local/sample-design/design.json
```

最初のレポートには、出荷に必須の配送先を渡す候補がないと出ます。生成された `ledger.yaml` に候補の根拠を、`design.json` に実際にどの値を渡すかを書きます。

1. `local/sample-design/ledger.yaml` の `entries` の末尾に、下の記録を追加します。`- id:` は、既存の記録と同じ位置から書きます。記入者と日付は作業に合わせて変えてください。

   ```yaml
   - id: M-001
     kind: candidate
     author: 設計担当
     recorded_on: 2026-12-05
     statement: 注文担当が確認した住所を出荷の配送先に渡す。
     depends_on: [F-001, F-002]
     input_fields: [order.confirmed_shipping_address]
     output_fields: [shipment.destination]
   ```

2. `local/sample-design/design.json` の一番外側にある `candidates` の値 `{}` を、下の内容に置き換えます。`F-001` は、入力仕様を指す台帳の ID です。

   ```json
   {
     "M-001": {
       "basis": "F-001",
       "outputs": {
         "shipment.destination": {
           "op": "ref",
           "field": "order.confirmed_shipping_address"
         }
       }
     }
   }
   ```

3. 同じファイルで、`cases` → `initial` → `candidates` の値を `["M-001"]` に変えます。もう一度 `uv run --locked kakudo design local/sample-design/design.json` を実行すると、必須の配送先を渡す案が「採用可能」になります。

### 読み込める仕様

JSON Schema 2020-12 は、項目の種類や必須かどうかを記述する形式です。OpenAPI 3.1 では、どの操作の要求（`request`）または応答（`response`）を使うかを指定します。次の例は `GET /orders/with-address` の正常時の応答（`200`）を入力に使います。

```sh
uv run --locked kakudo init local/order-api \
  --source examples/order-shipping/orders.openapi.yaml \
  --source-operation GET /orders/with-address response --source-status 200 \
  --target examples/order-shipping/shipment.schema.json
```

受け取る側も OpenAPI なら `--target-operation` を指定し、応答を選ぶ場合は `--target-status` を指定します。設計ファイル内の相対パスは、その設計ファイルのあるフォルダーが基準です。

| 仕様の形 | 取り込み前にすること |
| --- | --- |
| 一番外側の文字列や数値、同じ形のデータを並べた配列 | そのまま取り込めます |
| 別ファイルを指す `$ref` | 参照先を同じファイルの `$defs` などにまとめます |
| 複数の形を定義する `oneOf` | 実際に使う形を条件ごとに分けます |
| 配列を介さない入れ子の項目 | 元の項目が欠けた場合の条件も残して、一段に並べ直します |
| 小数を使う `number` | 仕様で許す数値の刻みを `multipleOf` に書きます |

書き直すときは、元の項目名と場所、必須かどうか、値や件数の範囲を残します。受け渡す同じ種類の配列の名前をそろえた場合も、元の名前を記録します。数値の単位は `x-unit` に、単位を換える式（`scale`）には倍率と変換後の単位を書きます。

設計ファイルの `samples` に仕様に合う値を入れると、実際に変換を試せます。JSON のレポートでは、小数の桁を保つために文字列で表示します。変換に失敗した案は採用が保留になります。ある候補を使うために別の候補が必要なら、両方を同じケースの候補一覧に入れます。

`init` は読み込んだ仕様の内容を、SHA-256 という照合用の値で記録します。ファイルが変わると `schema_versions` に古い根拠の ID が出ます。新しい仕様を確認してから、台帳の事実と、設計や候補が参照する根拠を更新します。

### 共有用 JSON を出す

`shared-json` は、比較結果とその根拠を残しながら、サンプルの入力値、変換結果、エラーが起きた箇所を省きます。比較した各案も同じです。成功と失敗の件数は `sample_checks.passed` と `sample_checks.failed` で確認できます。

```sh
mkdir -p local
uv run --locked kakudo design examples/order-shipping/comparison.json --compare \
  --format shared-json > local/order-shipping.shared.json
```

台帳に書いた文章や変換式も入るので、AI や社外に渡す前にファイルの中身を確認してください。手元でサンプルの値やエラーの箇所を調べるときは、`--format json` を使います。

### 両立しない条件を見つける

たとえば、5 分で 10,000 件を送りたいものの、毎分 10 回、1 回 100 件までなら、5 分で送れるのは 5,000 件です。`constraint-repair check` は、両立しない条件と、変更にかかる費用が低い案を示します。変えてよい条件、範囲、費用は YAML に書きます。

```sh
uv run --locked kakudo constraint-repair check examples/constraint-repair/if-throughput.yaml --ledger examples/constraint-repair/ledger.yaml
uv run --locked kakudo constraint-repair check examples/constraint-repair/two-teams.yaml --hard A
```

最初の例では、毎分 20 回にする案に 10 万円かかります。上限を変えられるかは台帳の `H-001` で確認を求めます。期限を 10 分にする案、送る件数を 5,000 件に絞る案も出ます。変更禁止の条件だけで矛盾するときは、対象の条件を示し、関係者への確認を求めます。`kakudo design` でも、案が成立しないときは同時に守れない条件と台帳の ID が出ます。 [条件ファイルの書き方と結果の読み方](../examples/constraint-repair/README.md)

## 仮定台帳

試す前に、分かっている事実、見積もり、確認していない質問を台帳の `entries` に書きます。各記録に名前を付けると、どの判断がどの数字に基づくかを明示できます。あとで実際に測った値が分かったら、古い見積もりを残したまま新しい事実に置き換えます。

```sh
uv run --locked kakudo ledger validate examples/order-shipping/ledger.yaml
uv run --locked kakudo ledger reassess examples/order-shipping/ledger.yaml
```

`validate` は台帳の書き方と参照先を確認します。`reassess` は前提が変わって見直しが必要な判断を表示します。付属の台帳では、住所を手で写す作業を 1 件あたり 2〜4 分と見積もり（`E-001`）、測った時間の中央値 30 秒で置き換えています（`F-005`）。「試作を先に進める」（`D-001`）と「開発日程に組み込む」（`D-002`）の両方が見直しの対象になります。 [注文と出荷の台帳](../examples/order-shipping/ledger.yaml)

### 見積もりを更新して比較する

注文担当が確認した住所を取り込む作業の見積もり（`E-007`）を、測った値の 8 時間に更新する例があります。合計は注文担当の案が 9 時間、出荷窓口の案が 8 時間となり、先に試す案が入れ替わります。`reassess` には以前の判断（`D-004`）が出ます。次のコマンドは、付属のファイルを一時フォルダーにコピーして、この変化を確認します。

```sh
uv run --locked python benchmarks/review_order_shipping.py
```

調査計画のデモに比較レポートを読み込むと、確認の費用、待つ日数、考えられる答えを入力して、今決める場合と答えを待ってから決める場合を比べられます。 [レポートの読み込みと調査結果の記録](../examples/information-value-optimization/README.md)

### 台帳に書く項目

各記録に `id`（記録名）、`kind`（種類）、`author`（記入者）、`recorded_on`（記録日）、`statement`（内容）を書きます。`status` は `active`（有効）、`replaced`（置き換え済み）、`withdrawn`（取り下げ）から選び、省いたときは `active` です。

| 記録 | `kind` | ID の例 |
| --- | --- | --- |
| 確認した事実 | `fact` | `F-001` |
| 見積もり | `estimate` | `E-001` |
| 未確認の質問 | `question` | `Q-001` |
| 守る条件 | `constraint` | `C-001` |
| 目的 | `objective` | `O-001` |
| 仮説 | `hypothesis` | `H-001` |
| 試作や測定 | `trial` | `T-001` |
| 判断 | `decision` | `D-001` |
| データの渡し方の候補 | `candidate` | `M-001` |

- 事実には根拠の文書と場所を、見積もりには根拠と少なめ・標準・多めの値、単位を書きます。仮説には「未知・その他」を残すための `unknown_other: true` の記録を含めます。
- 質問には、誰に聞くか（`contact`）、何を聞くか（`question`）、答えが出るまでどうするか（`fallback`）を書きます。AI の提案を質問として登録するときは、`generated_by` に提案元を書きます。
- `depends_on` には前提として使う記録の ID を書きます。`supports` は裏付ける記録、`replaces` は置き換える記録です。測った値や新しい判断を記録したら、古い項目を `status: replaced` にして、新しい項目の `replaces` に古い ID を書きます。

`kakudo ledger reassess ... --format json` では、元の事実（`fact_id`）または見積もり（`estimate_id`）、置き換えた記録（`replacement_id`）、判断までたどった記録（`dependency_path`）が分かります。 [Kakudo の開発で使う台帳](../development/ledger.yaml)

## 意思決定の費用対効果

比較前に予定していた案と、比較後に選んだ案を同じ範囲・期間で比べます。案の費用差から、比較のために追加した調査費と分析費を引いた値が差引効果です。基準案を後から仮定した場合は、その条件が結果に表示されます。

```sh
uv run --locked kakudo design examples/order-shipping/comparison.json --compare --format shared-json > design-report.json
uv run --locked kakudo benefit design-report.json --assumptions examples/order-shipping/benefit-assumptions.json --format json > benefit-report.json
```

[調査計画の画面](../examples/information-value-optimization/README.md)で **JSONを読み込む** を押し、`benefit-report.json` を選びます。標準の工数は基準の出荷窓口案が8時間、選んだ注文担当案が6時間です。追加工数は0時間と仮定しているため、標準の差引効果は2時間です。注文担当側の変換に8時間かかったと記録し、同じ2案を比べ直すと、差引効果はマイナス1時間になります。

自分の案件では[入力例](../examples/order-shipping/benefit-assumptions.json)にならって、次の情報を記入します。

- **比較元と案**　比較レポートから設計 ID、ケース ID、形式、対象範囲（`scope`）、各案の候補 ID を指定します。比較前に基準案を記録した日付と理由がある場合は `timing` に `before_comparison` を使います。
- **期間と追加費用**　案の費用を比べる期間を決め、追加調査費と分析費を同じ期間で記入します。すでに案の費用に含まれる明細の ID を `ledger_refs` で参照すると重複として算定を保留します。追加費用がなければ各項目に0を記入します。
- **単位**　工数を金額に換算するときは `conversions` に換算元の単位、単価、根拠を指定します。3条件に確率を設定しておらず、結果は条件ごとの試算です。両案を実施していない場合は、実測値を反映した後も費用差は試算として読みます。

導入時は同じ課題で比較までの所要時間、終了できた箇所、支援の有無を記録します。環境準備にかけた時間は別に記録します。実案件で調査や手戻りの費用を測った場合は、それぞれの作業範囲と出典を残して見込みと照らし合わせます。

## デモの操作

[デモ一覧](demos.md) · [起動方法](../README.md#デモを開く)

### ごみ収集ルートのデモ

手元の `examples/waste-collection/index.html` をブラウザで開きます。標準の設定では、1,000 kg まで積める車で 35 か所、821 世帯分のごみを 3 往復で集めます。「ごみ量増加」では 4 往復です。地図で便を選ぶと、その回の道順が強調されます。

標準設定で往復の上限を 2 回にすると、運び切れないと表示されます。丘や池の位置、車が登れる坂の傾きを変えると、行けないごみ置き場に理由が出ます。ごみの量は日によって増減するので、予定の往復だけでは運び切れない日の割合も計算します。 [画面のファイル](../examples/waste-collection/index.html) · [設定値の台帳](../examples/waste-collection/ledger.yaml)

### 山岳捜索計画のデモ

手元の `examples/mountain-search/index.html` を開きます。「正解ピンを置く」で行方が分からない人の場所を決め、再生します。同じ地点を 16 回試した結果から、発見までの時間や、その時刻までに発見できた割合が分かります。ピンを置かない場合は、発見されるまで場所が隠れます。

「犬あり・なしの発見時間を比較」では、探す場所と人数をそろえて、犬がいる場合といない場合を比べます。犬の反応で捜索先を変えたときは、地図で隊の動きを追えます。 [画面のファイル](../examples/mountain-search/index.html) · [設定値の台帳](../examples/mountain-search/ledger.yaml)

### フェルミ推定のデモ

`gpt-6-luna` を使える Codex にログインし、`uv run dev` で起動します。フェルミ推定を選び、知りたいことを入力します。 [起動後の画面](http://127.0.0.1:4178/fermi-estimation/index.html) · [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)

たとえばピアノ調律師の人数を見積もるには、ピアノの台数、年に何回調律するか、1 人が年に何件を担当できるかを調べます。デモは必要な数字と計算式を組み立て、条件に合う統計を探します。見つからない数字を仮定で補った場合は「暫定試算」と表示します。

計算式、根拠にした統計、推定値の幅が画面に出ます。仮定の値を変えて再計算し、JSON で保存できます。似た地域などの実績を使うときは、データを取り分けて精度を確かめます。対象の公表値は最初の見積もりを確定してから探し、定義が合う値が見つかれば見積もりとの差を表示します。

### 魔法瓶の魔人のデモ

手元の `examples/answer-detective/index.html` を開き、動物、人物、道具、名所から一つ思い浮かべます。魔人の質問に「はい」「いいえ」「わからない」で答えると、候補が絞られます。魔人が答えを出したとき、外れていれば「いいえ」で続けられます。 [画面のファイル](../examples/answer-detective/index.html)

Web 検索を使う場合は、`gpt-6-luna` を使える Codex にログインし、`uv run dev` のデモ一覧から開きます。検索で得た候補と出典、どの答えと一致したかを見られます。途中で止めた検索は「検索を再開」で続けられます。

### 災害時の救急トリアージデモ

架空の負傷者や急病人 200 人を 20 人のスタッフで受け入れ、受付順や処置の段階ごとに人を配分する案を比べます。応急処置から手術後の見守りまで、各段階で何人が処置を受け、何人が待つかを見ます。結果は架空の訓練用で、医療判断に使えるかは検証していません。 [画面のファイル](../examples/disaster-response/index.html) · [訓練の前提と AI 相談の手順](../examples/disaster-response/README.md)

### 閲覧数の見積もりデモ

手元の `examples/hyperloglog/index.html` を開きます。100 秒で 30 万回の閲覧を再生し、「同じIDで100回」で同じ ID の再閲覧を加えられます。同じ ID を一度だけ数えた正確な件数と見積もりの差、集計に使うデータの量が分かります。 [画面のファイル](../examples/hyperloglog/index.html)

## Eumenes の会話から使う

Eumenes の会話から、コードを変更したあとのテスト計画、開発時間の見積もり、応答の速さの試算を頼めます。同じパソコンに Kakudo と Eumenes を用意し、Kakudo の接続機能（MCP）を追加します。

```sh
uv sync --locked --extra mcp
```

次の例をもとに、Kakudo と Node.js の場所、使ってよいプロジェクトのフォルダーを JSON に書きます。

```json
{
  "kakudoRoot": "/path/to/kakudo",
  "nodePath": "/path/to/node",
  "projects": [
    { "id": "kakudo", "name": "Kakudo", "root": "/path/to/kakudo" }
  ]
}
```

Eumenes を起動する環境で、`EUMENES_KAKUDO_CONFIG` にこの JSON の絶対パスを指定します。会話からテストを計画できるのは `projects` に登録したフォルダーです。登録が 1 件なら、会話でプロジェクト名を省略できます。

Bun・Node.js のテスト計画で使う TypeScript は、`npm ci --ignore-scripts --prefix src/kakudo/js` で準備できます。別の場所にあるものを使う場合は `typescriptModule` にファイルの絶対パスを書きます。

MCP クライアントから直接接続する場合は、標準入出力で動かすコマンドに `.venv/bin/kakudo mcp --config /path/to/config.json` を指定します。入力は 64 KiB、結果は互換性のためのコピーも含めて 8 MiB までです。 [設定と入出力の詳細](../spec/eumenes-mcp-implementation-plan.md)

## Codex から RFP を検証する

Codex の MCP 設定で、Kakudo の実行ファイルと設定ファイルへの絶対パスを指定します。Kakudo の作業ツリーを開いた Codex で `$kakudo-rfp` を指定し、RFP を貼り付けて見積もりと対策を依頼します。 [Codex の MCP 接続設定](https://learn.chatgpt.com/docs/extend/mcp#connect-codex-to-an-mcp-server) · [RFP 検証の手順](../.agents/skills/kakudo-rfp/SKILL.md)

```toml
[mcp_servers.kakudo]
command = "/path/to/kakudo/.venv/bin/kakudo"
args = ["mcp", "--config", "/path/to/kakudo-host.json"]
```

大きな RFP や添付仕様を読む場合は、Kakudo の設定ファイルに `"importRoots": [{"id": "rfp", "root": "/path/to/rfp-intake"}]` を追加します。取込時はその領域に置いた UTF-8 ファイルの相対パスと SHA-256 を指定します。保存後は案件 ID と資料版から原文を読めます。案件の継続依頼では、案件 ID と追加回答を Codex に渡します。 [案件の操作と受入条件](../spec/rfp-verification-implementation-plan.md)

案件更新で `decision_preview` を有効にすると、検証前に行動の期限、先行作業、確認が必要な入力を確認できます。検証は `check_ids` にまとめ、回答後は返された `recheck_ids` を実行します。提案では、枠の確保などを始める期限、回答が間に合う期限、作業時間によって変わる着手限界を確認できます。 [入力例](../.agents/skills/kakudo-rfp/references/case-update.md) · [合成RFPでの検証](../spec/rfp-validation/decision-improvement-results.md)

確認の費用や待ち時間が選択に影響する場合は、`study.question_plan` に質問とシナリオ別の回答を登録します。通常の提案の `question_priority` で、今決める場合、確認する場合、予約を先に取る場合を比較し、回答に応じた次の行動を確認できます。 [確認順の入力と読み方](../.agents/skills/kakudo-rfp/references/question-priority.md)

## Codex から業務課題を調べる

同じ Kakudo の MCP 設定で `$kakudo-problem` を指定し、現場の相談とログを渡します。Codex が判断する問いと改善案を考え、Kakudo が工程ログを集計して、試作案を比較します。利用者に確認が必要な項目は、どの判断に関係するかと一緒に表示します。

後から観測を足す場合は、案件IDと追加の資料を渡します。同じログの訂正なら、案件内の資料IDで新しい版として取り込みます。影響する検証と判断を見直し、以前の比較も当時の資料版から確認できます。 [受注から出荷指示までの合成例](../examples/workflow-delay/README.md) · [Codex向けの手順](../.agents/skills/kakudo-problem/SKILL.md)

### 表データで予測を確かめる

Kakudo のデモ一覧の「データ分析と推定の手法」から **TabuLens（表データ分析）** を開きます。CSV・Excel を表で編集し、「現行ルールと比較」で結果を確認できます。Excel では教師データや答え合わせを別シートに指定できます。案件のリンクを開くか、「案件で予測を検証」から案件 ID を入力すると、登録資料が表に開きます。その場で実行して案件に記録し、「保存した検証結果」から実行時の表と結果を見返せます。 [起動後の画面](http://127.0.0.1:4178/tabular-prediction/index.html) · [ブラウザでの操作](../examples/tabular-prediction/README.md)

予測できれば確認する対象や試す案が変わる場合は、同じ案件から予測検証を依頼できます。MCP が動く Python 環境に追加依存を入れます。 [設定済みの MCP から使う](#codex-から-rfp-を検証する)

```sh
uv sync --locked --extra mcp --extra prediction
```

1. 判断時点で使える列と、その後に確定した正解を持つ表を用意します。上で設定した `importRoots` のフォルダーに置き、相対パスと SHA-256 を指定して案件に登録します。UTF-8 CSV は `file`、Excel は `spreadsheet` とシート名を指定します。Excel の日時セルにオフセット情報がない場合は `utc_offset` を指定するか、時刻をオフセット付きの文字列にします。数式のセルはファイルに保存された計算値で登録します。
2. 現行ルール、何件確認できるか、どれだけ改善すれば試すかを先に決めます。後の期間や未学習の設備・ロットを評価に残します。分類では同じ確認件数で正解をいくつ拾えたかを比べ、予測スコアが同じ場合は現行の確認順を使います。回帰では同じ行の平均絶対誤差を比べ、現行の見積もり列か、学習データから求めた中央値を基準に指定できます。
3. 結果の実行 ID と資料版を元の案件で確認します。基準を満たせば試行する条件に使い、記録が足りなければ次に集める列や期間を確認します。試行の結果は観測として追記します。 [受注の予測を試す](../examples/workflow-delay/README.md#予測で優先確認を試す)

TabuLens から引き継ぐ場合は、必要な元ファイルを `storage/uploads/`、探索の過去結果を `storage/results/_explorations/` で確認します。元ファイルを Kakudo の取込先に置き、過去結果は参照用の資料として登録できます。案件で使う成績は、合意した基準と評価期間で検証し直します。 [移植元の結果保存](https://github.com/ugnoguchigxp/tabulens/blob/c0c4ebfb514c5ab26faf4f1201c0e225d074ed01/apps/api/app/services/exploration_store.py) · [移行の完了条件](../spec/tabular-prediction-implementation-plan.md#6-実装順と合格条件)

## PoCナレッジベースを使う

過去の RFP 案件にある検証履歴を、課題、試した方式、結果、採否の理由から探せます。検索結果には当時の条件、実行 ID、資料版、新しい案件の条件と異なる点が出ます。CLI と MCP は同じローカルの Project Store を使います。検証の登録や追記は RFP の案件操作で行います。 [実装計画と対象範囲](../spec/poc-knowledge-base-implementation-plan.md) · [PoC の記録項目](../.agents/skills/kakudo-rfp/references/case-update.md#pocの記録)

```sh
uv run --locked kakudo poc search '再送で二重登録を防いだ検証'
uv run --locked --extra ranking-eval kakudo poc search '同じ連携依頼を何度送っても結果を一つにする' --mode hybrid
uv run --locked kakudo poc stats production_pass --filters '{"metric":"duplicate_orders"}'
```

`hybrid` はローカルにある Ruri モデルを使います。モデルを使えない場合はキーワード検索に切り替わり、返却値の `mode` で分かります。MCP では `kakudo_poc_search` と `kakudo_poc_stats` を使います。CLI の `--as-of` と MCP の `as_of` は、オフセット付き時刻を指定すると、その時点までに利用できた記録で検索・集計します。

今回の条件を CLI の `--compare-conditions` または MCP の `compare_conditions` に渡すと、条件が合う試行が優先されます。一致を必須にする条件は `filters.conditions` で指定します。同じ検証 ID を別の案で使った履歴は、案ごとに確認できます。

統計の初期値は実案件です。`verification_time` は同条件の案件における初回の検証時間と判断への使用件数、`delivery_time` は採用時に固定した見積もりと受入れの実績、`production_pass` は PoC 合格後に同じ基準・条件・測定期間で観測できた本番の達成率を返します。達成率とあわせて、PoC の合格案件数と本番まで追跡できた件数を確認できます。

## 開発環境

開発時は Python 3.11、Node.js 24、npm を用意します。Python のコードから使う場合、仕様の読み込みと候補の検査・判定は `kakudo.mapping` にあります。 [仕様の読み込み](../src/kakudo/mapping/intake.py) · [候補の検査](../src/kakudo/mapping/problem.py) · [判定結果](../src/kakudo/mapping/solver.py)

### コマンドとデモをテストする

```sh
uv python install 3.11
uv sync --locked
npm ci --ignore-scripts --prefix examples/fermi-estimation
npm ci --ignore-scripts --prefix src/kakudo/js
uv run --locked pytest
uv run --locked kakudo --help
node --test examples/*/*.test.cjs
node --test tests/sdk/*.test.cjs
```

lint（ruff）と型チェック（pyright）も CI と同じ設定で実行できます。ruff はバグにつながりやすい規則（F・B）を全体に、pyright は `src/kakudo` のすべてのファイルに適用します。

```sh
uv sync --locked --extra mcp --extra prediction
uv run --locked ruff check .
uv run --locked pyright
```

`development/check.py` は lint、型チェック、追加機能の有無それぞれの環境でのテストを、CI と同じ組み合わせでまとめて実行します。 [変更するときの確認とコミットの決まり](../CONTRIBUTING.md)

テストには架空のデータを使います。利用許可を得た実案件の資料は `local/` に置いて評価します。ごみ収集や山岳捜索で台帳を更新したら、各フォルダーの `sync_ledger.py` を実行して画面の初期値をそろえます。`--check` を付けると値が一致しているかだけを確認できます。 [自動テストの設定](../.github/workflows/ci.yml)

### ブラウザで操作を確かめる

Chromium で、デモの切り替え、キーボード操作、計算結果、エラーからの復旧を確認します。

```sh
uv sync --locked --extra mcp --extra prediction
npm ci --ignore-scripts --prefix examples/fermi-estimation
npm ci --ignore-scripts --prefix src/kakudo/js
npm ci --ignore-scripts --prefix examples/tabular-prediction
npm run build --prefix examples/tabular-prediction
npm ci --prefix tests/browser
npm exec --prefix tests/browser -- playwright install chromium
npm test --prefix tests/browser
node --test tests/browser/effort-estimation.test.cjs
node --test tests/browser/test-optimization.test.cjs
```

一つのデモに絞る場合は、`KAKUDO_DEMOS=quality-decomposition npm test --prefix tests/browser` のようにフォルダー名を指定します。

### 初見の仕様で手作業と比べる

担当者が初めて見る仕様を 1 件選び、手作業の担当者と Kakudo を使う担当者に同じ資料を渡します。別々に採用する案と確認事項を決めてもらいます。業務担当者は、採用できる候補と確認事項の正解を先に決めて、採点まで伏せます。

時間は秒で記録します。準備（`preparation_seconds`）には、仕様の整形、候補の整理、台帳とレポートの作成を含みます。判断（`review_seconds`）にかかった時間を足すと全体の所要時間です。整形時間を `normalization_seconds` に記録するときは、準備時間の内訳として扱います。

- 正解表の JSON に、判断（`decisions`）、確認事項（`confirmations`）、採用できる案の ID 一覧（`adoptable_candidate_ids`）を書きます。
- 記録用の JSON に、担当者（`participant`）、方法（`method` は `manual` または `kakudo`）、実施順（`order`）、時間、設計の使い回しの有無（`reused_design`）、回答（`answers`）、採用した案の ID 一覧（`adopted_candidate_ids`）を 1 回分ずつ並べます。

```sh
uv run --locked python benchmarks/review_order_shipping.py \
  --records local/review-records.json --answer-key local/answer-key.json
```

`total_seconds` が合計時間、`incorrect_adoption_count` が正解表で採用できない案を選んだ件数です。同梱の例で記録する項目を確認するには、`--brief` を使います。 [入力の形式と採点処理](../benchmarks/review_order_shipping.py)

### 処理時間と試算結果を確かめる

項目や候補の数を変えたときの処理時間、デモの試算結果、条件が矛盾したときの修正案を確認します。

```sh
uv run --locked python benchmarks/mapping_scale.py --compare
uv run --locked python benchmarks/mapping_scale.py --fields 96 --alternatives 4 --conflicts 24
node benchmarks/demo_models.cjs
uv run --locked python benchmarks/constraint_repair_scale.py --sizes 300 3000
```

付属の接続例 8 件には照合用の正解が付いています。フェルミ推定の検証では、世帯あたりの人数から求めた世帯数を公表値と照合します。 [接続例と正解](../benchmarks/synthetic) · [世帯数の評価データ](../benchmarks/fermi-households.json) · [矛盾の検証結果](../examples/constraint-repair/README.md#規模の計測)

### 対応しそうな項目を探す

`--suggest` は、型や単位が合う項目を最大 2 件ずつ示します。名前が似た項目でも、注文の配送先と取引先の登録住所のように意味が違う場合があります。候補を使う場合は、意味と根拠を確認してから設計に記録します。

実行には追加のプログラム（`ranking-eval`）と、指定版のモデルを手元に保存したキャッシュが必要です。次の例は Python 3.12 を使います。 [使うモデルと版](../src/kakudo/mapping/ranking.py)

```sh
uv run --locked --extra ranking-eval --python 3.12 kakudo design examples/order-shipping/design.json --suggest --format json
```

保存済みの結果を読み込むと、正解候補の取りこぼしや、意味が違う項目を結び付けた件数を確認できます。この再生に API キーやモデルの読み込みは不要です。

```sh
uv run --locked python benchmarks/ranking/run.py local
uv run --locked python benchmarks/ranking/run.py decisions --snapshot benchmarks/ranking/luna-snapshot.json
uv run --locked python benchmarks/ranking/run.py --suite benchmarks/ranking/holdout.json local \
  --snapshot benchmarks/ranking/holdout-ruri-snapshot.json
```

[合成の評価データ](../benchmarks/ranking/suite.json) · [別の評価データ](../benchmarks/ranking/holdout.json) · [評価のコマンド](../benchmarks/ranking/run.py)

### 配布物を検証する

Node.js と TypeScript を用意して配布物を検証します。

```sh
npm ci --ignore-scripts --prefix src/kakudo/js
uv run --locked python development/verify_release.py
```

作成した wheel を別の環境に入れ、CLI、Python と JavaScript にまたがる実測反映、同梱した TypeScript の表計算を確かめます。`dist/release-manifest.json` には、版、元のコミット、作業中の変更の有無、配布ファイルを照合するための値（SHA-256）が出ます。

タグを付けた版は、対応するタグのコミットを変更のない状態で開き、`--tag v0.1.0` のようにタグを指定して確認します。配布するときは、対応する GitHub Release に変更点と配布ファイルを載せます。
