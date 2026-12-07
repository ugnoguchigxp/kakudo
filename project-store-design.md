# 開発スイート プロジェクト記録 設計書

2026年12月7日作成。基点は 「Improve development and production suites」。[開発スイート](README.md#開発スイート)のデモで走査・試算したプロジェクトの結果をローカルの SQLite に記録し、負荷推定・SLO評価・データ配置・クラウドサイジング・テスト集合の最適化、MCP から使い回せるようにする。

## 目的と完了条件

- 負荷推定で走査・試算したプロジェクトを保存し、SLO評価とクラウドサイジングの画面で JSON ファイルを経由せずに選べる。ファイルでの保存・読み込みも従来どおり使える。
- 同じフォルダを負荷推定とテスト集合の最適化で選んだ場合は、同一プロジェクトとして記録される。サーバーを再起動しても、プロジェクトと成果物の一覧が残る。
- 各成果物について、どの成果物から導いたか、どのコミットのソースを走査したかを追える。現在のソースと基点が異なる場合は、使う側の画面で示す。
- ブラウザ用サーバー、MCP、CLI が同時に読み書きしても、記録が壊れず、一方が失敗しない。

## 現状

| 項目 | 実装 |
| --- | --- |
| SQLite | テスト集合のキャッシュだけが使っている。`~/.cache/kakudo/test-optimization/<sha256>.sqlite3` に、プロジェクトごとの使い捨てのキャッシュ `scan_cache(key, version, stamp, data)` を置く。 [cache.py](src/kakudo/test_optimization/cache.py) |
| デモ間の受け渡し | 負荷推定で Workload Profile v1 の JSON をダウンロードし、SLO・クラウドサイジング・データ配置で読み込む。サーバー側には残らない。 [保存](examples/workload-analysis/app.js) · [SLOの読込](examples/performance-slo/app.js) · [クラウドの読込](examples/cloud-architecture/engine.js) · [データ配置の書出](examples/data-architecture/engine.js) |
| フォルダの選択 | 負荷推定とテスト集合は、それぞれのルート内の `Map` に選択トークンを持つ。再起動すると消え、二つのルートの間で共有されない。 [負荷推定のルート](examples/workload-analysis/routes.cjs) · [テスト集合のルート](examples/test-optimization/routes.cjs) |
| プロジェクトの識別 | ディレクトリは `inspect_root` の `(st_dev, st_ino)`、ZIP は `source_snapshot.sha256`、MCP は `local/eumenes-mcp.json` の `projects[].id` で識別する。 [project_files.py](src/kakudo/project_files.py) · [MCP設定](src/kakudo/mcp/config.py) |

## 決定事項

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 保存先 | `${KAKUDO_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/kakudo}/projects.sqlite3` の1ファイル | `~/.cache` は消去される前提の場所なので、記録は data 側に置く。チェックアウトをまたいで共有でき、MCP からも同じ場所を参照できる。 |
| キャッシュとの関係 | テスト集合のキャッシュは現在の場所と形式のまま残す | キャッシュは再計算できる中間データで、量も寿命も異なる。記録用の DB とは分けて持つ。 |
| 成果物の形式 | 既存の契約 JSON（Workload Profile v1 など）を payload としてそのまま保存する | 読み込み側の既存の検証処理を使い回せる。ファイルへの書き出し・取り込みとも互換になる。 |
| ZIP・GitHub とディレクトリ | 入口ごとに別のプロジェクトとして記録する。git の remote が一致しても自動では統合しない。統合は `kakudo projects link` または保存時のプロジェクト選択で明示する | remote が一致しても、フォークや別ブランチの作業ツリーである場合がある。誤って統合すると、比較の前提が崩れる。 |
| 保持件数 | プロジェクト・種類ごとに、ピン留めしていない成果物を新しい順に20件まで残す。ピン留めしたものと、残す成果物の由来は削除しない | 試算を繰り返すと件数が増える。由来をたどれる状態は保つ。 |

## 1. データモデル

`PRAGMA user_version` をスキーマの版とし、起動時に未適用の移行を順に適用する。初版は `user_version = 1`。

```sql
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,           -- UUID v4
  name        TEXT NOT NULL,              -- 表示名。既定はフォルダ名、ZIP名、owner/repo
  created_at  TEXT NOT NULL,              -- ISO 8601 UTC
  updated_at  TEXT NOT NULL
);

CREATE TABLE project_sources (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('directory', 'zip', 'github')),
  locator     TEXT NOT NULL,              -- 解決済み絶対パス / ZIPの sha256 / owner/repo@ref
  device      INTEGER,                    -- directory のみ
  inode       INTEGER,                    -- directory のみ
  git_root    TEXT,                       -- directory のみ。リポジトリ外なら NULL
  last_seen_at TEXT NOT NULL,
  UNIQUE (kind, locator)
);
CREATE INDEX project_sources_identity ON project_sources(device, inode) WHERE kind = 'directory';

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,       -- UUID v4
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,          -- 2章の種類
  schema_version  TEXT NOT NULL,          -- 例 kakudo.workload-profile.v1
  producer        TEXT NOT NULL,          -- 例 workload-analysis, data-architecture, mcp
  source_revision TEXT,                   -- 例 git:<40桁>、git:<40桁>+dirty、zip:<sha256>
  label           TEXT,
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at      TEXT NOT NULL,
  payload         TEXT NOT NULL,          -- 契約 JSON（UTF-8、最大 64 MiB）
  payload_sha256  TEXT NOT NULL
);
CREATE INDEX artifacts_latest ON artifacts(project_id, kind, created_at DESC);

CREATE TABLE artifact_inputs (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  input_id    TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  PRIMARY KEY (artifact_id, input_id)
);
```

- `payload_sha256` で同じ内容の二重保存を検出する。同じプロジェクト・種類・ハッシュの成果物が既にあれば、新しい行を作らず、既存の ID を返す。
- `artifact_inputs.input_id` は `RESTRICT` とし、由来として参照されている成果物を単独では削除しない。保持件数の整理でも削除の対象から外す。
- payload の内部構造は DB では解釈しない。一覧表示に使う要約（API数、推定 p95 など）は、取得時に Python 側で payload から計算する。要約を検索に使う必要が出た時点で列を追加する。

## 2. 成果物の種類

| kind | schema_version | 作る画面・経路 | 主な入力（`artifact_inputs`） | 使う画面・経路 |
| --- | --- | --- | --- | --- |
| `workload_scan` | `kakudo.workload-profile.v1`（`estimate_status: analysis_only`） | 負荷推定の走査完了時 | なし | 負荷推定（再試算） |
| `workload_profile` | `kakudo.workload-profile.v1` | 負荷推定の試算保存、データ配置の分離後 Profile | `workload_scan` または元の `workload_profile` | SLO、クラウドサイジング、データ配置、MCP |
| `slo_evaluation` | `kakudo.slo-evaluation.v1`（新設。入力条件と結果の表示値） | SLO評価、MCP の SLO 計算 | `workload_profile` | 履歴の比較 |
| `cloud_sizing` | `kakudo.cloud-sizing.v1`（新設。同上） | クラウドサイジング | `workload_profile` | 履歴の比較 |
| `test_plan` | `kakudo.test-plan.v1`（新設。`plan_scanned` の出力と入力条件） | テスト集合の最適化、MCP の `test_plan` | なし | テスト集合（前回の基準コミットと実行時間の候補） |

新設する3つの契約は、各画面がいま表示している入力条件と結果を JSON にまとめたものとする。新しい計算は加えない。契約の検証関数は各デモの既存モジュールに置き、保存時はブラウザ側、読み込み時は使う側で検証する。

### 走査時点の記録

Workload Profile v1 の `project` に、任意項目 `source_revision` を追加する。v1 の読み込み処理は未知の項目を無視するため、旧版のファイルも新版のファイルも読める。

- ディレクトリかつ git 管理下の場合：走査の開始時に `git rev-parse HEAD` を記録する。追跡中のファイルに変更があれば `+dirty` を付ける。
- ZIP の場合：既存の `source_snapshot.sha256` から `zip:<sha256>` を作る。
- それ以外の場合は記録しない。

テスト計画は、既に記録している基準コミットと HEAD を `source_revision` に転記する。

## 3. プロジェクトの解決

保存時は、ブラウザから受け取ったパスを使わない。サーバーが持つ選択トークンからソースを解決する。

1. **directory**：`inspect_root` の結果（解決済みパス、`device`、`inode`）で照合する。
   - `(kind, locator)` が一致し、`(device, inode)` も一致する：そのプロジェクト。
   - パスが一致し、`(device, inode)` が異なる（削除して再クローンした場合など）：同じプロジェクトとして扱い、`device`・`inode` を更新する。
   - `(device, inode)` が一致し、パスが異なる（移動した場合）：同じプロジェクトとして扱い、`locator` を更新する。
   - どちらも一致しない：新規プロジェクトを作る。
2. **zip**：`zip:<sha256>` で照合し、なければ新規。同じプロジェクトの新しい ZIP は、保存時の選択で既存プロジェクトに追加できる。
3. **github**：`owner/repo@ref` で照合し、なければ新規。

解決結果はブラウザに `{ project_id, name, matched: "existing" | "new" }` として返す。保存ダイアログでは既存のプロジェクトへ付け替えられる。付け替えたソースは、選択したプロジェクトの `project_sources` に追加する。

## 4. Python モジュールと CLI

### `src/kakudo/project_store.py`

DB にアクセスするのはこのモジュールだけとする。

```python
open_store(path=None) -> ProjectStore            # コンテキストマネージャ
ProjectStore.resolve_source(source) -> Project   # 3章の規則
ProjectStore.list_projects() -> list[ProjectSummary]
ProjectStore.list_artifacts(project_id, kind=None, limit=50) -> list[ArtifactMeta]
ProjectStore.get_artifact(artifact_id) -> Artifact
ProjectStore.save_artifact(project_id, kind, schema_version, producer, payload,
                           source_revision=None, label=None, inputs=()) -> ArtifactMeta
ProjectStore.set_pinned(artifact_id, pinned)
ProjectStore.link_source(source_id, project_id)
ProjectStore.forget_project(project_id)
ProjectStore.prune(keep=20)                       # save_artifact の後に同じトランザクションで実行
```

接続時の設定は [cache.py](src/kakudo/test_optimization/cache.py) と同じ方針にする。

- ディレクトリは `0700`、ファイルは `O_CREAT | O_NOFOLLOW` と `0600` で作る。シンボリックリンクや、ハードリンク数が2以上のファイルは拒否する。
- `PRAGMA trusted_schema = OFF`、`foreign_keys = ON`、`journal_mode = WAL`、`busy_timeout = 5000` を設定する。
- 書き込みは `BEGIN IMMEDIATE` から始める短いトランザクションで行う。payload の検証とハッシュ計算は、トランザクションの外で済ませる。
- 保存先が、選択中のプロジェクトの中にある場合は拒否する（cache.py と同じ確認）。

### CLI

`kakudo projects` サブコマンドを [__main__.py](src/kakudo/__main__.py) に追加する。

| コマンド | 動作 |
| --- | --- |
| `kakudo projects list` | プロジェクト、ソース、種類別の最新成果物を一覧する |
| `kakudo projects show <project>` | 成果物の一覧と由来をたどった関係を表示する |
| `kakudo projects export <artifact> [-o file]` | payload を契約 JSON として書き出す |
| `kakudo projects import <file> --project <project> [--kind ...]` | 契約 JSON を検証して取り込む。kind は `schema_version` から推定する |
| `kakudo projects pin <artifact>` / `unpin` | ピン留めを切り替える |
| `kakudo projects link <source> <project>` | ソースを別のプロジェクトに付け替える |
| `kakudo projects forget <project>` | プロジェクトと成果物を削除する。確認のため `--yes` を必須とする |

## 5. ブラウザ用サーバーの API

`examples/shared/project-routes.cjs` を新設し、[serve.cjs](examples/fermi-estimation/serve.cjs) の `/api/projects/` に接続する。処理は既存の `runWorker` で `src/kakudo/project_store.py` のワーカー入口を呼ぶ。POST は既存ルートと同様に `origin` を検査する。

| メソッドとパス | 入力 | 出力 |
| --- | --- | --- |
| `GET /api/projects` | なし | プロジェクトの一覧（ID、名前、ソースの種類と表示名、種類別の最新成果物の要約） |
| `GET /api/projects/{id}/artifacts?kind=` | kind は任意 | 成果物のメタデータの一覧 |
| `GET /api/projects/artifacts/{artifactId}` | なし | payload とメタデータ、現在のソースとの基点の比較結果 |
| `POST /api/projects/resolve` | `{ selection: { suite, token } }` | 3章の解決結果 |
| `POST /api/projects/artifacts` | `{ project_id \| selection, kind, label?, inputs?, payload }` | 保存した成果物のメタデータ |
| `POST /api/projects/artifacts/{artifactId}/pin` | `{ pinned }` | 更新後のメタデータ |

- `selection.suite` は `workload` または `test-optimization` とする。負荷推定とテスト集合のルートは、選択トークンからソース記述を返す `selectionSource(token)` を公開し、プロジェクト用のルートに渡す。どちらも既存の `Map` を参照するだけで、トークンの寿命は変えない。
- 本文の上限は 64 MiB（`WorkloadProfileEvidence.SLO_MAX_FILE_BYTES` と同じ）とし、それ以外の要求は 128 KiB とする。
- 基点の比較は、成果物の `source_revision` とソースの現在の HEAD を比べ、`same`・`different`・`dirty`・`unknown` のいずれかを返す。差分の内容は返さない。
- エラーメッセージに絶対パスや SQLite のエラー文を含めない。既存ルートと同じく、固定の日本語メッセージを返す。

## 6. 画面の改修

共通部品として `examples/shared/project-picker.js` を作る。保存済みのプロジェクトと成果物を選ぶ一覧と、保存先の確認を提供し、`demoConnection` でローカル版のサーバーに接続している場合だけ表示する。`file://` で開いた場合や接続できない場合は表示せず、従来のファイル操作だけを使う。

1. **負荷推定**：走査が完了したら、`workload_scan` として「プロジェクトに保存」できる。試算後は「Profileを保存」で `workload_profile` を保存し、入力にスキャンを記録する。既存の JSON ダウンロードはそのまま残す。保存済みの `workload_scan` から、試算条件の画面を再開できる。 [app.js](examples/workload-analysis/app.js) · [profile.js](examples/workload-analysis/profile.js)
2. **SLO評価**：「保存済みプロジェクトから選ぶ」で `workload_profile` を読み込み、ファイルを読み込んだ場合と同じ検証と表示を行う。基点が `different` か `dirty` の場合は、根拠の欄に「走査後にソースが変更されています」と示す。評価結果は `slo_evaluation` として保存できる。 [app.js](examples/performance-slo/app.js)
3. **クラウドサイジング**：SLO評価と同じ方法で読み込み、結果を `cloud_sizing` として保存する。 [app.js](examples/cloud-architecture/app.js) · [engine.js](examples/cloud-architecture/engine.js)
4. **データ配置**：保存済みの `workload_profile` を読み込める。分離後の Profile を `workload_profile`（producer は `data-architecture`）として保存し、元の Profile を入力に記録する。クラウドサイジングの一覧にも表示する。 [app.js](examples/data-architecture/app.js) · [engine.js](examples/data-architecture/engine.js)
5. **テスト集合の最適化**：フォルダの選択後、解決したプロジェクト名を表示する。計画を `test_plan` として保存する。同じプロジェクトの前回の計画があれば、その基準コミットを基準コミット欄の候補に出す。 [app.js](examples/test-optimization/app.js) · [routes.cjs](examples/test-optimization/routes.cjs)

## 7. MCP との接続

- 引き続き `local/eumenes-mcp.json` の `projects` を、MCP が操作できるルートの許可リストとする。起動時に各ルートを 3章の規則で解決し、MCP の `projectId` と記録 DB のプロジェクトを対応づける。
- `test_plan` は計画を `test_plan`（producer は `mcp`）として保存し、結果に `artifactId` を含める。
- SLO の計算に、任意の入力 `profileArtifactId` を追加する。指定された成果物が許可リストのプロジェクトに属する場合だけ読み込む。
- MCP からは、許可リストにないプロジェクトの一覧も成果物も返さない。

[server.py](src/kakudo/mcp/server.py) · [contracts.py](src/kakudo/mcp/contracts.py) · [config.py](src/kakudo/mcp/config.py)

## 8. セキュリティとプライバシー

- DB にはローカルの絶対パスと、走査結果に含まれる相対パス・処理名を保存する。DB の外部への送信や同期は行わない。
- ブラウザに返すパスは、ソースの表示に必要なものに限る。現在のテスト集合と負荷推定の画面で表示しているパスと同じ範囲とする。
- 保存する payload はサイズと `schema_version` を検証する。内容の検証は読み込む側で、既存の検証関数を使って行う。DB から読み込んだ値も、ファイルから読み込んだ値と同じく信頼しない入力として扱う。
- SQL はすべてプレースホルダで組み立てる。`kind` は許可した値だけを受け付ける。

## 実装順

| 段階 | 改修 | 段階の完了条件 |
| --- | --- | --- |
| 1　記録の基盤 | `project_store.py`、移行、CLI | 単体テストで解決規則・重複保存・由来の保護・件数の整理・同時書き込みを検証できる。CLI で import・export・list が動く。 |
| 2　負荷推定からSLO・クラウドへ | `project-routes.cjs`、`project-picker.js`、`source_revision` の記録、負荷推定の保存、SLO・クラウドの読み込みと保存 | 負荷推定で保存した Profile を、ファイルを経由せずに SLO とクラウドで読み込め、再起動後も一覧に残る。 |
| 3　データ配置・テスト集合・MCP | 6章の4・5、7章 | 同じフォルダをテスト集合で選ぶと、負荷推定と同じプロジェクトになる。MCP の `test_plan` の結果が記録される。 |

各段階は独立した差分で進める。段階2は段階1の API に依存し、段階3は段階2の共通部品に依存する。

## 検証

1. **単体テスト**（`tests/test_project_store.py`）
   - ディレクトリの解決：同じパス、再作成（inode が変わる）、移動（パスが変わる）、別プロジェクトのそれぞれで期待どおりに解決される。
   - 重複：同じ payload を2回保存すると1件になる。由来として参照されている成果物は、整理でも `forget` 以外では削除されない。
   - 保持：21件目の保存で最も古い未ピンの成果物が削除され、ピン留めしたものと由来は残る。
   - 安全性：シンボリックリンクの DB ファイルとプロジェクト内の保存先を拒否する。作成されたファイルの権限が `0600` になる。
   - 並行性：2プロセスから同時に `save_artifact` を100回ずつ実行しても、両方成功して200件が記録される（保持件数は一時的に大きくする）。
   - 移行：`user_version = 0` の空ファイルから版1へ移行できる。将来の版のファイルは開かずにエラーにする。
2. **契約の互換性**：`source_revision` を含む Workload Profile と含まない Profile を、負荷推定・SLO・クラウド・データ配置の既存の読み込み処理で読める。既存のサンプル JSON の読み込みテストも通る。
3. **ブラウザテスト**（`tests/browser/demos.test.cjs`）：負荷推定の合成プロジェクトで走査と試算を行い、保存する。SLO とクラウドで一覧から読み込み、ファイルから読み込んだ場合と同じ表示になることを照合する。サーバー接続なしで開いた場合に、選択の一覧が出ず、ファイル操作が動くことも確認する。
4. **MCP**：`test_plan` が `artifactId` を返し、許可リスト外の `profileArtifactId` を拒否する。

## 対象外

- 複数の端末や利用者の間での同期、共有、権限管理。
- git の remote の一致による自動統合や、統合候補の提示。
- 成果物どうしの差分表示や、履歴を使った推定値の自動校正。必要になった時点で、`artifacts` の要約列か専用のテーブルを追加する。
- テスト集合のキャッシュを記録用の DB へ移すこと。
