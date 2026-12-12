# プロジェクト価値評価 実装計画書

## 現在の評価形式

評価時に Codex が観点、判断基準、指標を選び、100点満点で評点する。Python が対象フォルダのファイル一覧と概要を作り、Codex が追加指定した資料を読み取り、渡した部分とそのハッシュを記録する。新しい評価と改善案の契約は v2 とし、同じプロジェクトの記録から v1 も開ける。再評価では前回と同じ観点と基準の点差を表示し、新しい観点で確認した変化も記録する。

以下は初版実装の計画。

## 目的と完了条件

対象プロジェクトの価値を複数の観点から評価し、次にどこを改善するか決める材料を残す。ProjectValueEvaluator の React 画面と評価の考え方を利用し、評価、差分計算、改善案の生成を Python に移す。記録は、負荷推定や SLO 評価と同じ操作で Kakudo の Project Store に保存する。

初版は `uv run dev` から開くローカル単一利用者向けのデモとし、対象ソースはローカルフォルダとする。次の四つを完了条件とする。

1. 負荷推定またはテスト計画で選んだフォルダを価値評価でも選ぶと、同じ `project_id` が選ばれる。評価と改善案は **評価を記録**・**改善案を記録** を押した時点で、そのプロジェクトの成果物になる。
2. 別の画面を開いた後やアプリを開き直した後も、**記録から開く** で評点、根拠、未確認事項、進捗の要約、保存済みの改善案を確認できる。元のフォルダの再選択は、新たに評価を実行するときに行う。
3. 再評価では使用した基点の評価をたどれ、同じ評価条件で比べられる場合に点差が出る。対象の Git のコミットが変わっていれば、記録を開くと表示される。
4. 記録先が開けない場合や保存が失敗した場合も、完了した評価と改善案を画面に保持し、契約 JSON を書き出せる。再送で同じ結果が増えず、ほかのプロジェクトに誤って保存されない。

## 1. 既存実装の調査結果

| 経路 | 確認した挙動 | 実装への反映 |
| --- | --- | --- |
| 負荷推定のフォルダ選択 | OS のダイアログで選んだパスを検査し、サーバー内でプロジェクトを解決する。応答の `project_record` で共通パネルの保存先を選ぶ。解決に失敗した場合は `null` を返し、選んだソースは引き続き使える。 [選択ルート](../examples/workload-analysis/routes.cjs#L228-L244) · [プロジェクトの解決規則](project-store-design.md#3-プロジェクトの解決) | 同じフォルダ検査と解決を使う。 |
| 負荷推定のスキャンと Profile | 計算後に利用者が種類ごとのボタンで記録する。Profile を保存する際、同じプロジェクトにある元のスキャン ID を `inputs` に送る。JSON ファイルと記録から同じ内容を復元できる。 [画面の実装](../examples/workload-analysis/app.js#L1257-L1288) · [記録の操作](../examples/workload-analysis/README.md#プロジェクトの記録) | 評価・改善案に記録ボタンを設け、使った評価を `inputs` で参照する。 |
| SLO 評価とテスト計画 | SLO 評価では読込元の Profile と評価を結び、結果を契約 JSON として保存する。テスト計画は計画器の出力を保存する。 [SLO 評価](../examples/performance-slo/app.js#L191-L210) · [テスト計画](../examples/test-optimization/app.js#L644-L653) | Python が返す契約 JSON を画面表示・ダウンロード・記録に共用する。 |
| 共通パネルとストア | パネルは `project_id`、`kind`、`producer`、任意ラベル、`inputs`、`payload` を共有 API に送る。Python の Project Store が、内容による重複判定、同一プロジェクト内の由来、保持件数、版の照合を扱う。 [共通パネル](../examples/shared/project-records.js#L160-L203) · [共有 API](../examples/shared/project-routes.cjs) · [Python ワーカー](../examples/shared/project-worker.py) · [ストア](../src/kakudo/project_store.py) | 記録の画面、HTTP API、Python ワーカー、SQLite を共用する。 |
| ProjectValueEvaluator 原版 | フォルダを開いたときに専用プロフィールを登録する。評価の終了時に履歴へ書き込み、改善案は保存済みの評価 ID から生成・保存する。画面は NDJSON で進捗を受け取る。 [画面の評価と選択](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/web/src/views/home-view.tsx#L778-L855) · [評価サービス](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/api/modules/evaluations/evaluation.service.ts#L138-L177) · [改善案の生成](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/api/modules/evaluations/evaluation.service.ts#L245-L298) | 終了時は結果を画面に置く。履歴を更新する契機は共通パネルでの保存成功とし、改善案生成には評価結果のスナップショットを使う。 |

調査時点の既存検証は、Project Store のテスト 25 件、共通パネルのテスト 2 件、負荷推定の記録を SLO・クラウド・データ配置で開く Chromium テスト 1 件が通過した。Chromium テストは `createApp` を直接呼ぶ経路で確認した。 [ストアのテスト](../tests/test_project_store.py) · [パネルのテスト](../examples/shared/project-records.test.cjs) · [デモ間の通しテスト](../tests/browser/demos.test.cjs#L2664-L2807)

## 2. 操作とプロジェクトの識別

1. **フォルダを選ぶ。** 既存の OS 選択処理を共用できる位置に移し、Python の `inspect_root` で正規化したパスとデバイス・inode を取得する。共通の `resolveProject` に `directory` として渡し、`project_record` と評価実行用の選択トークンを返す。同じパス、移動したフォルダ、コピーしたフォルダの扱いは Project Store の既存規則に従う。トークンは実行するフォルダを特定するために使い、記録の保存・再読込は `project_id` と成果物 ID で行う。 [フォルダ検査](../src/kakudo/project_files.py#L93-L99) · [記録の識別規則](project-store-design.md#3-プロジェクトの解決)
2. **評価する。** プロジェクトの目標、対象利用者、対象業務、対象外、評価軸をフォームで確認する。Python がその時点の条件を結果に含めて返す。画面には未記録の結果として表示し、任意ラベルを付けて記録できるようにする。評価条件は評価結果とともに保存し、同じ条件で始めたいときは過去の記録から復元する。
3. **改善案を出す。** 表示中の評価で観点を選ぶと、Python が評価時の条件、根拠、未確認事項を使って改善案を返す。未記録の評価からも生成と JSON 書出しができる。改善案をプロジェクトに記録する場合は、元の評価を先に記録する。画面上の評価と返却済みの成果物の `run_id` が一致したときに **改善案を記録** を有効にする。
4. **記録を開く、再評価する。** 共通パネルの **記録から開く** で保存済みの評価や改善案を開く。評価を再実行するときは、選んだフォルダと、比較に使う保存済み評価を画面に示す。比較元の評価が取り出せないときはその旨を表示し、利用者が基点を選び直すか、新規評価を実行できるようにする。
5. **ソースを切り替える。** 新しい選択が成立した時点で前の結果、保存先、基点とのひも付けを画面から外す。選択ダイアログのキャンセル時は、それまでの画面を表示する。プロジェクトの解決が失敗した場合は共通パネルの `setResolved(null, { fromSource: true })` を使い、前の保存先をクリアする。評価実行時のプロジェクト ID と現在の保存先が一致する場合に評価の記録を有効にする。ソースの統合は既存の統合操作を使い、確定後に保存先と履歴を読み直す。 [保存先の切り替え](../examples/shared/project-records.js#L205-L249)

## 3. 保存する契約と履歴

保存先は `KAKUDO_DATA_DIR`、`XDG_DATA_HOME`、既定ディレクトリの順で決まる既存の `projects.sqlite3` とする。2 種類とも通常のプロジェクト成果物として登録する。参照、ラベル、ピン留め、統合、出力は既存の操作を使う。 [保存先と保持規則](../examples/workload-analysis/README.md#保存先) · [API と CLI](project-store-design.md#cli)

| kind | schema_version | 主な payload 項目 | 保存時の inputs |
| --- | --- | --- | --- |
| `project_value_evaluation` | `kakudo.project-value-evaluation.v1` | `name`、`run_id`、実行日時、`profile`、`source_revision`、評価に使った資料の相対パスとハッシュ、評価基準とプロンプトの版、実行モデル、総合・観点別評点、根拠、未確認事項、次に集める証拠、比較結果、表示用の進捗 | 基点として開いた同一プロジェクトの評価 1 件。条件が違うという判定に使った場合も参照する。基点を指定しない場合は空。 |
| `project_value_improvements` | `kakudo.project-value-improvements.v1` | `name`、`run_id`、実行日時、`evaluation_run_id`、元の評価の `source_revision`、選択した評価軸、生成モデルとプロンプトの版、改善案の ID、対応する根拠と狙い、期待される変化、実行依頼文、確認項目 | 改善案の生成に使った同一プロジェクトの評価 1 件。 |

- JSON の `run_id` は処理完了時に一度割り当てる。完了後はスナップショットを保持し、保存の再送では同じ payload を使う。ストアが返す成果物 ID は保存後の参照に使う。実行し直した場合は別の `run_id` が付く。比較元や生成元は payload 内の安定した実行 ID と、ストアの `inputs` で確認できるようにする。プロジェクト統合時の成果物 ID の付け替えは、既存の `artifact_inputs` の処理に従う。 [重複判定と統合](../src/kakudo/project_store.py)
- 評価時に読んだ Git のコミットを、共通ストアが読み取る最上位の `source_revision` に `git:<SHA>` で置く。取得できない場合は空とする。資料ハッシュはモデルに渡した内容に対して計算する。履歴を開くと `source_revision` を表示する。`revision_status` が `different` のときは、評価時のコミットと記録に登録されたフォルダの現在のコミットが異なることを示す。統合したプロジェクトでは、再評価前に実際に評価するフォルダを表示する。 [版の記録と照合](project-store-design.md#走査時点の記録)
- ブラウザの保存は `POST /api/projects/artifacts` を使う。Node では新しい 2 種類を `producer: "project-value"` と組にして許可し、改善案には評価への参照を求める。Python の `KINDS` に 2 種類を追加し、保存と CLI 取込は評価・改善案の Pydantic 契約で検証する。由来を指定した保存では、同じプロジェクトの評価であること、参照先の `run_id` が payload の基点・生成元と一致することを保存トランザクション内で確かめる。新しい契約の検証は該当する種類の保存時に読み込む。既存の種類を扱う経路は標準ライブラリで動く。 [API の保存処理](../examples/shared/project-routes.cjs#L30-L63) · [ストアの保存処理](../src/kakudo/project_store.py#L428-L460)
- 保持は種類ごとの既存の整理規則に従う。ピン留めしていない新しい 20 件を基準にし、ピン留めまたはほかの成果物からの参照があるものは古くなっても残す。画面の一覧は共有 API の種類別の最新 50 件を使う。評価を開いたときは、改善案のメタデータの `inputs` でその評価に結び付くものを表示する。 [保持と一覧](../src/kakudo/project_store.py#L501-L507) · [一覧の上限](../src/kakudo/project_store.py#L555-L561)
- JSON の単体交換にはファイルの書出し・読込と既存の `kakudo projects import/export` を使う。`export` が出すのは payload なので、別のストアへ取り込んだものは単体で開ける記録として扱う。由来の線は、同じストアで `inputs` が指定されたときに作る。画面でファイルを開いた場合は共通パネルの `clearOpened` で、それまでの成果物とのひも付けを外す。 [CLI の入出力](../src/kakudo/project_cli.py#L112-L133) · [入力元のクリア](../examples/shared/project-records.js#L244-L249)

## 4. Python の評価処理と実行 API

実装は `src/kakudo/project_value/` に置く。評価データの Pydantic 契約、資料の収集、Codex の実行、差分と改善案を返すサービスをここから利用する。ブラウザのワーカーと `kakudo project-value evaluate` は同じサービスを呼ぶ。CLI の評価結果は同じ契約 JSON を標準出力に出し、記録には既存の `kakudo projects import` を使う。

- **評価入力。** README、LLM_CONTEXT、AGENTS、パッケージ・プロジェクト定義、上限付きのファイル一覧を既存の安全な読取処理で集める。ファイルは評価資料として渡し、資料中の記述で実行方法や権限を変えない。原版の既定 10 軸、名称、基本プロンプトを基点に移植し、評価軸の順序、条件、資料の対象範囲を結果に記す。実測がない項目は未確認事項と次に取る証拠に出す。 [原版の評価軸](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/shared/schemas/project.schema.ts#L3-L54) · [資料の取り込み](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/api/modules/evaluations/bundle-builder.ts#L171-L274) · [Kakudo の安全なファイル読取](../src/kakudo/project_files.py)
- **Codex 実行。** Python から `codex exec` を呼び、`--json` のイベントを画面用に変換し、`--output-schema` で得た最終応答を Python で検証する。制御した作業ディレクトリで、収集済みの資料を渡す読取専用の評価とし、Web 検索や対象プロジェクトの設定による外部ツール起動を無効にする。認証情報、CLI の生ログ、モデルの内部出力を成果物へ入れず、段階・時刻・利用者が読めるメッセージを進捗に記録する。欠損した観点、重複した観点、範囲外の点数、異常終了は実行エラーとして画面に返す。 [原版の実行条件](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/api/modules/llm/judge-client.ts#L589-L635) · [CLI の出力形式](https://learn.chatgpt.com/docs/non-interactive-mode#create-structured-outputs-with-a-schema)
- **再評価。** 保存済み評価は選択中のプロジェクトから明示した ID で読む。プロフィールの評価条件、プロンプトと評価基準の版、実行モデルとモード、証拠の対象範囲が揃う場合に、Python が総合点と対応する評価軸の差を求める。ソースが別コミットであることは比較結果に記す。比較条件が変わった場合は、変わった条件を表示して今回の結果を新しい基点にできるようにする。点差はモデルの評点の変化として示し、改善の受入は確認項目の実測で判定する。 [原版の差分処理](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/api/modules/llm/judge-client.ts#L485-L529)
- **改善案。** 評価のスナップショットと選択軸を検証し、その評価で確認した内容を入力とする。原版のタイトル、概要、実装の焦点、依頼文、期待変化を表示し、評価のどの指摘を受けた案かと、結果を測る確認項目を添える。開発計画見積に渡すときは、採用候補の改善案 ID、元の評価と観点、確認項目を使う。作業時間・費用・品質基準は見積入力で決める。 [原版の改善案の形式](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/shared/schemas/evaluation.schema.ts#L260-L298) · [開発計画見積の入力](../examples/development-planning/README.md#案件に合わせて入力する)

| HTTP | 入出力 |
| --- | --- |
| `POST /api/project-value/browse` | OS でフォルダを選び、`source_token`、表示用パス、名前、`project_record` を返す。キャンセルは 204。 |
| `POST /api/project-value/evaluate/stream` | 選択トークン、プロフィール、モデル設定、任意の比較元の成果物 ID を受け取る。NDJSON の `activity`、`result`、`error` を返し、成功時の `result` は評価の契約 JSON とする。 |
| `POST /api/project-value/improvements` | 評価の契約 JSON と選択軸、生成モデルを受け取り、改善案の契約 JSON を返す。 |
| `POST /api/project-value/read` | 読み込んだ契約 JSON を Python で検証し、表示できる形で返す。 |
| `GET /api/project-value/codex/status` | CLI の導入、認証状態、バージョン、利用可能な既定モデルを返す。モデルの指定が空欄なら、実行時の Codex カタログから選び、成果物には実行モデルを記録する。 |
| `GET /api/projects`、`GET /api/projects/{project_id}/artifacts?kind=…`、`GET /api/projects/artifacts/{id}`、`POST /api/projects/artifacts` | 共通のプロジェクトと成果物の一覧、取得、保存。 |

Node は既存の Host・URL の origin 検査と POST の Origin 検査を適用し、選択済みソースのトークンを解決して Python に渡す。評価時は負荷推定の行単位のワーカー中継と、既存サーバーの NDJSON 配信を利用する。切断・期限超過をワーカーへ伝え、Python が Codex を含む子プロセスを終了・回収する。評価中は保存用の書込みトランザクションを開かず、実行エラー後は前回の有効な結果から続けられるようにする。 [行単位のワーカー出力](../examples/workload-analysis/routes.cjs#L50-L63) · [NDJSON 配信](../examples/fermi-estimation/serve.cjs#L229-L250)

## 5. React の移植と配信

- 原版の評価、結果詳細、活動、改善案、設定の React 部品と CSS、日英の表示文を `examples/project-value/` に取り込む。原版のコミットと MIT の著作権表示を添える。 [原版のライセンス](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/LICENSE.md)
- 評価・改善案のリクエストは新しい API に接続し、Python の契約 JSON を既存表示用の型に変換する。プロジェクト選択と記録には、React から共通の `ProjectRecords.mount` を呼ぶ。既存の種類別一覧、任意ラベル、保存時の状態表示、重複の表示を使い、成功時のコールバックで成果物 ID を画面に戻す。基点と対象の変更で古い読込応答が現在の画面を上書きしないようにする。評価画面と設定画面は Kakudo の共通ヘッダー、デモ一覧、計算方法の説明を使い、左右の余白を共通の `demo-shell` にそろえる。 [共通レイアウト](../examples/shared/demo-layout.css) · [共通パネル](../examples/shared/project-records.js) · [原版の Hono 接続](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/web/src/api.ts#L73-L104)
- Vite のベースパスと React Router のベースパスを `/project-value/` にそろえる。ロックファイルで依存を固定し、既存デモの準備経路から必要時にビルドする。ビルド済みの `index.html` と `assets/` はこの配下で配信し、設定画面など明示した画面パスは再読込できるようにする。既存の静的ファイル配信は一段のパスだけを認めているため、このデモ専用にビルド出力を扱う経路を追加する。ビルドに失敗した場合はデモ入口で準備手順を表示し、既存デモは開ける状態にする。 [現行の静的ファイル配信](../examples/shared/serve-demo.cjs) · [原版の Vite 設定](https://github.com/ugnoguchigxp/projectValueEvaluator/blob/efc7262183f9bcf24f1402509ca3dfde2da26cd6/vite.config.ts)

## 6. 実装順と合格条件

| 段階 | 変更 | 合格条件 |
| --- | --- | --- |
| 1. 保存契約とストア | 2 種類の契約、Python と Node の許可リスト、共通パネルと CLI の種類名を追加する。既存の Kakudo DB を同じスキーマで開く。 | 固定 JSON で保存・再読込・CLI 出力が一致する。同じ payload の再送は `duplicate` と同じ ID を返す。別プロジェクトの参照、参照先の種類や実行 ID の不一致、壊れた payload は拒否する。複数種類の保持、ピン留め、フォルダ移動と統合で既存の結果と由来が読める。 |
| 2. 評価と改善案の Python サービス | 資料収集、成果物の生成、Codex の実行、差分、CLI を追加する。 | 代替の Codex 実行器を使い、初回の差分は空、同条件の固定応答で総合 70 点から 76 点への差は +6 点、評価軸別の差も一致する。基準またはモデルが異なる回には条件の違いが出る。評価軸の欠損、異常終了、期限超過後に再試行できる。改善案は、その評価で選んだ観点と根拠を参照する。 |
| 3. 共有 API と React の結合 | 評価ルート、ワーカー中継、画面の記録パネルと配信を接続する。 | `createApp` とテスト用の保存先で、負荷推定と価値評価が同じフォルダに同じ ID を返す。NDJSON の進捗が完了前に届く。評価成果物は実行完了時点で 0 件、**評価を記録** の後に 1 件。異なる Origin の POST は 403、選択トークンの失効時はフォルダを選び直せる。切断時は子プロセスが終了する。記録先が 503 のときは未記録の結果を保持し、別プロジェクトを選ぶと現在の結果の記録ボタンは無効になる。 |
| 4. ブラウザでの通し確認 | ビルドした画面をデモ入口から開き、評価の一周を確かめる。 | 合成リポジトリでフォルダ選択、評価、記録、観点指定の改善案、再読込、再評価を順に行う。コミットを変えた後に旧評価を開くと表示が出る。保存先が使えない場合でも実行結果と JSON が利用できる。Codex に接続できる実環境では Kakudo 自身で評価を一件実行し、改善案を一件、開発計画見積の確認項目へ落とし込む。 |

結合確認は既存の `createApp` と一時ディレクトリを用い、既存の負荷推定から SLO・クラウド・データ配置への通しテストも実行する。外部モデルの評点の一致は固定応答の検証で担い、実モデルの通し確認では結果の形式、根拠の表示、保存と再読込を確かめる。最後に実装差分全体と、既存の成果物を使う経路を照合する。 [既存の通しテスト](../tests/browser/demos.test.cjs#L2664-L2807)
