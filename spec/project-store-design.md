# 開発スイート プロジェクト記録 設計書

2026年12月7日作成。実装に合わせて同日に更新した。基点は 「Improve test planning and demo workflows」。[開発スイート](../README.md#開発スイート)のデモで走査・試算したプロジェクトの結果をローカルの SQLite に記録し、負荷推定・SLO評価・データ配置・クラウドサイジング・テスト集合の最適化、MCP から使い回せるようにする。

## 目的と完了条件

- 負荷推定で走査・試算したプロジェクトを保存し、SLO評価とクラウドサイジングの画面で JSON ファイルを経由せずに選べる。データ配置の分離後の Profile も、クラウドサイジングから選べる。ファイルでの保存・読み込みも従来どおり使える。
- 同じフォルダを負荷推定とテスト集合の最適化で選んだ場合は、同一プロジェクトとして記録される。サーバーを再起動しても、プロジェクトと成果物の一覧が残る。
- 各成果物について、どの成果物から導いたか、どのコミットのソースを走査したかを追える。現在のソースと基点が異なる場合は、使う側の画面で示す。
- ブラウザ用サーバー、MCP、CLI が同時に読み書きしても、記録が壊れず、一方が失敗しない。

## 現状

| 項目 | 実装 |
| --- | --- |
| git の実行 | テスト集合は、走査対象のリポジトリの設定でコマンドが実行されないよう、環境変数と `-c` で設定を固定した `Git` クラスを使う。作業ツリーとの比較は git に任せず、ファイルを自前でハッシュする。記録も HEAD の読み取りにこのクラスを使う。 [git_snapshot.py](../src/kakudo/test_optimization/git_snapshot.py) |
| ローカルサーバーの保護 | 受信した `Host` ヘッダーと URL の origin を全要求で検査し、POST は `Origin` ヘッダーも検査する。 [serve.cjs](../examples/fermi-estimation/serve.cjs) |
| SQLite | 記録用の `projects.sqlite3`（本書の対象）と、テスト集合のキャッシュの2種類がある。キャッシュは `~/.cache/kakudo/test-optimization/<sha256>.sqlite3` に、プロジェクトごとの使い捨てのテーブル `scan_cache(key, version, stamp, data)` を置く。 [project_store.py](../src/kakudo/project_store.py) · [cache.py](../src/kakudo/test_optimization/cache.py) |
| デモ間の受け渡し | 負荷推定の Workload Profile v1 の JSON ダウンロードと、SLO・クラウドサイジング・データ配置での読み込みは従来どおり使える。記録を使うと、サーバー側に残した成果物を選んで読み込める。 [保存](../examples/workload-analysis/app.js) · [SLOの読込](../examples/performance-slo/app.js) · [クラウドの読込](../examples/cloud-architecture/engine.js) · [データ配置の書出](../examples/data-architecture/engine.js) |
| フォルダの選択 | 負荷推定とテスト集合は、それぞれのルート内の `Map` に選択トークンを持つ。24件を超えると古いものから消え、再起動でも消える。二つのルートの間では共有されない。記録のプロジェクトは選択した時点で解決するので、トークンが消えても保存には影響しない。 [負荷推定のルート](../examples/workload-analysis/routes.cjs) · [テスト集合のルート](../examples/test-optimization/routes.cjs) |
| プロジェクトの識別 | ディレクトリは `inspect_root` の `(st_dev, st_ino)`、ZIP は `source_snapshot.sha256`、GitHub は `owner/repo` で識別する。MCP は `local/eumenes-mcp.json` の `projects[]` に登録したルートを、ディレクトリとして同じ規則で解決する。 [project_files.py](../src/kakudo/project_files.py) · [MCP設定](../src/kakudo/mcp/config.py) |

## 決定事項

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 保存先 | `${KAKUDO_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/kakudo}/projects.sqlite3` の1ファイル | `~/.cache` は消去される前提の場所なので、記録は data 側に置く。チェックアウトをまたいで共有でき、MCP からも同じ場所を参照できる。 |
| キャッシュとの関係 | テスト集合のキャッシュは現在の場所と形式のまま残す | キャッシュは再計算できる中間データで、量も寿命も異なる。記録用の DB とは分けて持つ。 |
| 成果物の形式 | 既存の契約 JSON（Workload Profile v1 など）を payload としてそのまま保存する。テスト計画は計画器の出力をそのまま保存し、新しい包み直しの契約は作らない | 読み込み側の既存の検証処理を使い回せる。ファイルへの書き出し・取り込みとも互換になる。 |
| ZIP・GitHub とディレクトリ | 入口ごとに別のプロジェクトとして記録する。git の remote が一致しても自動では統合しない。統合は `kakudo projects merge` または画面の「選択したソースをこのプロジェクトに統合」で明示する。統合ではソースと成果物をすべて移す。移す先に同じ種類・同じ内容の成果物があれば、移す側を捨てて由来を移す先の成果物へつなぎ替え、移す側がピン留めされていれば移す先の成果物もピン留めする | remote が一致しても、フォークや別ブランチの作業ツリーである場合がある。誤って統合すると、比較の前提が崩れる。ソースだけを移すと、由来がプロジェクトをまたいでしまう。同じ内容を二重に持たないことは、保存時の規則と同じ。 |
| 由来の範囲 | 成果物の入力（由来）は、同じプロジェクトの成果物に限る | プロジェクトの削除・統合・件数の整理を、プロジェクトの中だけで完結させる。 |
| 保持件数 | プロジェクト・種類ごとに、ピン留めしていない成果物を新しい順に20件まで残す。ピン留めしたものと、ほかの成果物の由来になっているものは削除しない。統合の後も、統合先に同じ整理をかける。成果物のないプロジェクトは、最後の更新から30日で削除する | 試算を繰り返すと件数が増える。由来をたどれる状態は保つ。走査しただけのプロジェクトが残り続けないようにする。 |
| MCP の範囲 | MCP が記録するのはテスト計画だけとする | MCP の SLO 計算は到着率・並列数・処理時間・目標の4値だけを受け取り、プロジェクトとも Profile とも結び付かない。 |
| データ配置の範囲 | データ配置は、分離後の Profile を保存するだけとし、記録からは読み込まない | データ配置は `datasets` と `queries` を必須とし、負荷推定の Profile はこれを持たない。 |

## 1. データモデル

`PRAGMA user_version` をスキーマの版とする。開くたびに版を確認し、0 の空ファイルなら版1のスキーマを作る。これより新しい版のファイルは開かずにエラーにする。現在の版は 1 だけで、版1より後の移行はまだない。

```sql
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,           -- UUID v4
  name        TEXT NOT NULL,              -- 表示名。既定はフォルダ名、ZIP名、owner/repo。160文字まで
  created_at  TEXT NOT NULL,              -- ISO 8601 UTC
  updated_at  TEXT NOT NULL
);

CREATE TABLE project_sources (
  id          INTEGER PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('directory', 'zip', 'github')),
  locator     TEXT NOT NULL,              -- 解決済み絶対パス / ZIPの sha256 / owner/repo
  device      INTEGER,                    -- directory のみ
  inode       INTEGER,                    -- directory のみ
  git_root    TEXT,                       -- directory のみ。リポジトリ外なら NULL
  last_seen_at TEXT NOT NULL,
  UNIQUE (kind, locator)
);
CREATE INDEX project_sources_project ON project_sources(project_id);
CREATE INDEX project_sources_identity ON project_sources(device, inode) WHERE kind = 'directory';

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,       -- UUID v4
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,          -- 2章の種類
  schema_version  TEXT NOT NULL,          -- 例 kakudo.workload-profile.v1
  producer        TEXT NOT NULL,          -- 例 workload-analysis, data-architecture, mcp, cli
  source_revision TEXT,                   -- 例 git:<40または64桁>、zip:<sha256>
  label           TEXT,
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at      TEXT NOT NULL,
  payload         TEXT NOT NULL,          -- 正規化した契約 JSON（UTF-8、最大 64 MiB）
  payload_sha256  TEXT NOT NULL,
  UNIQUE (project_id, kind, payload_sha256)
);
CREATE INDEX artifacts_latest ON artifacts(project_id, kind, created_at DESC);

CREATE TABLE artifact_inputs (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  input_id    TEXT NOT NULL REFERENCES artifacts(id),   -- NO ACTION（文の終わりに検査）
  PRIMARY KEY (artifact_id, input_id)
);
CREATE INDEX artifact_inputs_input ON artifact_inputs(input_id);
```

- payload は、キーを並べ替えて空白を除いた JSON（`json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)`）に正規化して保存し、そのハッシュを `payload_sha256` とする。ブラウザと Python でキーの順序が違っても、同じ内容は同じハッシュになる。payload は JSON オブジェクトに限り、`NaN` などの JSON にできない値は拒否する。
- 同じプロジェクト・種類・ハッシュの成果物が既にあれば、新しい行を作らずに既存の ID を返す（戻り値の `duplicate` が真）。新しく指定された入力は、既存の成果物の入力に追加する。ただし、既存の成果物がその入力自身か、その入力の（たどれる）由来にあたる場合は、由来が循環するため `StoreError` で拒否する。ラベルとピン留めは変えない。この場合は件数の整理を行わない。
- `input_id` は `RESTRICT` にしない。SQLite の `RESTRICT` は行ごとにすぐ検査されるため、プロジェクトの削除で成果物をまとめて消すときにも失敗する。既定の `NO ACTION` は文の終わりに検査されるので、まとめて削除でき、由来になっている成果物だけを消す操作は失敗する。
- 入力に指定できるのは同じプロジェクトの成果物だけとし、`save_artifact` で検査する（決定事項「由来の範囲」）。入力は重複を除いて16件までとする。
- 同じ時刻に保存した成果物は、`rowid` の大きい方を新しいものとして扱う。
- payload の内部構造は DB では解釈しない。一覧表示に使う要約（`summary` の `name`、`profile_name`、`estimate_status`）は、取得時に SQLite の `json_extract` で payload から取り出す。`name` は payload の `name`、なければ `project.name` を使う。要約を検索に使う必要が出た時点で列を追加する。
- 成果物のメタデータは、`id`、`project_id`、`kind`、`schema_version`、`producer`、`source_revision`、`label`、`pinned`、`created_at`、`size`（payload のバイト数）、`summary`、`inputs`（入力の成果物 ID）で返す。

## 2. 成果物の種類

| kind | schema_version | 作る画面・経路 | 主な入力（`artifact_inputs`） | 使う画面・経路 |
| --- | --- | --- | --- | --- |
| `workload_scan` | `kakudo.workload-profile.v1`（`estimate_status: analysis_only`） | 負荷推定の「スキャンを記録」 | なし | 負荷推定（「記録から開く」で試算条件の画面を再開） |
| `workload_profile` | `kakudo.workload-profile.v1` | 負荷推定の「Profileを記録」、データ配置の「分離後の Profile を記録」 | 負荷推定は、同じプロジェクトに記録した `workload_scan`。データ配置はなし | SLO、クラウドサイジング、負荷推定 |
| `slo_evaluation` | `kakudo.slo-evaluation.v1` | SLO評価の「評価を記録」 | 記録から読み込んだ `workload_profile` | 履歴の一覧（CLI） |
| `cloud_sizing` | `kakudo.cloud-sizing.v1` | クラウドサイジングの「試算を記録」 | 記録から読み込んだ `workload_profile`。読み込み後に入力欄の Profile を編集した場合はなし | 履歴の一覧（CLI） |
| `test_plan` | `kakudo.test-plan.v1` または `kakudo.pytest-plan.v1`（計画器の出力に書かれた値） | テスト集合の「計画を記録」、MCP の `test_plan` | なし | テスト集合（前回の比較基準の候補） |

`kind` ごとに受け付ける `schema_version` は `KINDS` が持ち、`test_plan` だけが2つの版を受け付ける。保存時に、payload の `schema_version` がこの一覧にない場合は拒否する。作成元（`producer`）は英小文字で始まる `[a-z][a-z0-9-]{0,39}` に限る。ブラウザ用サーバーはこのうち `workload-analysis`、`performance-slo`、`cloud-architecture`、`data-architecture`、`test-optimization` だけを受け付ける。`mcp` と `cli` は Python 側からだけ使う。

- **Workload Profile**：`workload_scan` と `workload_profile` の payload は、画面の JSON ダウンロードと同じ内容（`ai_review` を含む）とする。データ配置の Profile は `source: data-architecture`、`estimate_status: analysis_only` で、`dataPlacement` に分離後の構成を持つ。
- **テスト計画**：計画器の出力を加工せずに保存する。新しい `kakudo.test-plan.v1` の包み直しの契約は作らない。ブラウザは `data_kind` が `project` の出力だけを保存対象にし、`synthetic` の計画は記録しない。
- **SLO評価・クラウドサイジング**：各画面が表示している入力条件と結果を JSON にまとめたものとし、新しい計算は加えない。

`slo_evaluation`（`kakudo.slo-evaluation.v1`）の項目は次のとおり。

| 項目 | 内容 |
| --- | --- |
| `schema_version` | `kakudo.slo-evaluation.v1` |
| `source` | `performance-slo` |
| `profile_name` | 読み込んだ Profile の名前（ファイルから読み込んだ Profile でも記録する）。Profile 名がなければ読み込み元の名前（ファイル名や「合成サンプル」） |
| `input` | 画面の入力欄の値（`arrivalRps`、`workers`、`serviceMs`、`targetMs`）と、到着の扱い `arrival_mode`（`measured` または `poisson`） |
| `result` | `status`、判定の表示 `verdict` と `state`、`p95Ms`、`sloLimitRps`、`utilization`、`capacityRps`、`onTimeRatio`、`serviceLimitMs`、`unloadedP95Ms` |
| `pending` | 判定を保留している理由の一覧 |
| `conditions` | 判定に付く条件の一覧 |

`cloud_sizing`（`kakudo.cloud-sizing.v1`）の項目は次のとおり。

| 項目 | 内容 |
| --- | --- |
| `schema_version` | `kakudo.cloud-sizing.v1` |
| `source` | `cloud-architecture` |
| `profile_name` | 試算に使った Profile の名前。なければ `null` |
| `input` | `options`（目標 CPU 使用率、OS 用メモリ、試行回数、乱数の種、プロバイダー、サービス、可用性目標、DR、ingress、`profileImported`、`profileAdjusted`）と、取り込んだ Profile にかけた係数 `factors` |
| `result` | `target`、推奨の候補 `recommended`（なければ `null`）、評価した候補数 `candidates`、上位5件の `ranked`、`waiting`、`pending`、`conditions`。候補は `provider`、`service`、`sku`、`replicas`、`fitness`、`satisfaction`、`monthlyCost`、`availability` を持つ |

ブラウザで作る契約の検証は、保存前に各画面が持つ処理で行い、読み込み時は使う側の既存の検証関数で行う。サーバーとストアが検証するのは、種類・`schema_version`・作成元・ラベルの長さ・入力の件数・大きさだけとする（8章）。

### 走査時点の記録

Workload Profile v1 の `project` に、任意項目 `source_revision` を追加した。v1 の読み込み処理は未知の項目を無視するため、旧版のファイルも新版のファイルも読める。新版を読み込む側の検証関数（[profile.js](../examples/workload-analysis/profile.js)）に、この項目の形式の検査を追加した。形式は `git:` に40桁または64桁の16進、または `zip:` に64桁の16進とする。

走査（[scan.py](../examples/workload-analysis/scan.py)）は、ファイルを読む前に次の値を決める。走査中に作業ツリーが変わっても、走査の開始時点の版が残る。

- ディレクトリの場合：HEAD のコミット ID を `git:<ID>` として記録する。git の実行には、テスト集合の `Git` クラスを使う。走査対象のリポジトリの設定（`core.fsmonitor`、フック、フィルタなど）で外部コマンドが動かないよう、設定と環境変数を固定した実行に限るためである。`git status` のように作業ツリーの内容を git に読ませるコマンドは使わない。このため、未コミットの変更の有無は記録しない。git の管理下でない場合や HEAD を読めない場合は記録しない。
- GitHub から取り込んだ場合：`source_snapshot.commit_sha` から `git:<ID>` を作る。
- ZIP の場合：`source_snapshot.sha256` から `zip:<sha256>` を作る。

ストアは、成果物を保存するときに payload から `source_revision` を読み、形式に合う場合だけ列に保存する。形式に合わない値は保存せず、列は `NULL` になる。

| kind | 読む場所 |
| --- | --- |
| `workload_scan`、`workload_profile` | payload の `project.source_revision` |
| `test_plan` | payload の `git.head`（`git:<HEAD>` にする）。計画を作った時点の HEAD にあたる |
| そのほか | payload の `source_revision` |

`save_artifact` の `source_revision` 引数で明示した値は、payload より優先する。形式に合わない値を明示した場合は拒否する。

## 3. プロジェクトの解決

ブラウザから受け取ったパスは使わず、サーバーが持つ選択情報からソースを解決する。解決はフォルダ・ZIP・GitHub を選択した時点で、各ルートが行う。走査の完了を待たない。応答には `project_record`（`{ id, name, matched }`）を加え、以後の保存には `project_id` を使う。選択トークンには依存しない。`/api/projects/resolve` のような解決用のエンドポイントは作らない。

| 選択の操作 | 解決に使うソース |
| --- | --- |
| 負荷推定の `browse`（フォルダ） | directory（`inspect_root` の結果の `path`・`identity`、表示名） |
| 負荷推定の `browse-zip`（ZIP） | zip（走査で得た `sha256`）。展開先の一時フォルダは使わない |
| 負荷推定の `import-github`（GitHub） | github（`owner/repo`）。取り込んだ ZIP の `sha256` ではなくリポジトリ名で識別する |
| テスト集合の `browse`（フォルダ） | directory（`path`・`identity`・`git_root`・表示名） |

1. **directory**：`inspect_root` の結果（解決済みパス、`device`、`inode`）で照合する。
   - パスが一致する：そのプロジェクト。`device`・`inode` が異なる場合（削除して再クローンした場合など）も同じプロジェクトとして扱い、`device`・`inode`・`git_root` を更新する。
   - パスが一致せず、`(device, inode)` が一致し、記録済みのパスが存在しない（移動した場合）：同じプロジェクトとして扱い、`locator` を更新する。記録済みのパスがまだ存在する場合は、inode が再利用された別のフォルダとみなし、新規プロジェクトを作る。
   - どちらも一致しない：新規プロジェクトを作る。
   - 記録用の DB が、選択したフォルダの中にある場合は拒否する。
2. **zip**：`zip:<sha256>` で照合し、なければ新規。同じプロジェクトの新しい ZIP は、「選択したソースをこのプロジェクトに統合」で既存のプロジェクトに入れる。
3. **github**：`owner/repo` で照合し、なければ新規。コミットの違いは `source_revision` で区別する。

解決の応答は `{ id, name, matched: "existing" | "new" }` で、ブラウザには `project_record` として返す。記録を開けないなど、解決に失敗した場合は、走査・フォルダ選択は成功させ、`project_record` を `null` にする。解決のたびに `last_seen_at` とプロジェクトの `updated_at` を更新し、続けて成果物のない古いプロジェクトを削除する（決定事項「保持件数」）。解決で作ったプロジェクトに成果物がなくても、一覧には出さない（CLI の `--all` では表示する）。

画面では、解決結果の隣に「選択したソースをこのプロジェクトに統合」を置く（負荷推定とテスト集合）。ドロップダウンで解決結果と別のプロジェクトを選んだときに表示され、`POST /api/projects/{id}/merge`（`{ into }`）で、解決したプロジェクトのソースと成果物をすべて選んだプロジェクトに移し、解決したプロジェクトを削除する。以後の保存には統合先の `project_id` を使う。

## 4. Python モジュールと CLI

### `src/kakudo/project_store.py`

DB にアクセスするのはこのモジュールだけとする。[project_store.py](../src/kakudo/project_store.py)

```python
open_store(path=None) -> ProjectStore                      # コンテキストマネージャ
ProjectStore.resolve_source(source) -> {id, name, matched} # 3章の規則。source は kind ごとの dict
ProjectStore.create_project(name) -> Project
ProjectStore.project(project_id) -> Project                # id, name, created_at, updated_at, sources
ProjectStore.sources(project_id) -> list[Source]
ProjectStore.find_project(reference) -> str                # ID または一意に決まる先頭部分から ID を返す
ProjectStore.find_artifact(reference) -> str
ProjectStore.list_projects(include_empty=False) -> list[Project]   # 種類別の最新成果物 `latest` を含む
ProjectStore.list_artifacts(project_id, kind=None, limit=50) -> list[ArtifactMeta]   # limit は 1〜500
ProjectStore.get_artifact(artifact_id) -> Artifact         # メタデータと payload
ProjectStore.artifact_meta(artifact_id) -> ArtifactMeta
ProjectStore.save_artifact(project_id, kind, payload, *, producer, label=None, inputs=(),
                           source_revision=None, schema_version=None, new_project_name=None) -> ArtifactMeta  # duplicate を含む。project_id が None なら同じトランザクションで新しいプロジェクトを作る
ProjectStore.set_pinned(artifact_id, pinned) -> ArtifactMeta
ProjectStore.delete_artifact(artifact_id)                  # 由来になっている成果物は削除できない
ProjectStore.rename_project(project_id, name) -> Project
ProjectStore.merge_projects(source_project_id, target_project_id) -> Project  # ソースと成果物を移し、元を削除
ProjectStore.forget_project(project_id)
ProjectStore.prune(project_id, kind, keep=20)              # ピン留めと由来を除いて古い成果物を削除
ProjectStore.prune_empty(days=30)                          # 成果物のないプロジェクトを削除
ProjectStore.revision_status(artifact_id) -> "same" | "different" | "unknown"
directory_revision(path) -> str | None                     # 走査用。Git クラスで HEAD を読む
snapshot_revision(snapshot) -> str | None                  # ZIP・GitHub の取り込み結果から版を作る
```

- `save_artifact` は、保存の同じトランザクションで `prune(project_id, kind, 20)` と同じ整理を行う。重複で既存の成果物を返す場合は行わない。`resolve_source` は解決の後に `prune_empty()` を呼ぶ。
- `merge_projects` は、移す先に同じ種類・同じハッシュの成果物があれば移す側を削除して、由来のつなぎ先を移す先の成果物に付け替え、移す側がピン留めされていれば移す先の成果物にもピン留めを引き継ぐ。移した後、統合先の種類ごとに同じ整理をかける。
- `find_project`・`find_artifact` は、4文字以上の ID の先頭部分（小文字の 16進とハイフン）を受け取り、一意に決まらなければ「見つからないか、ID が複数に一致します」で失敗する。
- 記録の保存先が `StoreError`（`ValueError` の派生）で拒否する場合の文面は、そのまま画面や CLI に表示できる。
- `revision_status` は、成果物の `source_revision` が `git:` の場合だけ比較する。同じプロジェクトのディレクトリのソースのうち、`(device, inode)` が現在のフォルダと一致するものについて、`Git` クラスで HEAD を読み（3秒の期限つき）、記録と同じなら `same`、異なれば `different` とする。記録が `zip:` や `NULL` の場合、比較できるソースがない場合、HEAD を読めない場合は `unknown` とする。差分の内容は返さない。

接続時の設定は [cache.py](../src/kakudo/test_optimization/cache.py) と同じ方針にする。

- ディレクトリは `0700`、ファイルは `O_CREAT | O_NOFOLLOW` と `0600` で作る。シンボリックリンクや、通常のファイルでないもの、ハードリンク数が2以上のファイルは拒否する。`O_NOFOLLOW` のない Windows では、作成後の `is_symlink()` でも確認する。
- `PRAGMA trusted_schema = OFF`、`foreign_keys = ON`、`journal_mode = WAL`、`busy_timeout = 5000` を設定する。
- 書き込みは `BEGIN IMMEDIATE` から始める短いトランザクションで行う。payload の検証とハッシュ計算は、トランザクションの外で済ませる。
- 保存先が、選択中のディレクトリのプロジェクトの中にある場合は拒否する（3章。`resolve_source` で確認する）。

### CLI

`kakudo projects` サブコマンドを [__main__.py](../src/kakudo/__main__.py) に追加し、処理は [project_cli.py](../src/kakudo/project_cli.py) に置く。

共通のオプション `--store <file>` で記録のファイルを指定できる（既定は `KAKUDO_DATA_DIR` または XDG の data ディレクトリ）。ID を受け取る引数は、プロジェクトも成果物も、一意に決まる先頭部分でよい。

| コマンド | 動作 |
| --- | --- |
| `kakudo projects list [--all] [--format text\|json]` | プロジェクト、ソース、種類別の最新成果物を一覧する。`--all` で成果物のないプロジェクトも表示する |
| `kakudo projects show <project> [--format text\|json]` | ソースと成果物の一覧を表示する。各成果物の入力（由来）を `←` で示す |
| `kakudo projects export <artifact> [-o file]` | payload を契約 JSON として書き出す |
| `kakudo projects import <file> (--project <project> \| --name <name>) [--kind ...] [--label ...]` | 契約 JSON を検証して取り込む。`--name` は新しいプロジェクトを作る（検証に失敗した場合は何も作らない。プロジェクトの作成と保存は同じトランザクションで行う）。kind は `schema_version` から推定する（`analysis_only` の Workload Profile は `workload_scan`）。作成元は `cli` |
| `kakudo projects pin <artifact>` / `unpin` | ピン留めを切り替える |
| `kakudo projects rename <project> <name>` | 表示名を変える |
| `kakudo projects merge <from> <into>` | `<from>` のソースと成果物を `<into>` に移し、`<from>` を削除する |
| `kakudo projects forget <project> --yes` | プロジェクトと成果物を削除する。確認のため `--yes` を必須とする |

取り込むファイルは 64 MiB までとする。エラーは標準エラー出力に `projects: <メッセージ>` を出し、終了コード 1 で終わる。

## 5. ブラウザ用サーバーの API

[project-routes.cjs](../examples/shared/project-routes.cjs) を新設し、[serve.cjs](../examples/fermi-estimation/serve.cjs) の `/api/projects` と `/api/projects/` に接続する。処理は既存の `runWorker`（[python-worker.cjs](../examples/shared/python-worker.cjs)）で、ワーカー [project-worker.py](../examples/shared/project-worker.py) を呼ぶ。ワーカーは標準入力の JSON から `open_store()` を開き、1操作ごとに起動する。

- `runWorker` に、子プロセスの環境変数を渡す `env` 引数を加えた（既定は `process.env`）。
- `createApp` は `projects: { dataDir }` を受け取り、指定した場合はワーカーの `KAKUDO_DATA_DIR` を上書きする。省略した場合は呼び出し元のプロセスの環境変数に従う。テストが記録先を分けるために使う。
- 負荷推定とテスト集合のルートには、解決用の関数 `resolveProject` を渡す。

| メソッドとパス | 入力 | 出力 |
| --- | --- | --- |
| `GET /api/projects` | なし | `{ projects }`。成果物のあるプロジェクトの一覧（ID、名前、ソース、種類別の最新成果物のメタデータ `latest`） |
| `GET /api/projects/{id}/artifacts?kind=` | kind は任意 | `{ project, artifacts }`。成果物のメタデータの一覧（新しい順に50件） |
| `GET /api/projects/artifacts/{artifactId}` | なし | 成果物のメタデータに、payload（JSON オブジェクト）と `revision_status`（`same`・`different`・`unknown`）を加えたもの |
| `POST /api/projects/artifacts` | `{ project_id, kind, producer, label?, inputs?, payload }` | 保存した成果物のメタデータ（`duplicate` を含む） |
| `POST /api/projects/artifacts/{artifactId}/pin` | `{ pinned }` | 更新後のメタデータ |
| `POST /api/projects/{id}/merge` | `{ into }` | 統合先のプロジェクト |

ワーカーには、ほかに `resolve` があり、ブラウザには公開せず、負荷推定とテスト集合のルートが選択の直後に呼ぶ（3章）。

- **解決の経路**：プロジェクトの解決は API として公開しない。負荷推定の `browse`・`browse-zip`・`import-github`、テスト集合の `browse` の応答に、3章の解決結果を `project_record` として加える。解決は、各ルートが既に持つ選択情報から、サーバー内で行う。
- **保護**：GET を含むすべての要求は、既存の `Host` と URL の origin の検査で保護される。POST は既存ルートと同様に `Origin` ヘッダーも検査する。
- **入力の検査**：ID は UUID の形式、`kind` と `producer` は許可した値、ラベルは200文字まで、入力は16件まで、payload は JSON オブジェクトとする。`kind` の query も許可した値に限る。
- **大きさ**：成果物を保存する要求の本文の上限は、64 MiB に 64 KiB を加えた値（payload の上限は `WorkloadProfileEvidence.SLO_MAX_FILE_BYTES` と同じ 64 MiB）とし、ピン留めと統合の要求は 4 KiB とする。payload は文字列に包まずに JSON オブジェクトとして返すので、`runWorker` の応答上限 96 MiB に収まる。ワーカーの期限は、保存が60秒、取得が30秒、それ以外が15秒とする。
- **基点の比較**：`GET /api/projects/artifacts/{artifactId}` が、`revision_status` として4章の `revision_status` の結果を返す。
- **障害時**：記録の DB を開けない場合（`OSError`・SQLite のエラー）、`/api/projects/*` は 503 を返し、走査結果と `browse` の応答の `project_record` は `null` になる。記録が使えるかどうかにかかわらず、走査・試算・ファイル操作は従来どおり動く。ストアが要求を拒否した場合（新しい版のファイル、通常のファイルでない保存先など）は 400、見つからない場合は 404、ワーカーを動かせなかった場合は 502 とする。
- **エラーメッセージ**：絶対パスや SQLite のエラー文を含めない。既存ルートと同じく、固定の日本語メッセージを返す。

## 6. 画面の改修

共通部品として [project-records.js](../examples/shared/project-records.js) を作った。グローバルの `ProjectRecords.mount(root, { producer, open, save, merge, onProjectChange })` で、各画面の `<section id="project-records">` に「プロジェクトの記録」パネルを組み立てる。パネルは、プロジェクトの選択、保存済みの成果物の選択と読み込み、ラベル欄と保存ボタン、（任意で）統合ボタンと状態表示で構成する。スタイルは [demo-layout.css](../examples/shared/demo-layout.css) の末尾に追加した（`project-records*` クラス）。

パネルは、`file://` で開いた場合は一覧を取得せず隠したままにし、ローカル版のサーバーで開いた場合も `GET /api/projects` が成功したときだけ表示する。接続できない場合や DB を開けない場合は隠し、従来のファイル操作だけを使う。

保存先のプロジェクトは、パネルのドロップダウンで選ぶ。フォルダなどを選択して `project_record` が返った場合は、そのプロジェクトが選ばれた状態になる（「（選択中のソース）」と表示する）。保存ボタンは、プロジェクトを選んでいて、保存できる内容がある場合だけ有効になる。保存先と入力（由来）は次のとおり。

- 記録から読み込んだ成果物をもとに保存する場合：選んだプロジェクトが、読み込んだ成果物のプロジェクトと同じなら、その成果物を入力に記録する。
- ファイルから読み込んだ Profile や画面入力をもとに保存する場合：入力（由来）は記録せず、payload の `profile_name` に Profile 名を残す。

パネルの置き場所と、各画面の動作は次のとおり。

1. **負荷推定**：冒頭の入力欄の下にパネルを置く。フォルダ・ZIP・GitHub を選ぶと、`project_record` を画面に表示し、「選択したソースをこのプロジェクトに統合」を選べるようにする。走査後は「スキャンを記録」で `workload_scan` として保存する（自動では保存しない）。試算後は「Profileを記録」で `workload_profile` を保存し、同じプロジェクトに記録したスキャンがあれば入力に記録する。再度走査した場合は、そのスキャンを記録するまで入力は付かない。既存の JSON ダウンロードはそのまま残す。「記録から開く」で `workload_scan` または `workload_profile` を読み込み、試算条件の画面を再開できる。その場合も、読み込んだ成果物のスキャンを入力として同じプロジェクトに保存する。ファイルから読み込むと、選択中のソース（`project_record`）と、記録から読み込んだ成果物の情報を外す。 [app.js](../examples/workload-analysis/app.js) · [profile.js](../examples/workload-analysis/profile.js) · [routes.cjs](../examples/workload-analysis/routes.cjs)
2. **SLO評価**：Workload Profile の根拠を表示する欄の下にパネルを置く。「Profileを読み込む」で `workload_profile` を読み込み、ファイルを読み込んだ場合と同じ検証と表示を行う。基点が `different` の場合は、パネルの状態表示に「走査後にソースのコミットが変わっています。」と示す。評価結果は「評価を記録」で `slo_evaluation` として保存できる。ファイルや合成サンプルを読み込んだ場合は、読み込んだ成果物を示す情報を消す。 [app.js](../examples/performance-slo/app.js)
3. **クラウドサイジング**：試算条件の欄の上（フォームとタブの外）にパネルを置く。SLO評価と同じ方法で読み込み、Profile の入力タブに表示して試算する。結果は「試算を記録」で `cloud_sizing` として保存する。読み込み後に Profile の入力欄を編集した場合は、入力（由来）を記録しない。 [app.js](../examples/cloud-architecture/app.js) · [engine.js](../examples/cloud-architecture/engine.js)
4. **データ配置**：分離後の構成を選ぶ欄（分割の操作欄の中）にパネルを置く。分離後の Profile を、保存先を選んで `workload_profile`（producer は `data-architecture`）として保存する。kind が `workload_profile` なので、SLO評価とクラウドサイジングの一覧にも並ぶ。記録からの読み込みは追加しない（決定事項「データ配置の範囲」）。 [app.js](../examples/data-architecture/app.js) · [engine.js](../examples/data-architecture/engine.js)
5. **テスト集合の最適化**：選定結果のパネルの中にパネルを置く。フォルダの選択後、解決したプロジェクト名を表示し、「選択したソースをこのプロジェクトに統合」を選べる。計画を作成した後、「計画を記録」で `test_plan` を保存する。`data_kind` が `project` の計画だけが対象で、画面の計画の出力をそのまま保存する。同じプロジェクトに前回の計画があれば、その `git.baseline` を「前回記録した計画の比較基準 `<先頭12桁>` を使う」として比較基準欄の下に出す。プロジェクトを選び直した場合も、選んだプロジェクトで更新する。 [app.js](../examples/test-optimization/app.js) · [routes.cjs](../examples/test-optimization/routes.cjs)

## 7. MCP との接続

- 引き続き `local/eumenes-mcp.json` の `projects` を、MCP が操作できるルートの許可リストとする。起動時には記録の DB を開かず、プロジェクトの解決もしない。
- `test_plan` の結果を `test_plan`（producer は `mcp`）として保存し、結果の `data` に `artifactId` を含める。保存は MCP のホストプロセスが、ワーカーの終了後に `asyncio.to_thread` で行う。保存のたびに、登録済みのルート（パス、`identity`、名前）を 3章の規則（directory）で解決し、そのプロジェクトに計画を保存する。ワーカーの環境（`worker_environment`）は変えない。
- `artifactId` は UUID の文字列または `null` とする（`TestPlanData`）。記録の DB を開けない場合や保存に失敗した場合（`OSError`、SQLite のエラー、`ValueError`）も、テスト計画は従来どおり返し、`artifactId` は `null` になる。
- 入力が足りずに計画を作れなかった結果（`missingInputs`）は記録しない。
- MCP の SLO 計算と工数見積は記録しない（決定事項「MCP の範囲」）。
- ツールの注釈（`annotations`）は、`test_plan` が記録を書くため `readOnlyHint=False`、`destructiveHint=False`、`idempotentHint=True`（同じ計画は重複として1件にまとまる）、`openWorldHint=False` とし、説明にも計画を Kakudo のローカルの記録に保存することを書く。工数見積と SLO 計算は `readOnlyHint=True`、`openWorldHint=False` のままとする。

[server.py](../src/kakudo/mcp/server.py) · [contracts.py](../src/kakudo/mcp/contracts.py) · [config.py](../src/kakudo/mcp/config.py)

## 8. セキュリティとプライバシー

- DB にはローカルの絶対パスと、走査結果に含まれる相対パス・処理名を保存する。DB の外部への送信や同期は行わない。
- ブラウザに返すソースの表示は、ディレクトリは解決済みの絶対パスと `git_root`、ZIP は `ZIP <sha256 の先頭12桁>`、GitHub は `owner/repo` とする。
- 保存する payload は、種類、`schema_version`、大きさ（64 MiB）、作成元、ラベル、入力の件数を検証する。内容の検証は読み込む側で、既存の検証関数を使って行う。DB から読み込んだ値も、ファイルから読み込んだ値と同じく信頼しない入力として扱う。
- SQL はすべてプレースホルダで組み立てる。テーブル名と列の並びは定数から作る。`kind` は `KINDS` の値だけを受け付ける。
- 走査対象のリポジトリで git を実行するときは、テスト集合の `Git` クラスだけを使う（2章「走査時点の記録」）。
- 記録の保存先は、シンボリックリンクとハードリンクを拒否し、他のユーザーが読めない権限で作る（4章）。

## 実装順

| 段階 | 改修 | 段階の完了条件 |
| --- | --- | --- |
| 1　記録の基盤 | `project_store.py`、`project_cli.py`、CLI | 単体テストで解決規則・重複保存・由来の保護・件数の整理・同時書き込みを検証できる。CLI で import・export・list が動く。 |
| 2　負荷推定からSLO・クラウドへ | `project-routes.cjs`、`project-worker.py`、`project-records.js`、選択応答への `project_record` の追加、`source_revision` の記録、負荷推定の保存、SLO・クラウドの読み込みと保存 | 負荷推定で保存した Profile を、ファイルを経由せずに SLO とクラウドで読み込め、再起動後も一覧に残る。 |
| 3　データ配置・テスト集合・MCP | 6章の4・5、7章 | 同じフォルダをテスト集合で選ぶと、負荷推定と同じプロジェクトになる。データ配置の Profile がクラウドの一覧に出る。MCP の `test_plan` の結果が記録される。 |

各段階は独立した差分で進める。段階2は段階1の API に依存し、段階3は段階2の共通部品に依存する。

## 検証

1. **単体テスト**（`tests/test_project_store.py`。ディレクトリの識別に POSIX の inode を使うため、POSIX 以外では実行しない）
   - 作成：ファイルの権限が `0600`、ディレクトリが `0700`、`user_version` が 1、WAL になる。保存先は `KAKUDO_DATA_DIR`、なければ `XDG_DATA_HOME` に従う。
   - 開く：シンボリックリンクの DB ファイルを拒否する。将来の版のファイルは開かずにエラーにする。`user_version = 0` の空ファイルから版1へ移行できる。
   - ディレクトリの解決：同じパス、移動（パスが変わり、元のパスがない）、再作成（inode が変わる）、inode の再利用（元のパスが残っている）、別のフォルダのそれぞれで期待どおりに解決される。保存先が選択中のプロジェクトの中にある場合は拒否される。
   - ZIP・GitHub の解決：同じ `sha256`・`owner/repo` で同じプロジェクトになり、不正な値は拒否される。
   - 重複：キーの順序だけが違う同じ payload を2回保存すると1件になり、2回目に指定した入力が追加される。ラベルは変わらない。保存済みの成果物の（たどれる）由来にあたる成果物を入力に指定して重複保存すると、循環するため拒否される。
   - 検証：不明な kind、kind と合わない `schema_version`、不正な作成元、大きさの超過を拒否する。payload の `project.source_revision` は形式が合う場合だけ記録される。
   - 由来：別のプロジェクトの成果物を入力に指定すると拒否する。由来になっている成果物を単独で削除すると失敗し、`forget_project` ではプロジェクトの成果物をまとめて削除できる。
   - 保持：ピン留めしたものと由来は残り、新しい未ピンの20件が残る。成果物のないプロジェクトは30日後の解決時に削除される。
   - 統合：`merge_projects` の後、ソース・成果物・由来がすべて統合先にあり、統合元が消えている。同じ内容の成果物は統合先の1件にまとまり、由来はそちらへつながる。移す側のピン留めは統合先の成果物に引き継がれる。
   - 並行性：2プロセスから同時に `save_artifact` を100回ずつ実行しても、両方成功して200件が記録される（保持件数は一時的に大きくする）。
   - 基点：`core.fsmonitor` にコマンドを設定したリポジトリで、`directory_revision` と `revision_status` がそのコマンドを実行しない。コミットの前後で `same`・`different`、`zip:` の記録で `unknown` になる。`snapshot_revision` が GitHub の `commit_sha` と ZIP の `sha256` から版を作る。
   - テスト計画：`kakudo.test-plan.v1` と `kakudo.pytest-plan.v1` の計画器の出力を受け付け、`git.head` から `source_revision` を作る。
   - CLI：`import --name`、`list --format json`、`export`、`pin`、`show` を ID の先頭部分で実行できる。`--yes` なしの `forget` は終了コード 1 で拒否され、`--yes` ありで削除できる。検証に失敗する `import --name`（不正な JSON・UTF-8 でないファイル・`schema_version` の不一致）は、トレースバックなしで終了コード 1 になり、プロジェクトを作らない。
   - ワーカー：`project-worker.py` で `resolve`・`save`・`get` を実行でき、`get` が `revision_status` を返す。
2. **ブラウザテスト**（`tests/browser/demos.test.cjs`）：HTTP ルートの `createApp` に合成プロジェクトを渡し、負荷推定でフォルダを選ぶと「新しいプロジェクト」として記録されること、スキャンと Profile を記録すること、SLO・クラウドで一覧から読み込めること、評価・試算を記録できること、データ配置の Profile を記録できることを確認する。その後にコミットを追加すると、SLO で読み込んだとき「走査後にソースのコミットが変わっています。」と示される。`project-worker.py` の `list`・`artifacts` で、スキャンの `source_revision`、Profile → スキャン、SLO・クラウド → Profile の由来、データ配置の Profile に由来がないことを確認する（CI の browser ジョブは `uv sync` の前に動くため、標準ライブラリだけで動くワーカーを使う）。続けて HTTP で、別オリジンのピン留めが 403、不正な指定が 400・404 になること、ピン留めと、別のフォルダのプロジェクトの統合ができ、統合後はそのフォルダが統合先に解決されることを確認する。記録先を開けない `createApp` では、`/api/projects` が 503、フォルダ選択の `project_record` が `null` になり、SLO の画面でパネルが表示されないまま試算できる。
3. **ブラウザテスト**（`tests/browser/test-optimization.test.cjs`）：フォルダを選ぶと「新しいプロジェクト」として記録され、計画を記録できる。同じフォルダを選び直すと「記録済みのプロジェクト」と表示され、「前回記録した計画の比較基準 … を使う」で比較基準欄が埋まる。
4. **負荷推定の単体テスト**（`examples/workload-analysis/workload.test.cjs`）：手元の ZIP は `zip:<sha256>` の版で記録され、GitHub の取り込みはブランチ・タグの違いによらず `example/project` の1プロジェクトに解決され、走査の版が `git:<commit_sha>` になる。
5. **MCP**（`tests/test_mcp.py`）：`test_plan` が `artifactId` を返し、記録した成果物の kind が `test_plan`、producer が `mcp`、payload が計画と一致し、プロジェクト名が登録名になる。記録先を開けない場合も計画を返し、`artifactId` が `null` になる。`list_tools` の注釈は、`test_plan` が書き込みあり・破壊なし・冪等、工数見積と SLO 計算が読み取り専用になる。
6. **記録先の分離**：テストが開発者自身の記録に書き込まないよう、記録先を一時ディレクトリへ向ける。`tests/test_project_store.py` のワーカーのテストと `tests/test_mcp.py` は、環境変数 `KAKUDO_DATA_DIR` に一時ディレクトリを設定する。`tests/browser/demos.test.cjs` と `examples/workload-analysis/workload.test.cjs` は、`mkdtemp` で作った一時ディレクトリを `process.env.KAKUDO_DATA_DIR` に設定し、終了時に削除する。記録を確認するブラウザテスト（`demos.test.cjs` の記録の項目と `test-optimization.test.cjs`）は、`createApp` の `projects: { dataDir }` で専用のディレクトリを渡す。

テストで確認していない範囲：CLI の `rename`・`merge`（ストアの統合は単体テストで確認している）、画面の統合ボタンと確認ダイアログ。

## 対象外

- 複数の端末や利用者の間での同期、共有、権限管理。
- git の remote の一致による自動統合や、統合候補の提示。
- 成果物どうしの差分表示や、履歴を使った推定値の自動校正。必要になった時点で、`artifacts` の要約列か専用のテーブルを追加する。
- テスト集合のキャッシュを記録用の DB へ移すこと。
- 未コミットの変更の有無を走査時に記録すること。git に作業ツリーを読ませずに判定するには、テスト集合と同じくファイルを自前でハッシュする必要があり、走査時間が増える。
- データ配置で負荷推定の Profile を読み込むこと、MCP の SLO 計算で記録の Profile を使うこと。いずれも新しい変換か計算が必要になる。
