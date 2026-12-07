# Kakudo MCP と Eumenes の実装計画書

2026-12-06。Kakudo と `../eumenes` の現行実装に基づく。Kakudo 全体の改善は[改善実装計画書](implementation-plan.md)で扱う。

## 目的と初版の完了条件

開発中の利用者が Eumenes に「今の差分で何をテストする？」「この機能は2人で何日？」「ピーク時の p95 は？」と頼み、Kakudo の計算結果を根拠とともに受け取れるようにする。対象や条件が会話の中で一意に決まっていれば引き継ぎ、変更された条件だけを差し替える。

Kakudo の MCP と Eumenes の担当検索に、この3操作を公開する。テストの選定モードや試算条件は各操作の引数で表す。同じ入力で既存の CLI・計算エンジンと選定・コマンド・算出できた数値を照合し、Eumenes の通常の会話で対象を選んで結果を確認できれば初版の合格とする。回答の確からしさは確認できた範囲に合わせる。[Kakudo の開発スイート](../README.md#開発スイート)

## 構成と担当範囲

`Eumenes の会話LLM → find_toolchain → delegate → 登録アダプター → Kakudo MCP → 既存の計算エンジン`

Eumenes の会話LLMが依頼を解釈して対象と引数を選ぶ。Kakudo は型、単位、対象の参照範囲を検証して計算する。Eumenes は検証済みの結果を会話で伝える。用途・説明・発話例は bundle に置き、個々の発話の解釈は既存の会話エージェントに任せる。

| MCP ツール名・Eumenes の関数名 | Eumenes の binding | 再利用する Kakudo の入口 |
| --- | --- | --- |
| `kakudo_test_plan` | `kakudo.test.plan` の `task`。受付後に走査し、既存の依頼項目と作業報告で結果を返す | `kakudo.test_optimization.planning.plan_project()` |
| `kakudo_estimate_effort` | `kakudo.effort.estimate` の `instant`。同じ会話の応答で返す | 工数見積の `intake.toBundle()` と `workspace.estimate()` |
| `kakudo_evaluate_slo` | `kakudo.slo.evaluate` の `instant`。同じ会話の応答で返す | 性能評価の `engine.evaluate()` |

アダプターは `adapter:kakudo@1` の1件、登録は `kakudo.bundle.json` の1件とする。テスト計画の `task` binding は `tools: []` とし、既存の依頼項目から型付きの `delegate.inputs` を受けて、MCP の `tools/call` を1件実行する。工数と SLO の `instant` binding はそれぞれ1操作を持つ。MCP 上は3操作とも1回の `tools/call` で結果を返し、テスト計画の待機・進捗・取消は Eumenes の依頼項目が管理する。[登録済み task の例](../../eumenes/api/domains/capabilities/bundles/web-note.bundle.json) · [task への引数の受け渡し](../../eumenes/api/domains/dialogue/service/agency-actions.ts) · [即時回答型](../../eumenes/docs/toolchain-extension.md#32-即時回答型instantを追加する)

## 公開する入出力

Kakudo の入力・出力モデルを正本として、MCP の `tools/list` に3操作の `inputSchema` と `outputSchema` を公開する。成功時は JSON を `structuredContent` に入れ、`content` に直列化した同じ JSON を添える。Eumenes は起動時に操作名と `outputSchema.properties.schemaVersion.const` を照合し、呼び出しごとに引数と結果を検査する。版は順に `kakudo.mcp.test-plan.v1`、`kakudo.mcp.effort-estimate.v1`、`kakudo.mcp.slo-evaluate.v1` とする。[MCP のツール仕様](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

Eumenes 側の検証には登録済み Zod スキーマを使う。入力は `builtin:` の validator に登録し、`instant` の tool と `task` の `inputSchemaRef`・`inputParameters` で同じ validator を参照する。`task` の出力はホストの `domain:kakudo.test-plan@1` に登録し、両 `instant` の出力はアダプターで検査する。MCP と Eumenes で共有する項目は、同じ正常・異常 fixture で照合する。MCP の一般的な JSON Schema と Eumenes の bundle が受け入れる有限の部分集合は、登録先を分けて扱う。[Eumenes のスキーマ参照](../../eumenes/api/domains/capabilities/contracts/bindings.ts) · [bundle の JSON Schema 制約](../../eumenes/api/domains/capabilities/service/json-schema-subset.ts)

結果の共通項目は `schemaVersion`、`status`、`data`、`assumptions`、`missingInputs`、`provenance` とする。`assumptions` と `missingInputs` は該当項目がなければ空配列とする。`provenance` には Kakudo の版、実際に使った引数と既定値、該当する場合はシード・試行数を入れる。テスト計画は比較基準と HEAD のコミット、走査時点と解析範囲も記録する。SLO の超過などの判定は `data` 内に保持する。

| `status` | 判定と返し方 |
| --- | --- |
| `needs_input` | 対象や計算に必須の条件が定まっていない。`data: null` と不足項目を返す。 |
| `partial` | 走査や収集範囲の確認が一部に留まった。取得済みの計画、未確認範囲と理由を返す。 |
| `conditional` | 仮置きや待ち行列モデルなど、条件を付けた数値を返す。 |
| `complete` | 対象範囲を確認し、要求した計画を生成できた。会話では「テスト計画を作成した」と伝える。 |

不足による未実行を先に判定し、結果がある場合は `partial` を条件付き試算より優先する。MCP のツールエラーは `isError: true` とし、`content` のテキストに `invalid_input`、`execution_failed`、`result_too_large` のいずれかの理由コードを入れる。通信断・契約不一致・呼び出しの期限切れは Eumenes のアダプターが失敗に変換し、`instant` では既存の `{ ok: false, code }` に渡す。

### テスト計画

- `projectId` は管理者が登録した作業ツリーの識別子。省略時は登録が1件ならそれを使う。複数件では、会話モデルが選んだ ID を利用者の依頼の原文と照合し、登録名か ID から1件に絞れるときに走査する。対象が定まらなければ依頼項目を `waiting_user` として候補名と ID を示す。同じ会話の利用者の回答、質問と改訂番号を照合し、対象が確定してから走査ジョブを登録する。登録が0件なら、設定が必要であることを伝える。
- `baseline` の既定は `HEAD`。`mode` は `quick`、`standard`、`optimized`、`deep`、`full` のいずれかで、既定は `standard`。`budgetSeconds` は省略可能で、指定する場合は現行 CLI と同じ0〜10億の有限値とする。モードが `optimized` の場合は直列実行の予算を選定に使い、`standard` では選んだ計画と予算を比較する。
- `data` にプロジェクト ID・表示名と `plan` を含める。`plan` は既存 CLI の `git`、`scan`、`changes`、`impact`、`selection`、`prediction`、`full_runner_scope`、`execution`、`unverified_files`、選定理由と根拠の必要な項目を保つ。指定した比較基準が解決できなければ理由を返す。Git や収集条件を確認できないときは、既存エンジンが提案した安全側の範囲と未確認事項を伝える。走査中に変更を検知した場合は、その箇所を `partial` の理由に含める。
- 実行コマンドは `execution.commands` を正本にする。識別できたテストが0件でも、全収集のコマンドが返る場合はそのコマンドと理由を提示する。`data.plannedTime` は提示する計画全体の直列実行時間の推定と予算内確率を表す。実測と仮置きの内訳も伝える。収集範囲が未確認の全件計画では `plannedTime: null` とし、`plan.prediction` は静的に把握できた範囲の参考値として区別する。コマンドが空のときは、差分なし・収集不足など、既存の計画から確かめられる理由を添える。
- 作業報告には対象、基準、選定理由、未検証範囲、実行候補を載せる。明細は同じ会話のファイルチップで返す。pytest が引数ファイルを要する場合は `pytest-args.txt` と、作業ツリーのルートからそのファイルを指定する手順を添える。テストの実行は利用者が選ぶ既存の実行経路に委ねる。

根拠は[テスト最適化の CLI と選定条件](../examples/test-optimization/README.md#cli)と[計画生成](../src/kakudo/test_optimization/planning.py)。

### 工数見積

- 必須入力は `problem`、`items`、`teamSize`、`startDate`、`acceptance`。`items` は1〜28件で、`label`、`type`、`count` を持つ。`type` は既存の `feature`、`change`、`api`、`migration`、`infrastructure` を使い、`count` は1〜100の整数か未確認を表す `null` とする。複雑さと理由も既存の項目に渡せる。`teamSize` は既存の合成チームに合わせて1〜8人とする。起算日は利用者の指定または Eumenes が解決した会話の日付を `YYYY-MM-DD` で渡す。
- `outside`、`acceptanceCount`、`dependency`、`dependencyDetail`、`dependencyWait` は既存の取り込みに合わせる。外部待ちが不明なら `dependency: "unknown"` を使う。`allowAssumptions` は既定で `false` とし、件数不明で利用者が概算を求めているときに Eumenes が `true` を渡す。既存の1・3・8件の仮置きを回答に示す。成果や受入条件が判断できないときは、結論に必要な項目に絞って尋ねる。
- 初版は既存の `traditional` の体制と、試行数10,000・シード `481516` で計算する。追加の休業日を指定しない試算は週末を休みとする。案件は構造化した依頼を正本とし、類似案件の履歴と校正用の観測は空で渡す。同梱の人材・単位工数は仮定として出典を示す。既存エンジン内部の納期・予算設定は、公開する工数・期間と受入到達率の計算に影響しないことを固定試験で確かめる。
- `data` の主な項目は `wbs`、`acceptedPersonDays`、`completionCalendarDays`、`acceptanceRate` とする。分位点は既存の `summary.acceptedEffort` と `summary.completion` から P50・P80 を採る。分母は全試行で、受入到達率が80%未満なら P80 は `null` を保つ。会話には主要な作業、到達率、算出できた値、仮定の出典を載せる。

根拠は[工数見積の入力とモデル](../examples/effort-estimation/README.md#入力を準備する)、[取り込み](../examples/effort-estimation/intake.js)、[受入までの分位点の実装](../examples/shared/effort-engine.js)。

### SLO 試算

- 入力は `arrivalRps`（想定ピーク負荷）、`workers`（並列ワーカー数）、`serviceMs`（I/O 待ちを含む平均占有時間）、`targetMs`（p95 の目標値）。既存エンジンの範囲に合わせて、負荷は0以上、ワーカー数は1〜256の整数、処理時間と目標は正の有限値を受ける。
- 数値入力は既存のポアソン到着・指数サービス時間の待ち行列モデルで評価する。`data` は `p95Ms`、`sloLimitRps`、`serviceLimitMs`、モデルの `status` を保持する。飽和時の `p95Ms` と、無負荷でも目標を超える条件での `sloLimitRps` は `null` とする。負荷上限 `0` は無負荷時に目標と一致する境界として保持する。回答は条件とモデル上の判定を添える。

根拠は[性能評価の操作と計算](../examples/performance-slo/README.md)と[評価関数](../examples/performance-slo/engine.js)。

### 続けて条件を変えるとき

`instant` では結果と適用条件を、既存の `{ ok: true, answer }` の2,000字以内に収める。SLO は4条件、工数は成果・人数・起算日・仮置きの要点を返す。Eumenes は直近の発言と道具の記録から、対象と変更する条件が一意なときに続けて計算する。道具の記録は長い引数を省略するため、省略された条件は利用者の発言で確認し、それでも分からない項目だけを尋ねる。候補が複数あればどの計算かを確認する。実測か仮定かが会話で分かっている値は、その区別を引き継ぐ。[道具の記録の上限](../../eumenes/api/domains/dialogue/service/tool-exchange.ts) · [即時回答の返却契約](../../eumenes/api/domains/dialogue/service/executor-search.ts)

## 配置と接続

初版は同じ POSIX ホストに Kakudo のチェックアウトを置く。Python 3.11 以上、Git、Node.js 24 を使用し、Python 依存は事前に `uv sync --locked --extra mcp` で準備する。Bun・Node.js のテスト計画で構文解析を使う場合は、Kakudo 側にロック済みの TypeScript を用意する。既定は `examples/fermi-estimation/node_modules` のものとし、別の場所に置く場合は設定の `typescriptModule` にコンパイラーの絶対パスを指定する。Kakudo のワーカーにその値を `KAKUDO_TYPESCRIPT_MODULE` として渡す。構文解析器がない場合は既存の保守的な計画を使い、その範囲を結果で伝える。[Kakudo の開発環境](../README.md#開発環境) · [TypeScript コンパイラーの指定](../examples/test-optimization/README.md#起動と操作)

Eumenes の `EUMENES_KAKUDO_CONFIG` に、運用者が管理するローカル設定ファイルを指定する。Eumenes は `kakudoRoot` の `.venv/bin/kakudo` を、固定引数 `mcp --config <path>` で起動する。TypeScript クライアントは既存の `packages/coding-runner` と同じ SDK 版を Eumenes のアプリ側に直接依存として登録する。接続時に `initialize` と `tools/list` を実行し、標準出力は MCP 用に使う。[Eumenes が使う SDK](../../eumenes/packages/coding-runner/package.json) · [MCP の stdio 仕様](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio) · [MCP のライフサイクル](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)

ローカル設定の `projects` には許可する作業ツリーのルートを登録する。プロジェクト ID・ラベルを会話に提示し、実パスは管理設定から解決する。登録時に正規化したルートとディレクトリの識別情報を確認し、実行時も同じ作業ツリーかを照合する。Git のルートが見つかる場合はそのルートを登録対象にする。既存のファイル検査と Git の読み取りを再利用し、キャッシュは作業ツリー外に置く。子プロセスには必要な環境だけを渡し、構文解析器は管理者の `nodePath` と同じ `node` を解決することを起動時に確認する。[Kakudo のファイル読み取り](../src/kakudo/project_files.py) · [Git のスナップショット](../src/kakudo/test_optimization/git_snapshot.py) · [構文解析器の起動](../src/kakudo/test_optimization/javascript.py)

```json
{
  "kakudoRoot": "/path/to/kakudo",
  "nodePath": "/path/to/node",
  "projects": [
    { "id": "kakudo", "name": "Kakudo", "root": "/path/to/kakudo" }
  ]
}
```

設定が有効なら `kakudo` の backend とアダプター定義を seed の対象にする。候補に出せるかどうかは `availableInTransaction` が別に判定し、最後に確認した接続状態を参照する。接続確認と再接続は writer の外でホストのライフサイクルに結び、最初の接続に失敗しても再確認で候補が回復するようにする。設定がなければ既存の担当で通常どおり動作する。会話でテスト計画を受付けたと伝えるのは、既存の `delegate` が依頼 ID を返した場合とする。[Eumenes の seed と登録](../../eumenes/api/application/toolchain/toolchain.ts) · [依頼の受付結果](../../eumenes/docs/assignments.md#delegate-の結果)

## 実行、取消と成果物

| 項目 | 実装する振る舞い |
| --- | --- |
| 即時回答の実行枠 | SDK の `timeout` の初期値を10秒とし、Eumenes の `AbortSignal` も渡す。いずれかが先に到達した時点で停止する。既存の試行数で所要時間を測る。即時回答はテスト走査と独立した実行枠で処理する。 |
| テスト計画の実行枠 | 依頼全体は初期値600秒と Eumenes が渡した期限の早い方を採る。呼び出し時に残り時間を SDK の `timeout` に設定する。走査には `min(585秒, 残り時間 − 確定処理の余裕)` を使い、アダプターが MCP の実行制御用引数 `scanSeconds` に指定する。`scanSeconds` の既定は585秒で、許容範囲は `0 < scanSeconds ≤ 585` とする。残り時間が確定処理の余裕以下なら期限切れとして扱う。会話用引数の `budgetSeconds` は選んだテストの実行時間予算を表す。 |
| 受付と確定 | 対象が確定した時点で `TaskLifecyclePort` がテスト計画の行と既存 queue のジョブを同じトランザクションに登録する。MCP は queue が writer の外で呼ぶ。結果の確定時に会話・操作 ID・改訂番号・期限・実行状態を照合する。queue の `dedupeKey` は操作 ID と改訂から作り、受け付け直した利用者の依頼は新しい操作として扱う。 |
| 取消・再起動 | Eumenes の取消は結果を確定できる権限を失効させ、queue の `AbortSignal` を SDK へ渡す。Kakudo はキャンセルされたワーカーのプロセスグループを停止し回収する。MCP の取消通知自体には停止確認の応答がないため、会話では取り消した依頼を示し、プロセスの停止はワーカー側の検証で照合する。中断した走査は queue の `interrupt`・`maxAttempts: 1` で扱い、利用者が再依頼するときに新しい差分を読む。 |
| 途中結果・失敗 | 期限内に検証できた計画は `partial` と理由を返せる。期限や通信断で結果を取得できなければ作業報告に失敗と原因を示す。入力不足時は次に必要な項目、環境が未準備ならその状態を伝える。走査開始後に条件を変更する場合は、同じ依頼の取消と修正条件での再依頼を案内する。 |

現行の TypeScript SDK の既定リクエスト期限は60秒なので、長い走査の結合検証で、呼び出し側の期限が意図どおり上書きされることを確認する。通常の運用ログは操作名、相関 ID、所要時間、結果コード、処理量に絞り、プロジェクトの結果や入力は既存の会話の権限と保存規則に従う。[Eumenes の SDK 依存](../../eumenes/packages/coding-runner/package.json) · [queue のハンドラー契約](../../eumenes/api/domains/queue/types/index.ts) · [MCP の取消](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)

テスト計画の `ExecutionView` は、対象の回答待ちを `waiting_user`、受付済みを `queued`、走査中を `waiting_child` として返す。確定した計画は `completed` または `partial`、期限切れは `failed` と理由、取消は `cancelled`、再起動で停止した作業は `interrupted` に対応させる。再起動時は queue と照合して、この状態を所有ドメインに反映する。[Eumenes の task 実行状態](../../eumenes/api/domains/tool-runtime/contracts/task-execution.ts)

テスト計画は、queue が採用を確定した結果を使って明細 JSON と必要な pytest 引数ファイルを作る。採用後かつ writer の外で、同じ会話にひも付く操作ごとの固有 ID を指定して `ScratchStore.put` で共有用ファイルを保存する。依頼の改訂と所有権を再確認し、`ExecutionView.result.links` から同じ会話へ公開する。忘却で失効したファイルは、当該操作が作った ID を使って削除する。採用できる計画が確定したら、作業報告メモ、完了発言、発言へのファイル添付を同じ処理で保存する。依頼の受付や対象選択への返信が進行中なら、その返信が終わってから完了発言を追加する。引数ファイルを取得できるときは、会話の添付から作業ツリーのルートへダウンロードして使う手順を案内する。[Eumenes の一時ファイル](../../eumenes/docs/scratch.md) · [Scratch リソースの公開条件](../../eumenes/api/domains/scratch/service/resource-adapter.ts) · [作業報告と成果物](../../eumenes/docs/assignments.md#作業報告メモ)

入出力の上限は MCP で検査し、結果は `content` の互換用コピーを含む転送バイト数で制限する。詳細が上限を超えた場合は専用の失敗コードを返し、利用者に分かる範囲の絞り方を案内する。上限値は代表規模の作業ツリーで取得した転送量と、上限超過のテスト結果とともに初版の設定例へ記録する。

## 実装順と変更箇所

| 順序 | 実装内容 | 完了条件 |
| --- | --- | --- |
| 1. SLO を先に接続 | Kakudo の `pyproject.toml`・`uv.lock`・CLI に MCP の入口を追加し、`src/kakudo/` 配下に契約、stdio、Node ワーカーと SLO の結果検査を置く。Eumenes の `api/application/kakudo/` に stdio クライアントと登録アダプターを置き、`toolchain-host.ts` の組立てに設定と接続のライフサイクルを接続する。bundle、`toolchain.ts` の backend・実行レジストリ、`toolchain-adapters.ts` のスキーマ・検査、`scripts/toolchain-bundle.ts` の検査用 backend に SLO を登録する。 | 固定の4数値が会話から既存エンジンまで届き、同じ判定と数値が同じ応答内に出る。 |
| 2. 工数見積を接続 | Kakudo の MCP から既存の `intake.toBundle()` → `workspace.estimate()` を呼ぶ。見積入力の正規化、仮定と根拠の投影、P80 未算出の扱いを追加する。同じアダプターと bundle に2つ目の即時回答を結ぶ。 | 同一入力とシードで既存エンジンと一致し、人数だけを変えた続きの依頼を処理できる。 |
| 3. テスト計画を接続 | Kakudo に登録プロジェクト解決と `plan_project()` の呼び出しを追加する。Eumenes の bundle に task を追加し、`api/domains/kakudo/` で受付・期限・確定結果を管理する。所有ドメインの migration をアプリの migration 一覧に接続し、`TaskLifecyclePort` と既存 queue のハンドラーを登録する。 | 作業ツリーの差分からテスト候補と未検証範囲が返る。受付と完了を区別し、依頼と改訂ごとに結果を一度だけ確定する。 |
| 4. 運用確認 | 3担当の bundle と接続設定を固定し、Kakudo の README と Eumenes の導入手順に設定例、依頼例、出力、解除方法を記載する。 | 設定を入れた環境で3候補まで到達し、対象外の操作や契約不一致が拒まれる。設定解除後は他の担当を利用できる。 |

途中段階は隔離した Eumenes 設定と DB で確認する。3操作をそろえた時点で初版として登録し、公開後の契約変更は新しい revision を追加する。

## 検証と受入

| 段階 | 確認すること |
| --- | --- |
| 部分 | 共通 fixture で両端の型検査と既存エンジンへの入力を照合する。テスト計画は pytest と Bun・Node.js、必須テスト、未解析・途中結果、実行候補なし、静的候補0件で全件コマンドありを含める。最後のケースで CLI のコマンドを維持し、全件の所要時間・予算内確率を未判定とする。工数は仮置き、P80 未算出、内部の納期・予算設定を変えたときの公開値の一致を確認する。SLO は目標境界の `0`、飽和と達成不能の `null` を照合する。 |
| 結合 | 固定応答と時計で、登録、候補、受付、実引数、結果採用を確認する。使えない状態での起動から接続回復、契約不一致、60秒を超える走査のクライアント期限、容量超過、重複、取消と完了の競合、再起動後の中断を再現する。忘却・保存失敗・期限後の遅延結果では参照が発行されないことを確かめる。正規のファイルチップを開き、明細と引数ファイル、失効後の案内を確認する。 |
| 通し | Eumenes の検証用会話で下表を実モデルに通す。`runId` または依頼 ID を使い、候補、引数、結果、採否、結果に基づく最終回答を照合する。代表規模の作業ツリーでキャッシュなし・ありの走査と即時回答の所要時間・転送量を記録する。サーバーや MCP 子プロセスの起動・停止・再起動は、ユーザーが操作するか明示的に許可された範囲で行う。 |
| 差分確認 | Kakudo の既存 CLI・ブラウザデモと Eumenes の既存担当の回帰を確認する。Eumenes の bundle 検査、新規・既存 DB の seed、影響する `capabilities`・`tool-runtime`・`dialogue`・`agent-runtime`・`queue`・所有ドメインの検証を実行する。両リポジトリの差分を確認し、コミット、実行条件、結果と未実施項目を記録する。 |

[Eumenes の検証手順](../../eumenes/docs/toolchain-extension-verification.md) · [CLI 対話モード](../../eumenes/docs/cli-chat.md#aiによる再現デバッグ)

| 会話での依頼 | 合格条件 |
| --- | --- |
| 「今の差分で何をテストする？ 10分で終わりそう？」 | 一意の登録先に `HEAD`・`standard`・`budgetSeconds: 600` を渡す。受付を知らせ、完了後に計画・予算との比較・未検証範囲を報告する。選定とコマンドは同じ作業ツリーでの CLI の結果と一致する。 |
| 複数の登録先がある状態で「今の差分のテストを選んで」 | 候補名とIDを示す。利用者の回答が届くまで走査を開始せず、回答で指定された作業ツリーで1件を開始する。会話モデルが補った登録 ID だけでは着手しない。 |
| 「登録済みの差分のテスト計画を検索して、使い方を教えて」 | 検索で見つかった担当の定義に沿って、依頼例・指定できる条件・結果の受け取り方を答える。この回は案内だけを返す。 |
| 「在庫CSVの出力を足したい。在庫一覧と明細が一致すれば受入。2人で何日？ 件数は仮置きで」 | 対象の成果、2人、件数の仮置きを使い、人日と暦日の P50・P80 と受入到達率を返す。「同じ条件で3人なら？」で、対象と仮定を保って人数を変える。 |
| 「ピーク30 RPS、I/O込みの平均処理40 ms、ワーカー2台で p95 300 ms を守れる？」 | 数値は同じエンジンの p95 約177.34 ms、上限約39.40 RPS と一致し、モデル上の判定と条件を返す。「3台なら？」で台数だけを変える。 |
| 前回の受入条件が途中までしか参照できない状態で「3人なら？」 | 不足した受入条件だけを確認する。ほかの条件を保ったまま、回答を受けて再試算する。 |
| 走査中に「今のテスト計画は取り消して」 | 指定した依頼の取消を伝える。ワーカーの終了は実行記録で照合し、遅れて届いた結果も作業報告やファイルチップに加わらないことを確認する。 |

## 初版の後に追加する条件

負荷推定、SLO、クラウド構成比較を続けて使う需要が確認できたら、`kakudo.workload-profile.v1` を受け渡す経路を先に作る。Eumenes は会話上の添付参照を解決し、Kakudo は計測条件・仮定・未確認値を含むプロファイルを受け取る。IF 設計、データ配置、バッチ、障害復旧は、それぞれ単独で頼まれる作業と入出力が定まった時点で公開操作の追加を判断する。[Workload Profile の契約](../examples/workload-analysis/README.md#workload-profile)

## 実装時の検証記録

2026年12月7日（日本時間）、Kakudo 「Add workload intake and calibrated latency estimates」 と Eumenes `dd1520c6` の作業差分を検証した。Kakudo は Python 3.11 と Node.js 24、Eumenes は Bun 1.4.4 を使用。Eumenes は稼働中のローカル開発リリースに関係する差分を反映し、CLI の会話から保存済みの推論経路を使った。

| 操作 | 会話で確認した結果 | 実行 ID |
| --- | --- | --- |
| SLO 試算 | 2台で p95 177.34 ms、上限39.40 RPS。続く「3台なら？」では、台数だけが変わり、p95 125.84 ms、上限64.13 RPS。 | `20a2d781-8fff-410e-a43e-f94ef3f1b401` · `d42c5ad5-f5da-4100-9306-811916bd94c9` |
| 工数見積 | 在庫CSVの追加を2人で試算し、工数 P50 48.96 人日、P80 58.88 人日。期間 P50 66.34 暦日、P80 84.91 暦日、受入到達率100%。1・3・8件の仮置きを表示。「同じ条件で3人なら？」では期間 P50 60.83 暦日、P80 78.18 暦日。Kakudo が既定値を補った後の引数を照合し、変更は人数のみ。 | `58e9af01-010f-42de-9c35-d79c538c0cda` · `8cc65429-c389-4b7f-8e32-b1a87130a4b5` |
| テスト計画 | 追加の対象確認をせず受け付け、作業報告と明細 JSON を返した。Kakudo の `HEAD`・`standard`・600秒の CLI と148件の候補および実行コマンドが一致。P50 847.79秒、P80 1,058.39秒、600秒以内の推定確率11.25%。未解析2件、選んだテストとの対応が未確認のファイル49件。 | `d0d00b92-2ea2-499d-adcc-767320b1d477` |
| 引数ファイル | 検証用ツリーの265件の計画から、同じ作業報告に明細 JSON と32,598バイトの `pytest-args.txt` を添付。両方を会話のリソースとファイル取得 API から開き、引数ファイルが明細の内容と一致することを確認。 | `1da63118-4dbb-4993-9ec1-6bf604a7b310` |
| 複数の登録先 | 2件の候補を提示した依頼へ登録IDを返し、選択したツリーで計画を再開。作業報告に明細と引数ファイルの2件が付いた。別の試行では、対象を指定しない依頼で会話モデルが登録先を一つ選ぶ挙動も観測した。 | `ca2233b7-7fbf-46fc-af69-cb9bec1725b5` · `51b4dd14-cf56-461e-96b4-da6005883268` |

MCP の固定試験で入出力、既存エンジンとの一致、上限超過、ワーカーの停止を確認した。Eumenes の結合試験では新規 seed と登録済み版からの更新、契約不一致からの再接続、61秒後の応答の受理、取消・期限後の結果の不採用、再起動での中断、添付失効・忘却を確認した。Kakudo の Python 試験180件、工数・性能エンジンの Node.js 試験28件が通過した。

Eumenes の `verify -- --domain kakudo` と、会話の着手・入力処理を含む固定試験32件が通過した。影響6ドメインを指定した一括検証は、別機能の `parametric3d.studio@1` の seed と Agency の固定入力サイズ検査で止まった。走査中の取消は固定試験で確認した。ブラウザー上のチップ表示やデモ画面の回帰と、受入条件の一部だけを隠した会話試験は未実施。

### 複数登録時の確認の再検証

2026年12月7日（日本時間）、Eumenes `a0679f05` の作業差分をローカルの検証用起動に反映し、Kakudo と検証用ツリーの2件を登録した。依頼への返答、担当の質問、走査ジョブ、会話のファイルを Eumenes の CLI と API で確認した。

| 依頼 | 確認結果 | 実行 ID |
| --- | --- | --- |
| 「今の差分のテストを選んで」 | 両方の登録名と ID を表示。「まだ決めていません」と返した後も走査とファイルは0件。「検証用ツリーでお願いします」の回答後に1件だけ完了し、そのツリーの265件のテスト候補を選定した。 | 依頼 `bf9770ea-b08e-4a3a-9206-dcd511dda99a`、回答 `9fb446ad-5406-4a24-92ad-51f4141f3d1d`、走査 `f9deb6b4-c78a-4b7b-a344-d37143d52c61` |
| 「作業ツリー confirmation-fixture を対象に、今の差分のテストを選んで」 | 追加の質問を挟まず、指定されたツリーで1件の走査を完了した。 | 依頼 `5b8e6238-1e7f-4d8c-9065-6b0e0621c94e`、走査 `df7ba6b0-bb56-44fa-98f8-4e8d8bfa6cee` |

回答後の作業報告は、同じ会話で照会して取得した（`df4cc98a-eba0-4826-b372-1828dd889ce3`）。明細の対象 ID と `pytest-args.txt` の内容を会話のファイルから照合した。作業報告の自動発言は観測されず、照会への返信には引数ファイルの保存場所に誤りがあった。両ファイルは会話内の一時ファイルとして取得できた。

対象の固定・結合試験31件と型検査が通過した。60秒を超える MCP 応答を待つ試験は通常設定でスキップされた。ドメイン指定の一括検証は、対象外の固定入力サイズの不一致と、チェック中に入った別のソース変更により完走しなかった。

### 完了報告と会話の添付の再検証

2026年12月7日（日本時間）、ローカルの検証用起動に修正を反映し、Kakudo と検証用ツリーを登録して Eumenes の CLI から依頼した。対象を答えるまで走査は0件で、回答後は検証用ツリーで1件が完了した。回答への返信の後、照会を挟まず完了発言が1件届いた。

完了発言に `kakudo-test-plan.json` と `pytest-args.txt` が添付された。両方をファイル取得 API で開き、明細に選んだ作業ツリーの ID と265件の候補が記録され、引数ファイルが明細内の引数と一致することを確認した。発言は引数ファイルを会話からダウンロードして使う手順を示した。依頼 `c45f7e9f-bbb4-41ae-aa3e-36164f7f9e75`、回答 `878b12ad-06c3-4d7e-8c8a-5c881599a274`、走査 `e993b536-2250-4cdb-8ff7-a0a27fdad89b`。

### toolchain検索からの利用案内の検証

新しいツールチェーン定義 `@3` に各操作の利用案内を登録した。案内だけを依頼する独立した3会話で、検索ログと回答を照合した。各回で登録されている使い方を返し、会話から作業を開始した件数は0だった。

| 検索した操作 | 会話に返った案内 | 実行 ID |
| --- | --- | --- |
| 差分のテスト計画 | 依頼例、対象・比較基準・時間予算、複数登録時の確認、非同期の完了報告と添付 | `006ac437-94aa-44f5-bc2b-ba935897b46b` |
| 開発工数の概算 | 成果・受入条件・人数、依頼例、人日・暦日・受入到達率の即時回答 | `b06a3070-4ac5-4764-8448-3baf7d713843` |
| p95・処理性能の試算 | ピーク RPS・ワーカー数・平均処理時間・p95 目標、依頼例、モデル上の p95 と負荷上限の即時回答 | `d8ab8de4-1b5a-4205-a96f-6b58371f8a46` |

対象の固定・結合試験45件、型検査、bundle 検査が通過した。新規・旧版登録済みの両方で `@3` を登録し、Kakudo bundle の再投入で新しい版が増えないことを確認した。ドメイン指定の一括検証では固定入力サイズと全体シードの試験に失敗が残った。検証後に追加登録を解除した。
