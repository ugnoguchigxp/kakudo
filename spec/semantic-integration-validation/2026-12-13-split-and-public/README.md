# 分割出荷、独立採点、公開OpenAPIの追加検証

2026-12-13 ／ 実装の起点 `ef6c9fa` ／ [ロードマップ](../../semantic-integration-roadmap.md) ／ [受入20項目](../../semantic-integration-openapi-implementation-plan.md#受入20項目) ／ [直前の再レビュー](../2026-12-13-roadmap-review/README.md)

受入の加点は0点。前回の受入60点と総合暫定87点から、分割した出荷を元のERP明細に戻す処理と、評価者が事前に用意した正解表を実行結果と照合する処理を実装した。公開OpenAPIの元ファイルと出典を5系列で取得し、同一サービス内で根拠のある転記を評価した。実業務の合否は次の資料がそろった時点で判定する。

| 受入 | 判定基準 | 今回の証拠と判定 | 残る資料と手順 |
| --- | --- | --- | --- |
| 02 | 事前に承認した便・倉庫・科目と一致。分割、残数、税・費用・数量を保存し、重複、出荷ID・商品・時刻の混同を止める | 合成3明細・3出荷で60個、商品代102,001円、税10,201円、共通費5円を保存。受領復旧と順序入替、未決時の書込0件を確認。**証拠不足** | 物流・経理担当が適用範囲、例外便、帳票、課税単位と丸めを承認し、事前の業務表とERP反映結果を照合する |
| 12 | 78区分を照合し、評価系列を除き区分ごとに独立5系列・異なる連携先100件以上。Wilson区間と競合時の2ポイント差を適用 | 同梱208候補・78区分の再現と、最優先2区分の公開データの内訳を確認。正式な観測は各0件。**証拠不足** | 評価担当が事前に系列を割り当て、先頭2区分の各100件・5系列を優先して集める。対象と正解を先に固定して全区分を検算する |
| 15 | 3構成で同じ負荷・権限・再試行条件。処理量、P50/P95、鮮度、障害、滞留、残高と工数の実測 | 3構成×6条件×20回の仮想計測で全360試行が期待と一致。実運用値は未測定。**証拠不足** | 運用担当が同一期間・同一負荷の時刻付きログ、障害と復旧、処理量、作業実績、独立した期待残高を用意する |
| 16 | 制約を満たす案の導入・月次保守の3工数帯を比較し、共用作業、同率、逆転、遅延と鮮度を別担当が検算 | 合成の5・6・7か月と180・140・139 msの境界を回帰試験で確認。**証拠不足** | 運用・経理担当が工数の出典と下限・代表値・上限を記録し、評価者が同じ入力で推奨と逆転月を独立計算する |
| 17 | 実装と独立した事前の正解・許容別解・禁止例・保留。誤受理・誤棄却・誤更新0件、7変異のF1が低下 | 保存した持込例を実行して2つの許容解と禁止・保留各1案が一致。同名差替え、別理由の停止、偶然同額の誤転記を検出。7変異は0.9333→0.8667、出庫0件。**証拠不足** | 別の業務担当が業務資料から正解表と保留理由を候補生成前に固定し、別の実行担当の保存案を照合する |
| 18 | 未使用3系列以上・3形態。3方針で自動各100件以上、適合率90／95／99%以上、再現率90／80／60%以上、上位3候補95%以上、確信度誤差5ポイント以内。重大誤り・強制選択0件 | 公開の同一サービス内15/15件を上位3候補で確認。異サービスの比較では業務ラベル0・自動選択0件。**初見試験は未実施** | 開発・校正と重ならない実務上の接続3系列以上で仕様、対象一覧、伏せた正解、重大誤りを固定し、同じ対象で3方針を保存して監査する |
| 19 | 許諾済み匿名案件を片方向・双方向・複数の各形態で比較。各案件95%以上かつ手作業以上、正しい採用1案以上、誤採用・必須確認の漏れや誤答0件 | 95%ちょうど、95%未満、手作業が上、採否矛盾、必須確認漏れの合成境界と保存結果の対応を再試験。**実案件の採否は未測定** | 案件担当が許諾・匿名化し、評価者が正解を伏せる。担当を入れ替え、同じ資料・期限のもとで手作業とSDK活用の採否を記録する |
| 20 | 19の合格後、6工程の総時間を案件ごとに比較。遅くなった案件も含め時間比の中央値0.80以下 | 合成の0.50、0.80、1.10を含め中央値0.80。工程の欠落・重複を拒否。**実案件の時間は未測定** | 19の開始時から準備、仕様整形、候補整理、台帳作成、判断、報告の時間を両方式で測り、全案件を照合する |

## 02 分割出荷を元明細に戻す

[分割仕訳規則](../../../examples/semantic-integration/benchmark/split-settlement/routing-and-settlement.json)で、注文内のJPY、対象税区分、税率、課税対象、端数処理、共通費の配賦基準を指定した。注文の明細へ最大剰余法で配賦し、剰余が同じときは元明細番号の昇順で配る。各分納の金額は、明細の累計出荷比率で切り捨てた額の差分とする。最後の分納で明細・注文の金額が一致する。実績の税額が規則による検算と異なる場合や、規則に未決事項がある場合は最初の更新前に停止する。対象は単一税区分かつ整数円の注文。複数税区分、外貨、返品・訂正の配賦は業務規則の追加が必要。

[1便目のYAML](../../../examples/semantic-integration/benchmark/split-settlement/first.yaml)と[残り2便のJSON](../../../examples/semantic-integration/benchmark/split-settlement/remaining.json)を別々に読み込んだ。常温と冷蔵の出庫、配車、仕訳は各2件。ERP側は常温の同一商品2行を元の明細番号で区別し、残数は54→42→0個、注文状態は20→20→30となった。3便目を2便目より先に渡すと、受領台帳で3便目を止め、先行するERP受領を確認後に反映した。WMS・ERPの応答喪失後に同じSQLiteを開き直して各出荷を1回ずつ確定し、再送で受領を増やさなかった。[実行・受領記録](settlement-result.json)

範囲を超える数量、出荷番号の使い回し、連番の欠落、温度帯と元明細の不一致、規則版・税額・共通費の変更を拒否する。WMS確認とERP受領の出荷ID・元注文・元明細・数量・金額・時刻を照合する。明細順だけが変わった応答は受け入れ、真偽値を整数に変更した応答の受領確定は拒否した。後者のように受信側で更新を済ませて応答が壊れた場合も、受領確認と仮想更新の有無を区別する。

SDKでは4システム設計と規則を持つ `MultiSystemOrchestrator` を用意し、 `load_split_shipment_batch(path)` の結果を `execute_end_to_end(order_no, split_shipments=batch)` に渡す。保存設計の `execute_network_bundle` も同じ引数を取る。再開する場合は同じSQLite、注文、設計、規則版を使う。保存済みのバッチを再開するときは、出荷実績の入力を省略できる。ルールの無い従来の順方向デモはそのまま実行できる。[SDK入口](../../../src/kakudo/integration/hub_simulator.py)・[保存設計のSDK入口](../../../src/kakudo/integration/exporter.py)

4システム案の保存YAMLで2便を実行し、同じ設計のJSONと同じSQLiteで再開した。元注文の残数は12→0個で、再開時の新規受領は0件。合成規則を使った両方の採否は保留となった。[保存設計の再開記録](regression.json)

## 17 正解表と比較対象を事前に固定する

評価者は元の業務資料を読み、システム、HTTPメソッド、操作パス、項目パスで正解・許容する入力の組・禁止例を記述する。許容する結果には、全更新の要求値、応答、実際に参照した項目を指定する。停止を期待する場合は規則ごとに設計時、実行時、承認待ちのどこで何を確認するかを指定する。禁止例には検査する対応関係も記録する。[合成の正解表](../../../examples/semantic-integration/benchmark/mapping-review/answers.yaml)・[採点スキーマとコマンド](../../../benchmarks/semantic_integration_mapping_review.py)

1. 評価者が正解表のSHA-256を候補を見る前に記録する。素材のハッシュは `--describe PROJECT INPUT` で取得できる。
2. 正解表を保持した評価者が `--register` で各案の設計ID・承認を含む版を固定し、登録ファイルのSHA-256を保存する。登録では仮想実行を行わない。
3. 両方のSHA-256と入力を渡して採点する。SDKは保存案を再コンパイルして照合後、毎回新しい仮想実行を行う。禁止例の対応を消した同名案は登録・採点の両方で拒否する。指定の理由がなく別の理由で停止した場合は未試験と判定する。
4. 出力で正解との一致、送信試行、仮想書込、既存受領の再利用を確認する。禁止した発信はエラーで書込0件でも不合格にする。

合成例は承認欄と署名済み承認欄のどちらを使っても79円の更新を許容する。元請求額1201円は指定の金額制約で止まり、業務確認待ちは元項目の不足で止まった。送信試行1件・仮想書込0件と、送信試行1件・仮想書込1件の保留はそれぞれ不合格になった。請求額を偶然79円にした試験では、異なる参照先を使った2案を誤受理2件・誤更新2件として検出した。システム名・メソッド・パスが同一の操作を複数選ぶときは、個々の操作を識別できる評価入力が必要。[保存案](mapping-project.yaml)・[設計版の固定記録](mapping-registration.json)・[SDKの原結果を含む採点](mapping-result.json)

## 12・18 公開OpenAPIで収集を試す

3件のJSONと2件のYAMLを使用した。原本5件、DigitalOceanの参照4件、ライセンス5件の合計14件をコミットSHA・SHA-256で固定した。2操作の指定項目を中心にOpenAPIの形式・メディア型・操作ID・型・必須条件を保って抽出し、GitHubとStripeの実在する作成操作も加えた。抽出済みファイルは各SHA-256を照合する。仕様中のサーバーに接続せず、ローカルで候補生成と構成比較を実行した。[元ファイル・版・用途の一覧](public/sources.json)・[抽出したOpenAPI](public/views/)・[ライセンス](public/licenses/)

| 系列 | 読み取った業務範囲 | リポジトリのライセンス |
| --- | --- | --- |
| GitHub REST 1.1.4 | ラベルの取得・更新・作成。[上流仕様](https://github.com/github/rest-api-description/tree/0c949b6ae5e662b4f8bbb697f0a73bb543e400fc)・[ラベルの運用仕様](https://docs.github.com/en/rest/issues/labels) | MIT |
| Stripe 2026-09-30.endive | 商品の取得・更新・作成。空文字で消去できる `anyOf` の説明・URLは更新側の抽出対象外。[上流仕様](https://github.com/stripe/openapi/tree/7d19ec6c85c678e9f812b7188cea3fc5fe79970e)・[商品更新](https://docs.stripe.com/api/products/update)・[商品作成](https://docs.stripe.com/api/products/create) | MIT |
| Twilio Sync 1.0.0 | Syncサービスの取得・更新。[上流仕様](https://github.com/twilio/twilio-oai/tree/67eef840d6932e4cb5f6f43db59cda2bbfcd82bf)・[サービスの運用仕様](https://www.twilio.com/docs/sync/api/service) | MIT。仕様の `info.license` は Apache 2.0 |
| DigitalOcean 2.0 | プロジェクトの取得・部分更新。[上流仕様](https://github.com/digitalocean/openapi/tree/ff63fbe973078f38deb6b6a6061512eb3833aa46)・[プロジェクトの運用仕様](https://docs.digitalocean.com/products/projects/reference/api/projects/) | Apache 2.0 |
| Kubernetes apps/v1 | Deploymentの取得・置換。希望状態の `spec.replicas` と観測値の `status.replicas` を区別した。[上流仕様](https://github.com/kubernetes/kubernetes/tree/b63bb470f728d1215ebf2aa9c11c91ca3cdcd210)・[Deploymentの運用仕様](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/deployment-v1/) | Apache 2.0 |

同一リソースの取得値と更新要求について、公式資料で意味を対応付けられる15対象を事前に指定した。各対象を操作IDとパスで照合し、候補が空でも分母に残す。15件すべてで対応する転記が上位3件にあった。別サービスの片方向・双方向・4サービスの接続案も比較した。GitHubとStripeの作成操作を対象にした追加比較では、直接・中継・併用ともに必須2件・候補充足2件。校正なしの判定では両方を要確認に残し、自動採用は0件。異サービス間の業務上の対応を示す資料は0件だった。[事前の文書根拠](public/documentation-labels.json)・[対象と候補、構成比較、区分別不足](public/result.json)

| 収集表の優先区分 | 同梱の有効候補 | 今回の候補 | 文書で確認できた転記 | 正式合格にまだ必要な件数 |
| --- | ---: | ---: | --- | --- |
| 1 `df08ed8f…` | 34 | 14 | 4系列11対象。診断用でも1系列89対象不足 | 5系列・100対象 |
| 2 `5137229c…` | 11 | 0 | 0系列0対象 | 5系列・100対象 |

全78区分を出力した。初見試験の対象と重ならない系列の事前登録、異サービス間の業務正解、必要数の観測は未取得。今回の資料は後続の調査に使う開発用で、初見試験に割り当てない。

## 15・16 3構成の仮想回帰

同じ合成注文を各構成で通常、重複、配車応答喪失、配車停止、古い入数、入数更新の順に20回ずつ試した。通常時の完了は各20/20件。応答喪失と配車停止では滞留が各構成で最大2件、再開後は0件で全構成の最終残高が一致した。従来の直接案は引き続き必須31/34項目。[構成別・条件別の測定値と検算ハッシュ](regression.json)

| 構成 | 通常 P50 / P95 | 入数更新から反映 P95 | 配車停止からの復旧 P50 |
| --- | ---: | ---: | ---: |
| 直接 | 8.66 / 13.21 ms | 22.98 ms | 8.92 ms |
| 中継 | 9.13 / 11.31 ms | 26.39 ms | 9.42 ms |
| 併用 | 9.85 / 14.64 ms | 32.29 ms | 8.69 ms |

## 回帰試験

追加経路を含む部分試験は65件が合格。リポジトリ全体は665件が合格し、1件がスキップされた。JavaScript部分試験14件とChromium操作試験5件も合格した。既存25条件は成功・復旧11件、想定停止14件で、混載14条件と同梱校正208候補・78区分が一致した。[検証件数と証拠のSHA-256](regression.json)

## 再現コマンド

リポジトリのルートで実行する。公開仕様の評価は保存した抽出データだけで再実行できる。

```sh
check_dir=$(mktemp -d)
report=spec/semantic-integration-validation/2026-12-13-split-and-public
fixture=examples/semantic-integration/benchmark/mapping-review
.venv/bin/python -m benchmarks.semantic_integration_public_openapi --out "$check_dir/public.json"
cmp "$report/public/result.json" "$check_dir/public.json"
key_sha=$(shasum -a 256 "$fixture/answers.yaml" | cut -d ' ' -f1)
registration_sha=$(shasum -a 256 "$report/mapping-registration.json" | cut -d ' ' -f1)
.venv/bin/python -m benchmarks.semantic_integration_mapping_review \
  --key "$fixture/answers.yaml" --seal "$key_sha" --materials "$report/mapping-materials.yaml" \
  --registration "$report/mapping-registration.json" --registration-seal "$registration_sha" > "$check_dir/mapping.json"
.venv/bin/python -m pytest -q tests/test_if_delivery.py tests/test_semantic_integration_mapping_review.py tests/test_semantic_integration_public_openapi.py
.venv/bin/python examples/semantic-integration/run_simulation.py --use-snapshot --skip-benchmark --output-dir "$check_dir/demo"
.venv/bin/python -m benchmarks.semantic_integration_loads --mapping-design "$check_dir/demo/artifacts/integration-design.json" --out "$check_dir/mixed-load.json"
.venv/bin/python -m benchmarks.semantic_integration_routes -n 20 --out "$check_dir/routes.json"
.venv/bin/python -m benchmarks.semantic_integration_quality --collection-summary "$check_dir/demo/artifacts/scenarios-summary.json" --collection-csv spec/assets/semantic-integration-calibration-2026-12-13.csv
.venv/bin/python -m pytest -q
node --test examples/semantic-integration/openapi.test.cjs
KAKUDO_DEMOS=semantic-integration node --test --test-name-pattern='Chromiumでデモの閲覧|Chromium (imports|compares|opens)' tests/browser/{openapi,demos}.test.cjs
```

原本からの再抽出でも一致を確認した。 `sources.json` の各 `repository`、 `revision`、 `path` を用いて `https://raw.githubusercontent.com/{repository}/{revision}/{path}` の原本・参照・ライセンスを取得し、ファイル名を `系列-` とパスの `/` を `_` に置き換えたものの連結にする。保存データのディレクトリを作業先に複製し、 `semantic_integration_public_openapi --data-dir <複製先> --source-dir <原本格納先> --out <出力先>` を実行する。原本、抽出ファイル、出力をSHA-256と `cmp` で照合する。

新しい合成案を再生成するには `node "$fixture/fixture.cjs" "$check_dir/project.yaml"` を使い、 `project` と `input` を記載した案件一覧を別途作る。 `--register` を使って再生成した案の版を固定する。実業務の採点では、評価者が受理した提出案を固定する。

以前の受入判定コマンドと独立資料の作成手順は[前回の検証記録](../2026-12-13-roadmap/README.md#外部の証拠を受け取ったとき)を参照。テスト・再生成とソースの版は[検証結果とハッシュ](regression.json)に記録した。
